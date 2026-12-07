/** DeepSeek Harness: one native headless turn per process, with persisted session IDs. */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { atomic_json } from '../files.mjs';
import { t } from '../i18n.mjs';
import { cli_delivery } from './cli.mjs';
import { json_line, MODEL_PATTERN, model_entry, program_on_path, query_catalog, tree_killable } from './common.mjs';
import { adapter_profile } from './profiles.mjs';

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

/** Run the official npm entry on Windows without interpreting the shim or task through cmd.exe. */
function launch_command(executable, args) {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(executable)) return { args };
  const entry = join(dirname(executable), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!existsSync(entry)) throw new Error(t('找不到 dsh.cmd 对应的官方 npm 入口，请重新安装 @deepseek-ai/dsh'));
  const version = process.versions.node;
  const [major, minor] = version.split('.').map(Number);
  const [min_major, min_minor] = MIN_NPM_NODE;
  if (major < min_major || (major === min_major && minor < min_minor))
    throw new Error(t('DeepSeek Harness 需要 Node.js {minimum} 或更新版本，当前共议使用的是 {version}', { minimum: MIN_NPM_NODE.join('.'), version }));
  return { executable: process.execPath, args: [entry, ...args] };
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

/** Grant only the tested permission preset. Carry prompt text verbatim over stdin. */
function invocation(config, binding, task) {
  if (config.project_access !== 'full') throw new Error(t('DeepSeek Harness 需要显式选择全放开权限'));
  const args = ['--profile', 'headless', '--json', '--permission-mode', 'danger-full-access', '--approval-policy', 'never'];
  if (binding.session_id) {
    if (!SESSION_ID.test(binding.session_id)) throw new Error(t('DeepSeek Harness 会话 ID 无效'));
    args.push('--session-id', binding.session_id);
  }
  const credentials_path = join(dirname(task.access_path), 'deepseek-harness-credentials.yaml');
  const patches = ['--patch', credentials_path];
  const model_config = model_override_config(config);
  let model_patch_path = '';
  if (model_config) {
    const tag = String(task.id || 'turn').replace(/[^a-z0-9_-]/gi, '_');
    model_patch_path = join(dirname(task.access_path), `${tag}-deepseek-harness-model.yaml`);
    patches.push('--patch', model_patch_path);
  }
  args.splice(2, 0, ...patches);
  const command = launch_command(config.executable, [...args, '-']);
  // JSON is valid YAML. An atomic write lets launches share this immutable overlay.
  atomic_json(credentials_path, CREDENTIAL_PATCH);
  if (model_config) atomic_json(model_patch_path, [{ id: 'agent-default-model', config: model_config }]);
  return { ...command, input: task.prompt };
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

export const deepseek_harness = {
  installation,
  login: { key: 'deepseek_harness', methods: [] }, id: 'deepseek_harness', deliver, invocation, lifecycle, events, failure_class,
  models: { list: models },
};
