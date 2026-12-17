/**
 * CodeBuddy Code adapter (the CLI of Tencent's WorkBuddy engine, npm `@tencent-ai/codebuddy-code`): one headless
 * `codebuddy -p` process per turn, stream-json in and out, resuming the bound session. Its stream-json events have Claude
 * Code's shapes (init / assistant / user / result, measured on 2.188.1, 2026-12-03), so progress, notes and edits are
 * read with Claude's event map, and the read and write tiers reuse Claude's command lockdown hook. Sessions are cut and
 * forked by its own --fork-session and --resume-session-at. An interjection interrupts the running turn (its
 * `interrupt` control request) and is answered next in the same process, as Codex's steer cuts its current response.
 * Not covered: an open WorkBuddy desktop window, the account's quota (the CLI only reports the credits each turn used).
 */
import { installed_program } from './common.mjs';
import { open_lender_roots } from './lending.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { t } from '../i18n.mjs';
import { claude } from './claude.mjs';
import { allowed_command } from './claude_lockdown_hook.mjs';
import { refusal } from './codebuddy_edit_hook.mjs';
import { cli_delivery, turn_log_entries } from './cli.mjs';
import { carve_protected, DENIAL_FIELD, edge_entries, json_line, log_entries, marked, MAX_DENIALS, MODEL_PATTERN, model_entry,
  newest_record, page_sessions, preview_messages, project_directory, project_skill_directories, prompt_title, query_catalog, remove_session_files,
  same_path, TASK_SUBCOMMANDS, delivery_policy, permission_level, tree_killable } from './common.mjs';

const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z_:-]{0,127}$/;
const EDIT_TOOL_NAMES = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];
// A tool call refused by its permission rules comes back as a failed tool result with this text; the result event's
// permission_denials stays empty (2.188.1). A refusal by the lockdown hook reads "PreToolUse:<tool> hook blocked".
// A can_use_tool denial uses the same "Permission to use <tool> has been denied" prefix so this pattern collects it.
const DENIED = /^Error: (?:Permission to (?:use (\w+)|edit (.+?)) has been denied|PreToolUse:(\w+) hook blocked)/;
const SIGNED_OUT = /Authentication required|401 Unauthorized|\/login/i;
// The CLI files its quota errors (codes 14001–14024) under quota_balance_exhausted / quota_request_limit (2.188.1 bundle).
const RATE_LIMITED = /\b429\b|rate limit|quota|insufficient|额度|限额|余额|积分/i;
const MODEL_LIST = /Currently supported:\s*\(([^)]*)\)/;
const MAX_INLINE_IMAGE_BYTES = 3_750_000;
const COMPACT_TIMEOUT_MS = 120_000;
// A can_use_tool left unanswered holds the process. The decision is immediate; this only covers a reply that could not be written.
const PERMISSION_TIMEOUT_MS = 15_000;
const LOCKDOWN_HOOK = fileURLToPath(new URL('./claude_lockdown_hook.mjs', import.meta.url)).replaceAll('\\', '/');
const EDIT_HOOK = fileURLToPath(new URL('./codebuddy_edit_hook.mjs', import.meta.url)).replaceAll('\\', '/');
const hook = script => [{ type: 'command', command: `"${process.execPath.replaceAll('\\', '/')}" "${script}"` }];
// CodeBuddy runs the same PreToolUse hook protocol as Claude Code (tool_name / tool_input on stdin, exit 2 refuses). The
// edit hook resolves junctions and links, which CodeBuddy's own path rules do not (2.188.1, Windows, 2026-12-03).
const HOOK_SETTINGS = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: hook(LOCKDOWN_HOOK) },
  { matcher: EDIT_TOOL_NAMES.join('|'), hooks: hook(EDIT_HOOK) }] } });

/** Where CodeBuddy keeps its settings and sessions: `CODEBUDDY_CONFIG_DIR` or `~/.codebuddy`. */
function config_root(env = process.env, home = homedir()) {
  return env.CODEBUDDY_CONFIG_DIR?.trim() || join(home, '.codebuddy');
}

/** A path as CodeBuddy's permission rules match it: `D:/dir/**`, forward slashes (Windows, 2.188.1). */
export function codebuddy_rule_path(directory) {
  return resolve(directory).replaceAll('\\', '/');
}

