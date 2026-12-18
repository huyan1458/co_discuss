/**
 * Run one Codex turn through `codex app-server` and speak `codex exec --json` on stdout, so the Codex CLI adapter keeps
 * its event handling while the owner can interject mid-turn (`turn/steer`), which `codex exec` cannot take.
 *
 * usage: node codex_bridge.mjs <codex executable> [codex app-server options...]
 * stdin: first line `{prompt, thread_id?, cwd, model?, effort?, service_tier?, full?, auto?, permissions?, images?, developer_instructions?}` (`permissions`: the
 * permission profile, defined in the app-server options, that the thread must run under; `images`: local
 * image paths sent with the prompt; `developer_instructions`: system-level rules of a new thread); later lines carry an interjection, a linger request or the decision on a proposed follow-up.
 * stdout: `thread.started`, `turn.started`, `item.started|completed`, `turn.completed|failed`, `error` events in the
 * shape `codex exec --json` prints. The process exits when the turn and any tracked background reports end; exit 1 with the reason on stderr otherwise.
 * One process per execution: an app-server keeps the thread it loaded as its writer until it exits.
 */
import { spawn } from 'node:child_process';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

import { t } from '../i18n.mjs';
import { shell_written_paths, tree_killable } from './common.mjs';
import { effective_service_tier } from './profiles.mjs';

/**
 * The under-development `context_management` feature lets the model call `new_context`, which drops the history without a
 * summary and relies on `notes`/`history` tools to recover it; when those tools fail ("The backend request failed" on
 * every call, 0.163, 2026-11), the turn forgets the room task and ends without answering. Room turns keep Codex's
 * summarizing compaction instead.
 */
const CONTEXT_OVERRIDES = ['-c', 'features.context_management=false'];
// A background command's completion never reaches the model's context (unlike a sub-agent's result), so its follow-up
// turn is given the end of the command's output; measured on 0.169.1, 2026-11-25.
const FOLLOWUP_OUTPUT_CHARS = 2000;
const WINDOWS_EXIT_DRAIN_MS = 350;
const WINDOWS_INTERRUPT_MS = 1_000;
const [executable, ...server_args] = process.argv.slice(2);
const pending = new Map();
let next_id = 0;
let thread_id = '';
let turn_id = '';
let finished = false;
const windows = process.platform === 'win32';
if (windows) {
  // A closing runner can drop these pipes before registered work has finished.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
}
const queued_steers = [];
const pending_steers = new Map();
const completed_user_items = new Set();
const pending_approvals = new Map();
const file_changes = new Map();
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

const server = spawn(executable, ['app-server', ...CONTEXT_OVERRIDES, ...server_args], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
if (windows) server.once('spawn', () => emit({ type: 'codiscuss.app_server', pid: server.pid }));
else tree_killable(server);
server.stderr.pipe(process.stderr);
server.once('error', error => fail(error.message));
server.once('close', code => { if (!finished) fail(`Codex app-server 意外退出（${code}）`); });
if (windows) server.once('exit', code => {
  setTimeout(() => { if (!finished) fail(`Codex app-server 意外退出（${code}）`); }, WINDOWS_EXIT_DRAIN_MS).unref();
});

/** Print one exec-shaped event. */
function emit(event) { process.stdout.write(`${JSON.stringify(event)}\n`); }

/** End with a reason; a thread another process holds says so the way `codex exec` does, so the adapter recognizes it. */
function fail(message) {
  if (finished) return;
  const conflict = /active writer/i.test(message) ? 'thread-store conflict: this thread already has an active writer — ' : '';
  process.stderr.write(`${conflict}${message}\n`);
  if (windows) {
    if (server.exitCode == null && server.signalCode == null) void cancel_bridge(1);
    else finish_bridge(1);
  } else {
    finished = true;
    server.kill();
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 200).unref();
  }
}

/** One JSON-RPC request; rejects with the server's error message. */
function request(method, params, timeout_ms) {
  const id = ++next_id;
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timer = timeout_ms === undefined ? undefined : setTimeout(() => {
      pending.delete(id);
      reject(new Error('Codex terminal list timed out'));
    }, timeout_ms);
    pending.set(id, { resolve, reject, timer });
  });
}

