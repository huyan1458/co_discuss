import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { site_fetch } from '../entry_client.mjs';
import { t } from '../i18n.mjs';
import { cli_max_run_ms, directory_skills } from './common.mjs';
import { assert_trae_access, cleanup_trae_readonly, prepare_trae_readonly, readonly_intact,
  trae_restricted_access } from './trae_permissions.mjs';

const EXE = 'trae cn.exe';
const READY_MS = 60_000;
const RECEIPT_POLL_MS = 2000;
const RECEIPT_GRACE_MS = 15_000;
const WINDOW_CLOSE_MS = 12_000;
const STOP_GRACE_MS = 12_000;
const ENVIRONMENT = ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'SystemRoot', 'SystemDrive',
  'ComSpec', 'PATH', 'PATHEXT', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'TEMP', 'TMP',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'USERDOMAIN', 'OS', 'windir'];
const DELIVERY = { stoppable: false, progress: true, ends: true };
let launching = false;
let owned_window;
const SEND = 'icube.chat.sendToAgentNonBlocking';
const CURRENT = 'icube.chat.getCurrentSessionId';
const STATUS = 'icube.chat.getSessionRunningStatus';
const STOP = 'icube.chat.stopSession';

/** Drive one member's dedicated TRAE CN window through its local extension host. */
export function create_trae_app_bridge(commands, { single_turn = false, report = () => {},
  before_send = async () => true, can_send_now = () => true } = {}) {
  let session_id = '';
  let sending = false;
  let uncertain = false;
  const run = (command, ...args) => commands.executeCommand(command, ...args);
  const available = async () => {
    const names = new Set(await commands.getCommands(false));
    return (single_turn ? [SEND, CURRENT] : [SEND, CURRENT, STATUS, STOP]).every(name => names.has(name));
  };
  const status = async () => {
    if (!session_id || await run(CURRENT) !== session_id) return 'unbound';
    return run(STATUS, { sessionId: session_id });
  };
  const selected = async candidate => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await run(CURRENT);
      if (current || !single_turn) return current === candidate;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return false;
  };
  const deliver = async prompt => {
    if (uncertain) return { outcome: 'unknown' };
    if (sending) return { outcome: 'busy' };
    if (single_turn && session_id) return { outcome: 'unowned-or-busy' };
    sending = true;
    try {
      if (!await available()) {
        report('chat-unavailable');
        return { outcome: 'unsupported' };
      }
      if (session_id ? await status() !== 'WaitingInput' : Boolean(await run(CURRENT))) {
        report('existing-session');
        return { outcome: 'unowned-or-busy' };
      }
      if (!await before_send() || !can_send_now()) {
        report('handoff-revoked');
        return { outcome: 'unowned-or-busy' };
      }
      // From this point errors do not show whether TRAE received the turn.
      report('send-invoked');
      uncertain = true;
      let sent;
      try {
        sent = await run(SEND, [prompt], ...(session_id ? [] : [{ newSession: true }]));
      } catch (error) {
        if (error?.message !== 'the internal command only support login user') throw error;
        report('send-auth');
        return { outcome: 'unknown' };
      }
      const candidate = sent?.sessionId;
      if (typeof candidate !== 'string' || !candidate || (session_id && candidate !== session_id) || !await selected(candidate)) {
        report('send-unknown');
        return { outcome: 'unknown' };
      }
      session_id = candidate;
      uncertain = false;
      report('send-returned');
      return { outcome: 'dispatched' };
    } catch {
      report(uncertain ? 'send-unknown' : 'chat-error');
      return { outcome: 'unknown' };
    } finally {
      sending = false;
    }
  };
  const can_stop = async () => {
    if (!session_id || await run(CURRENT) !== session_id) return false;
    const names = await commands.getCommands(false);
    return names.includes(STOP) && names.includes(STATUS);
  };
  const request_stop = async () => {
    if (!await can_stop()) return 'unavailable';
    const state = await status();
    if (state === 'WaitingInput') return 'ended';
    if (!['Running', 'Pending', 'intentRecognizing'].includes(state) || await run(CURRENT) !== session_id)
      return 'unavailable';
    await run(STOP, { sessionId: session_id });
    return 'sent';
  };
  const stop = async () => ['sent', 'ended'].includes(await request_stop()) && await status() === 'WaitingInput';
  return { deliver, stop, can_stop, request_stop, status, bound_session: () => session_id };
}