/** The directories the read and write tiers may edit: drafts, knowledge, writable extras, and the project at write. */
function codebuddy_writable(config, task, level) {
  const writable_extras = (task.extra_directories || []).filter(item => item.access === 'write').map(item => item.path);
  return [task.draft_directory, task.knowledge_directory, ...writable_extras, level === 'write' && project_directory(config)].filter(Boolean);
}

/**
 * Permission arguments for one turn from the project tier. Read and write run in the default mode. The allow rules use
 * the help's `command:*` form: `Bash(codiscuss message *)` auto-allows ordinary arguments but asks (`can_use_tool`)
 * when an argument path contains a dot-directory such as `.codiscuss` (2.188.1, 2026-12-09). The lockdown hook still
 * lets only one plain room subcommand through, and edits stay inside the writable directories (protected ones denied).
 * Auto uses CodeBuddy's own reviewer, full its bypassPermissions mode (HIGH/CRITICAL commands may still be refused).
 */
function permissions(config, task, policy = delivery_policy(config, task)) {
  const project_access = permission_level(policy);
  const writable = codebuddy_writable(config, task, project_access);
  const extra = policy.extra_commands || [];
  const args = permission_flags(config, task, project_access, policy, writable);
  return { args, writable, extra, protected_paths: task.protected_workspace_paths || [] };
}

function permission_flags(config, task, project_access, policy, writable) {
  const extras = task.extra_directories || [];
  const project = project_directory(config);
  const writable_extras = extras.filter(item => item.access === 'write').map(item => item.path);
  const lender_roots = policy.read_roots?.length
    ? open_lender_roots(policy.read_roots, { service_home: task.lending?.service_home || '' }).roots : [];
  const protected_dirs = [...(task.skill_directories || []), ...(task.attachment_directories || [])];
  const added = [...new Set([task.member_directory, task.draft_directory, task.knowledge_directory, ...lender_roots, ...protected_dirs,
    ...extras.map(item => item.path)].filter(Boolean))];
  const add_dir = added.length ? ['--add-dir', ...added] : [];
  if (project_access === 'full') return [...add_dir, '--permission-mode', 'bypassPermissions'];
  if (project_access === 'auto') return [...add_dir, '--permission-mode', 'auto'];
  const commands = [...TASK_SUBCOMMANDS, ...(policy.extra_commands || [])].flatMap(command => ['codiscuss', 'codiscuss.cmd']
    .flatMap(program => [`Bash(${program} ${command}:*)`, `PowerShell(${program} ${command}:*)`]));
  const edits = writable.flatMap(directory => EDIT_TOOL_NAMES.map(tool => `${tool}(${codebuddy_rule_path(directory)}/**)`));
  const read_only = [...extras.filter(item => item.access === 'read').map(item => item.path), ...lender_roots];
  const project_skills = project_skill_directories([project, ...writable_extras], project_access);
  const denied = carve_protected([...new Set([task.member_directory, ...protected_dirs, ...project_skills, ...read_only].filter(Boolean))], task.knowledge_directory)
    .flatMap(({ path, directory }) => EDIT_TOOL_NAMES.map(tool => `${tool}(${codebuddy_rule_path(path)}${directory ? '/**' : ''})`));
  const web_on = policy.ceiling.web === 'on';
  const web_allowed = web_on ? ['WebSearch', 'WebFetch'] : [];
  const web_denied = web_on ? [] : ['WebSearch', 'WebFetch'];
  const all_denied = [...denied, ...web_denied];
  return [...add_dir, '--permission-mode', 'default', '--settings', HOOK_SETTINGS,
    '--allowedTools', ...web_allowed, ...commands, ...edits, ...(all_denied.length ? ['--disallowedTools', ...all_denied] : [])];
}

/** Whether one can_use_tool request is inside this tier: one room subcommand, or an edit inside a writable directory. */
export function codebuddy_tool_allowed(request, context = {}) {
  const input = request?.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  if (request.tool_name === 'Bash' || request.tool_name === 'PowerShell') return allowed_command(input.command, context.extra || []);
  if (!EDIT_TOOL_NAMES.includes(request.tool_name)) return false;
  return refusal({ tool_name: request.tool_name, tool_input: input }, context.writable || [], context.protected_paths || []) === '';
}

