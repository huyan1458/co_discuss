/** DeepSeek Harness: one native headless turn per process, with persisted session IDs. */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomic_json } from '../files.mjs';
import { t } from '../i18n.mjs';
import { cli_delivery } from './cli.mjs';
import { json_line, launch_directory, MODEL_PATTERN, model_entry, program_on_path, project_directory,
  delivery_policy, directory_skills, permission_level, project_skill_directories, query_catalog, tree_killable } from './common.mjs';
import { adapter_profile } from './profiles.mjs';
import { dsh_restricted_access } from './deepseek_harness_lockdown.mjs';

const SESSION_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const AUTH_ERRORS = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH']);
// Headless leaves these resolvers disabled. Use the native store and environment, without reading either here.
const CREDENTIAL_PATCH = ['credentials', 'authorization', 'deepseek-account'].map(id => ({ id, disabled: false }));
const DEFAULT_PROVIDER = 'deepseek-official';
const DEFAULT_MODEL = 'deepseek-flash';
const PROBE_MODEL = '__codiscuss_probe__';
const CATALOG_TIMEOUT_MS = 15_000;
// @deepseek-ai/dsh 0.2.2-rc.3 package.json engines.node.
const MIN_NPM_NODE = [24, 9, 0];
const LOCKDOWN_PLUGIN = fileURLToPath(new URL('./deepseek_harness_lockdown.mjs', import.meta.url));
const PROMPT_PLUGIN = fileURLToPath(new URL('./deepseek_harness_prompt.mjs', import.meta.url));

