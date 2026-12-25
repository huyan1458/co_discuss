/** Doubao CLI 2.40.2: native stream-json under full access, ACP v1 with three-way permission routing under read/write/ask. */
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { t } from '../i18n.mjs';
import { AcpClient, acp_events } from './acp.mjs';
import { claude } from './claude.mjs';
import { allowed_command } from './claude_lockdown_hook.mjs';
import { cli_delivery } from './cli.mjs';
import { bind_access, cli_max_run_ms, cli_timeout_reason, delivery_policy, json_line, launch_directory, model_entry, not_sent,
  directory_skills, page_sessions, permission_level, project_directory, project_skill_directories, query_catalog, same_path, trim_preview } from './common.mjs';
import { adapter_profile } from './profiles.mjs';

const PROFILE = adapter_profile('doubao');
const HISTORY_TIMEOUT_MS = 10000;
const HISTORY_LIMIT = 8 * 1024 * 1024;
const SESSION_ID = /^\d{8,128}$/;
const APPROVAL_TIMEOUT_MS = 120_000;
const APPROVAL_SUBJECT_LIMIT = 16_000;
const ACP_CALL = { stoppable: true, progress: true };
const SHELL_TOOL_NAMES = /^(?:bash|sh|powershell|pwsh|cmd|run_command|shell|terminal|execute)$/i;
const WRITE_TOOL_NAMES = /^(?:write|edit|multiedit|notebookedit|delete|remove|patch|apply_patch|create_file|write_file|edit_file|replace_file)/i;
const READ_TOOL_NAMES = /^(?:read|grep|glob|find|ls|list|search|view|web_?search|web_?fetch)$/i;
const PATH_FIELDS = ['file_path', 'path', 'notebook_path', 'target_file', 'TargetFile', 'destination', 'dest', 'new_path', 'old_path', 'directory', 'dir'];
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Resolve the official npm shim without passing user input to a command shell. */
function command(executable, args, environment = process.env) {
  const env = { ...environment, ...PROFILE.setup_probe.env };
  if (process.platform !== 'win32' || !/\.cmd$/i.test(executable)) return { executable, args, env };
  const entry = join(dirname(executable), 'node_modules', '@bytedance', 'doubao-cli', 'scripts', 'run.cjs');
  if (!existsSync(entry)) throw new Error(t('找不到 doubao.cmd 对应的官方 npm 入口，请重新安装 @bytedance/doubao-cli'));
  return { executable: process.execPath, args: [entry, ...args], env };
}

function models(profile, options = {}) {
  const { executable, args, env } = command(profile.executable, ['model', 'list', '--json'], options.env);
  return query_catalog({ executable }, args, (_send, finish) => ({
    start() {},
    line(line) {
      const event = json_line(line);
      if (event?.type !== 'result' || event.subtype !== 'success' || event.is_error || event.result?.type !== 'model_list') return;
      finish(null, event.result.models.flatMap(model => {
        const entry = model_entry(model.id, model.name, model.efforts);
        if (!entry) return [];
        if (model.is_default) entry.is_default = true;
        if (entry.efforts?.includes(model.default_effort)) entry.default_effort = model.default_effort;
        return [entry];
      }));
    },
  }), { ...options, env });
}

function restricted_access() {
  return { supported: false, reason: t('豆包 CLI 无头模式无法强制只读，请显式选择全放开') };
}

/** Full tier stays on single-turn stream-json; read/write/ask runs over ACP v1 with three-way permission routing. */
function permissions(config, task, policy = delivery_policy(config, task)) {
  if (policy.grant === 'all' && policy.on_exceed !== 'ask') return ['--dangerously-bypass-approvals-and-sandbox'];
  if (['read', 'write'].includes(permission_level(policy))) {
    return ['acp', 'serve', '--permission-mode', 'default',
      ...(config.model ? ['--model', config.model] : []),
      ...(config.effort ? ['--effort', config.effort] : [])];
  }
  throw new Error(restricted_access().reason);
}

function invocation(config, binding, task) {
  const flags = task.translate_permissions?.() ?? permissions(config, task);
  const args = ['-C', launch_directory(config, task), '-p', '-', '--output-format', 'stream-json', ...flags];
  if (binding.session_id) args.push('--resume', binding.session_id);
  if (config.model) args.push('--model', config.model);
  if (config.effort) args.push('--effort', config.effort);
  return { ...command(config.executable, args), input: task.prompt };
}