/** The denial text CodeBuddy shows the model. The prefix is what the turn records as a refused action. */
function permission_reason(tool, timed_out) {
  const why = timed_out ? '审批超时，已拒绝 / Approval timed out and was refused.' : '本次运行不允许这个操作 / This run refused this action.';
  return `Error: Permission to use ${tool || 'tool'} has been denied. ${why}`;
}

/** One control_response. CodeBuddy reads `allowed` and `tool_use_id`; Claude's `behavior` field is rejected (2.188.1). */
function permission_message(id, request, allowed, timed_out) {
  const response = allowed
    ? { allowed: true, tool_use_id: request.tool_use_id, updatedInput: request.input }
    : { allowed: false, tool_use_id: request.tool_use_id, reason: permission_reason(request.tool_name, timed_out), interrupt: false };
  return { type: 'control_response', response: { subtype: 'success', request_id: id, response } };
}

/**
 * Answer CodeBuddy's can_use_tool requests on the turn's stdin. An allowed request keeps the original input; anything
 * else is denied so the model can continue. A reply that cannot be written is denied again when the timer ends.
 */
export function codebuddy_permission_gate(child, context, timeout_ms = PERMISSION_TIMEOUT_MS) {
  const pending = new Map(), seen = new Set();
  const open = () => child.exitCode === null && !child.stdin.destroyed && !child.stdin.writableEnded;
  const send = message => { if (!open()) return false; child.stdin.write(`${JSON.stringify(message)}\n`); return true; };
  function settle(id, allowed, timed_out) {
    const entry = pending.get(id);
    if (!entry) return false;
    let sent = false;
    try { sent = send(permission_message(id, entry.request, allowed, timed_out)); } catch { sent = false; }
    if (!sent) return false;
    pending.delete(id);
    clearTimeout(entry.timer);
    return true;
  }
  return {
    record(event) {
      if (event?.type !== 'control_request' || event.request?.subtype !== 'can_use_tool') return false;
      const id = event.request_id;
      if (typeof id !== 'string' || !id || seen.has(id)) return true;
      seen.add(id);
      const request = event.request;
      const timer = setTimeout(() => settle(id, false, true), timeout_ms);
      if (typeof timer.unref === 'function') timer.unref();
      pending.set(id, { request, timer });
      let allowed = false;
      try { allowed = codebuddy_tool_allowed(request, context); } catch { allowed = false; }
      settle(id, allowed, false);
      return true;
    },
    close() {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        try { send(permission_message(id, entry.request, false, true)); } catch { /* The process is already gone. */ }
      }
      pending.clear();
    },
  };
}