// Only opt in on the tested npm layout. Inspect the actual entry and installed contracts
// without running third-party code in the runner or starting a second model turn.
function prompt_patch(config, text, guard) {
  if (restricted_access(config).version !== '0.3.0-rc.4') return null;
  const entry = realpathSync.native(process.platform === 'win32' && /\.cmd$/i.test(config.executable)
    ? npm_entry(config.executable) : config.executable);
  const require = createRequire(entry);
  const registry_path = require.resolve('@deepseek-ai/dsh-system-prompt');
  const headless_path = require.resolve('@deepseek-ai/dsh-headless');
  for (const path of [registry_path, headless_path]) {
    const pkg = JSON.parse(readFileSync(join(dirname(path), '..', 'package.json'), 'utf8'));
    if (pkg.version !== '0.3.0-rc.4') return null;
  }
  const registry = readFileSync(registry_path, 'utf8');
  const headless = readFileSync(join(dirname(headless_path), '..', 'cordis.patch.yml'), 'utf8');
  if (!registry.includes('section(section)') || !registry.includes('section.interpolate === false')
      || !/id: headless-runner\s+name: ['"]@deepseek-ai\/dsh-headless['"]\s+inject: \[headlessStartup\]/.test(headless)
      || !statSync(PROMPT_PLUGIN).isFile()) return null;
  return [{ insert: [{ id: 'codiscuss-prompt', name: PROMPT_PLUGIN, config: { text } }] }];
}

function npm_entry(executable) {
  return join(dirname(executable), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
}

/** Evaluate the configured program, without launching it. */
function restricted_access({ executable = '' }) {
  return dsh_restricted_access(process.platform === 'win32' && /\.cmd$/i.test(executable) ? npm_entry(executable) : executable);
}

/** Run the official npm entry on Windows without interpreting the shim or task through cmd.exe. */
function launch_command(executable, args) {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(executable)) return { args };
  const entry = npm_entry(executable);
  if (!existsSync(entry)) throw new Error(t('找不到 dsh.cmd 对应的官方 npm 入口，请重新安装 @deepseek-ai/dsh'));
  const version = process.versions.node;
  const [major, minor] = version.split('.').map(Number);
  const [min_major, min_minor] = MIN_NPM_NODE;
  if (major < min_major || (major === min_major && minor < min_minor))
    throw new Error(t('DeepSeek Harness 需要 Node.js {minimum} 或更新版本，当前共议使用的是 {version}', { minimum: MIN_NPM_NODE.join('.'), version }));
  return { executable: process.execPath, args: [entry, ...args] };
}

function version_command(executable) {
  const resolved = launch_command(executable, ['--version']);
  return { executable: resolved.executable || executable, args: resolved.args };
}

function dsh_efforts() { return adapter_profile('deepseek_harness').efforts; }

/** Parse an explicit `provider/model` or bare model ID into DSH's agent-default-model config. */
function model_override_config(config) {
  const raw_model = typeof config.model === 'string' ? config.model.trim() : '';
  const effort = typeof config.effort === 'string' ? config.effort.trim() : '';
  if (!raw_model && !effort) return null;
  if (effort && !dsh_efforts().includes(effort))
    throw new Error(t('DeepSeek Harness 不支持思考强度 {effort}', { effort }));
  let provider = DEFAULT_PROVIDER;
  let model = DEFAULT_MODEL;
  if (raw_model) {
    if (!MODEL_PATTERN.test(raw_model)) throw new Error(t('DeepSeek Harness 模型名称无效'));
    const slash = raw_model.indexOf('/');
    if (slash >= 0) {
      provider = raw_model.slice(0, slash);
      model = raw_model.slice(slash + 1);
      if (!provider || !model) throw new Error(t('DeepSeek Harness 模型名称无效'));
    } else {
      model = raw_model;
    }
  }
  return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
}

/** Replace the agent's shell tool and require the guard before the headless runner can start. */
function lockdown_patch(config, task, level, extra_commands) {
  const extras = task.extra_directories || [];
  const writable_extras = extras.filter(item => item.access === 'write').map(item => item.path);
  const project = project_directory(config);
  const project_roots = [project, ...writable_extras].filter(Boolean);
  const protected_dirs = [dirname(task.access_path), task.member_directory, ...(task.attachment_directories || []),
    ...extras.filter(item => item.access === 'read').map(item => item.path),
    ...project_skill_directories(project_roots, level)].filter(Boolean);
  const writable = [task.draft_directory, task.knowledge_directory, ...writable_extras,
    level === 'write' && project].filter(Boolean);
  return [
    { id: 'tool-pwsh', disabled: true }, { id: 'tool-bash', disabled: true },
    { insert: [{ id: 'codiscuss-lockdown', name: LOCKDOWN_PLUGIN, config: {
      cwd: launch_directory(config, task), writable, protected_dirs, knowledge: task.knowledge_directory,
      skill_dirs: (task.skill_directories || []).filter(Boolean), extra_commands,
    } }] },
    { id: 'headless-runner', inject: ['headlessStartup', 'codiscussLockdown'] },
  ];
}

/** Require a supported tier and its local guard before preparing a restricted turn. */
function permissions(config, task, policy = delivery_policy(config, task)) {
  const level = permission_level(policy);
  if (!adapter_profile('deepseek_harness').access_levels.includes(level))
    throw new Error(t('DeepSeek Harness 需要显式选择受支持的项目权限'));
  if (level !== 'full') {
    const access = restricted_access(config);
    if (!access.supported) throw Object.assign(new Error(access.reason), access.reason_text ? { error_text: access.reason_text } : {});
  }
  const mode = { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' }[level];
  const guard = level === 'full' ? null : lockdown_patch(config, task, level, policy.extra_commands || []);
  return { flags: ['--permission-mode', mode, '--approval-policy', 'never'], guard };
}

/** Carry prompt text verbatim over stdin with the selected permission tier. */
function invocation(config, binding, task) {
  const { flags, guard } = task.translate_permissions?.() ?? permissions(config, task);
  const tag = String(task.id || 'turn').replace(/[^a-z0-9_-]/gi, '_');
  const text = task.system_text ?? '';
  let prompt_path = '';
  let has_prompt = false;
  try {
    const patch = prompt_patch(config, text);
    if (patch) {
      const path = join(dirname(task.access_path), `${tag}-deepseek-harness-prompt.yaml`);
      atomic_json(path, patch);
      prompt_path = path;
      has_prompt = true;
    }
  } catch { /* Only this optional overlay may fall back. Never retry a started turn. */ }
  const args = ['--profile', 'headless', '--json', ...flags];
  if (binding.session_id) {
    if (!SESSION_ID.test(binding.session_id)) throw new Error(t('DeepSeek Harness 会话 ID 无效'));
    args.push('--session-id', binding.session_id);
  }
  const credentials_path = join(dirname(task.access_path), 'deepseek-harness-credentials.yaml');
  const patches = ['--patch', credentials_path];
  const model_config = model_override_config(config);
  let model_patch_path = '';
  if (model_config) {
    model_patch_path = join(dirname(task.access_path), `${tag}-deepseek-harness-model.yaml`);
    patches.push('--patch', model_patch_path);
  }
  if (guard) {
    const guard_path = join(dirname(task.access_path), `${tag}-deepseek-harness-lockdown.yaml`);
    atomic_json(guard_path, guard);
    patches.push('--patch', guard_path);
  }
  if (prompt_path) patches.push('--patch', prompt_path);
  if (has_prompt) {
    const inject = ['headlessStartup', ...(guard ? ['codiscussLockdown'] : []), 'codiscussPrompt'];
    const runner_path = join(dirname(task.access_path), `${tag}-deepseek-harness-runner.yaml`);
    atomic_json(runner_path, [{ id: 'headless-runner', inject }]);
    patches.push('--patch', runner_path);
  }
  args.splice(2, 0, ...patches);
  const command = launch_command(config.executable, [...args, '-']);
  // JSON is valid YAML. An atomic write lets launches share this immutable overlay.
  atomic_json(credentials_path, CREDENTIAL_PATCH);
  if (model_config) atomic_json(model_patch_path, [{ id: 'agent-default-model', config: model_config }]);
  return { ...command, input: prompt_path || !text ? task.prompt : `${task.prompt}\n\n${text}` };
}

function provider_error(event) {
  return event.type === 'error' ? event : event.reason?.error;
}

function provider_message(error) {
  if (error?.code === 'MISSING_CREDENTIAL')
    return t('未配置 DeepSeek API Key。请在 DeepSeek Harness 的 Models 页保存密钥，或设置 DEEPSEEK_API_KEY 后重试。');
  return error?.message;
}

/** Bind the opening session and trust only its successful final event for auto-capture. */
function lifecycle(state, event, task, bind) {
  if (state.stopped || state.error) return;
  if (event.type === 'session') {
    if (state.initialized || typeof event.sessionId !== 'string' || !SESSION_ID.test(event.sessionId)
      || (state.session_id && state.session_id !== event.sessionId))
      throw new Error(t('DeepSeek Harness 未确认预期的会话 ID'));
    bind(event.sessionId);
  } else if (event.type === 'error') {
    state.dsh_code = event.code;
    state.error = provider_message(event) || t('DeepSeek Harness 执行失败');
  } else if (event.type === 'final') {
    if (state.completed || !state.initialized || event.sessionId !== state.session_id)
      throw new Error(t('DeepSeek Harness 未确认预期的会话 ID'));
    if (event.reason?.kind !== 'completed' || typeof event.text !== 'string') {
      const error = provider_error(event);
      state.dsh_code = error?.code;
      state.error = provider_message(error) || t('DeepSeek Harness 回合未正常结束（{reason}）', { reason: event.reason?.kind || 'unknown' });
      return;
    }
    state.completed = true;
    if (event.text.trim()) task.on_note?.(event.text);
  }
}

/** Map native progress and correlate tool result cards by their call ID. */
const events = {
  timed_detail: true,
  phase: event => event.type === 'tool_call' ? (event.tool === 'pwsh' || event.tool === 'bash' ? 'command' : 'tool')
    : event.type === 'status' && event.phase === 'step_start' ? 'thinking'
    : ({ thinking: 'thinking', text: 'writing' }[event.type] || ''),
  tool: event => event.type === 'tool_call' ? event.tool || '' : '',
  note: () => '',
  detail(event) {
    if (['text', 'thinking'].includes(event.type) && typeof event.text === 'string')
      return [{ kind: event.type === 'text' ? 'message' : 'thinking', body: event.text }];
    if (event.type === 'tool_call' && event.callId) {
      const kind = events.phase(event);
      return [{ id: event.callId, kind, title: kind === 'command' ? event.input?.command || event.tool : event.tool, state: 'running' }];
    }
    if (event.type === 'tool_result' && event.callId)
      return [{ id: event.callId, state: event.status === 'error' ? 'failed' : 'done', body: event.result || '' }];
    if (event.type === 'error' || (event.type === 'final' && event.reason?.kind === 'error'))
      return [{ kind: 'error', body: provider_message(provider_error(event)) || '' }];
    return [];
  },
};

/** Classify stable provider errors. Upstream-server failures use the ordinary execution failure path. */
function failure_class(_reason, state) {
  if (AUTH_ERRORS.has(state.dsh_code)) return { failure_class: 'auth' };
  if (state.dsh_code === 'RATE_LIMIT') return { failure_class: 'quota' };
  return {};
}

/** Deliver using the shared process lifecycle and Windows process-tree stop. */
function deliver(config, binding, task, spawn_process) {
  let final_text;
  return cli_delivery(deepseek_harness, config, binding, {
    ...task,
    on_note: text => { final_text = text; },
    on_exit: denial => {
      if (final_text) task.on_note?.(final_text);
      task.on_exit?.(denial);
    },
  }, spawn_process);
}

/** Copy the installed npm package with its private dependency tree and create a relocatable launcher. */
function installation(home, env, shared) {
  const command = program_on_path('dsh.cmd', env);
  const npm = command ? dirname(command) : join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm');
  const source = join(npm, 'node_modules', '@deepseek-ai', 'dsh');
  const target = join(shared, 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  const executable = join(shared, 'dsh', 'dsh.cmd');
  const entry = join(target, 'lib', 'bin.js');
  return { source, target, program: join(source, 'lib', 'bin.js'), folder: true, executable, copied_program: entry,
    launcher: { path: executable, text: `@"${process.execPath}" "%~dp0node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n` } };
}

/** Parse provider-grouped model options and reasoning efforts returned by DSH's ACP session/new. */
function catalog_entries(config_options) {
  if (!Array.isArray(config_options)) return [];
  const allowed = dsh_efforts();
  const effort_opt = config_options.find(item => item?.id === 'reasoning_effort');
  const efforts = Array.isArray(effort_opt?.options)
    ? effort_opt.options.map(item => item?.value).filter(value => allowed.includes(value))
    : [];
  const model_opt = config_options.find(item => item?.id === 'model');
  if (!Array.isArray(model_opt?.options)) return [];
  const raw = [];
  for (const group of model_opt.options) {
    for (const item of Array.isArray(group?.options) ? group.options : []) {
      let parsed;
      try { parsed = JSON.parse(item?.value); } catch { continue; }
      if (!Array.isArray(parsed) || parsed.length !== 2) continue;
      const [provider, model_id] = parsed;
      if (typeof provider !== 'string' || typeof model_id !== 'string' || !provider || !model_id || model_id === PROBE_MODEL) continue;
      raw.push({ provider, provider_name: group?.name || provider, model_id, name: item?.name || model_id });
    }
  }
  const providers = new Set(raw.map(item => item.provider));
  const default_id = raw.some(item => item.provider === DEFAULT_PROVIDER && item.model_id === DEFAULT_MODEL)
    ? `${DEFAULT_PROVIDER}/${DEFAULT_MODEL}`
    : (providers.size === 1 && raw.find(item => item.model_id === DEFAULT_MODEL) ? `${raw[0].provider}/${DEFAULT_MODEL}` : '');
  return raw.flatMap(({ provider, provider_name, model_id, name }) => {
    const id = `${provider}/${model_id}`;
    const label = providers.size > 1 ? `${name} (${provider_name})` : name;
    const entry = model_entry(id, label, efforts);
    return entry ? [{ ...entry, ...(id === default_id ? { is_default: true } : {}) }] : [];
  });
}

/** Read authenticated provider catalogs via DSH's ACP profile in an isolated temp session store. */
async function models(profile, options = {}) {
  const probe_dir = mkdtempSync(join(tmpdir(), 'dsh-models-'));
  const cwd = options.cwd || tmpdir();
  try {
    const patch_path = join(probe_dir, 'probe.yaml');
    atomic_json(patch_path, [
      { id: 'session-persistence-jsonl', config: { root: join(probe_dir, 'sessions') } },
      { id: 'acp', inject: ['acpAppStartup', 'credentials', 'deepseekAccount'],
        config: { provider: DEFAULT_PROVIDER, model: PROBE_MODEL } },
    ]);
    const command = launch_command(profile.executable, ['--profile', 'acp', '--patch', patch_path]);
    const target = command.executable ? { ...profile, executable: command.executable } : profile;
    return await query_catalog(target, command.args, (send, finish) => {
      let entries = [];
      const request = (id, method, params) => send({ jsonrpc: '2.0', id, method, params });
      return {
        start: () => request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }),
        complete: () => entries,
        line(line) {
          const response = json_line(line);
          if (!response?.id) return;
          if (response.error) return finish(null, []);
          if (response.id === 1) request(2, 'session/new', { cwd, mcpServers: [] });
          if (response.id === 2) {
            entries = catalog_entries(response.result?.configOptions);
            finish(null, entries);
          }
        },
      };
    }, { ...options, cwd, timeout_ms: options.timeout_ms ?? CATALOG_TIMEOUT_MS,
      spawn: options.spawn || ((...args) => tree_killable(spawn(...args))) });
  } finally {
    try { rmSync(probe_dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Best-effort cleanup of temp probe dir. */ }
  }
}

/** Read per-step token usage and latest context footprint from a DSH headless JSON log. */
function session_usage(id, { log_path } = {}) {
  if (!log_path || !existsSync(log_path)) return null;
  let text = '';
  try { text = readFileSync(log_path, 'utf8'); } catch { return null; }
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const turn = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  let step_count = 0;
  let last_used = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const entry = json_line(line);
    if (!entry) continue;
    if (id && (entry.type === 'session' || entry.type === 'final') && entry.sessionId && entry.sessionId !== id) return null;
    if (entry.type !== 'status' || entry.phase !== 'step_end' || !entry.usage || typeof entry.usage !== 'object') continue;
    step_count += 1;
    const input = count(entry.usage.inputTokens);
    const cache_read = count(entry.usage.cacheReadTokens);
    const cache_write = count(entry.usage.cacheWriteTokens);
    const output = count(entry.usage.outputTokens);
    turn.input += input;
    turn.cache_read += cache_read;
    turn.cache_write += cache_write;
    turn.output += output;
    const used = input + cache_read + cache_write + output;
    if (used > 0) last_used = used;
  }
  if (!step_count) return null;
  return { context: last_used > 0 ? { used: last_used, window: 0 } : null, turn };
}

export const deepseek_harness = {
  installation,
  restricted_access,
  version_command,
  login: { key: 'deepseek_harness', methods: [] }, id: 'deepseek_harness', permissions, deliver, invocation, lifecycle, events, failure_class,
  session: { usage: session_usage },
  models: { list: models },
  skills: (profile, options) => directory_skills(profile, {
    ...options,
    global: ['.dsh/skills', '.agents/skills'],
    project: ['.dsh/skills', '.agents/skills'],
  }),
};