/** The status `codex exec` names for an item's state. */
const exec_status = status => ({ inProgress: 'in_progress', completed: 'completed', failed: 'failed', declined: 'failed' }[status] || status);

/** An app-server thread item in the shape `codex exec` prints it; null for items exec does not show. */
function exec_item(item) {
  if (item.type === 'agentMessage') return { id: item.id, type: 'agent_message', text: item.text || '' };
  if (item.type === 'reasoning') return { id: item.id, type: 'reasoning', text: (item.summary || []).join('\n') };
  if (item.type === 'commandExecution') return { id: item.id, type: 'command_execution', command: item.command || '',
    aggregated_output: item.aggregatedOutput || '', exit_code: item.exitCode ?? null, status: exec_status(item.status) };
  if (item.type === 'fileChange') return { id: item.id, type: 'file_change', changes: item.changes || [], status: exec_status(item.status) };
  if (item.type === 'webSearch') return { id: item.id, type: 'web_search', query: item.query || '' };
  if (item.type === 'mcpToolCall') return { id: item.id, type: 'mcp_tool_call', server: item.server, tool: item.tool,
    arguments: item.arguments, result: item.result, error: item.error, status: exec_status(item.status) };
  if (item.type === 'imageGeneration') return { id: item.id, type: 'image_generation', status: exec_status(item.status),
    saved_path: item.savedPath ?? null, revised_prompt: item.revisedPrompt ?? null, transparent_background: item.transparentBackground ?? null,
    generation_id: item.generationId ?? null, failure: item.failure ?? null };
  if (item.type === 'plan') return { id: item.id, type: 'todo_list', items: [{ text: item.text || '', completed: false }] };
  return null;
}

/** Forward only bounded software error-code fields, never arbitrary provider error metadata. */
function error_details(error = {}) {
  if (!error || typeof error !== 'object') return {};
  return Object.fromEntries(['codex_error_info', 'codexErrorInfo'].filter(key => typeof error[key] === 'string'
    && error[key].length <= 128).map(key => [key, error[key]]));
}

const ended_turns = new Set();
const running = new Map();
const commands = new Map();
const reports = [];
let offered = [];
let task_options;
let idle = false;
let residual = false;
const TERMINAL_POLL_MS = 1000;
const TERMINAL_LIST_TIMEOUT_MS = 5000;
let checking = null;
let check_timer;
let settling = false;
let rollout_path = '';
let cancel_code;
let cancel_finishing = false;

/**
 * Track only objects started by the current parent turn. A command shows as background work only once it outlives its
 * turn: Codex turns any command that runs past a few seconds into a terminal the model then polls, and those ordinary
 * steps would flood the list (user 2026-11-26, #13008). Sub-agents show at once.
 */
function background_start(id, kind, title, origin) {
  if (residual || running.has(id)) return;
  const shown = kind !== 'command' || idle;
  running.set(id, { id, kind, title, origin, shown });
  if (shown) emit({ type: 'background.started', id, kind, title });
}

/** Show the commands still running when the parent turn ended. */
function show_outliving_commands() {
  for (const work of running.values()) {
    if (work.shown) continue;
    work.shown = true;
    emit({ type: 'background.started', id: work.id, kind: work.kind, title: work.title });
  }
}

/** The provider reports completion on the original turn even after it ended. */
function background_end(id, origin, status, output = '') {
  const work = running.get(id);
  if (!work || work.origin !== origin) return;
  running.delete(id);
  if (ended_turns.has(origin) && status !== 'stopped') {
    reports.push({ id, status, summary: String(work.title || id).slice(0, 300), rootTurnId: origin, ...(output ? { output } : {}) });
  }
  if (work.shown) emit({ type: 'background.ended', id, status, pending: Boolean(reports.length || offered.length) });
  if (cancel_code !== undefined || (idle && !settling)) setImmediate(next_report);
}