function version_command(executable, environment = process.env) {
  return command(executable, ['--version'], environment);
}

// Doubao may repeat one assistant block, then emit the same text again as the result.
const events = {
  ...claude.events,
  timed_detail: true,
  detail(event) {
    if (event?.type === 'codiscuss.entry') return acp_events.detail(event);
    return claude.events.detail(event);
  },
  note(event, responses) {
    const text = claude.events.note(event);
    if (!text || responses?.get('last') === text) return '';
    responses?.set('last', text);
    return text;
  },
  phase(event) {
    if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') return 'writing';
    return claude.events.phase(event);
  },
};

function lifecycle(state, event, task, bind) {
  if (event.type === 'system' && event.subtype === 'init') bind(event.session_id);
  if (event.type !== 'result') return;
  if (event.is_error || event.subtype !== 'success') {
    state.error = event.error?.code === 'login_required' ? 'login_required'
      : event.error?.message || event.result?.content || JSON.stringify(event.error || event.result || event.subtype);
    return;
  }
  if (!state.initialized || event.session_id !== state.session_id || event.result?.type !== 'text'
    || typeof event.result.content !== 'string') return;
  state.completed = true;
  const text = event.result.content.trim();
  if (text && text !== state.responses.get('last')) task.on_note?.(text);
}

/** Only use stdout. CLI diagnostics may include account information. */
function history_query(args, { env = process.env, executable, run = execFileSync } = {}) {
  try {
    const native = join(env.LOCALAPPDATA || '', 'doubao_cli', 'app', 'current', 'doubao.exe');
    const program = executable || (process.platform !== 'win32' ? 'doubao'
      : env.APPDATA && existsSync(join(env.APPDATA, 'npm', 'doubao.cmd')) ? join(env.APPDATA, 'npm', 'doubao.cmd') : native);
    const invocation = command(program, args, env);
    return JSON.parse(run(invocation.executable, invocation.args, {
      env: invocation.env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      timeout: HISTORY_TIMEOUT_MS, maxBuffer: HISTORY_LIMIT,
    }));
  } catch { throw history_error(); }
}

function history_error() {
  return new Error(t('无法读取豆包会话，请检查本机登录状态和 CLI 安装。'));
}

/** Cross-device entries may have no local directory. Never infer it from the requested project. */
function history(options) {
  const data = history_query(['--list', '--all', '--json'], options);
  if (data?.subtype !== 'success' || data.is_error || !Array.isArray(data.result?.sessions)) throw history_error();
  return data.result.sessions.flatMap(({ session_id: id, title, cwd, updated_at }) => {
    if (typeof id !== 'string' || !SESSION_ID.test(id) || !cwd || !isAbsolute(cwd) || !Number.isFinite(Date.parse(updated_at))) return [];
    try {
      if (!statSync(cwd).isDirectory()) return [];
      return [{ id, title: title || '', cwd: realpathSync(cwd), updated_at: new Date(updated_at).toISOString() }];
    } catch { return []; }
  });
}

function list_sessions({ cwd, accept, ...options } = {}) {
  const root = cwd && realpathSync(cwd);
  return page_sessions(history(options), entry => entry, { ...options,
    accept: directory => (!root || same_path(root, directory)) && (!accept || accept(directory)) });
}

function session_exists(id, options) {
  return SESSION_ID.test(id) && history(options).some(entry => entry.id === id);
}

function preview_session(id, options = {}) {
  const entry = history(options).find(item => item.id === id);
  if (!entry) throw new Error(t('找不到目录归属明确的豆包会话'));
  const turns = history_query(['--export', id], options);
  if (!Array.isArray(turns)) throw history_error();
  const messages = turns.flatMap(turn => [
    { role: 'user', text: turn.query, at: '' }, { role: 'assistant', text: turn.response, at: '' },
  ]).filter(item => typeof item.text === 'string' && item.text.trim());
  return { ...entry, ...trim_preview(messages) };
}

/** The npm wrapper starts a separate native distribution in the installing user's app data. */
function installation(home, env, shared) {
  const source = join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'doubao_cli', 'app', 'current');
  const target = join(shared, 'doubao');
  return { source, target, folder: true, program: join(source, 'doubao.exe'), executable: join(target, 'doubao.exe') };
}

