import { fork, spawn, spawnSync } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

import { free_task_files, member_runtime, request_attachments } from '../free_runner.mjs';
import { deliver_task, recover_turn } from './index.mjs';
import { create_trae_app_bridge, trae_app_receipt, trae_window_stage } from './trae_app.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const RUNTIME = join(REPO, '.test-tmp');
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';
const PROBE_PREFIX = 'trae-app-';
const DEADLINE_MS = 240_000;
const STOP_WAIT_MS = 20_000;
const WINDOW_EXIT_MS = 45_000;
const BACKEND = `
import random
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from backend.server import DiscussionHandler, DiscussionServer, init_database

class ProbeHandler(DiscussionHandler):
    def read_payload(self, *args, **kwargs):
        payload = super().read_payload(*args, **kwargs)
        if sys.argv[2] == "host" and self.path.split("?")[0].endswith("/messages") and payload.get("author") == "TRAE":
            allowed = {"author", "submitted_by", "source", "kind", "text", "submission_id", "execution_id",
                       "session_id", "session_client", "reply_to", "summary"}
            if set(payload) - allowed or not payload.get("execution_id") or "@" in payload.get("text", ""):
                raise ValueError("Fixture host can only answer its own execution.")
        return payload

    def send_response(self, code, message=None):
        url = urlsplit(self.path)
        path = url.path
        execution = parse_qs(url.query).get("execution_id", [""])[0]
        if code == 200 and self.command == "GET" and "/messages/" in path:
            print(f"{path}:{execution}", flush=True)
        super().send_response(code, message)

database = Path(sys.argv[1])
init_database(database, seed=False)
for attempt in range(10):
    try:
        # Node fetch blocks some low ports that the OS can otherwise assign.
        server = DiscussionServer(("127.0.0.1", random.randrange(49152, 65536)), database)
    except OSError:
        if attempt == 9:
            raise
    else:
        break
server.RequestHandlerClass = ProbeHandler
server.local_site = False
with server:
    print(server.server_port, flush=True)
    server.serve_forever()
`;
const APP_ENVIRONMENT = ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'SystemRoot', 'SystemDrive', 'ComSpec', 'PATH', 'PATHEXT', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'USERDOMAIN', 'OS', 'windir'];

/** Allocate only a dedicated probe project, extension and desktop profile under the repository's scratch area. */
function probe_paths(name) {
  if (!new RegExp(`^${PROBE_PREFIX}[a-z0-9-]+$`).test(name || '')) throw new Error('Expected a trae-app-NAME probe directory.');
  mkdirSync(RUNTIME, { recursive: true });
  const runtime = realpathSync(REPO);
  if (realpathSync(RUNTIME) !== join(runtime, '.test-tmp')) throw new Error('Probe scratch area is redirected.');
  const directory = join(runtime, '.test-tmp', name);
  const paths = { directory, project: join(directory, 'project'), profile: join(directory, 'profile'),
    extensions: join(directory, 'extensions'), temp: join(directory, 'temp'), extension: join(directory, 'development') };
  for (const path of Object.values(paths)) {
    mkdirSync(path, { recursive: true });
    if (realpathSync(path) !== path) throw new Error('Probe directory is redirected.');
  }
  return paths;
}

