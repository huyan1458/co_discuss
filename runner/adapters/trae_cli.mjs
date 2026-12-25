import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { t } from '../i18n.mjs';
import { soffice_env } from '../soffice.mjs';
import { AcpClient, acp_events } from './acp.mjs';
import { cli_delivery, turn_log_entries } from './cli.mjs';
import {
  bind_access, carve_protected, cli_max_run_ms, cli_timeout_reason, delivery_policy, EDIT_TOOLS, json_line,
  launch_directory, model_entry, not_sent, permission_level, project_directory, project_protected_entries,
  query_catalog, shell_written_paths, TASK_SUBCOMMANDS,
  directory_skills,
} from './common.mjs';
import { adapter_capabilities } from './profiles.mjs';

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const RECOVERY_KIND = 'trae_cli_exec';
const CLEAN_EXIT = 'codiscuss.trae_exec_exit';
const AUTH_ERROR = /headless Codebase Git authentication failed|(?:TRAE enterprise )?authentication required|not logged in/i;
const SANDBOX_ERROR = /windows sandbox failed: CreateRestrictedToken failed/i;
const TERMINAL_EVENTS = new Set(['turn.completed', 'turn.failed', 'turn.interrupted']);
const LOGIN_MESSAGE = 'TRAE CLI authentication failed. Run `traecli login` on the computer running CoDiscuss.';
const APPROVAL_TIMEOUT_MS = 120_000;
const APPROVAL_SUBJECT_LIMIT = 16_000;
const ACP_SHELL_TOOLS = /^(?:bash|sh|powershell|pwsh|cmd|run_command|shell|terminal|execute)$/i;
const ACP_ALLOW_KINDS = new Set(['allow_once', 'allow_always', 'allow_session']);
const ACP_REJECT_KINDS = new Set(['reject_once', 'reject_always']);
const SHELL_META_PATTERN = /[;&|`<>()\r\n]|\$\(/;

function unsupported_access() {
  return t('{software} 不支持此档位', { software: 'TRAE CLI' });
}

function is_acp_policy(policy) {
  if (!policy) return false;
  if (policy.on_exceed === 'ask' && ['read', 'write', 'all'].includes(policy.grant)) return true;
  return (policy.grant === 'read' || policy.grant === 'write') && policy.on_exceed === 'deny';
}

function create_pausable_timer(duration_ms, callback) {
  let remaining = Math.max(0, duration_ms);
  let timer = null;
  let started = 0;
  function resume() {
    if (timer != null) return;
    started = Date.now();
    timer = setTimeout(() => {
      timer = null;
      remaining = 0;
      callback();
    }, remaining);
    timer.unref?.();
  }
  function pause() {
    if (timer == null) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (Date.now() - started));
  }
  resume();
  return { pause, resume };
}

/** Resolve the Windows distribution's official launcher to its native executable. */
function native_executable(executable) {
  if (process.platform !== 'win32') return executable;
  if (typeof executable !== 'string' || !executable) throw new Error('TRAE CLI: traex.exe is required.');
  const shim = basename(executable).toLowerCase() === 'traecli.cmd';
  const native = shim ? join(dirname(executable), 'traex.exe') : executable;
  if (basename(native).toLowerCase() !== 'traex.exe' || !statSync(native, { throwIfNoEntry: false })?.isFile()
    || basename(realpathSync(native)).toLowerCase() !== 'traex.exe')
    throw new Error('TRAE CLI: traex.exe is required.');
  return native;
}

function acp_permissions(config, policy) {
  const sandbox = policy.grant === 'write' ? 'workspace-write' : 'read-only';
  const args = ['acp', 'serve', '-c', 'approval_policy="on-request"', '-c', `sandbox_mode="${sandbox}"`];
  if (config.model) args.push('-c', `model=${JSON.stringify(config.model)}`);
  return args;
}

/** Full tier stays on single-turn exec; read/write or ask-on-exceed runs over ACP v1. */
function permissions(config, task, policy = delivery_policy(config, task)) {
  if (policy.grant === 'all' && policy.on_exceed !== 'ask') {
    return ['--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"'];
  }
  if (is_acp_policy(policy)) return acp_permissions(config, policy);
  throw new Error(unsupported_access());
}

/** Pass the prompt over stdin and resume only the exact session bound by CoDiscuss. */
function invocation(config, binding, task) {
  const flags = task.translate_permissions?.() ?? permissions(config, task);
  const session_id = binding.session_id;
  if (binding.fork || (session_id && !valid_session_id(session_id))) throw new Error('TRAE CLI: invalid session binding.');
  const args = ['exec'];
  if (session_id) args.push('resume');
  args.push(...flags);
  if (config.model) args.push('--model', config.model);
  if (session_id) args.push(session_id);
  return { executable: native_executable(config.executable), args: [...args, '-'], input: task.prompt };
}

function valid_session_id(id) {
  return typeof id === 'string' && SESSION_ID.test(id);
}

/** Bind the native UUID and record where this invocation started in the execution log. */
function lifecycle(state, event, task, bind) {
  if (state.stopped || state.error) return;
  if (state.completed) {
    if (event.type === 'thread.started' || TERMINAL_EVENTS.has(event.type)) state.error = event.type;
    return;
  }
  if (event.type === 'thread.started') {
    if (!valid_session_id(event.thread_id) || state.initialized) throw new Error('TRAE CLI: invalid session ID.');
    bind(event.thread_id);
    task.on_recovery?.({ kind: RECOVERY_KIND, session_id: event.thread_id, log_path: state.log_path, offset: state.log_offset });
  } else if (state.initialized && event.type === 'item.completed' && event.item?.type === 'agent_message') {
    state.reply = typeof event.item.text === 'string' ? event.item.text : '';
  } else if (event.type === 'turn.completed' && state.initialized) {
    state.completed = true;
    if (state.reply?.trim()) task.on_note?.(state.reply);
  } else if (event.type === 'turn.failed' || event.type === 'turn.interrupted') {
    state.error = failure_reason(event);
    state.interrupted = event.type === 'turn.interrupted';
  } else if (event.type === 'error' && (AUTH_ERROR.test(event.message || '') || SANDBOX_ERROR.test(event.message || ''))) {
    state.error = failure_reason(event);
  }
}

function failure_reason(event) {
  const message = event.error?.message || event.message || event.type;
  return AUTH_ERROR.test(message) ? LOGIN_MESSAGE : message;
}

function failure_class(reason, state = {}) {
  if (reason === LOGIN_MESSAGE || AUTH_ERROR.test(reason)) return { failure_class: 'auth' };
  if (state.interrupted || SANDBOX_ERROR.test(reason)) return { retryable: false };
  return null;
}

/** Accept a single invocation with one matching thread and a final, unambiguous terminal event. */
function terminal_turn(record) {
  if (!valid_session_id(record?.session_id)) return null;
  const entries = turn_log_entries(record, RECOVERY_KIND);
  const threads = entries.filter(event => event.type === 'thread.started');
  const terminal = entries.filter(event => TERMINAL_EVENTS.has(event.type));
  if (threads.length !== 1 || threads[0].thread_id !== record.session_id || terminal.length !== 1) return null;
  const result = terminal[0];
  const end = entries.indexOf(result);
  const start = entries.indexOf(threads[0]);
  const clean_exit = result.type === 'turn.completed';
  if (end <= start || end !== entries.length - (clean_exit ? 2 : 1)
    || (clean_exit && entries.at(-1).type !== CLEAN_EXIT)) return null;
  return { terminal: result, events: entries.slice(start + 1, end) };
}

/** Read an already recorded result after restart without launching or resuming the CLI. */
function recover_turn(record) {
  const turn = terminal_turn(record);
  if (!turn) return { status: 'unknown', exact: false };
  const { terminal, events } = turn;
  if (terminal.type === 'turn.interrupted') return { status: 'interrupted', exact: true };
  if (terminal.type === 'turn.failed') {
    const reason = failure_reason(terminal);
    return { status: 'failed', exact: true, reason, ...failure_class(reason) };
  }
  const reply = events.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item.text;
  return { status: 'completed', exact: true, text: typeof reply === 'string' ? reply.trim() : '' };
}

/** Publish a turn's usage only when all four counters were actually reported. */
function session_usage(session_id, { log_path } = {}) {
  const observed = terminal_turn({ kind: RECOVERY_KIND, session_id, log_path, offset: 0 });
  if (observed?.terminal.type !== 'turn.completed') return null;
  const { input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens } = observed.terminal.usage || {};
  if (![input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens]
    .every(value => Number.isSafeInteger(value) && value >= 0) || cached_input_tokens > input_tokens) return null;
  return { turn: { input: input_tokens - cached_input_tokens, cache_read: cached_input_tokens,
    cache_write: cache_creation_input_tokens, output: output_tokens } };
}

/** Read the native catalog without starting a model turn. An empty catalog leaves the default model available. */
function models(profile, options = {}) {
  const lines = [];
  return query_catalog({ ...profile, executable: native_executable(profile.executable) }, ['models', '--json'], () => ({
    start() {},
    line(line) { lines.push(line); },
    complete() {
      const catalog = json_line(lines.join('\n'));
      if (!Array.isArray(catalog)) return [];
      return catalog.map(model => typeof model === 'string' ? model_entry(model) : model_entry(model?.id, model?.name)).filter(Boolean);
    },
  }), { ...options, spawn: options.spawn_process || options.spawn });
}

function phase(event) {
  if (event.type === 'turn.started') return 'thinking';
  if (event.type !== 'item.started' && event.type !== 'item.updated') return '';
  if (event.item?.type === 'command_execution') return 'command';
  if (event.item?.type === 'file_change') return 'editing';
  return event.item?.type === 'agent_message' ? 'writing' : '';
}

function normalize_path(path) {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function real_or_resolved(path) {
  const target = resolve(path);
  let cursor = target;
  const suffix = [];
  while (true) {
    try {
      const real = realpathSync(cursor);
      return suffix.length ? join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return target;
      suffix.push(basename(cursor));
      cursor = parent;
    }
  }
}

function within_directory(root, target) {
  if (!root || !target) return false;
  const rel = relative(normalize_path(root), normalize_path(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function strip_file_uri(value) {
  if (typeof value !== 'string') return '';
  if (!value.startsWith('file://')) return value;
  try {
    const url = new URL(value);
    const decoded = decodeURIComponent(url.pathname);
    return process.platform === 'win32' && /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return value;
  }
}

function build_path_policy(config, task, policy) {
  const cwd = launch_directory(config, task);
  const project = project_directory(config);
  const extras = task.extra_directories || [];
  const writable_extras = extras.filter(item => item.access === 'write').map(item => item.path);
  const readonly_extras = extras.filter(item => item.access === 'read').map(item => item.path);
  const project_skills = project_protected_entries([project, ...writable_extras].filter(Boolean), permission_level(policy));
  const raw_secret = [
    task.directory,
    task.member_directory,
    task.service_directory,
    task.api_context?.home,
  ].filter(Boolean);
  const read_protected = [
    ...carve_protected([...new Set(raw_secret)], task.knowledge_directory),
    ...(task.access_path ? [{ path: task.access_path, directory: false }] : []),
  ];
  const raw_protected = [
    ...raw_secret,
    ...(task.skill_directories || []),
    ...project_skills,
    ...(task.attachment_directories || []),
    ...readonly_extras,
    ...(policy.grant === 'read' && project ? [project] : []),
  ].filter(Boolean);
  const carved = carve_protected([...new Set(raw_protected)], task.knowledge_directory);
  const protected_entries = [
    ...carved,
    ...(task.access_path ? [{ path: task.access_path, directory: false }] : []),
    ...(task.protected_workspace_paths || []).filter(Boolean).map(path => ({ path, directory: true })),
  ];
  const writable_roots = [
    task.draft_directory,
    task.knowledge_directory,
    ...writable_extras,
    ...(policy.grant === 'write' && project ? [project] : []),
  ].filter(Boolean);
  return { cwd, read_protected, protected_entries, writable_roots };
}

function is_access_credential_file(target) {
  return /(?:^|[\\/])[^\\/]*\.access\.json$/i.test(String(target || '').trim());
}

function matches_protected(target, cwd, protected_entries) {
  if (is_access_credential_file(target)) return true;
  const candidates = [resolve(cwd, target), real_or_resolved(resolve(cwd, target))];
  return protected_entries.some(({ path: root, directory }) => {
    const root_candidates = [resolve(root), real_or_resolved(resolve(root))];
    return candidates.some(candidate => root_candidates.some(root_path => (
      directory ? within_directory(root_path, candidate) : normalize_path(root_path) === normalize_path(candidate)
    )));
  });
}

function matches_writable(target, cwd, writable_roots) {
  const resolved = resolve(cwd, target);
  const real = real_or_resolved(resolved);
  return writable_roots.some(root => within_directory(root, resolved) && within_directory(root, real));
}

function tool_input_object(call) {
  const raw = call?.rawInput ?? call?.args ?? call?.input;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function tool_command_text(call) {
  const input = tool_input_object(call);
  const candidate = input.command ?? input.CommandLine ?? input.cmd ?? call?.rawInput;
  return typeof candidate === 'string' ? candidate : '';
}

function extract_permission_targets(call, is_command) {
  const targets = new Set();
  const add = raw => {
    const cleaned = strip_file_uri(raw).trim();
    if (cleaned) targets.add(cleaned);
  };
  for (const loc of Array.isArray(call?.locations) ? call.locations : []) {
    add(loc?.path || loc?.uri || '');
  }
  if (is_command) {
    const command = tool_command_text(call);
    const normalized = command.replace(/"([A-Za-z]:\\[^"]*)"/g, (_, path) => `"${path.replaceAll('\\', '/')}"`);
    for (const path of shell_written_paths(command)) add(path);
    if (normalized !== command) {
      for (const path of shell_written_paths(normalized)) add(path);
    }
    return [...targets];
  }
  for (const item of Array.isArray(call?.content) ? call.content : []) {
    if (item?.type === 'diff') add(item.path || '');
  }
  const input = tool_input_object(call);
  for (const key of ['file_path', 'filePath', 'path', 'Path', 'notebook_path', 'TargetFile', 'target_path', 'destination', 'dest']) {
    if (typeof input[key] === 'string') add(input[key]);
  }
  return [...targets];
}

function is_allowed_room_command(command, policy) {
  const trimmed = String(command || '').trim();
  if (!trimmed || SHELL_META_PATTERN.test(trimmed)) return false;
  const match = trimmed.match(/^(?:"?codiscuss(?:\.cmd)?"?)\s+([a-z0-9-]+(?:\s+[a-z0-9-]+)?)(?:\s|$)/i);
  if (!match) return false;
  const allowed = [...TASK_SUBCOMMANDS, ...(policy.extra_commands || [])];
  const rest = trimmed.replace(/^(?:"?codiscuss(?:\.cmd)?"?)\s+/i, '');
  return allowed.some(sub => rest === sub || rest.startsWith(`${sub} `));
}

function classify_permission(call, policy, path_policy) {
  const tool = String(call?.name || call?.title || call?.kind || 'tool');
  const kind = String(call?.kind || '');
  const is_command = kind === 'execute' || ACP_SHELL_TOOLS.test(tool);
  const is_edit = kind === 'edit' || kind === 'delete' || EDIT_TOOLS.test(tool);
  const is_read = !is_command && !is_edit && (kind === 'read' || kind === 'search');
  const targets = extract_permission_targets(call, is_command);
  if (is_read) {
    if (!targets.length) return { action: 'deny', tool, is_command: false, reason: 'empty_target' };
    if (targets.some(target => matches_protected(target, path_policy.cwd, path_policy.read_protected))) {
      return { action: 'deny', tool, is_command: false, reason: 'protected' };
    }
    return { action: 'allow', tool, is_command: false };
  }
  if (targets.some(target => matches_protected(target, path_policy.cwd, path_policy.protected_entries))) {
    return { action: 'deny', tool, is_command, reason: 'protected' };
  }
  if (is_command) {
    const command = tool_command_text(call);
    if (is_allowed_room_command(command, policy)) return { action: 'allow', tool, is_command };
    return { action: 'ask', tool, is_command };
  }
  if (targets.length > 0 && targets.every(target => matches_writable(target, path_policy.cwd, path_policy.writable_roots))) {
    return { action: 'allow', tool, is_command: false };
  }
  return { action: 'ask', tool, is_command: false };
}

function approval_preview(call, is_command) {
  const command = tool_command_text(call);
  const input = tool_input_object(call);
  const subject = is_command && command
    ? command
    : Object.keys(input).length
      ? JSON.stringify(input)
      : (typeof call?.title === 'string' && call.title.trim()) || String(call?.name || call?.kind || 'tool');
  if (subject.length <= APPROVAL_SUBJECT_LIMIT) return subject;
  if (!is_command) return `${subject.slice(0, APPROVAL_SUBJECT_LIMIT - 1).toWellFormed()}…`;
  return [...subject].length > APPROVAL_SUBJECT_LIMIT ? null : subject;
}

function parse_acp_options(raw_options) {
  if (!Array.isArray(raw_options) || !raw_options.length) return null;
  const seen = new Set();
  const options = [];
  for (const item of raw_options) {
    const option_id = typeof item?.optionId === 'string' ? item.optionId.trim() : '';
    const kind = typeof item?.kind === 'string' ? item.kind : '';
    if (!option_id || seen.has(option_id) || (!ACP_ALLOW_KINDS.has(kind) && !ACP_REJECT_KINDS.has(kind))) return null;
    seen.add(option_id);
    options.push({ option_id, kind });
  }
  return options;
}

function pick_option(options, preferred_kind, fallback_set) {
  return options.find(item => item.kind === preferred_kind)
    || options.find(item => fallback_set.has(item.kind))
    || null;
}

function create_approval_gate({ client, policy, path_policy, task, approval_enabled, timeout_ms, on_wait }) {
  const pending = new Map();
  let closed = false;
  const reply = (rpc_id, result) => client.write_frame({ jsonrpc: '2.0', id: rpc_id, result });
  const send_reject = (rpc_id, options) => {
    const reject = pick_option(options, 'reject_once', ACP_REJECT_KINDS);
    return reply(rpc_id, reject
      ? { outcome: { outcome: 'selected', optionId: reject.option_id } }
      : { outcome: { outcome: 'cancelled' } });
  };
  const send_allow = (rpc_id, options) => {
    const allow = pick_option(options, 'allow_once', ACP_ALLOW_KINDS);
    if (!allow) return false;
    return reply(rpc_id, { outcome: { outcome: 'selected', optionId: allow.option_id } });
  };

  function resolve_request(request_id, status) {
    const entry = pending.get(request_id);
    if (!entry) return false;
    pending.delete(request_id);
    clearTimeout(entry.timer);
    if (!pending.size) on_wait?.(false);
    let sent = false;
    if (status === 'allowed') sent = send_allow(entry.rpc_id, entry.options);
    else if (status === 'denied' || status === 'expired') sent = send_reject(entry.rpc_id, entry.options);
    else sent = reply(entry.rpc_id, { outcome: { outcome: 'cancelled' } });
    task.on_approval?.({ kind: 'approval_resolved', request_id, status: sent ? status : 'closed' });
    return sent;
  }

  function handle_permission(rpc_id, params) {
    const options = parse_acp_options(params?.options);
    if (!options || closed) {
      reply(rpc_id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const call = params?.toolCall || {};
    const decision = classify_permission(call, policy, path_policy);
    if (decision.action === 'deny') {
      send_reject(rpc_id, options);
      return;
    }
    if (decision.action === 'allow') {
      if (!send_allow(rpc_id, options)) send_reject(rpc_id, options);
      return;
    }
    if (!approval_enabled) {
      send_reject(rpc_id, options);
      return;
    }
    const preview = approval_preview(call, decision.is_command);
    if (preview === null) {
      send_reject(rpc_id, options);
      return;
    }
    const request_id = randomUUID();
    const expires_at = Date.now() + timeout_ms;
    const timer = setTimeout(() => resolve_request(request_id, 'expired'), timeout_ms);
    timer.unref?.();
    pending.set(request_id, { rpc_id, options, expires_at, timer });
    if (pending.size === 1) on_wait?.(true);
    task.on_approval({ kind: 'approval_requested', request_id, tool: decision.tool, command: preview, expires_at });
  }

  function approve(request_id, decision) {
    const normalized = decision === true ? 'allow' : decision === false ? 'deny' : decision;
    const entry = pending.get(request_id);
    if (!entry || !['allow', 'deny'].includes(normalized)) return false;
    if (entry.expires_at <= Date.now()) {
      resolve_request(request_id, 'expired');
      return false;
    }
    return resolve_request(request_id, normalized === 'allow' ? 'allowed' : 'denied');
  }

  function close_all() {
    closed = true;
    for (const request_id of [...pending.keys()]) resolve_request(request_id, 'closed');
  }

  return { handle_permission, approve, close_all };
}

async function deliver_acp(config, binding, task, spawn_process, policy) {
  if (binding.fork || (binding.session_id && !valid_session_id(binding.session_id))) {
    throw not_sent(new Error('TRAE CLI: invalid session binding.'));
  }
  const executable = native_executable(config.executable);
  const args = acp_permissions(config, policy);
  if (binding.session_id) {
    try { bind_access(task.access_path, binding.session_id); }
    catch (error) { throw not_sent(error); }
  }
  if (task.before_model_start) {
    try { await task.before_model_start(); }
    catch (error) { throw not_sent(error); }
  }
  const cwd = launch_directory(config, task);
  const log_path = resolve(task.directory, `trae_cli-${task.id}.log`);
  const isolated = policy.workspace === 'draft' || policy.workspace === 'isolated';
  const approval_enabled = !isolated && policy.on_exceed === 'ask' && typeof task.on_approval === 'function';
  const approval_timeout_ms = Number.isFinite(task.approval_timeout_ms) && task.approval_timeout_ms > 0
    ? task.approval_timeout_ms : APPROVAL_TIMEOUT_MS;
  const max_run_ms = Number.isFinite(task.max_run_ms) && task.max_run_ms > 0 ? task.max_run_ms : cli_max_run_ms();
  const path_policy = build_path_policy(config, task, policy);

  let stopped = false;
  let timed_out = false;
  let limit_timer = null;
  let gate = null;

  const client = new AcpClient({
    executable,
    args,
    cwd,
    env: { ...soffice_env(process.env), DISCUSS_ACCESS_FILE: task.access_path },
    spawn_process,
    log_path,
    on_output: task.on_output,
    on_detail: task.on_detail,
    on_activity: task.on_activity,
    on_edits: task.on_edits,
    on_binding(session_id) {
      bind_access(task.access_path, session_id);
      task.on_binding(session_id);
    },
    on_process(child) {
      const stop = child.kill.bind(child);
      child.kill = (...kill_args) => {
        stopped = true;
        limit_timer?.pause();
        gate?.close_all();
        try { if (client.session_id && client.is_transport_writable()) client.cancel(); } catch { /* Transport closing. */ }
        void client.close();
        return stop(...kill_args);
      };
      task.on_process(child);
    },
  });

  gate = create_approval_gate({
    client,
    policy,
    path_policy,
    task,
    approval_enabled,
    timeout_ms: approval_timeout_ms,
    on_wait(waiting) {
      if (waiting) limit_timer?.pause();
      else limit_timer?.resume();
    },
  });
  client.interactions.handle_permission = (rpc_id, params) => gate.handle_permission(rpc_id, params);
  const orig_close_all = client.interactions.close_all.bind(client.interactions);
  client.interactions.close_all = status => {
    gate.close_all();
    orig_close_all(status);
  };

  let opened;
  try {
    opened = await client.open_session({
      kind: binding.session_id ? 'resume' : 'new',
      session_id: binding.session_id,
      cwd,
    });
  } catch (error) {
    gate.close_all();
    await client.close();
    const message = AUTH_ERROR.test(error.message || '') ? LOGIN_MESSAGE : error.message;
    const wrapped = not_sent(new Error(message));
    const fc = failure_class(message);
    if (fc) Object.assign(wrapped, fc);
    throw wrapped;
  }

  if (client.agent_info?._meta?.steering?.supported) client.supports_steer = true;
  task.on_diagnostic?.({ timeout_limits: { total_ms: max_run_ms } });
  limit_timer = create_pausable_timer(max_run_ms, () => {
    if (stopped || timed_out) return;
    timed_out = true;
    task.on_diagnostic?.({ timeout_kind: 'total' });
    gate.close_all();
    try { if (client.session_id && client.is_transport_writable()) client.cancel(); } catch { /* Transport closing. */ }
    void client.close();
    task.on_failure(cli_timeout_reason(max_run_ms));
  });

  const turn_promise = client.prompt(task.prompt, { images: task.images });
  void turn_promise.then(
    async result => {
      limit_timer?.pause();
      gate.close_all();
      await client.close();
      if (stopped || timed_out) return;
      if (result.text?.trim()) task.on_note?.(result.text.trim());
      task.on_exit?.();
    },
    async error => {
      limit_timer?.pause();
      gate.close_all();
      await client.close();
      if (stopped || timed_out) return;
      const reason = AUTH_ERROR.test(error?.message || '') ? LOGIN_MESSAGE : (error?.message || 'TRAE CLI ACP turn failed');
      const fc = failure_class(reason) || {};
      task.on_failure(reason, { ...(fc.failure_class ? { retryable: false } : {}), ...fc });
    },
  );

  return {
    session_id: opened.session_id,
    status: 'accepted',
    capabilities: adapter_capabilities('trae_cli').delivery,
    ...(client.supports_steer ? { steer: text => client.steer(text).ok } : {}),
    ...(approval_enabled ? { approve: gate.approve } : {}),
  };
}

/** Only hand a captured remark to the runner after the shared process monitor confirms a clean exit. */
function deliver(config, binding, task, spawn_process) {
  const policy = delivery_policy(config, task);
  if (is_acp_policy(policy)) {
    return deliver_acp(config, binding, task, spawn_process, policy);
  }
  let stopped = false;
  let reply = '';
  let recovery;
  return cli_delivery(trae_cli, config, binding, {
    ...task,
    on_process(child) {
      const stop = child.kill.bind(child);
      child.kill = (...args) => {
        stopped = true;
        return stop(...args);
      };
      task.on_process(child);
    },
    on_recovery: task.on_recovery && (record => {
      recovery = record;
      task.on_recovery(record);
    }),
    on_note(text) { reply = text; },
    on_exit(denial) {
      if (stopped) return;
      if (recovery) task.on_output(recovery.log_path, JSON.stringify({ type: CLEAN_EXIT }) + '\n');
      if (reply) task.on_note?.(reply);
      task.on_exit?.(denial);
    },
  }, spawn_process);
}

/** Deliver one headless TRAE CLI turn using its own child process. */
export const trae_cli = {
  id: 'trae_cli', permissions, invocation, lifecycle, deliver, recover_turn, recovery_log: true, failure_class,
  models: { list: models },
  session: { usage: session_usage },
  skills: (profile, options) => directory_skills(profile, {
    ...options,
    global: ['.trae/skills', '.agents/skills'],
    project: ['.trae/skills', '.agents/skills'],
  }),
  validate: profile => native_executable(profile.executable),
  valid_executable: path => {
    try { return Boolean(native_executable(path)); } catch { return false; }
  },
  events: { phase, tool: event => event.item?.command || '', note: () => '', detail: acp_events.detail },
  on_stderr(state, text) {
    if (!state.initialized && AUTH_ERROR.test(text)) state.abandon = LOGIN_MESSAGE;
    else if (!state.error && SANDBOX_ERROR.test(text)) state.error = text.trim();
  },
};