/** Resolve a path following links through its nearest existing parent. */
function real_path(target) {
  try { return realpathSync.native(target); }
  catch (error) {
    if (error.code !== 'ENOENT' || lstatSync(target, { throwIfNoEntry: false })) throw error;
  }
  const parent = dirname(target);
  return parent === target ? target : join(real_path(parent), basename(target));
}

/** Normalize a tool-supplied path relative to `cwd`; throws on unsafe or unresolvable paths. */
function resolve_tool_path(given, cwd, platform = process.platform, home = homedir()) {
  let raw = String(given ?? '').replace(UNICODE_SPACES, ' ').trim();
  if (!raw) throw new Error('empty path');
  if (raw.startsWith('@')) raw = raw.slice(1);
  if (/^file:\/\//i.test(raw)) raw = fileURLToPath(raw);
  if (platform === 'win32' && raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\')) {
    const drive = raw.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) raw = `${drive[1].toUpperCase()}:\\${(drive[2] || '').replaceAll('/', '\\')}`;
  }
  if (raw === '~') raw = home;
  else if (raw.startsWith('~/') || (platform === 'win32' && raw.startsWith('~\\'))) raw = join(home, raw.slice(2));
  const resolved = real_path(isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw));
  if (resolved !== resolved.replace(UNICODE_SPACES, ' ')) throw new Error('unsafe path');
  return resolved;
}

/** Whether `target` is equal to or inside one of `folders`. */
function is_inside_any(target, folders) {
  return folders.some(folder => {
    try {
      const rest = relative(real_path(resolve(folder)), target);
      return rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
    } catch { return false; }
  });
}

/** Collect existing skill directories by canonical path. */
function existing_dirs(paths) {
  return [...new Set(paths.flatMap(path => {
    try {
      const actual = realpathSync.native(path);
      return statSync(actual).isDirectory() ? [actual] : [];
    } catch { return []; }
  }))];
}

const PRIVATE_FILE_SUFFIXES = ['.access.json', '-pi-context.json'];

/** Build the path and command permission sets for one ACP execution. */
function build_permission_rules(config, task, policy) {
  const level = permission_level(policy);
  const cwd = launch_directory(config, task);
  const project = project_directory(config);
  const extras = task.extra_directories || [];
  const extra_paths = extras.map(item => item.path).filter(Boolean);
  const user_home = task.user_home ?? homedir();
  const service_home = task.api_context?.home || task.service_home || process.env.DISCUSS_SERVICE_HOME || join(user_home, '.codiscuss');
  const owned = [task.draft_directory, task.knowledge_directory].filter(Boolean);
  const knowledge = task.knowledge_directory ? [task.knowledge_directory] : [];
  const task_skills = (task.skill_directories || []).filter(Boolean);
  const global_skills = existing_dirs(['.agents', '.claude', '.codex'].map(dir => join(user_home, dir, 'skills')));
  const local_skills = project_skill_directories([project, ...extra_paths], level);
  const denied = [
    task.directory, task.member_directory, task.access_path,
    ...(level === 'read' && project ? [project] : []),
    ...local_skills, ...global_skills,
    ...(task.protected_workspace_paths || []),
    ...(task.attachment_directories || []),
    ...extras.filter(item => item.access === 'read').map(item => item.path),
  ].filter(Boolean);
  const read_denied = [
    task.access_path,
    join(service_home, 'api-keys'),
  ].filter(Boolean);
  const service_readable = [
    ...owned, task.member_directory, ...task_skills,
    ...(task.attachment_directories || []),
  ].filter(Boolean);
  const writable = [
    ...owned,
    ...(level === 'write' && project ? [project] : []),
    ...extras.filter(item => item.access === 'write').map(item => item.path),
  ].filter(Boolean);
  return {
    cwd, level, ask: policy.on_exceed === 'ask',
    service_home, owned, knowledge, task_skills, denied, read_denied, service_readable, writable,
    access_path: task.access_path || '',
    extra_commands: policy.extra_commands || [],
    user_home,
  };
}