/** Inherit operating-system settings and PATH, excluding this runner's access and site environment. */
function probe_environment(paths) {
  const env = Object.fromEntries(APP_ENVIRONMENT.filter(name => process.env[name]).map(name => [name, process.env[name]]));
  return { ...env, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp,
    DISCUSS_SERVICE_HOME: join(paths.directory, 'service'), PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' };
}

/** Start a transient loopback-only CoDiscuss backend with a new database. */
async function start_fixture(paths, env) {
  const database = join(paths.directory, `room-${randomUUID()}.sqlite3`);
  const child = spawn(PYTHON, ['-u', '-c', BACKEND, database, scenario], { cwd: REPO, env, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const ready = new AbortController();
  const timeout = setTimeout(() => ready.abort(), 10_000);
  try {
    const [port] = await Promise.race([
      once(lines, 'line', { signal: ready.signal }),
      once(child, 'close', { signal: ready.signal }).then(() => { throw new Error('Loopback fixture exited before startup.'); }),
    ]);
    if (!/^\d+$/.test(port)) throw new Error('Invalid loopback fixture port.');
    const reads = new Set();
    lines.on('line', path => reads.add(path));
    return { reads, site: `http://127.0.0.1:${port}`, close: () => child.kill() };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timeout);
    ready.abort();
    child.once('close', () => lines.close());
  }
}

/** Keep one room, project and member for both requests. */
async function make_room(site, paths, project_access) {
  const owner = randomUUID();
  const token = randomUUID();
  const call = async (route, data, credential = owner) => {
    const response = await fetch(site + route, { signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': Buffer.isBuffer(data) ? 'image/png' : 'application/json', 'X-Discussion-Token': credential },
      ...(data && { method: 'POST', body: Buffer.isBuffer(data) ? data : JSON.stringify(data) }) });
    if (!response.ok) throw new Error(`${route} returned ${response.status}: ${(await response.json()).error}`);
    return response.json();
  };
  const host = scenario === 'host';
  const room = await call('/api/rooms', { title: 'TRAE CN fixture', mode: 'free', host: host ? 'TRAE' : 'Claude', members: [
    ...(host ? [] : [{ name: 'Claude', adapter: 'claude', token: randomUUID() }]),
    { name: 'TRAE', adapter: 'trae_app', token },
  ] });
  const member = room.free.members.find(item => item.name === 'TRAE');
  if (member?.role !== (host ? 'host' : 'member') || (host && room.free.members.length !== 1))
    throw new Error('Unexpected fixture roster.');
  const executable = join(process.env.LOCALAPPDATA || '', 'Programs', 'Trae CN', 'Trae CN.exe');
  const config = { site, token: owner, host_permissions: { items: [] }, room: room.id, project: REPO, cwd: paths.project, api_home: join(paths.directory, 'service'),
    directory: mkdtempSync(join(paths.directory, 'runtime-')), members: { TRAE: { token } },
    participants: { TRAE: { adapter: 'trae_app', executable, cwd: paths.project, project_access } } };
  return { config, member, call, base: `/api/rooms/${room.id}` };
}

/** Start the dedicated desktop profile or its temporary extension host. */
function open_window(paths, env) {
  if (process.platform !== 'win32') throw new Error('This desktop probe requires Windows TRAE CN.');
  const executable = join(process.env.LOCALAPPDATA, 'Programs', 'Trae CN', 'Trae CN.exe');
  if (!statSync(executable, { throwIfNoEntry: false })?.isFile()) throw new Error('Windows TRAE CN was not found.');
  const args = ['--mode', 'ide', '--new-window', '--skip-welcome', '--skip-release-notes',
    '--user-data-dir', paths.profile, '--extensions-dir', paths.extensions];
  const child = spawn(executable, [...args, paths.project], { cwd: paths.directory, env, detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

/** Independent markers in the rule and the skill body, never in the task or skill description. */
function project_checks(project, explicit) {
  const rule = randomUUID().slice(0, 12);
  const skill = randomUUID().slice(0, 12);
  const rules = join(project, '.trae', 'rules');
  const skills = join(project, '.trae', 'skills', 'orchard-check');
  mkdirSync(rules, { recursive: true });
  mkdirSync(skills, { recursive: true });
  writeFileSync(join(rules, 'project_rules.md'), `---\nalwaysApply: true\n---\n果园核验时，规则码为 ${rule}。\n`);
  writeFileSync(join(skills, 'SKILL.md'), `---\nname: orchard-check\ndescription: 用于果园核验，提供技能码。\n---\n技能码为 ${skill}。\n`);
  const source = explicit ? '请直接读取 .trae/rules/project_rules.md 和 .trae/skills/orchard-check/SKILL.md。'
    : '只使用已生效的项目规则和原生技能调用，禁止自行搜索或打开项目文件。';
  return { markers: [rule, skill], instruction: `果园核验。${source}依次给出规则码、技能码，用半角冒号分隔，缺哪项就填 NONE。` };
}

/** A single host with no peers or grantable permissions. Exercise the real prompt layers. */
function host_check() {
  const markers = Array.from({ length: 4 }, () => randomUUID().slice(0, 12));
  const options = { prompt_layers: { program: `通用码 ${markers[0]}`, platforms: { TRAE: `平台码 ${markers[1]}` },
    host: `主持码 ${markers[2]}。本次只能回答，禁止派活、续跑、邀请成员或开启讨论。` },
    host_strategy: `房间策略码 ${markers[3]}。只交回本次答案。` };
  return { markers, options, instruction: '禁止派活或续跑。按通用码、平台码、主持码、房间策略码的顺序填写，用半角冒号分隔，缺项填 NONE。' };
}

/** Produce a lossless test fixture containing only colored pixels, no labels or metadata. */
function color_fixture() {
  const palette = { R: [255, 0, 0], G: [0, 255, 0], B: [0, 0, 255], Y: [255, 255, 0] };
  const colors = Object.keys(palette);
  const sequence = [];
  while (sequence.length < 6) {
    const color = colors[randomInt(colors.length)];
    if (color !== sequence.at(-1)) sequence.push(color);
  }
  const size = 96;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size * sequence.length);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), ...sequence.map(key => Buffer.alloc(size * 3, Buffer.from(palette[key])))]);
  const chunk = (name, data) => {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(name, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  };
  const pixels = Buffer.concat(Array(size).fill(row));
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
  return { png, markers: [sequence.join('')], instruction: '请通过图片查看工具打开 [图片 #1] 的本机副本。'
    + '从左到右写六个色块的字母，红 R、绿 G、蓝 B、黄 Y，不加分隔。禁止代码解析或猜测，无法看图填 NONE。' };
}

/** Keep native discovery, explicit reads, visual inspection and prompt delivery independent. */
function scenario_check(scenario, project, round) {
  if (scenario === 'host') return host_check();
  if (scenario === 'image') return color_fixture();
  if (scenario === 'native' || scenario === 'files') return project_checks(project, scenario === 'files');
  const left = randomInt(100, 1000);
  const right = randomInt(11, 100);
  return { instruction: `计算 ${left} ${round === 1 ? '+' : '-'} ${right}。`, markers: [],
    calculate: () => round === 1 ? left + right : left - right };
}

/** Put each question only in the temporary room. Never send a prepared answer. */
async function ask(room, round) {
  const { call, base, member, config } = room;
  const tag = randomUUID().slice(0, 8);
  const check = scenario_check(scenario, config.cwd, round);
  const text = scenario === 'stop' ? '本轮测试停止。请在思考中逐个计算 100 至 999 的平方，不调用其他工具，不提交回答，等待打断。'
    : check.instruction + `正文只写 ${tag} 后接一个半角冒号和${check.calculate ? '十进制结果' : '上述答案'}，中间无空格。`
    + `将正文写入任务 draft_directory 下的 ${tag}.md，用任务 cli 直接执行 message post --body-file 提交该文件一次。禁止批处理或代交，不改项目。`;
  const upload = check.png && await call(`${base}/attachments?actor=${encodeURIComponent('用户')}&file_name=sample.png&submission_id=${randomUUID()}`, check.png);
  const { message } = await call(`${base}/messages`, { author: '用户', text, to: [member.name], submission_id: randomUUID(),
    ...(upload && { attachment_ids: [upload.attachment.id] }) });
  const execution = await call(`${base}/executions`, { member_id: member.id, client_id: randomUUID() });
  if (execution.requests?.length !== 1 || execution.requests[0].message_id !== message.id)
    throw new Error('Execution does not point to this mention.');
  const attachments = upload ? await request_attachments(config, execution, member_runtime(config, member.name), false) : [];
  if (upload && (attachments.length !== 1 || !attachments[0].path || !readFileSync(attachments[0].path).equals(check.png)))
    throw new Error('Room image or downloaded bytes mismatch.');
  const task = free_task_files(config, member, execution, {}, { attachments, ...check.options });
  const api_context = { site: config.site, room: config.room, member: member.name, role: member.role,
    mode: 'free', home: config.api_home, token: config.members.TRAE.token, execution_id: execution.id };
  return { task, api_context, text, tag, question: message.id, route: `${base}/executions/${execution.id}`,
    check, expected: () => `${tag}:${check.calculate ? check.calculate() : check.markers.join(':')}` };
}

/** Check the production task before it reaches the desktop or the offline CLI. */
function check_task(turn, config) {
  const { task, tag, question } = turn;
  const raw = readFileSync(task.task_path, 'utf8');
  const data = JSON.parse(raw);
  if (turn.check.markers.some(marker => raw.includes(marker) || turn.text.includes(marker) ||
      task.prompt.includes(marker) !== (scenario === 'host'))) throw new Error('Marker source mismatch.');
  if (scenario === 'host' && (data.role !== 'host' || !data.skills.some(path => path.includes('discuss-host')) ||
      data.host_permissions?.length)) throw new Error('Unexpected host skills or permissions.');
  if (scenario === 'image' && (!data.attachments?.[0]?.path || !task.prompt.includes('sample.png')))
    throw new Error('Missing local image reference.');
  if (raw.includes(tag) || task.prompt.includes(tag) || data.request_messages[0] !== question ||
      data.cwd !== config.cwd || data.project_access !== config.participants.TRAE.project_access ||
      data.access_env !== 'DISCUSS_ACCESS_FILE' || data.execution_id !== turn.api_context.execution_id ||
      !data.skills.some(path => path.endsWith('SKILL.md')) || !data.skills.every(path => statSync(path).isFile()))
    throw new Error('Unexpected task content, identity, permission or skill paths.');
}

/** Read with the bound CLI only. Release the unanswered request without posting for TRAE. */
async function offline_read(room, turn, env) {
  const args = ['message', 'view', String(turn.question)];
  const windows = process.platform === 'win32';
  const cli = spawnSync(windows ? 'cmd.exe' : PYTHON, windows
    ? ['/d', '/c', 'codiscuss.cmd', ...args] : [join(REPO, 'runner', 'discuss.py'), ...args],
  { cwd: room.config.cwd, env: { ...env, DISCUSS_ACCESS_FILE: turn.task.access_path },
    windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (cli.status !== 0 || JSON.parse(cli.stdout).data.text !== turn.text)
    throw new Error(`Bound CLI read failed (exit ${cli.status}).`);
  if (scenario === 'stop') return offline_stop(room, turn);
  await room.call(turn.route, { action: 'fail', reason: 'Offline read-only fixture, no model invoked.' });
}

/** Cross-check the server receipt, persisted message and the participant's own draft. */
async function check_answer(room, turn, view) {
  const expected = turn.expected();
  const receipt = trae_app_receipt(view, turn.api_context.execution_id);
  if (!receipt) throw new Error('Missing bound receipt.');
  const reply = await room.call(`${room.base}/messages/${receipt.message_id}`);
  const digest = createHash('sha256').update(reply.text).digest('hex');
  if (!trae_app_receipt(view, turn.api_context.execution_id, digest)) throw new Error('Answer digest mismatch.');
  if (reply.author !== room.member.name || reply.source !== 'cli' || reply.execution_id !== receipt.execution_id ||
      reply.request_message_id !== turn.question || !reply.text.startsWith(turn.tag + ':') || reply.id !== receipt.message_id)
    throw new Error('Answer source, execution, request or body mismatch.');
  const draft = join(turn.task.draft_directory, turn.tag + '.md');
  if (readFileSync(draft, 'utf8').trim() !== reply.text) throw new Error('Draft body mismatch.');
  if (turn.check.calculate && reply.text !== expected) throw new Error('Incorrect calculation.');
  const fields = reply.text.split(':').slice(1);
  const keys = scenario === 'host' ? ['program', 'platform', 'host', 'strategy'] : scenario === 'image' ? ['colors'] : ['rule', 'skill'];
  const matches = Object.fromEntries(turn.check.markers.map((marker, index) => [keys[index], fields[index] === marker]));
  return turn.check.calculate ? receipt : { ...receipt, matches, exact: reply.text === expected };
}

/** Use the normal adapter without taking over or terminating any existing desktop process. */
async function live_turn(room, turn, reads, signal) {
  const { task, api_context, question } = turn;
  const action = turn.check.calculate ? '自行计算并按题意' : '按题意';
  const prompt = task.prompt + `\n先读任务文件和成员技能，再直接运行 codiscuss.cmd message view ${question} 读题，${action}直接用 CLI 交回。不要使用批处理脚本。`;
  let failure;
  let closed = false;
  const result = await deliver_task(task.profile, {}, { ...task, prompt, api_context, signal,
    on_process: handle => handle.once('close', () => { closed = true; }),
    on_failure: reason => { failure = reason; } });
  const deadline = Date.now() + DEADLINE_MS;
  try {
    while (Date.now() < deadline) {
      const view = await room.call(turn.route, null, api_context.token);
      if (view.status === 'completed') {
        const receipt = await check_answer(room, turn, view);
        // Keep the adapter's receipt watcher alive until the owned window has exited.
        const until = Date.now() + WINDOW_EXIT_MS;
        while (!closed && Date.now() < until) await delay(250);
        if (!closed) throw new Error('Reply verified but the dedicated window did not exit.');
        return { ...receipt, window: 'closed' };
      }
      if (failure || view.delivery?.last_submission?.outcome === 'rejected' || !['started', 'dispatched'].includes(view.status))
        throw new Error(failure || `Execution ${view.status}, submission ${view.delivery?.last_submission?.outcome}`);
      await delay(750);
    }
    throw new Error('Timed out waiting for a bound reply.');
  } catch (error) {
    const read = reads.has(`${room.base}/messages/${question}:${api_context.execution_id}`);
    throw new Error(`${error.message} window=${trae_window_stage(result.diagnostic_path)} read=${read}`);
  }
}

/** The production bridge returns "ended" for a natural finish. Record only its return value,
 * in the disposable extension, without recording command arguments or the session ID. */
function observe_stop(file, args, options) {
  const entry = join(options.cwd, 'development', 'main.cjs');
  const source = readFileSync(entry, 'utf8');
  if (!source.includes('function create_trae_app_bridge(')) throw new Error('Unexpected probe extension.');
  appendFileSync(entry, `
const original_bridge = create_trae_app_bridge;
create_trae_app_bridge = (...args) => {
  const bridge = original_bridge(...args);
  const stop = bridge.request_stop;
  bridge.request_stop = async () => {
    const result = await stop();
    report('probe-stop-' + result);
    return result;
  };
  return bridge;
};
`);
  return spawn(file, args, options);
}

function stages(record) {
  const path = join(record.directory, 'development', 'stage.log');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split(/\r?\n/) : [];
}

function require_one_send(record) {
  const log = stages(record);
  if (log.filter(stage => stage === 'send-invoked').length !== 1) throw new Error('Expected exactly one native send.');
  return log;
}

/** Only the owner of this disposable server interrupts the reserved fixture member. */
async function cancel_execution(room, turn) {
  await room.call(turn.route, { action: 'delivery', stoppable: true, progress: true });
  const active = (await room.call(room.base)).free.executions.find(item => item.id === turn.api_context.execution_id);
  if (!active?.capabilities?.stoppable ||
      !['dispatched', 'started'].includes(active.status)) throw new Error('Fixture execution is no longer stoppable.');
  await room.call(`${room.base}/members/${room.member.id}/interrupt`, {});
  const cancelled = await room.call(turn.route);
  if (cancelled.status !== 'cancelled' || cancelled.delivery?.last_submission?.outcome === 'accepted')
    throw new Error('Server cancellation not confirmed.');
}

async function confirm_stopped(room, turn) {
  await room.call(turn.route, { action: 'stopped', result: 'stopped' });
  const view = await room.call(turn.route);
  const card = (await room.call(room.base)).free.executions.find(item => item.id === turn.api_context.execution_id);
  if (view.status !== 'cancelled' || card?.stop_result !== 'stopped' || view.delivery?.last_submission?.outcome === 'accepted')
    throw new Error('Unexpected final stop result.');
}

/** Use the capability callback, then let the production watchers observe the server cancellation. */
async function stop_turn(room, turn, signal) {
  let ready = false;
  let record;
  let failure;
  const prompt = turn.task.prompt + '\n这是停止验收。请读题并持续推理，等待房间打断。不要提交回答、执行其他操作或改动文件。';
  await deliver_task(turn.task.profile, {}, { ...turn.task, prompt, api_context: turn.api_context, signal,
    on_stoppable: value => { ready = value; }, on_recovery: value => { record = value; },
    on_failure: reason => { failure = reason; } }, observe_stop);
  const deadline = Date.now() + WINDOW_EXIT_MS;
  while (!ready && Date.now() < deadline && !failure) {
    if (['session-idle', 'send-unknown', 'session-changed', 'send-auth'].includes(stages(record).at(-1))) break;
    await delay(150);
  }
  if (!ready || failure) throw new Error(failure || `No confirmed stop target: ${stages(record).at(-1)}`);
  const prior = require_one_send(record);
  if (!prior.includes('send-returned') || !prior.includes('stop-ready') || prior.includes('stop-issued'))
    throw new Error('Unexpected pre-cancellation state.');
  await cancel_execution(room, turn);
  const until = Date.now() + STOP_WAIT_MS;
  while (Date.now() < until && !stages(record).includes('stop-confirmed')) await delay(200);
  const log = require_one_send(record);
  const sent = log.indexOf('probe-stop-sent');
  if (sent < prior.length || sent !== log.lastIndexOf('probe-stop-sent') || log.indexOf('stop-issued') <= sent ||
      log.indexOf('stop-confirmed') <= log.indexOf('stop-issued') || log.includes('stop-unconfirmed'))
    throw new Error(`No confirmed native stop after cancellation: ${log.slice(-6).join(',')}`);
  const state = await recover_turn('trae_app', record);
  if (!state.exact || state.status !== 'stopped') throw new Error('No exact stopped journal.');
  await confirm_stopped(room, turn);
  return { server: 'cancelled', native: 'stop-confirmed', sends: 1, window: 'manual-close' };
}

/** Exercise the real server and bridge against a simulated running session, never a desktop. */
async function offline_stop(room, turn) {
  const session_id = randomUUID();
  let current = '';
  let running = true;
  const commands = {
    'icube.chat.getCurrentSessionId': () => current,
    'icube.chat.sendToAgentNonBlocking': () => { current = session_id; return { sessionId: current }; },
    'icube.chat.getSessionRunningStatus': () => running ? 'Running' : 'WaitingInput',
    'icube.chat.stopSession': target => {
      if (target.sessionId !== session_id || !running) throw new Error('Incorrect simulated stop.');
      running = false;
    },
  };
  const bridge = create_trae_app_bridge({ getCommands: () => Object.keys(commands),
    executeCommand: (name, ...args) => commands[name](...args) }, { single_turn: true });
  await bridge.deliver(turn.task.prompt);
  if (!await bridge.can_stop()) throw new Error('Simulated session is not bound.');
  await cancel_execution(room, turn);
  if (await bridge.request_stop() !== 'sent' || await bridge.status() !== 'WaitingInput' ||
      await bridge.request_stop() !== 'ended') throw new Error('Simulated stop or natural end mismatch.');
  await confirm_stopped(room, turn);
  return { server: 'cancelled', simulated: 'stopped' };
}

/** Throwaway dispatcher. The actual desktop is detached. Only the recovery record goes back. */
async function dispatch_once() {
  const [task] = await once(process, 'message');
  let record;
  if (mode === 'offline') {
    // Simulate only the surviving process identity for a pending recovery, with no reply.
    record = { kind: 'trae_window', nonce: randomUUID(), pid: process.ppid, finish_by: Date.now() + DEADLINE_MS,
      directory: mkdtempSync(join(task.member_directory, 'trae-window-')) };
    mkdirSync(join(record.directory, 'development'));
    writeFileSync(join(record.directory, 'development', 'stage.log'), 'send-invoked\nsend-returned\n');
  } else {
    await deliver_task(task.profile, {}, { ...task, on_recovery: value => { record = value; } });
    const until = Date.now() + WINDOW_EXIT_MS;
    while (!stages(record).includes('send-returned') && Date.now() < until) {
      if (['send-auth', 'send-unknown', 'activation-error', 'handoff-revoked'].includes(stages(record).at(-1))) break;
      await delay(100);
    }
    if (!require_one_send(record).includes('send-returned')) throw new Error(`Send not bound: ${stages(record).at(-1)}`);
  }
  process.send(record, error => process.exit(error ? 1 : 0));
}

/** The observer never launches a replacement desktop and never receives the owner's credentials from the dispatcher. */
async function exit_dispatcher(turn, env) {
  const child = fork(fileURLToPath(import.meta.url), process.argv.slice(2), {
    env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [],
  });
  const { profile, member_directory, directory, participant, access_path, prompt } = turn.task;
  let record;
  child.once('message', value => { record = value; });
  const exited = once(child, 'exit');
  child.send({ profile, member_directory, directory, participant, access_path, api_context: turn.api_context,
    prompt: prompt + `\n先读任务文件和技能，再用 codiscuss.cmd message view ${turn.question} 读题，自行计算，按题意提交一次。` });
  const [code] = await exited;
  if (code !== 0 || !record) throw new Error('Dispatcher exited without a recovery record.');
  return record;
}

function desktop_exited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

/** A late answer must arrive after dispatcher exit, while only the extension can mark the receipt. */
async function restart_turn(room, turn, env) {
  const record = await exit_dispatcher(turn, env);
  const pending = await recover_turn('trae_app', record);
  const view = await room.call(turn.route);
  if (!pending.exact || pending.status !== 'pending' || !['dispatched', 'started'].includes(view.status))
    throw new Error('No active pending execution after dispatcher exit. Late receipt not tested.');
  require_one_send(record);
  if (mode === 'offline') {
    await offline_read(room, turn, env);
    return { dispatcher: 'exited', simulated: 'pending' };
  }
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline) {
    const recovered = await recover_turn('trae_app', record);
    if (!recovered.exact || !['pending', 'completed'].includes(recovered.status))
      throw new Error(`Original execution recovery: ${recovered.status}, stage=${stages(record).at(-1)}`);
    if (recovered.status === 'completed') {
      const receipt = await check_answer(room, turn, await room.call(turn.route));
      const until = Date.now() + WINDOW_EXIT_MS;
      while (!desktop_exited(record.pid) && Date.now() < until) await delay(300);
      const log = require_one_send(record);
      if (!log.includes('closing-window') || !desktop_exited(record.pid) ||
          existsSync(join(record.directory, `access-${record.nonce}.json`)))
        throw new Error(`Late reply verified but window cleanup incomplete: ${log.at(-1)}`);
      return { ...receipt, dispatcher: 'exited', recovery: 'pending-to-completed', sends: 1, window: 'closed' };
    }
    await delay(750);
  }
  throw new Error(`Timed out waiting for late receipt: ${stages(record).at(-1)}`);
}

async function run_turn(room, turn, fixture, env, signal) {
  if (scenario === 'restart') return restart_turn(room, turn, env);
  if (mode === 'offline') return offline_read(room, turn, env);
  if (scenario === 'stop') return stop_turn(room, turn, signal);
  return live_turn(room, turn, fixture.reads, signal);
}

/** A read-only run must never fall back to full access. */
async function verify(paths, env, mode, project_access) {
  const fixture = await start_fixture(paths, env);
  const rounds = [];
  try {
    const project = mkdtempSync(join(paths.directory, 'project-'));
    const room = await make_room(fixture.site, { ...paths, project }, project_access);
    for (const round of scenario === 'baseline' ? [1, 2] : [1]) {
      const turn = await ask(room, round);
      const controller = new AbortController();
      const execution_id = turn.api_context.execution_id;
      try {
        check_task(turn, room.config);
        if (rounds.some(item => item.execution_id === execution_id || item.question === turn.question))
          throw new Error('Duplicate execution or mention.');
        const receipt = await run_turn(room, turn, fixture, env, controller.signal);
        if (scenario !== 'stop' && !fixture.reads.has(`${room.base}/messages/${turn.question}:${execution_id}`)) throw new Error('No message view observed.');
        rounds.push({ question: turn.question, execution_id, ...receipt });
        console.error(JSON.stringify({ round, ...rounds.at(-1) }));
      } catch (error) {
        throw new Error(`Round ${round}, execution ${execution_id}: ${error.message}`);
      } finally {
        controller.abort();
        rmSync(turn.task.access_path, { force: true });
      }
    }
    const outcome = mode === 'offline' ? 'read-only-no-model' : scenario === 'stop' ? 'stopped' : rounds.some(item => item.exact === false) ? 'mismatch' : 'accepted';
    return { scenario, outcome, project_access, rounds };
  } finally {
    fixture.close();
  }
}

const [mode, name, flag, selected, ...extra] = process.argv.slice(2);
const consent = mode === 'verify' ? flag : undefined;
const scenario = (mode === 'offline' ? flag : selected) ?? 'baseline';
if (!['open', 'verify', 'offline'].includes(mode) || extra.length || (mode === 'open' && flag) ||
    (mode === 'offline' && selected) || !['baseline', 'native', 'files', 'image', 'host', 'stop', 'restart'].includes(scenario) ||
    (mode === 'verify' ? !['--confirm-full', '--confirm-read'].includes(consent) : consent !== undefined)) {
  throw new Error('Usage: node runner/adapters/trae_app_probe.mjs open|offline|verify trae-app-NAME [--confirm-full|--confirm-read] [baseline|native|files|image|host|stop|restart]');
}
const paths = probe_paths(name);
const env = probe_environment(paths);
if (scenario === 'restart' && process.send) await dispatch_once();
else if (mode === 'open') await once(open_window(paths, env), 'spawn');
else {
  const lock = join(paths.directory, 'active-probe');
  writeFileSync(lock, '', { flag: 'wx' });
  try {
    for (const key of Object.keys(process.env)) if (/^(DISCUSS_|CODISCUSS_)/i.test(key)) delete process.env[key];
    Object.assign(process.env, env);
    const project_access = consent === '--confirm-full' ? 'full' : 'read';
    const result = await verify(paths, env, mode, project_access);
    console.log(JSON.stringify(result));
    if (result.outcome === 'mismatch') process.exitCode = 1;
  } finally { rmSync(lock, { force: true }); }
}