/** Accept only the website's reply receipt for this execution, with a body hash when probing. */
export function trae_app_receipt(view, execution_id, expected_text_sha256) {
  const receipt = view?.delivery?.last_submission;
  if (view?.id !== execution_id || view.status !== 'completed' || receipt?.outcome !== 'accepted'
    || receipt.execution_id !== execution_id || (expected_text_sha256 !== undefined && receipt.text_sha256 !== expected_text_sha256)
    || !Number.isSafeInteger(receipt.message_id) || receipt.message_id < 1) return null;
  return { execution_id, message_id: receipt.message_id };
}

/** Validate the native entry and the explicit permission for a detached desktop window. */
function validate(profile) {
  assert_trae_access(profile);
  const availability = software_availability(profile);
  if (!availability.available) throw new Error(availability.reason);
}

function software_availability(profile) {
  if (!valid_executable(profile.executable))
    return { available: false, version: '', reason: t('请选择 Windows 版 Trae CN.exe。') };
  const { version, chat_available } = trae_restricted_access(profile);
  return { available: chat_available, version, reason: chat_available ? '' : t('TRAE CN 安装缺少兼容的聊天组件。') };
}

function valid_executable(executable) {
  try {
    return process.platform === 'win32' && typeof executable === 'string' && basename(executable).toLowerCase() === EXE &&
      statSync(executable, { throwIfNoEntry: false })?.isFile() === true && basename(realpathSync(executable)).toLowerCase() === EXE;
  } catch { return false; }
}

/** Refuse any existing TRAE CN process, including a previous dedicated window. */
async function assert_desktop_closed() {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference = 'Stop'; $processes = Get-Process; if ($PID -notin $processes.Id) { exit 2 }; "
    + "if ('Trae CN' -in $processes.ProcessName) { 'busy' } else { 'closed' }";
  const stdout = await new Promise((resolve, reject) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 5000 }, (error, output) => error ? reject(error) : resolve(output));
  });
  if (stdout.trim() === 'busy')
    throw new Error('TRAE CN is already running. Close the desktop windows before starting a room turn.');
  if (stdout.trim() !== 'closed') throw new Error('TRAE CN: could not verify the Windows process list.');
}