/** Extract all file/directory paths referenced by an ACP `toolCall`. */
function extract_call_paths(call) {
  const raw_paths = [];
  for (const loc of Array.isArray(call?.locations) ? call.locations : []) {
    const value = loc?.path || loc?.uri;
    if (typeof value === 'string' && value.trim()) raw_paths.push(value);
  }
  const input = call?.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput) ? call.rawInput : {};
  for (const field of PATH_FIELDS) {
    if (typeof input[field] === 'string' && input[field].trim()) raw_paths.push(input[field]);
  }
  return [...new Set(raw_paths)];
}

/** Extract the shell command string from an ACP `toolCall`. */
function extract_call_command(call) {
  const input = call?.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput) ? call.rawInput : {};
  const candidate = input.command ?? input.cmd ?? input.CommandLine ?? call?.rawInput;
  return typeof candidate === 'string' ? candidate : '';
}

/** Whether a file name is a private credential or member context file. */
function is_private_filename(target) {
  const name = basename(target).toLowerCase();
  return PRIVATE_FILE_SUFFIXES.some(suffix => name.endsWith(suffix));
}

/** Whether writing `target` violates a hard ceiling rule that must never be prompted. */
function is_write_protected(target, rules) {
  if (is_private_filename(target)) return true;
  if (rules.access_path && same_path(target, rules.access_path)) return true;
  const protected_skill = is_inside_any(target, rules.task_skills || []) && !is_inside_any(target, rules.knowledge || []);
  if (protected_skill) return true;
  if (is_inside_any(target, rules.denied || [])) return true;
  if (rules.service_home && is_inside_any(target, [rules.service_home]) && !is_inside_any(target, rules.owned || [])) return true;
  return false;
}

/** Whether reading `target` violates credential, service-home, or denied-path boundaries. */
function is_read_protected(target, rules) {
  if (is_private_filename(target)) return true;
  if (rules.access_path && same_path(target, rules.access_path)) return true;
  const blocked_list = Array.isArray(rules.read_denied) ? rules.read_denied : (rules.denied || []);
  if (is_inside_any(target, blocked_list)) return true;
  if (rules.service_home && is_inside_any(target, [rules.service_home])
    && !is_inside_any(target, rules.service_readable || rules.owned || [])) return true;
  return false;
}

/**
 * Three-way routing for Doubao ACP `session/request_permission`:
 * - `reject`: protected path / credential / unresolvable or empty target (never prompts)
 * - `allow`: within-tier write, safe read, or allowlisted `codiscuss` task command
 * - `ask`: out-of-tier write, shell command, or unknown side-effecting tool
 */
export function classify_doubao_permission(params, rules) {
  const call = params?.toolCall || {};
  const tool = String(call.name || call.title || call.kind || '');
  const kind = String(call.kind || '');
  const is_shell = kind === 'execute' || SHELL_TOOL_NAMES.test(tool);
  if (is_shell) {
    const cmd = extract_call_command(call);
    if (allowed_command(cmd, rules.extra_commands)) return { action: 'allow', is_shell: true, command: cmd };
    return { action: 'ask', is_shell: true, command: cmd };
  }
  const is_write = kind === 'edit' || kind === 'delete' || WRITE_TOOL_NAMES.test(tool);
  const raw_paths = extract_call_paths(call);
  let targets = [];
  try {
    targets = raw_paths.map(item => resolve_tool_path(item, rules.cwd, process.platform, rules.user_home));
  } catch {
    return { action: 'reject', is_shell: false };
  }
  if (is_write) {
    if (!targets.length) return { action: 'reject', is_shell: false };
    if (targets.some(target => is_write_protected(target, rules))) return { action: 'reject', is_shell: false };
    if (targets.every(target => is_inside_any(target, rules.writable || []))) return { action: 'allow', is_shell: false };
    return { action: 'ask', is_shell: false };
  }
  const is_read = kind === 'read' || kind === 'search' || READ_TOOL_NAMES.test(tool);
  if (is_read) {
    if (!targets.length) return { action: 'reject', is_shell: false };
    const blocked = targets.some(target => is_read_protected(target, rules));
    return { action: blocked ? 'reject' : 'allow', is_shell: false };
  }
  if (targets.some(target => is_write_protected(target, rules))) return { action: 'reject', is_shell: false };
  return { action: 'ask', is_shell: false };
}