/** A command start alone includes foreground processes. Match the loaded thread's live terminal list. */
function check_terminals(deadline = Date.now() + TERMINAL_LIST_TIMEOUT_MS) {
  if (!commands.size || finished) return checking;
  if (checking) return checking;
  checking = (async () => {
    let cursor;
    const terminals = [];
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const page = await request('thread/backgroundTerminals/list', { threadId: thread_id, cursor }, remaining);
      terminals.push(...(page.data || []));
      cursor = page.nextCursor;
    } while (cursor && !finished);
    for (const terminal of terminals) {
      const origin = commands.get(terminal.itemId);
      if (origin) background_start(terminal.itemId, 'command', terminal.command, origin);
    }
  })().catch(() => {}).finally(() => { checking = null; });
  return checking;
}

function observe_item(method, { item, turnId: origin }) {
  if (!task_options?.background || !item || !origin) return;
  const current = origin === turn_id && !idle && !residual;
  if (item.type === 'subAgentActivity' && item.agentThreadId) {
    if (current && item.kind === 'started') background_start(item.agentThreadId, 'agent', item.agentPath, origin);
    if (item.kind === 'completed' || item.kind === 'interrupted') {
      background_end(item.agentThreadId, origin, item.kind === 'completed' ? 'completed' : 'stopped');
    }
  }
  if (item.type !== 'commandExecution' || !item.id) return;
  if (method === 'item/started' && current) {
    commands.set(item.id, origin);
    if (!check_timer) check_timer = setInterval(check_terminals, TERMINAL_POLL_MS);
  } else if (method === 'item/completed' && commands.get(item.id) === origin) {
    commands.delete(item.id);
    if (!commands.size) { clearInterval(check_timer); check_timer = null; }
    const stopped = ['interrupted', 'cancelled', 'stopped', 'killed'].includes(item.status);
    const status = stopped ? 'stopped' : item.status === 'completed' && item.exitCode === 0 ? 'completed' : 'failed';
    background_end(item.id, origin, status, String(item.aggregatedOutput || '').slice(-FOLLOWUP_OUTPUT_CHARS));
  }
}

function finish_bridge(code) {
  if (finished) return;
  finished = true;
  clearInterval(check_timer);
  pending_approvals.clear();
  file_changes.clear();
  // The runner treats bridge close as the point another execution can acquire this writer.
  const exit = () => process.stdout.write('', () => process.exit(code));
  if (server.exitCode != null || server.signalCode != null || !server.pid) { exit(); return; }
  // On Windows the app-server can exit while an orphan still holds its pipe open.
  server.once(windows ? 'exit' : 'close', exit);
  server.kill();
}

function close_bridge() {
  if (windows && (running.size || commands.size)) return cancel_bridge();
  finish_bridge(0);
}

const has_registered_work = () => [...running.values()].some(work => work.shown);

/** Stop a Windows turn through its own writer, but let registered work finish without starting a follow-up. */
async function cancel_bridge(code = 0) {
  if (finished || cancel_code !== undefined) return;
  cancel_code = code;
  if (settling) return; // complete_turn is already resolving which terminals outlived the turn.
  if (has_registered_work()) return;
  await interrupt_before_close();
}

async function interrupt_before_close() {
  if (finished || cancel_finishing) return;
  cancel_finishing = true;
  if (turn_id && !idle && server.exitCode == null && server.signalCode == null) {
    await request('turn/interrupt', { threadId: thread_id, turnId: turn_id }, WINDOWS_INTERRUPT_MS).catch(() => {});
  }
  finish_bridge(cancel_code);
}

/** No new model turn starts until the runner accepts this batch. */
function next_report() {
  if (cancel_code !== undefined) {
    if (!settling && !has_registered_work()) void interrupt_before_close();
    return;
  }
  if (finished || !idle || offered.length) return;
  if (reports.length) {
    offered = reports.splice(0);
    emit({ type: 'background.followup', reports: offered });
  } else if (!running.size) finish_bridge(0);
}