/** Load the development extension in the dedicated window and wait for its one dispatch. */
async function activate_window(report) {
  const fs = require('node:fs');
  const path = require('node:path');
  const vscode = require('vscode');
  const { setTimeout: wait } = require('node:timers/promises');
  const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));
  const own_workspace = () => {
    const workspace = vscode.workspace.workspaceFolders;
    const file = vscode.workspace.workspaceFile;
    return workspace?.length === 1 && workspace[0].uri.scheme === 'file' &&
      fs.realpathSync(workspace[0].uri.fsPath).toLowerCase() === settings.project &&
      file?.scheme === 'file' && fs.realpathSync(file.fsPath).toLowerCase() === settings.workspace;
  };
  const pid = Number(process.env.VSCODE_PID);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid !== process.ppid) return report('process-mismatch');
  if (process.env.CODISCUSS_TRAE_WINDOW !== settings.nonce || process.env.DISCUSS_ACCESS_FILE !== settings.access)
    return report('environment-mismatch');
  if (!own_workspace()) return report('workspace-mismatch');
  report('waiting-chat');
  await vscode.commands.executeCommand('workbench.action.chat.icube.open', { keepOpen: true });
  while (true) {
    if (Date.now() >= settings.deadline) return report('chat-unavailable');
    const commands = await vscode.commands.getCommands(false);
    if (commands.includes(SEND) && commands.includes(CURRENT)) break;
    await wait(250);
  }
  await wait(8000);
  const policy = settings.readonly;
  if (policy) {
    const product = await vscode.commands.executeCommand('icube.common.commands.getProductDataFolderPath');
    if (typeof product !== 'string' || process.env.USERPROFILE !== policy.home || process.env.HOME !== policy.home ||
        path.relative(path.join(policy.home, '.trae-cn'), product.replace(/^\/([a-z]:)/i, '$1')) ||
        !readonly_intact(policy, fs) || !own_workspace()) return report('environment-mismatch');
  }
  if (await vscode.commands.executeCommand(CURRENT)) return report('existing-session');
  if (Date.now() >= settings.deadline) return report('handoff-expired');
  const ready = path.join(__dirname, 'ready.json');
  fs.writeFileSync(ready + '.tmp', JSON.stringify({ pid, parent_pid: process.ppid, nonce: settings.nonce }), { flag: 'wx' });
  fs.renameSync(ready + '.tmp', ready);
  report('ready');
  const dispatch = path.join(__dirname, 'dispatch.txt');
  const stop_request = path.join(__dirname, 'stop.requested');
  while (!fs.existsSync(dispatch) && Date.now() < settings.deadline) await wait(250);
  if (Date.now() >= settings.deadline || !fs.existsSync(settings.access)) return report('handoff-expired');
  const policy_valid = () => {
    if (!policy || readonly_intact(policy, fs)) return true;
    fs.rmSync(settings.access, { force: true });
    return false;
  };
  if (!policy_valid()) {
    fs.rmSync(dispatch, { force: true });
    return report('handoff-revoked');
  }
  if (!own_workspace()) return report('workspace-mismatch');
  setTimeout(() => { try { fs.rmSync(settings.access, { force: true }); } catch { /* The runner also cleans up. */ } },
    Math.max(0, settings.finish_by - Date.now())).unref();
  const prompt = fs.readFileSync(dispatch, 'utf8');
  fs.unlinkSync(dispatch);
  const can_send_now = () => policy_valid() && own_workspace() && process.ppid === pid && Number(process.env.VSCODE_PID) === pid &&
    process.env.CODISCUSS_TRAE_WINDOW === settings.nonce && process.env.DISCUSS_ACCESS_FILE === settings.access &&
    fs.existsSync(settings.access) && !fs.existsSync(stop_request) && Date.now() < settings.deadline;
  const bridge = create_trae_app_bridge(vscode.commands, { single_turn: true, report, can_send_now,
    before_send: async () => {
      if (!can_send_now()) return false;
      const access = JSON.parse(fs.readFileSync(settings.access, 'utf8'));
      const expected = settings.execution;
      if (access.execution_id !== expected.execution_id || access.site !== expected.site || access.room !== expected.room) return false;
      const { site_fetch } = await import(settings.entry_client);
      const view = await execution_view(access, site_fetch).catch(() => null);
      if (!view || !['dispatched', 'started'].includes(view.status) || view.paused_at || view.retry?.stopped ||
        (view.lease_until > 0 && view.lease_until * 1000 <= Date.now())) return false;
      void observe_owned_execution(access, site_fetch, settings).catch(() => {});
      return true;
    } });
  if ((await bridge.deliver(prompt)).outcome === 'dispatched') {
    void save_owned_selection(vscode, bridge.bound_session(), settings.selection_reader).catch(() => {});
    await follow_owned_session(vscode, bridge, own_workspace, settings, report);
  }
}

/** Keep observing the original execution in the owned extension even if its runner exits. */
async function observe_owned_execution(access, site_fetch, settings) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { setTimeout: wait } = require('node:timers/promises');
  const receipt = path.join(__dirname, 'reply.received');
  const stop_request = path.join(__dirname, 'stop.requested');
  while (Date.now() < settings.finish_by && fs.existsSync(settings.access)) {
    await wait(2000, undefined, { ref: false });
    if (fs.existsSync(receipt) || fs.existsSync(stop_request)) return;
    const view = await execution_view(access, site_fetch).catch(() => null);
    if (trae_app_receipt(view, access.execution_id)) {
      fs.writeFileSync(receipt, '');
      fs.rmSync(settings.access, { force: true });
      return;
    }
    if (view && !['dispatched', 'started'].includes(view.status)) {
      if (view.status === 'cancelled') fs.writeFileSync(stop_request, '');
      fs.rmSync(settings.access, { force: true });
      return;
    }
  }
}