/** Build a readable approval subject when Doubao only sets `toolCall.title` to the bare tool name (e.g. "Write"). */
function enrich_approval_params(params, decision) {
  const call = params?.toolCall;
  if (!call || decision.is_shell) return params;
  const paths = extract_call_paths(call);
  const input = call.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput) ? call.rawInput : null;
  const summary = paths.length ? paths.join(', ') : input ? JSON.stringify(input) : '';
  if (!summary) return params;
  const bounded = summary.length <= APPROVAL_SUBJECT_LIMIT ? summary : `${summary.slice(0, APPROVAL_SUBJECT_LIMIT - 1).toWellFormed()}…`;
  return { ...params, toolCall: { ...call, name: call.name || call.title || call.kind || 'tool', title: bounded } };
}

/** Pick an option matching `preferred_kind` from an ACP permission request and reply immediately. */
function reply_permission_option(client, rpc_id, raw_options, preferred_kind) {
  const options = Array.isArray(raw_options) ? raw_options : [];
  const chosen = options.find(item => item?.kind === preferred_kind)
    || (preferred_kind === 'reject_once' ? options.find(item => item?.kind === 'reject_always') : null);
  const outcome = chosen?.optionId
    ? { outcome: 'selected', optionId: chosen.optionId }
    : { outcome: 'cancelled' };
  client.write_frame({ jsonrpc: '2.0', id: rpc_id, result: { outcome } });
}

/** A timer that pauses while waiting for owner approval and resumes afterward. */
function pausable_timeout(callback, duration_ms) {
  let remaining = Math.max(0, duration_ms);
  let started = 0;
  let timer = null;
  function resume() {
    if (timer !== null) return;
    started = Date.now();
    timer = setTimeout(() => { timer = null; callback(); }, remaining);
    timer.unref?.();
  }
  function pause() {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (Date.now() - started));
  }
  resume();
  return { pause, resume };
}