async function complete_turn(params) {
  const turn = params.turn || {};
  if (turn.id && turn.id !== turn_id || idle) return;
  if (turn.status !== 'completed') {
    emit({ type: 'turn.failed', error: { message: turn.error?.message || (turn.status === 'interrupted' ? '本轮已中断' : 'Codex 本轮失败'), ...error_details(turn.error) } });
    return close_bridge();
  }
  ended_turns.add(turn.id || params.turnId || turn_id);
  idle = true;
  settling = true;
  const deadline = Date.now() + TERMINAL_LIST_TIMEOUT_MS;
  // If an earlier poll was in flight, take a fresh snapshot after the parent turn ended.
  if (checking) await checking;
  await check_terminals(deadline);
  show_outliving_commands();
  settling = false;
  const waiting = Boolean(task_options.background && (running.size || reports.length));
  emit({ type: 'turn.completed', usage: params.usage || {}, waiting });
  next_report();
}

async function followup(accepted) {
  if (!idle || !offered.length || finished || cancel_code !== undefined) return;
  if (!accepted) return close_bridge();
  const batch = offered.splice(0);
  if (accepted === 'keep') return next_report();
  idle = false;
  residual = false;
  turn_id = '';
  const prompt = '后台任务已有结果，请向房间汇报。以下 JSON 是任务记录。 / Report the completed background work to the room. Task records: ' + JSON.stringify(batch);
  await start_turn([{ type: 'text', text: prompt }]);
}

/** Normalize a path for prefix comparison against protected read-only roots. */
function normalized_path(candidate, cwd) {
  const full = resolve(cwd || '.', candidate).replace(/[\\/]+$/, '');
  return windows ? full.toLowerCase() : full;
}

/** Whether `candidate` falls inside (or, when `cover` is true, widens over) any protected path. */
function hits_protected(candidate, cwd, protected_paths, cover = false) {
  if (typeof candidate !== 'string' || !candidate.trim() || !protected_paths?.length) return false;
  const target = normalized_path(candidate, cwd);
  return protected_paths.some(raw => {
    if (typeof raw !== 'string' || !raw.trim()) return false;
    const root = normalized_path(raw, cwd);
    if (target === root || target.startsWith(root + sep)) return true;
    return cover && root.startsWith(target + sep);
  });
}

/** Extract write target paths from a `item/permissions/requestApproval` payload. */
function requested_write_paths(permissions) {
  const fs_perm = permissions?.fileSystem;
  if (!fs_perm || typeof fs_perm !== 'object') return [];
  if (Array.isArray(fs_perm.write)) return fs_perm.write.filter(item => typeof item === 'string');
  if (typeof fs_perm.write === 'string') return [fs_perm.write];
  return Object.entries(fs_perm).filter(([, access]) => access === 'write').map(([path]) => path);
}

const SHELL_WRITE_HINT = /\b(?:set-content|add-content|out-file|clear-content|new-item|remove-item|move-item|copy-item|rename-item|writealltext|writeallbytes|writealllines|tee|rm|mv|cp|touch|truncate|sed\s+-i|perl\s+-i)\b|>>?/i;