/** Keep a saved selection separate from evidence of which model actually ran. */
async function save_owned_selection(vscode, session_id, module_url) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { read_trae_selection } = await import(module_url);
  if (await vscode.commands.executeCommand(CURRENT) !== session_id) return;
  const selections = await read_trae_selection((...args) => vscode.commands.executeCommand(...args), session_id);
  if (!selections || await vscode.commands.executeCommand(CURRENT) !== session_id) return;
  const settings = Object.fromEntries(Object.entries(selections).map(([name, { mode, model, effort }]) =>
    [name, { mode, model, effort }]));
  fs.writeFileSync(path.join(__dirname, 'selection.json'), JSON.stringify(settings), { mode: 0o600 });
}

/** Follow only a native ID the one-shot send returned and that the extension still has selected. */
async function follow_owned_session(vscode, bridge, own_workspace, settings, report) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { setTimeout: wait } = require('node:timers/promises');
  const receipt = path.join(__dirname, 'reply.received');
  const stop_request = path.join(__dirname, 'stop.requested');
  let ran = false;
  let last = '';
  let stoppable = false;
  let stopping = false;
  while (Date.now() < settings.finish_by) {
    const accepted = fs.existsSync(receipt);
    const cancelled = fs.existsSync(stop_request);
    if (!accepted && !cancelled && !fs.existsSync(settings.access)) return;
    if (!own_workspace()) return report('workspace-mismatch');
    const status = await bridge.status();
    if (status === 'unbound') return report('session-changed');
    const running = ['Running', 'Pending', 'intentRecognizing'].includes(status);
    const can_stop = running && await bridge.can_stop();
    if (can_stop !== stoppable) report(can_stop ? 'stop-ready' : 'stop-unavailable');
    stoppable = can_stop;
    if (cancelled && !accepted && !fs.existsSync(receipt) && !stopping) {
      stopping = true;
      const result = await bridge.request_stop().catch(() => 'unavailable');
      if (result === 'unavailable') return report('stop-unconfirmed');
      report('stop-issued');
    }
    const idle = status === 'WaitingInput' &&
      (await vscode.commands.executeCommand('icube.chat.getWindowTaskState'))?.idle === true;
    if (stopping && idle) return report('stop-confirmed');
    if (running) ran = true;
    const observed = running ? 'session-running' : ran && idle ? 'session-idle' : '';
    if (observed && observed !== last) report(observed);
    last = observed;
    if (accepted && idle) {
      if (await bridge.status() !== 'WaitingInput' || !own_workspace() ||
        vscode.workspace.textDocuments.some(document => document.isDirty)) return report('window-left-open');
      report('closing-window');
      await vscode.commands.executeCommand('workbench.action.closeWindow');
      return;
    }
    await wait(1000);
  }
}

const STARTUP_REFUSALS = new Set([
  'process-mismatch', 'environment-mismatch', 'workspace-mismatch', 'existing-session',
  'chat-unavailable', 'handoff-expired', 'handoff-revoked', 'activation-error',
]);
const WINDOW_STAGES = new Set([...STARTUP_REFUSALS, 'activated', 'waiting-chat', 'ready', 'chat-error',
  'send-auth', 'send-invoked', 'send-unknown', 'send-returned', 'session-running', 'session-idle', 'session-changed',
  'stop-ready', 'stop-unavailable', 'stop-issued', 'stop-confirmed', 'stop-unconfirmed',
  'window-left-open', 'closing-window']);

/** Read only the extension's fixed status labels. */
export function trae_window_stage(path) {
  return window_stages(path).at(-1) || 'activation-not-observed';
}

function window_stages(path) {
  try {
    return readFileSync(path, 'utf8').split('\n').filter(stage => WINDOW_STAGES.has(stage));
  } catch {
    return [];
  }
}