/** Run one Doubao execution over ACP v1 (`doubao acp serve --permission-mode default`) with three-way approval routing. */
async function acp_deliver(config, binding, task, policy, spawn_process) {
  const cwd = launch_directory(config, task);
  const args = ['acp', 'serve', '-C', cwd, '--permission-mode', 'default'];
  if (config.model) args.push('--model', config.model);
  if (config.effort) args.push('--effort', config.effort);
  const base_env = { ...(task.env || process.env), ...(task.access_path ? { DISCUSS_ACCESS_FILE: task.access_path } : {}) };
  const { executable, args: spawn_args, env } = command(config.executable, args, base_env);
  const rules = build_permission_rules(config, task, policy);
  const can_ask = rules.ask && typeof task.on_approval === 'function';
  const log_path = task.directory && task.id ? resolve(task.directory, `doubao-${task.id}.log`) : '';
  const max_run_ms = task.max_run_ms ?? cli_max_run_ms();
  const approval_timeout_ms = task.approval_timeout_ms ?? APPROVAL_TIMEOUT_MS;
  let stopped = false;
  let timed_out = false;
  let pending_approvals = 0;
  let login_required = false;
  const handle = new EventEmitter();
  let run_timer = null;

  const client = new AcpClient({
    executable, args: spawn_args, cwd, env, spawn_process,
    log_path,
    approval_timeout_ms,
    on_output: task.on_output,
    on_binding(session_id) {
      if (task.access_path && session_id) {
        try { bind_access(task.access_path, session_id); } catch { /* Ignore if test has no access file. */ }
      }
      task.on_binding?.(session_id);
    },
    on_activity: task.on_activity,
    on_edits: task.on_edits,
    on_note: task.on_note,
    on_stderr(text) {
      if (/\blogin_required\b/i.test(text)) login_required = true;
    },
    on_approval(event) {
      if (event.kind === 'approval_requested') {
        pending_approvals += 1;
        if (pending_approvals === 1) run_timer?.pause();
      } else if (event.kind === 'approval_resolved') {
        pending_approvals = Math.max(0, pending_approvals - 1);
        if (pending_approvals === 0) run_timer?.resume();
      }
      task.on_approval?.(event);
    },
  });

  // Intercept `session/request_permission` before surfacing to the owner for three-way routing and 16000-char ceiling.
  const base_handle_permission = client.interactions.handle_permission.bind(client.interactions);
  client.interactions.handle_permission = (rpc_id, params) => {
    const decision = classify_doubao_permission(params, rules);
    if (decision.action === 'allow') {
      reply_permission_option(client, rpc_id, params?.options, 'allow_once');
      return;
    }
    if (decision.action === 'reject' || !can_ask) {
      reply_permission_option(client, rpc_id, params?.options, 'reject_once');
      return;
    }
    if (decision.is_shell && [...String(decision.command || '')].length > APPROVAL_SUBJECT_LIMIT) {
      reply_permission_option(client, rpc_id, params?.options, 'reject_once');
      return;
    }
    base_handle_permission(rpc_id, enrich_approval_params(params, decision));
  };

  handle.kill = () => {
    stopped = true;
    run_timer?.pause();
    try { client.cancel(); } catch { /* Session may not be open yet. */ }
    void client.close();
    return true;
  };

  run_timer = pausable_timeout(() => {
    timed_out = true;
    try { client.cancel(); } catch { /* Ignore when already closed. */ }
    void client.close();
  }, max_run_ms);

  task.on_process?.(handle);

  let opened;
  try {
    await client.initialize({ client_info: { name: 'codiscuss', version: '0.1.0' } });
    if (binding?.session_id) {
      try {
        opened = await client.open_session({ kind: 'resume', session_id: binding.session_id, cwd });
      } catch (resume_error) {
        if (stopped || client.closed || client.fault_error) throw resume_error;
        task.on_note?.(`豆包 ACP 会话 ${binding.session_id} 无法续接，已改用新会话（${resume_error?.message || 'resume failed'}）`);
        opened = await client.open_session({ kind: 'new', cwd });
      }
    } else {
      opened = await client.open_session({ kind: 'new', cwd });
    }
  } catch (error) {
    run_timer?.pause();
    await client.close().catch(() => {});
    const message = login_required || /\blogin_required\b/i.test(String(error?.message || ''))
      ? 'login_required' : String(error?.message || error || '豆包 CLI ACP 启动失败');
    throw not_sent(new Error(message));
  }

  (async () => {
    try {
      await client.prompt(task.prompt);
    } catch (error) {
      if (!stopped) {
        const message = timed_out ? cli_timeout_reason(max_run_ms)
          : login_required || /\blogin_required\b/i.test(String(error?.message || '')) ? 'login_required'
            : String(error?.message || error || '豆包 CLI ACP 执行失败');
        task.on_failure?.(message, /\blogin_required\b/i.test(message) ? { failure_class: 'auth' } : {});
      }
    } finally {
      run_timer?.pause();
      await client.close().catch(() => {});
      handle.emit('close', 0);
      task.on_exit?.();
    }
  })();

  return {
    status: 'accepted',
    session_id: opened.session_id,
    capabilities: ACP_CALL,
    approve: (request_id, decision) => client.approve(request_id, decision),
  };
}

function deliver(config, binding, task, spawn_process) {
  const policy = task.policy ?? delivery_policy(config, task);
  if (policy.grant === 'all' && policy.on_exceed !== 'ask') {
    return cli_delivery(doubao, config, binding, task, spawn_process);
  }
  const isolated = policy.workspace === 'draft' || policy.workspace === 'isolated';
  const level = permission_level(policy);
  if (isolated || !['read', 'write'].includes(level)) {
    throw not_sent(new Error(restricted_access().reason));
  }
  return acp_deliver(config, binding, task, policy, spawn_process);
}

export const doubao = {
  installation, login: { key: 'doubao', methods: [] },
  version_command,
  id: 'doubao', permissions, invocation, lifecycle, events, models: { list: models },
  session: { list: list_sessions, preview: preview_session, exists: session_exists },
  skills: (profile, options) => directory_skills(profile, {
    ...options,
    global: ['.doubao/skills', '.agents/skills'],
    project: ['.doubao/skills', '.agents/skills'],
  }),
  deliver,
  on_stderr(state, text) {
    if (/\blogin_required\b/i.test(text)) state.login_required = true;
  },
  exit_error: state => state.login_required && (!state.completed || state.child.exitCode !== 0) ? 'login_required' : '',
  failure_class: reason => /\blogin_required\b/i.test(reason) ? { failure_class: 'auth' } : {},
};