/** One user message as a stream-json input line, the task's images (up to the inline size) as base64 blocks after the text. */
export function codebuddy_input(text, images = []) {
  const blocks = images.filter(image => image.size <= MAX_INLINE_IMAGE_BYTES).map(image => ({ type: 'image',
    source: { type: 'base64', media_type: image.content_type, data: readFileSync(image.path).toString('base64') } }));
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }, ...blocks] } })}\n`;
}

/**
 * The command line of one turn: stream-json in, kept open for interjections and closed at the final result. Flags only
 * on the command line: --allowedTools would take a positional prompt for one more tool.
 */
function invocation(config, binding, task) {
  const session = task.codebuddy_session;
  const from = binding.fork?.from;
  if (from && !SESSION_ID.test(from)) throw new Error(t('CodeBuddy 会话 ID 格式不正确'));
  const resume = from ? ['--resume', from, '--fork-session', ...(binding.fork.at ? ['--resume-session-at', binding.fork.at] : []), '--session-id', session]
    : binding.session_id ? ['--resume', session] : ['--session-id', session];
  // The appended system prompt is not kept by the session: each launch passes the current text (2.188.1).
  const system = task.system_text ? ['--append-system-prompt', task.system_text] : [];
  const permission = task.translate_permissions?.() ?? permissions(config, task);
  const { writable, extra, protected_paths } = permission;
  task.codebuddy_permissions = { extra, writable, protected_paths };
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...resume,
    ...(config.model ? ['--model', config.model] : []), ...(config.effort ? ['--effort', config.effort] : []),
    ...system, ...permission.args];
  // The interrupted turn ends with an empty result of its own before the interjection's turn; that one is not the end.
  const steer = (text, id) => {
    const request_id = `steer-${randomUUID()}`;
    task.codebuddy_steers.count += 1;
    task.codebuddy_steers.pending.set(request_id, id);
    return `${JSON.stringify({ type: 'control_request', request_id, request: { subtype: 'interrupt' } })}\n${codebuddy_input(text)}`;
  };
  // A member pinned to an installed version must not update itself between turns.
  return { args, input: codebuddy_input(task.prompt, task.images), steer,
    env: { ...process.env, DISABLE_AUTOUPDATER: '1', CODISCUSS_EXTRA_COMMANDS: JSON.stringify(extra),
      CODISCUSS_WRITABLE: JSON.stringify(writable),
      CODISCUSS_PROTECTED_WORKSPACE_PATHS: JSON.stringify(protected_paths) } };
}

/** Choose the session ID before launch so the init event can be checked against it. */
function deliver(config, binding, task, spawn_process, user_home) {
  const codebuddy_session = binding.session_id || randomUUID();
  if (!SESSION_ID.test(codebuddy_session)) throw new Error(t('CodeBuddy 会话 ID 格式不正确'));
  return cli_delivery(codebuddy, config, binding, { ...task, codebuddy_session, codebuddy_steers: { count: 0, pending: new Map() } }, spawn_process, user_home);
}

/** A refused tool call, from the tool result and the call it answers. */
function denial(block, calls) {
  const content = block.content;
  const match = DENIED.exec(String(Array.isArray(content) ? content[0]?.text ?? '' : content ?? ''));
  if (!match) return null;
  const call = calls.get(block.tool_use_id) || {};
  const tool = String(call.name || match[1] || match[3] || 'Edit').slice(0, 40);
  const detail = String(call.input?.command || call.input?.file_path || call.input?.notebook_path || match[2] || JSON.stringify(call.input || {}));
  return { tool, detail: detail.slice(0, DENIAL_FIELD), rule: '' };
}

/**
 * The turn's documented end: the init event names the session, the result event says whether it succeeded. The
 * process exits 0 even when signed out or after its own retries gave up; only `is_error` tells (2.188.1).
 */
function permission_context(task) {
  return task.codebuddy_permissions || { extra: task.policy?.extra_commands || [], writable: [], protected_paths: task.protected_workspace_paths || [] };
}

function lifecycle(state, event, task, bind) {
  state.calls ??= new Map();
  if (!state.permission_gate) {
    state.permission_gate = codebuddy_permission_gate(state.child, permission_context(task));
    state.child.once('close', () => state.permission_gate.close());
  }
  // A permission question is answered here. Leaving it unread keeps the process waiting on stdin.
  if (state.permission_gate.record(event)) return;
  // The CLI's answer to an interjection's interrupt: the interjection is in, its turn follows.
  if (event.type === 'control_response' && task.codebuddy_steers.pending.has(event.response?.request_id)) {
    const id = task.codebuddy_steers.pending.get(event.response.request_id);
    task.codebuddy_steers.pending.delete(event.response.request_id);
    if (event.response.subtype === 'success') task.on_diagnostic?.({ interjection_confirmed: id });
    return;
  }
  if (event.type === 'system' && event.subtype === 'init') {
    if (event.session_id !== task.codebuddy_session) throw new Error(t('CodeBuddy 没有确认预期的会话 ID'));
    if (!state.initialized) {
      bind(event.session_id);
      task.on_recovery?.({ kind: 'codebuddy_process', session_id: event.session_id, log_path: state.log_path, offset: state.log_offset });
    }
    return;
  }
  if (event.type === 'assistant' && !event.parent_tool_use_id) {
    for (const block of event.message?.content || []) {
      if (block.type === 'tool_use') state.calls.set(block.id, block);
      if (block.type === 'text' && block.text?.trim()) state.last_text = block.text.trim();
    }
    return;
  }
  if (event.type === 'user') {
    for (const block of event.message?.content || []) {
      const denied = block.type === 'tool_result' && block.is_error ? denial(block, state.calls) : null;
      if (denied && state.denials.length < MAX_DENIALS && !state.denials.some(item => item.detail === denied.detail)) state.denials.push(denied);
    }
    return;
  }
  if (event.type !== 'result') return;
  if (task.codebuddy_steers.count > 0) { task.codebuddy_steers.count -= 1; return; }
  if (event.is_error) state.error = t('CodeBuddy 执行失败：{reason}', { reason: state.last_text || event.result || event.subtype || 'error' });
  else state.completed = true;
  // With streamed input the CLI waits for more after its result; closing stdin lets it exit.
  if (!state.child.stdin.writableEnded) state.child.stdin.end();
}

/** Signed out or out of quota is not passing: the runner stops retrying. */
function failure_class(reason) {
  if (SIGNED_OUT.test(reason)) return { failure_class: 'auth' };
  if (RATE_LIMITED.test(reason)) return { failure_class: 'quota' };
  return {};
}

/** Where CodeBuddy keeps one session's log (`projects/<cwd>/<id>.jsonl`), or ''. */
function session_path(session_id, { env = process.env, home = homedir() } = {}) {
  if (!SESSION_ID.test(session_id || '')) return '';
  const projects = join(config_root(env, home), 'projects');
  if (!existsSync(projects)) return '';
  return readdirSync(projects).map(dir => join(projects, dir, `${session_id}.jsonl`)).find(existsSync) || '';
}

function session_exists(session_id, options = {}) {
  return Boolean(session_path(session_id, options));
}

/** The directory a session was made in, from its log; '' when it recorded none. */
function session_cwd(session_id, options = {}) {
  const file = session_path(session_id, options);
  if (!file) return '';
  return log_entries(file).map(entry => entry.cwd).find(Boolean) || '';
}

/** Remove a session's own log and file history; the shared prompt history stays. */
function remove_session(session_id, { env = process.env, home = homedir() } = {}) {
  const file = session_path(session_id, { env, home });
  const paths = [file, file && file.replace(/\.jsonl$/, ''), join(config_root(env, home), 'file-history', session_id)];
  return { removed: remove_session_files(paths), kept: ['shared_stores'] };
}

/** The text of a logged message (`input_text` / `output_text` blocks). */
function message_text(entry) {
  return (Array.isArray(entry.content) ? entry.content : []).map(block => block?.text || '').join('\n');
}

/** A logged conversation message as the browsing window shows it, or null. */
function session_message(entry) {
  if (entry.type !== 'message' || !['user', 'assistant'].includes(entry.role)) return null;
  // The CLI wraps a typed prompt in <user_query> only when sending it; the log keeps the text as typed.
  const text = message_text(entry).trim();
  // A compaction leaves its summary as a user message (`<cb_summary>`, 2.188.1); it is not something anyone typed.
  return text && !text.startsWith('<cb_summary>') ?{ role: entry.role, text, at: entry.timestamp ? new Date(entry.timestamp).toISOString() : '' } : null;
}

/** Every session log on this machine, newest first. */
function session_logs(env, home) {
  const projects = join(config_root(env, home), 'projects');
  if (!existsSync(projects)) return [];
  const files = [];
  for (const folder of readdirSync(projects)) {
    let names;
    try { names = readdirSync(join(projects, folder)); } catch { continue; }
    for (const name of names.filter(item => item.endsWith('.jsonl'))) {
      const file = join(projects, folder, name);
      try { const info = statSync(file); files.push({ file, id: name.slice(0, -6), updated_at: info.mtime.toISOString(), size: info.size }); }
      catch { /* Removed while listing. */ }
    }
  }
  return files.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

/** One session as a browsing window lists it: its first prompt as title and the directory it was made in. */
function describe_session({ file, id, updated_at, size }) {
  const { head } = edge_entries(file);
  const cwd = head.find(entry => typeof entry.cwd === 'string' && entry.cwd)?.cwd || '';
  if (!cwd) return null;
  return { id, title: prompt_title(head.map(session_message).find(message => message?.role === 'user')?.text) || '', cwd, updated_at, size };
}

/** One page of the sessions CodeBuddy keeps on this machine, newest first; `cwd` keeps one directory's. */
function list_sessions({ cwd = '', env = process.env, home = homedir(), ...page } = {}) {
  const accept = found => (!cwd || same_path(found, cwd)) && (!page.accept || page.accept(found));
  return page_sessions(session_logs(env, home), describe_session, { ...page, accept });
}

/** The last messages of one session, for the owner to recognise it before a member resumes it. */
function preview_session(session_id, { env = process.env, home = homedir() } = {}) {
  const file = session_path(session_id, { env, home });
  if (!file) throw new Error(t('本机找不到 CodeBuddy 会话 {session}', { session: session_id }));
  const info = statSync(file);
  const described = describe_session({ file, id: session_id, updated_at: info.mtime.toISOString(), size: info.size });
  if (!described) throw new Error(t('本机找不到 CodeBuddy 会话 {session}', { session: session_id }));
  return { ...described, ...preview_messages(file, session_message) };
}

/**
 * Cut before the first turn of a removed execution: fork at the last assistant message before it. Without such a turn
 * the whole session is forked when a copy is required, otherwise nothing changes.
 */
function branch(_profile, session_id, markers, { always, env, home } = {}) {
  const file = session_path(session_id, { env, home });
  if (!file) throw new Error(t('本机找不到 CodeBuddy 会话 {session}', { session: session_id }));
  const messages = log_entries(file).filter(entry => entry.type === 'message');
  const index = messages.findIndex(entry => entry.role === 'user' && marked(message_text(entry), markers));
  if (index < 0) return always ? { session_id: randomUUID(), fork: { from: session_id, at: '' } } : null;
  const at = messages.slice(0, index).findLast(entry => entry.role === 'assistant' && entry.id)?.id;
  return at ? { session_id: randomUUID(), fork: { from: session_id, at } } : { session_id: '' };
}

/** The turn usage CodeBuddy reports in a result: its input_tokens include the cache reads (2.188.1). */
function result_tokens(usage = {}) {
  const cache_read = usage.cache_read_input_tokens || 0, cache_write = usage.cache_creation_input_tokens || 0;
  return { input: Math.max(0, (usage.input_tokens || 0) - cache_read - cache_write), cache_read, cache_write, output: usage.output_tokens || 0 };
}

/**
 * From the execution's process log: the context after its last model call (that call's input plus output against the
 * model's window from the result) and the tokens of every turn it ran. No account quota: the CLI reports none.
 */
function session_usage(_id, { log_path } = {}) {
  const entries = log_path && existsSync(log_path) ? log_entries(log_path) : [];
  const results = entries.filter(entry => entry.type === 'result' && entry.usage);
  if (!results.length) return null;
  const turn = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  for (const result of results) for (const [key, value] of Object.entries(result_tokens(result.usage))) turn[key] += value;
  const stage = entries.findLast(entry => entry.type === 'system' && entry.subtype === 'usage_update'
    && entry._meta?.['codebuddy.ai/turnUsage']?.stage?.source === 'model')?._meta['codebuddy.ai/turnUsage'].stage.usage;
  const windows = Object.values(results.at(-1).modelUsage || {}).map(model => model.contextWindow).filter(Number.isFinite);
  const context = stage ? { used: (stage.input_tokens || 0) + (stage.output_tokens || 0), window: windows.length === 1 ? windows[0] : 0 } : null;
  return { context, turn };
}

/** The run's outcome from its recorded process log, for a runner restarted while it ran; no software is started. */
function recover_turn(record) {
  const unknown = { status: 'unknown', exact: false };
  const entries = turn_log_entries(record, 'codebuddy_process');
  const result = entries.findLast(entry => entry.type === 'result');
  if (!result || result.session_id !== record.session_id) return unknown;
  if (result.is_error) {
    const reason = entries.map(claude.events.note).filter(Boolean).at(-1) || result.result || result.subtype || 'error';
    const details = failure_class(reason);
    return { status: 'failed', exact: true,
      ...(details.failure_class ? { reason: t('CodeBuddy 执行失败：{reason}', { reason }), ...details } : {}) };
  }
  const text = entries.filter(entry => entry.type === 'assistant' && !entry.parent_tool_use_id).map(entry => claude.events.note(entry)).filter(Boolean).at(-1) || '';
  return { status: 'completed', exact: true, text, denied: entries.some(entry => entry.type === 'user'
    && (entry.message?.content || []).some(block => block.type === 'tool_result' && block.is_error && denial(block, new Map()))) };
}

/** Run the CLI's own /compact on an idle session, in the directory it was made in; completed only on its boundary event. */
async function compact_context(session_id, { profile, spawn_process = spawn, env = process.env, signal } = {}) {
  const cwd = session_cwd(session_id, { env });
  if (!profile?.executable || !cwd) return { status: 'unsupported' };
  const args = ['-p', '--resume', session_id, '--output-format', 'stream-json', '--verbose', '--tools', '',
    ...(profile.model ? ['--model', profile.model] : [])];
  let child;
  try { child = tree_killable(spawn_process(profile.executable, args, { cwd, env: { ...env, DISABLE_AUTOUPDATER: '1' }, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] })); }
  catch { return { status: 'failed' }; }
  return new Promise(resolve_result => {
    let boundary = false, completed = false, aborted = false;
    const abort = () => { aborted = true; child.kill(); };
    const timer = setTimeout(abort, COMPACT_TIMEOUT_MS);
    const finish = code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve_result({ status: code === 0 && !aborted && completed ? 'completed' : 'failed' });
    };
    child.once('close', finish);
    child.once('error', () => finish(null));
    child.stdin.on('error', abort);
    child.stderr.resume();
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      const event = json_line(line);
      if (event?.session_id !== session_id) return;
      if (event.type === 'system' && event.subtype === 'compact_boundary' && event.compact_metadata?.trigger === 'manual') boundary = true;
      if (event.type === 'result') completed = boundary && !event.is_error;
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    child.stdin.end('/compact');
  });
}

/** The model a session last ran with, from its own log (`providerData.requestModelId` on each reply); effort is not recorded. */
function session_settings(session_id, options = {}) {
  const file = session_path(session_id, options);
  if (!file) return null;
  return newest_record(file, '"requestModelId"', entry => typeof entry.providerData?.requestModelId === 'string'
    ? { model: entry.providerData.requestModelId, effort: '' } : null);
}

/** The model IDs `codebuddy --help` lists for --model; no turn and no login needed. */
function models(profile, options) {
  return query_catalog(profile, ['--help'], () => {
    let text = '';
    return { start() {}, line(line) { text += `${line}\n`; },
      complete: () => (MODEL_LIST.exec(text.replace(/\s+/g, ' '))?.[1] || '').split(',').map(id => id.trim())
        .filter(id => MODEL_PATTERN.test(id)).map(id => model_entry(id)) };
  }, options);
}

/** The model the user set in CodeBuddy's settings, used when the card leaves it empty. */
function defaults(_profile, { env = process.env, home = homedir() } = {}) {
  try {
    const settings = JSON.parse(readFileSync(join(config_root(env, home), 'settings.json'), 'utf8'));
    return { model: typeof settings.model === 'string' ? settings.model : '', effort: '' };
  } catch { return { model: '', effort: '' }; }
}


/** Locate the installed runtime and declare its shared copy. */
function installation(home, env, shared) {
  const program = installed_program(join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'codebuddy', 'bin', 'codebuddy.exe'), 'codebuddy.exe', env);
  return { source: program, target: join(shared, 'codebuddy.exe') };
}

export const codebuddy = {
  installation,
  login: { key: 'codebuddy', methods: [] },
  id: 'codebuddy', permissions, deliver, invocation, lifecycle, failure_class, recover_turn, recovery_log: true,
  workspace_metadata: { files: ['CODEBUDDY.md', 'CODEBUDDY.local.md'], directories: ['.codebuddy'] },
  events: claude.events,
  session: { path: (id, options) => session_path(id, options), exists: session_exists, owns: session_exists, cwd: session_cwd,
    branch, remove: remove_session, list: list_sessions, preview: preview_session, usage: session_usage, compact: compact_context, settings: session_settings },
  models: { list: models, defaults },
};