function prepare_window(config, task, isolated) {
  const project = realpathSync(isolated?.cwd || config.cwd);
  const directory = mkdtempSync(join(realpathSync(task.member_directory || task.directory), 'trae-window-'));
  const extension = join(directory, 'development');
  const extensions = join(directory, 'extensions');
  mkdirSync(extension);
  mkdirSync(extensions);
  const nonce = randomUUID();
  const access = join(directory, `access-${nonce}.json`);
  const diagnostic_path = join(extension, 'stage.log');
  const deadline = Date.now() + READY_MS;
  const finish_by = deadline + cli_max_run_ms();
  const workspace = join(directory, 'room.code-workspace');
  writeFileSync(workspace, JSON.stringify(isolated?.workspace || { folders: [{ path: project }] }), { flag: 'wx' });
  writeFileSync(join(extension, 'package.json'), JSON.stringify({ publisher: 'codiscuss-local', name: 'trae-room-window',
    version: '0.0.1', engines: { vscode: '^1.90.0' }, main: './main.cjs', extensionKind: ['ui'],
    activationEvents: ['onStartupFinished'] }));
  const commands = Object.entries({ SEND, CURRENT, STATUS, STOP })
    .map(([name, command]) => `const ${name} = ${JSON.stringify(command)};`).join('\n');
  writeFileSync(join(extension, 'main.cjs'),
    `${commands}\n${create_trae_app_bridge}\n${activate_window}\n${save_owned_selection}\n${follow_owned_session}
${execution_view}\n${trae_app_receipt}\n${observe_owned_execution}\n${readonly_intact}
const { appendFileSync } = require('node:fs');
const log = require('node:path').join(__dirname, 'stage.log');
const report = stage => { try { appendFileSync(log, stage + '\\n'); } catch {} };
exports.activate = () => {
  report('activated');
  // Let TRAE finish extension activation before its terminal asks for contributed environment.
  void activate_window(report).catch(() => report('activation-error'));
};
`);
  writeFileSync(join(extension, 'settings.json'), JSON.stringify({ nonce, access, deadline, finish_by,
    project: project.toLowerCase(), workspace: workspace.toLowerCase(), readonly: isolated?.policy,
    execution: { site: task.api_context.site, room: task.api_context.room, execution_id: task.api_context.execution_id },
    entry_client: new URL('../entry_client.mjs', import.meta.url).href,
    selection_reader: new URL('./trae_metadata.mjs', import.meta.url).href }));
  return { directory, extension, extensions, workspace, nonce, access, deadline, finish_by, diagnostic_path };
}

async function wait_for_owned_window(window, child) {
  const ready_path = join(window.extension, 'ready.json');
  let exited = false;
  const ended = () => { exited = true; };
  child.once('exit', ended);
  try {
    while (!exited && child.exitCode == null && Date.now() < window.deadline) {
      const stage = trae_window_stage(window.diagnostic_path);
      if (STARTUP_REFUSALS.has(stage)) throw new Error(`TRAE CN: startup refused (${stage}).`);
      if (existsSync(ready_path)) {
        const ready = JSON.parse(readFileSync(ready_path, 'utf8'));
        if (ready.pid === child.pid && ready.parent_pid === child.pid && ready.nonce === window.nonce) return;
        throw new Error('TRAE CN: extension joined a different desktop process.');
      }
      await delay(250);
    }
    throw new Error(`TRAE CN: the dedicated extension window could not be verified (${trae_window_stage(window.diagnostic_path)}).`);
  } finally {
    child.off('exit', ended);
  }
}

async function execution_view({ site, room, execution_id, token, entry_key_file, entry_port }, fetch_site = site_fetch) {
  const response = await fetch_site(`${site}/api/rooms/${room}/executions/${execution_id}`, {
    headers: { 'X-Discussion-Token': token }, signal: AbortSignal.timeout(5000), redirect: 'error',
  }, entry_key_file ? { key_file: entry_key_file, key_port: entry_port || Number(new URL(site).port) } : undefined);
  if (!response.ok) throw new Error(`TRAE CN: could not verify the execution (HTTP ${response.status}).`);
  const view = await response.json();
  if (view.id !== execution_id) throw new Error('TRAE CN: received a different execution.');
  return view;
}