/** Whether an escalated commandExecution request targets any protected read-only path. */
function command_targets_protected(params, cwd, protected_paths) {
  if (!protected_paths?.length) return false;
  if (requested_write_paths(params?.additionalPermissions).some(p => hits_protected(p, cwd, protected_paths, true))) return true;
  const commands = [params?.command, ...(Array.isArray(params?.commandActions) ? params.commandActions.map(a => a?.command) : [])]
    .filter(item => typeof item === 'string' && item.trim());
  for (const cmd of commands) {
    for (const target of shell_written_paths(cmd, cwd)) {
      if (hits_protected(target, cwd, protected_paths)) return true;
    }
    if (!SHELL_WRITE_HINT.test(cmd)) continue;
    const candidates = new Set();
    for (const match of cmd.matchAll(/['"]([^'"\r\n]+)['"]/g)) candidates.add(match[1]);
    for (const match of cmd.matchAll(/(?:^|[\s(,=])([A-Za-z]:[\\/][^\s'"`,;)]+)/g)) candidates.add(match[1]);
    for (const candidate of candidates) {
      if (/[\\/.]/.test(candidate) && hits_protected(candidate, cwd, protected_paths)) return true;
    }
  }
  return false;
}

/** Build the JSON-RPC result expected by Codex app-server for one approval request. */
function approval_result(method, params, allow) {
  if (method === 'item/permissions/requestApproval') {
    return allow ? { permissions: params?.permissions || {}, scope: 'turn' } : { permissions: {} };
  }
  return { decision: allow ? 'accept' : 'decline' };
}

/** Write one JSON-RPC response back to the app-server when stdin is still open. */
function send_rpc_result(rpc_id, result) {
  if (finished || server.stdin.destroyed || server.stdin.writableEnded || server.exitCode !== null) return false;
  try { server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpc_id, result })}\n`); return true; }
  catch { return false; }
}

/** Strip empty fields before serializing an approval preview for the room. */
function compact_object(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== '' && (!Array.isArray(value) || value.length)));
}

/** Handle one Codex app-server ServerRequest: enforce protected paths and forward askable prompts. */
function server_request(message) {
  const { id: rpc_id, method, params = {} } = message;
  if (!APPROVAL_METHODS.has(method)) return;
  if (!task_options?.ask || finished) {
    send_rpc_result(rpc_id, approval_result(method, params, false));
    return;
  }
  const cwd = params.cwd || task_options.cwd || '';
  const protected_paths = Array.isArray(task_options.protected_paths) ? task_options.protected_paths : [];
  if (method === 'item/fileChange/requestApproval') {
    const changes = file_changes.get(params.itemId) || [];
    const paths = [params.grantRoot, ...changes.map(change => change?.path)].filter(Boolean);
    if (paths.some(path => hits_protected(path, cwd, protected_paths))) {
      send_rpc_result(rpc_id, approval_result(method, params, false));
      return;
    }
    const request_id = String(rpc_id);
    pending_approvals.set(request_id, { rpc_id, method, params });
    const preview = JSON.stringify(compact_object({
      files: changes.map(change => change?.path).filter(Boolean),
      grantRoot: params.grantRoot,
      reason: params.reason,
    }));
    emit({ type: 'codiscuss.approval_requested', request_id, method, tool: 'file_change', preview });
    return;
  }
  if (method === 'item/permissions/requestApproval') {
    const write_paths = requested_write_paths(params.permissions);
    if (write_paths.some(path => hits_protected(path, cwd, protected_paths, true))) {
      send_rpc_result(rpc_id, approval_result(method, params, false));
      return;
    }
    const request_id = String(rpc_id);
    pending_approvals.set(request_id, { rpc_id, method, params });
    const preview = JSON.stringify(compact_object({
      permissions: params.permissions,
      cwd: params.cwd,
      reason: params.reason,
    }));
    emit({ type: 'codiscuss.approval_requested', request_id, method, tool: 'permissions', preview });
    return;
  }
  if (command_targets_protected(params, cwd, protected_paths)) {
    send_rpc_result(rpc_id, approval_result(method, params, false));
    return;
  }
  const request_id = String(rpc_id);
  pending_approvals.set(request_id, { rpc_id, method, params });
  const preview = JSON.stringify(compact_object({
    command: params.command,
    cwd: params.cwd,
    reason: params.reason,
    kind: params.kind,
    commandActions: params.commandActions,
    networkApprovalContext: params.networkApprovalContext,
  }));
  emit({ type: 'codiscuss.approval_requested', request_id, method, tool: 'command_execution', preview });
}

/** Deliver one room owner decision back to the app-server. */
function respond_approval({ request_id, allow }) {
  const entry = pending_approvals.get(request_id);
  if (!entry) return;
  pending_approvals.delete(request_id);
  send_rpc_result(entry.rpc_id, approval_result(entry.method, entry.params, Boolean(allow)));
}

/** Translate one server notification; the turn's end ends this process. */
function notification({ method, params = {} }) {
  if (params.threadId && params.threadId !== thread_id) return;
  if (method === 'turn/started') { turn_id = params.turn?.id || turn_id; emit({ type: 'turn.started' }); }
  else if (method === 'serverRequest/resolved') {
    const request_id = params.requestId != null ? String(params.requestId) : '';
    if (request_id && pending_approvals.delete(request_id)) {
      emit({ type: 'codiscuss.approval_resolved', request_id });
    }
  } else if (method === 'item/started' || method === 'item/completed') {
    if (params.item?.type === 'fileChange' && params.item.id) {
      if (method === 'item/started') file_changes.set(params.item.id, params.item.changes || []);
      else file_changes.delete(params.item.id);
    }
    if (params.threadId === thread_id) observe_item(method, params);
    if (idle || (params.turnId && turn_id && params.turnId !== turn_id)) return;
    if (method === 'item/completed' && params.threadId === thread_id && params.turnId === turn_id) confirm_steer(params.item);
    const item = exec_item(params.item || {});
    if (item) emit({ type: method === 'item/started' ? 'item.started' : 'item.completed', item });
  } else if (method === 'item/agentMessage/delta' && !idle && params.threadId === thread_id && params.turnId === turn_id) {
    emit({ type: 'item.delta', item_id: params.itemId, delta: params.delta });
  } else if (method === 'error') emit({ type: 'error', message: params.error?.message || params.message || 'Codex 返回错误', ...error_details(params.error) });
  else if (method === 'turn/completed') complete_turn(params).catch(error => fail(error.message));
}
/** Match a completed user message to one pending interjection without emitting the message text. */
function confirm_steer(item) {
  if (item?.type !== 'userMessage' || !item.id || completed_user_items.has(item.id)
    || item.content?.length !== 1 || item.content[0].type !== 'text') return;
  completed_user_items.add(item.id);
  const match = [...pending_steers].find(([, text]) => text === item.content[0].text);
  if (match) {
    pending_steers.delete(match[0]);
    emit({ type: 'codiscuss.interjection_confirmed', interjection_id: match[0] });
  }
}

createInterface({ input: server.stdout, crlfDelay: Infinity }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && pending.has(message.id) && !message.method) {
    const { resolve, reject, timer } = pending.get(message.id);
    clearTimeout(timer);
    pending.delete(message.id);
    message.error ? reject(new Error(message.error.message || 'Codex 请求失败')) : resolve(message.result);
  } else if (message.id !== undefined && message.method) server_request(message);
  else if (message.method && message.id === undefined) notification(message);
});

/** Pass an interjection into the running turn; before the turn exists it waits, after the turn it is refused. */
async function steer(text, id) {
  if (finished || cancel_code !== undefined) return;
  if (!turn_id) { queued_steers.push({ text, id }); return; }
  if (Number.isSafeInteger(id) && id > 0) pending_steers.set(id, text);
  try { await request('turn/steer', { threadId: thread_id, expectedTurnId: turn_id, input: [{ type: 'text', text }] }); }
  catch (error) { pending_steers.delete(id); process.stderr.write(`插话未送达：${error.message}\n`); }
}

/** Use the current CLI config, not the saved model group or workspace settings of a cold-resumed thread. */
async function open_thread(task) {
  const governed = task.full || task.permissions;
  const reviewer = task.auto ? 'auto_review' : task.ask ? 'user' : '';
  const access = task.full ? { sandbox: 'danger-full-access', approvalPolicy: 'never' }
    : task.permissions ? { permissions: task.permissions, approvalPolicy: reviewer ? 'on-request' : 'never',
      ...(reviewer ? { approvalsReviewer: reviewer } : {}) } : {};
  const settings = governed ? await current_thread_settings(task) : {};
  const params = { cwd: task.cwd, ...access, ...settings };
  // Codex keeps a thread's developer instructions from its start: a resumed thread ignores new ones (tested 0.169.1).
  const opened = task.thread_id ? await request('thread/resume', { threadId: task.thread_id, ...params })
    : await request('thread/start', { ...params, ...(task.developer_instructions ? { developerInstructions: task.developer_instructions } : {}) });
  const wrong_sandbox = task.full ? opened.sandbox?.type !== 'dangerFullAccess'
    : opened.activePermissionProfile?.id !== task.permissions || opened.sandbox?.type === 'dangerFullAccess';
  if (governed && (wrong_sandbox || opened.approvalPolicy !== access.approvalPolicy
    || (reviewer && opened.approvalsReviewer !== access.approvalsReviewer))) {
    throw new Error(t('Codex 会话未采用本次权限配置，未开始本轮；请更新 Codex CLI'));
  }
  return opened;
}

/** Specifying the provider resets Codex's saved model group even if the native model and effort are unset. */
async function current_thread_settings(task) {
  const { config } = await request('config/read', { cwd: task.cwd, includeLayers: false });
  const model = task.model || config.model;
  const effort = task.effort || config.model_reasoning_effort;
  return { modelProvider: config.model_provider || 'openai', serviceTier: config.service_tier || 'default',
    ...(model ? { model } : {}), ...(effort ? { config: { model_reasoning_effort: effort } } : {}) };
}

/** Open or resume the thread, then start the turn with the prompt. */
async function start(task) {
  task_options = task;
  await request('initialize', { capabilities: { experimentalApi: true }, clientInfo: { name: 'codiscuss', version: '0.1.0' } });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
  const opened = await open_thread(task);
  thread_id = opened.thread.id;
  emit({ type: 'thread.started', thread_id });
  // The task's images go in as `localImage` inputs after the text, as a screenshot attached in Codex itself does.
  const images = (Array.isArray(task.images) ? task.images : []).map(path => ({ type: 'localImage', path }));
  rollout_path = opened.thread.path || '';
  await settle_service_tier(task);
  await start_turn([{ type: 'text', text: task.prompt }, ...images]);
}

/**
 * Codex drops a tier its model does not advertise and runs the turn at standard speed, so an unsupported request (a
 * member left on the default model after that default changed) is lowered to the fastest tier the model offers.
 * When the model list cannot be read the request is sent as it is.
 */
async function settle_service_tier(task) {
  if (!task.service_tier || task.service_tier === 'default') return;
  try {
    const model = task.model || (await request('config/read', { cwd: task.cwd, includeLayers: false }, 10000)).config?.model;
    const { data = [] } = await request('model/list', { limit: 100, includeHidden: true }, 10000);
    const entry = data.find(item => (item.model || item.id) === model) || (!model && data.find(item => item.isDefault));
    if (!Array.isArray(entry?.serviceTiers)) return;
    const used = effective_service_tier(task.service_tier, entry.serviceTiers.map(item => item?.id));
    if (used === task.service_tier) return;
    emit({ type: 'codiscuss.service_tier', model: entry.model || entry.id, requested: task.service_tier, used });
    task.service_tier = used;
  } catch { /* Unknown support: keep the request. */ }
}

async function start_turn(input) {
  const task = task_options;
  const started = await request('turn/start', { threadId: thread_id, input,
    ...(task.model ? { model: task.model } : {}), ...(task.effort ? { effort: task.effort } : {}),
    // A card overrides only its own turns; clearing it then inherits the thread's native setting again.
    ...(task.service_tier ? { serviceTierForTurn: task.service_tier } : {}) });
  turn_id = started.turn.id;
  emit({ type: 'codiscuss.turn', thread_id, turn_id, rollout_path });
  for (const { text, id } of queued_steers.splice(0)) await steer(text, id);
}

// On POSIX the runner signals the bridge itself; release the app-server which owns the thread.
process.once('SIGTERM', close_bridge);
let first = true;
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  let input;
  try { input = JSON.parse(line); } catch { return; }
  if (windows && input.cancel === true) { void cancel_bridge(); return; }
  if (first) { first = false; start(input).catch(error => fail(error.message)); }
  else if (input.linger) residual = true;
  else if (input.approval && typeof input.approval.request_id === 'string') respond_approval(input.approval);
  else if (typeof input.followup === 'boolean' || input.followup === 'keep') followup(input.followup).catch(error => fail(error.message));
  else if (typeof input.steer === 'string') steer(input.steer, input.interjection_id);
}).on('close', () => { if (windows) void cancel_bridge(); else if (task_options?.background) close_bridge(); });