function window_failure(stages) {
  const last = stages.at(-1);
  if (last === 'send-auth') return t('TRAE CN 当前未登录，未发送本次任务。');
  if (!stages.includes('send-invoked') && (STARTUP_REFUSALS.has(last) || last === 'chat-error'))
    return t('TRAE CN 未发送本次任务（{stage}）。', { stage: last });
  return '';
}

function window_can_stop(stages) {
  return stages.findLast(stage => ['stop-ready', 'stop-unavailable', 'session-changed', 'workspace-mismatch',
    'activation-error', 'session-idle', 'stop-unconfirmed', 'stop-confirmed'].includes(stage)) === 'stop-ready';
}

async function watch_receipt(window, child, handle, task) {
  const context = task.api_context;
  let observed = '';
  let stoppable = false;
  let ended_at = 0;
  let cancelled = false;
  let stop_issued_at = 0;
  try {
    while (Date.now() < window.finish_by) {
      await delay(RECEIPT_POLL_MS, undefined, { ref: false, signal: task.signal });
      const view = cancelled ? null : await execution_view(context).catch(() => null);
      if (trae_app_receipt(view, context.execution_id)) {
        writeFileSync(join(window.extension, 'reply.received'), '');
        return;
      }
      const stages = window_stages(window.diagnostic_path);
      const last = stages.at(-1);
      const can_stop = child.exitCode == null && !child.signalCode && window_can_stop(stages);
      if (view?.status === 'cancelled' || cancelled) {
        if (!cancelled) {
          // A native send can still be returning its ID. Preserve cancellation before revoking access.
          writeFileSync(join(window.extension, 'stop.requested'), '');
          cancelled = true;
          rmSync(window.access, { force: true });
        }
        if (last === 'stop-confirmed' || last === 'session-idle') {
          handle.emit('close');
          task.on_turn_end?.();
          return;
        }
        if (stages.includes('stop-issued')) stop_issued_at ||= Date.now();
        if (child.exitCode != null || child.signalCode || STARTUP_REFUSALS.has(last) ||
          ['chat-error', 'send-auth', 'send-unknown', 'session-changed', 'stop-unconfirmed'].includes(last) ||
          (stop_issued_at && Date.now() - stop_issued_at >= STOP_GRACE_MS)) return;
        continue;
      }
      if (view && !['dispatched', 'started'].includes(view.status)) return;
      if (view && can_stop !== stoppable) {
        stoppable = can_stop;
        task.on_stoppable?.(can_stop);
      }
      if (last === 'session-running' && last !== observed) task.on_activity?.('thinking');
      if (last === 'session-idle' && last !== observed) task.on_turn_end?.();
      observed = last;
      if (last === 'session-idle' || child.exitCode != null || child.signalCode) ended_at ||= Date.now();
      else ended_at = 0;
      const reason = window_failure(stages) || (ended_at && Date.now() - ended_at >= RECEIPT_GRACE_MS
        ? t('TRAE CN 已结束，但房间没有收到本次执行的回答。') : '');
      if (view && reason) return fail_unanswered(task, reason, last === 'send-auth' ? 'auth' : '');
    }
    if (!cancelled)
      fail_unanswered(task, t('TRAE CN 等待执行回执超时（{stage}）。', { stage: trae_window_stage(window.diagnostic_path) }));
  } finally {
    rmSync(window.access, { force: true });
    rmSync(join(window.extension, 'dispatch.txt'), { force: true });
  }
}

function fail_unanswered(task, reason, failure_class) {
  task.on_failure?.(reason, { retryable: false, ...(failure_class ? { failure_class } : {}) });
  task.on_exit?.('');
}

/** Recover an orphaned delivery from its own journal. An unknown send cannot be replayed. */
function recover_turn(record) {
  if (record?.kind !== 'trae_window' || !/^[a-f0-9-]{36}$/i.test(record.nonce) ||
    typeof record.directory !== 'string' || !basename(record.directory).startsWith('trae-window-'))
    return { status: 'unknown', exact: false };
  const extension = join(record.directory, 'development');
  const access = join(record.directory, `access-${record.nonce}.json`);
  const stages = window_stages(join(extension, 'stage.log'));
  const reason = window_failure(stages);
  if (stages.includes('stop-confirmed')) return { status: 'stopped', exact: true };
  if (existsSync(join(extension, 'reply.received'))) {
    rmSync(access, { force: true });
    return { status: 'completed', exact: true };
  }
  const observed_idle = stages.at(-1) === 'session-idle' &&
    Date.now() - statSync(join(extension, 'stage.log')).mtimeMs >= RECEIPT_GRACE_MS;
  if (reason || observed_idle) {
    rmSync(access, { force: true });
    return { status: 'failed', exact: true, reason: reason || t('TRAE CN 已结束，但房间没有收到本次执行的回答。'),
      ...(stages.at(-1) === 'send-auth' ? { failure_class: 'auth' } : {}) };
  }
  const deadline = stages.includes('send-invoked') ? record.finish_by : record.handoff_by;
  if (Number.isFinite(deadline) && Date.now() >= deadline) {
    rmSync(access, { force: true });
    return { status: 'failed', exact: true,
      reason: t('TRAE CN 等待执行回执超时（{stage}）。', { stage: stages.at(-1) || 'activation-not-observed' }) };
  }
  try {
    process.kill(record.pid, 0);
    if (Number.isFinite(deadline)) return { status: 'pending', exact: true };
  } catch (error) {
    if (error.code === 'ESRCH') rmSync(access, { force: true });
  }
  // A late bound reply can still reach the room. No new desktop action is authorized during recovery.
  return { status: 'unknown', exact: false };
}

function track_owned_window(window, child, task) {
  // Track the PID for restart reconciliation. Generic shutdown must never kill a desktop instance.
  const handle = Object.assign(new EventEmitter(), { pid: child.pid, kill() {},
    stop_for_storage() {
      if (window_can_stop(window_stages(window.diagnostic_path)))
        writeFileSync(join(window.extension, 'stop.requested'), '');
    },
  });
  child.once('close', () => handle.emit('close'));
  task.on_process?.(handle);
  return handle;
}

async function wait_for_previous_window(scope) {
  const previous = owned_window;
  if (!previous || previous.scope !== scope || previous.child.exitCode != null) return;
  const view = await execution_view(previous.context).catch(() => null);
  if (!trae_app_receipt(view, previous.context.execution_id)) return;
  const until = Date.now() + WINDOW_CLOSE_MS;
  while (previous.child.exitCode == null && Date.now() < until) {
    const stage = trae_window_stage(previous.window.diagnostic_path);
    if (['send-unknown', 'session-changed', 'workspace-mismatch', 'window-left-open'].includes(stage)) return;
    await delay(250);
  }
}

function prepare_window_dispatch(window, child, task, policy) {
  const dispatch = join(window.extension, 'dispatch.txt');
  const verify = () => {
    if (policy && !readonly_intact(policy, { lstatSync, realpathSync, readFileSync }))
      throw new Error('TRAE CN: the execution or desktop window is no longer active.');
  };
  try {
    task.on_recovery?.({ kind: 'trae_window', directory: window.directory, nonce: window.nonce, pid: child.pid,
      handoff_by: window.deadline, finish_by: window.finish_by });
    writeFileSync(dispatch + '.tmp', task.prompt, { flag: 'wx', mode: 0o600 });
    verify();
    copyFileSync(task.access_path, window.access, constants.COPYFILE_EXCL);
    verify();
    renameSync(dispatch + '.tmp', dispatch);
  } catch (error) {
    rmSync(window.access, { force: true });
    rmSync(dispatch + '.tmp', { force: true });
    throw error;
  }
}

/** Internal loopback experiment only. This entry is deliberately absent from the adapter registry. */
export async function deliver_trae_readonly_probe(config, binding, task, spawn_process = spawn) {
  if (config.adapter !== 'trae_app' || config.project_access !== 'read' || !valid_executable(config.executable) ||
      task.shared_group_workspace || task.extra_directories?.length)
    throw new Error(trae_restricted_access(config).reason);
  const directory = task.member_directory || task.directory;
  const isolated = prepare_trae_readonly(directory, { ...config, draft: task.draft_directory, site: task.api_context?.site });
  const cleanup = () => {
    const cleaned = cleanup_trae_readonly(directory, isolated.ticket);
    task.on_readonly_cleanup?.(cleaned);
  };
  let started = false;
  try {
    const start = (file, args, options) => {
      const child = spawn_process(file, args, options);
      if (child.pid) {
        started = true;
        child.once('close', cleanup);
      }
      return child;
    };
    const prompt = [task.prompt, 'Use absolute paths. The open workspace is empty.',
      'Read-only project: ' + isolated.project, 'Writable draft directory: ' + isolated.draft].join('\n');
    return await deliver_window(config, binding, { ...task, prompt }, start, isolated);
  } finally {
    if (!started) cleanup();
  }
}

async function launch_window(config, task, spawn_process, isolated) {
  const scope = JSON.stringify([task.api_context.site, task.api_context.room,
    task.participant || task.api_context.member, realpathSync(config.cwd).toLowerCase()]);
  if (launching) throw new Error(t('TRAE CN 正在核验另一个独立窗口。'));
  launching = true;
  try {
    await wait_for_previous_window(scope);
    await assert_desktop_closed();
    if (!isolated) validate(config);
    const window = prepare_window(config, task, isolated);
    const env = Object.fromEntries(ENVIRONMENT.filter(name => process.env[name]).map(name => [name, process.env[name]]));
    const child = spawn_process(realpathSync(config.executable),
      ['--mode', 'ide', '--new-window', '--skip-welcome', '--skip-release-notes', '--extensions-dir', window.extensions,
        `--extensionDevelopmentPath=${window.extension}`, window.workspace], {
        cwd: window.directory, env: { ...env, ...isolated?.env, CODISCUSS_TRAE_WINDOW: window.nonce, DISCUSS_ACCESS_FILE: window.access },
        detached: true, stdio: 'ignore', inherit_task_environment: false,
      });
    child.on('error', () => {});
    child.unref();
    if (!child.pid) throw new Error('TRAE CN: the desktop process did not start.');
    await wait_for_owned_window(window, child);
    const owned = { scope, context: task.api_context, child, window };
    owned_window = owned;
    child.once('close', () => { if (owned_window === owned) owned_window = undefined; });
    return { window, child };
  } finally {
    launching = false;
  }
}

async function deliver(config, binding, task, spawn_process) {
  validate(config);
  return deliver_window(config, binding, task, spawn_process);
}

async function deliver_window(config, binding, task, spawn_process, isolated) {
  if (binding.session_id || binding.fork || task.chat || !task.api_context?.execution_id || !task.access_path)
    throw new Error('TRAE CN: a fresh bound room execution is required.');
  const { window, child } = await launch_window(config, task, spawn_process, isolated);
  await task.before_model_start?.();
  const view = await execution_view(task.api_context);
  if (!['dispatched', 'started'].includes(view.status) || view.paused_at || view.retry?.stopped ||
    child.exitCode != null || child.signalCode || task.signal?.aborted || Date.now() >= window.deadline ||
    (isolated && !readonly_intact(isolated.policy, { lstatSync, realpathSync, readFileSync })))
    throw new Error('TRAE CN: the execution or desktop window is no longer active.');
  const handle = track_owned_window(window, child, task);
  prepare_window_dispatch(window, child, task, isolated?.policy);
  void watch_receipt(window, child, handle, task).catch(() => {});
  return { session_id: '', status: 'accepted', capabilities: DELIVERY, diagnostic_path: window.diagnostic_path };
}

/** Start one Windows TRAE CN window with an existing login and a fresh room turn. */
export const trae_app = { id: 'trae_app', validate, valid_executable, restricted_access: trae_restricted_access,
  software_availability, deliver, recover_turn, live_orphan_recovery: true,
  skills: (profile, options) => directory_skills(profile, {
    ...options,
    global: ['.trae-cn/skills', '.trae/skills', '.agents/skills'],
    project: ['.trae-cn/skills', '.trae/skills', '.agents/skills'],
  }) };
