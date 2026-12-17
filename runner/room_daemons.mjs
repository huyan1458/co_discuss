import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { tree_killable } from './adapters/common.mjs';
import { atomic_json } from './files.mjs';
import { process_started } from './free_runner.mjs';
import { t } from './i18n.mjs';

const ROOM_MAX = 5, TOTAL_MAX = 15, HISTORY_MAX = 60;
const MEMORY_BYTES = 64 * 1024, LOG_BYTES = 512 * 1024;
const DEFAULT_WAIT_MS = 5000, MAX_WAIT_MS = 30000, STOP_WAIT_MS = 5000;
const DEFAULT_LINES = 200, MAX_LINES = 5000, MAX_REQUEST_BYTES = 64 * 1024;
const ENDPOINT = 'room-daemons-endpoint.json';
const ADMIN_KEY = 'room-daemons-admin.json';
const ACTIVE = new Set(['running']);
export const DAEMON_ACTIONS = ['list', 'logs', 'stop', 'stop_all', 'remove', 'clear'];
export const DAEMON_LIMITS = Object.freeze({ room_max: ROOM_MAX, total_max: TOTAL_MAX });
const DAEMON_HELP = '用法：codiscuss daemon start --name NAME [--port PORT] [--ready-pattern TEXT] [--wait-ms MS] [--replace] -- COMMAND [ARGS...]，或 start --file FILE；daemon list；daemon logs ID [--lines N]；daemon stop ID';
const SERVICE_UNAVAILABLE = '讨论服务未运行或未提供后台服务控制，请先启动或更新讨论服务';
const ACCESS_DENIED = '无权执行此后台服务操作';
const SYSTEM_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'LANG', 'LC_ALL', 'TERM', 'COLORTERM']);

/** Supply the OS/user paths tools need without inheriting any CoDiscuss or provider credentials. */
export function daemon_env(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => SYSTEM_ENV.has(key.toUpperCase())));
}

/** Member actions never inherit owner or administrator privileges. */
export function authorize_daemon(action, access) {
  if (['list', 'logs'].includes(action) && ['read', 'write', 'auto', 'full', 'own'].includes(access)) return;
  if (action === 'stop' && ['write', 'auto', 'full', 'own'].includes(access)) return;
  if (action === 'start' && ['full', 'own'].includes(access)) return;
  throw new Error(t(ACCESS_DENIED));
}

function daemon_spec(raw) {
  const { name, command, args = [], port, wait_ms = DEFAULT_WAIT_MS, ready_pattern = '', replace = false } = raw;
  if (typeof name !== 'string' || !name.trim() || name.length > 100
    || typeof command !== 'string' || !command.trim() || command.includes('\0')
    || !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
    || (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    || !Number.isInteger(wait_ms) || wait_ms < 0 || wait_ms > MAX_WAIT_MS
    || typeof ready_pattern !== 'string' || Buffer.byteLength(ready_pattern) > 1024
    || typeof replace !== 'boolean') throw new Error(t('后台服务启动参数无效'));
  let url = null;
  if (raw.url !== undefined) {
    try { url = new URL(raw.url); } catch { throw new Error(t('后台服务地址须为 HTTP(S) 地址')); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(t('后台服务地址须为 HTTP(S) 地址'));
  } else if (port) url = new URL(`http://127.0.0.1:${port}`);
  const local_only = Boolean(url && (['localhost', '[::1]', '0.0.0.0', '[::]'].includes(url.hostname)
    || url.hostname.endsWith('.localhost') || url.hostname.startsWith('127.')));
  return { name: name.trim(), command, args, port: port ?? null, url: url?.href ?? null, local_only, wait_ms, ready_pattern, replace };
}

function json_read(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return fallback; }
}

function bound_tail(buffers, max) {
  let excess = buffers.bytes - max;
  if (excess <= 0) return false;
  while (excess >= buffers.chunks[0].length) excess -= buffers.chunks.shift().length;
  if (excess) buffers.chunks[0] = Buffer.from(buffers.chunks[0].subarray(excess));
  buffers.bytes = max;
  return true;
}

function byte_tail(previous, chunk, max) {
  if (chunk.length >= max) return Buffer.from(chunk.subarray(-max));
  return Buffer.concat([previous.subarray(Math.max(0, previous.length + chunk.length - max)), chunk]);
}

function kill_tree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: STOP_WAIT_MS });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

/** Crash reconciliation only targets a PID that still identifies the recorded process. */
export function reconcile_daemon(record, started = process_started, terminate = kill_tree) {
  if (!ACTIVE.has(record.status)) return false;
  const pid = record.pid;
  if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && record.process_started
    && started(pid) === record.process_started) terminate(pid);
  record.status = 'stopped';
  record.exited_at = Date.now();
  return true;
}

function descriptor(record) {
  const { site, room_id, process_started: started, truncated, updated_at, ...fields } = record;
  return fields;
}

/** Version the scoped roster, without changing its revision as a service writes logs. */
export function daemon_revision(site, room_id, records) {
  const roster = records.map(({ id, status }) => [id, status]).sort(([left], [right]) => left.localeCompare(right));
  return createHash('sha256').update(JSON.stringify([site ?? null, room_id ?? null, roster])).digest('hex');
}

function revision_error(status, code, template) {
  return Object.assign(new Error(t(template)), { status, code, error_text: { template, params: {} } });
}

/** Own the processes, their bounded combined output and the persisted PID identity records. */
export class RoomDaemons {
  constructor(home, { spawn_process = spawn, started = process_started, terminate = kill_tree, log = () => {} } = {}) {
    this.directory = join(home, 'room-daemons');
    this.file = join(this.directory, 'state.json');
    this.spawn_process = spawn_process;
    this.started = started;
    this.terminate = terminate;
    this.log = log;
    this.live = new Map();
    this.removed = new Set();
    this.closed = false;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.records = json_read(this.file, []).filter(item => /^[0-9a-f-]{36}$/.test(item.id));
    if (this.records.map(record => reconcile_daemon(record, started, terminate)).some(Boolean)) this.save();
  }

  save() { atomic_json(this.file, this.records); }

  output_path(id) { return join(this.directory, `${id}.log`); }

  in_scope(site, room_id) {
    return this.records.filter(item => (!site || item.site === site) && (!room_id || item.room_id === room_id));
  }

  list(site, room_id) {
    const records = this.in_scope(site, room_id);
    const daemons = records.map(item => room_id && site ? descriptor(item)
      : { ...descriptor(item), room_id: item.room_id, site: item.site });
    return { ok: true, daemons, limits: DAEMON_LIMITS, revision: daemon_revision(site, room_id, records) };
  }

  find(site, room_id, id) {
    const record = this.in_scope(site, room_id).find(item => item.id === id);
    if (!record) throw new Error(t('未找到此后台服务'));
    return record;
  }

  logs(record, count = DEFAULT_LINES) {
    const lines = Number(count);
    if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LINES) throw new Error(t('后台日志行数无效'));
    const path = this.output_path(record.id);
    const all = this.load_log(record.id).toString('utf8').split(/\r?\n/);
    const newline = all.at(-1) === '' ? all.pop() !== undefined : false;
    const { id, name, status, command, cwd, port, url, local_only, pid, created_by, created_by_label, updated_at } = record;
    const log = all.slice(-lines).join('\n') + (newline && all.length ? '\n' : '');
    return { ok: true, id, name, status, command, cwd, port, url, local_only, pid, created_by, created_by_label,
      log, truncated: Boolean(record.truncated || all.length > lines), updated_at: Math.max(updated_at, statSync(path, { throwIfNoEntry: false })?.mtimeMs || 0) };
  }

  load_log(id) {
    try { return readFileSync(this.output_path(id)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return Buffer.alloc(0); }
  }

  append(record, running, chunk) {
    if (!chunk.length) return;
    const memory = running.memory;
    memory.chunks.push(chunk.length <= MEMORY_BYTES ? chunk : Buffer.from(chunk.subarray(-MEMORY_BYTES)));
    memory.bytes += memory.chunks.at(-1).length;
    bound_tail(memory, MEMORY_BYTES);
    record.updated_at = Date.now();
    try {
      const path = this.output_path(record.id);
      const size = statSync(path, { throwIfNoEntry: false })?.size || 0;
      if (size + chunk.length <= LOG_BYTES) appendFileSync(path, chunk, { mode: 0o600 });
      else {
        const tail = byte_tail(this.load_log(record.id), chunk, LOG_BYTES - MEMORY_BYTES);
        writeFileSync(path, tail, { mode: 0o600 });
        if (!record.truncated) { record.truncated = true; this.save(); }
      }
    } catch (error) { this.log(error.message); }
    if (!running.ready && running.pattern && Buffer.concat(memory.chunks, memory.bytes).includes(running.pattern)) running.ready = true;
  }

  prune() {
    const excess = this.records.filter(item => !ACTIVE.has(item.status)).slice(HISTORY_MAX);
    if (!excess.length) return;
    const ids = new Set(excess.map(item => item.id));
    this.records = this.records.filter(item => !ids.has(item.id));
    for (const id of ids) rmSync(this.output_path(id), { force: true });
  }

  assert_start(scope, name) {
    if (this.closed || this.removed.has(JSON.stringify([scope.site, scope.room_id]))) throw new Error(t(SERVICE_UNAVAILABLE));
    const records = this.in_scope(scope.site, scope.room_id).filter(item => ACTIVE.has(item.status));
    if (records.some(item => item.name === name)) throw new Error(t('已有同名后台服务，使用 --replace 替换'));
    if (records.length >= ROOM_MAX || this.records.filter(item => ACTIVE.has(item.status)).length >= TOTAL_MAX)
      throw new Error(t('后台服务数量已达上限'));
  }

  async start(scope, raw) {
    const spec = daemon_spec(raw);
    const prior = this.in_scope(scope.site, scope.room_id).find(item => item.name === spec.name && ACTIVE.has(item.status));
    if (prior && spec.replace && prior.created_by === scope.created_by) await this.stop(prior);
    if (spec.port && await port_ready(spec.port)) throw new Error(t('后台服务端口已被使用'));
    this.assert_start(scope, spec.name);
    const { name, command, args, port, url, local_only } = spec;
    const record = { ...scope, cwd: scope.cwd || process.cwd(), id: randomUUID(), name,
      command: [command, ...args].map(value => /\s/.test(value) ? JSON.stringify(value) : value).join(' '),
      port, url, local_only, status: 'running', pid: null, started_at: Date.now(), exited_at: null, exit_code: null,
      error: '', truncated: false, updated_at: Date.now() };
    this.records.unshift(record);
    this.prune();
    const running = this.launch(record, spec);
    await this.wait_ready(running, spec);
    const ok = record.status === 'running' && (spec.wait_ms === 0 || running.ready);
    const error = record.error || (ok ? '' : record.status === 'running' ? t('等待后台服务就绪超时') : t('后台服务启动后立即退出'));
    return { ok, ...descriptor(record), error, ready: running.ready };
  }

  launch(record, spec) {
    const running = { memory: { chunks: [], bytes: 0 }, pattern: Buffer.from(spec.ready_pattern), ready: false, stop: false };
    try {
      const child = this.spawn_process(spec.command, spec.args, { cwd: record.cwd, env: daemon_env(), windowsHide: true,
        detached: process.platform !== 'win32', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      running.child = process.platform === 'win32' ? tree_killable(child) : child;
      this.live.set(record.id, running);
      running.done = new Promise(resolve => child.once('close', code => {
        try { this.finish(record, running, code); } catch (error) { this.log(error.message); }
        resolve();
      }));
      child.on('error', error => { record.error = error.message; });
      if (process.platform !== 'win32') child.once('exit', () => {
        if (record.pid && !running.stop) this.terminate(record.pid);
      });
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => this.append(record, running, chunk));
      record.pid = child.pid ?? null;
      record.process_started = child.pid ? this.started(child.pid) : '';
      this.save();
    } catch (error) {
      record.error = error.message;
      if (running.child?.pid) this.terminate(running.child.pid);
      if (!running.child) this.finish(record, running, null);
    }
    return running;
  }

  finish(record, running, code) {
    this.live.delete(record.id);
    record.exit_code = code;
    record.exited_at = record.updated_at = Date.now();
    record.status = running.stop ? 'stopped' : code === 0 ? 'exited' : 'failed';
    this.save();
  }

  async wait_ready(running, spec) {
    const deadline = Date.now() + spec.wait_ms;
    while (running.child && !running.ready && running.child.exitCode === null && running.child.signalCode === null && Date.now() < deadline) {
      if (running.pattern.length === 0 && spec.port && await port_ready(spec.port)) { running.ready = true; break; }
      await delay(Math.min(40, Math.max(0, deadline - Date.now())));
    }
    if (!running.ready && !running.pattern.length && !spec.port && running.child?.exitCode === null
      && running.child.signalCode === null) running.ready = true;
    if (running.child && (running.child.exitCode !== null || running.child.signalCode !== null || !running.child.pid))
      await Promise.race([running.done, delay(80, undefined, { ref: false })]);
  }

  async stop(record) {
    const running = this.live.get(record.id);
    if (!running || !ACTIVE.has(record.status)) return false;
    if (!running.stop) {
      running.stop = true;
      if (record.pid) {
        if (process.platform === 'win32') running.child.kill();
        else this.terminate(record.pid);
      }
    }
    const stopped = await Promise.race([running.done.then(() => true), delay(STOP_WAIT_MS, false, { ref: false })]);
    if (!stopped) { running.stop = false; throw new Error(t('后台服务尚未确认关闭')); }
    return true;
  }

  async stop_all(site, room_id) {
    const stopped = await Promise.all(this.in_scope(site, room_id).map(item => this.stop(item)));
    const { daemons, revision } = this.list(site, room_id);
    return { ok: true, stopped: stopped.filter(Boolean).length, daemons, revision };
  }

  /** Forget one finished service and its log; a running one must be stopped first. */
  remove(record) {
    if (ACTIVE.has(record.status)) throw new Error(t('运行中的后台服务须先关闭再删除'));
    this.records = this.records.filter(item => item !== record);
    this.save();
    rmSync(this.output_path(record.id), { force: true });
  }

  /** Forget every finished service of the room and their logs, leaving running ones untouched. */
  clear(site, room_id) {
    const items = this.in_scope(site, room_id).filter(item => !ACTIVE.has(item.status));
    if (items.length) {
      this.records = this.records.filter(item => !items.includes(item));
      this.save();
      for (const item of items) rmSync(this.output_path(item.id), { force: true });
    }
    const { daemons, revision } = this.list(site, room_id);
    return { ok: true, removed: items.length, daemons, revision };
  }

  async destroy(site, room_id) {
    this.removed.add(JSON.stringify([site, room_id]));
    await this.stop_all(site, room_id);
    const items = this.in_scope(site, room_id);
    this.records = this.records.filter(item => !items.includes(item));
    this.save();
    for (const item of items) rmSync(this.output_path(item.id), { force: true });
  }

  async close() {
    this.closed = true;
    await this.stop_all();
  }
}

async function port_ready(port) {
  const { createConnection } = await import('node:net');
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.setTimeout(150).once('timeout', () => finish(false)).once('error', () => finish(false)).once('connect', () => finish(true));
  });
}

/** Dispatch validated owner/admin actions or enforce a member's room and service ownership. */
export async function daemon_action(daemons, scope, { action, id, lines, spec, revision }) {
  const { site, room_id, access, created_by } = scope;
  if (access) authorize_daemon(action, access);
  else if (!DAEMON_ACTIONS.includes(action)) throw new Error(t(ACCESS_DENIED));
  if (action === 'list') return daemons.list(site, room_id);
  if (action === 'stop_all' || action === 'clear') {
    if (typeof revision !== 'string' || !revision.trim())
      throw revision_error(400, 'daemon_revision_required', action === 'clear'
        ? '清空前须先读取后台服务列表并提供名单版本' : '全部关闭前须先读取后台服务列表并提供名单版本');
    if (revision !== daemon_revision(site, room_id, daemons.in_scope(site, room_id)))
      throw revision_error(409, 'daemon_revision_conflict', '后台服务名单已变化，请刷新后重试');
    // No await between comparing the revision and selecting the services to stop or forget.
    return action === 'clear' ? daemons.clear(site, room_id) : daemons.stop_all(site, room_id);
  }
  if (action === 'start') {
    const { access: level, ...identity } = scope;
    return daemons.start(identity, spec);
  }
  const record = daemons.find(site, room_id, id);
  if (action === 'logs') return daemons.logs(record, lines);
  if (access && record.created_by !== created_by) throw new Error(t(ACCESS_DENIED));
  if (action === 'remove') {
    daemons.remove(record);
    const { daemons: updated, revision: next } = daemons.list(site, room_id);
    return { ok: true, id, removed: 1, daemons: updated, revision: next };
  }
  await daemons.stop(record);
  const { daemons: updated, revision: next } = daemons.list(site, room_id);
  return { ok: true, id, status: 'stopped', daemons: updated, revision: next };
}

async function request_body(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw new Error(t('后台服务请求过大'));
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** A loopback endpoint owned by the service; callers present a member, room owner or private admin credential. */
export async function daemon_control(home, daemons, authenticate) {
  const key = randomUUID();
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/daemon' || request.headers.origin
        || request.headers['content-type'] !== 'application/json') { response.writeHead(404).end(); return; }
      const input = await request_body(request);
      const scope = request.headers.authorization === `Bearer ${key}`
        ? { room_id: input.room_id || null } : await authenticate(input);
      const result = await daemon_action(daemons, scope, input);
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    } catch (error) {
      const status = error.error_text && error.status === 409 ? 409 : 400;
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        error: error.message, error_text: error.error_text, code: error.error_text ? error.code : undefined,
      }));
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const endpoint = join(home, ENDPOINT), secret = join(home, ADMIN_KEY);
  try {
    atomic_json(secret, key);
    atomic_json(endpoint, { port: server.address().port, pid: process.pid, started: process_started(process.pid) });
  } catch (error) { server.close(); throw error; }
  return async () => {
    server.close();
    server.closeAllConnections();
    rmSync(endpoint, { force: true });
    rmSync(secret, { force: true });
    await daemons.close();
  };
}

/** Send a command to the service without starting another service or passing credentials on the process command line. */
export async function daemon_request(home, input, { admin = false } = {}) {
  const { port, pid, started } = json_read(join(home, ENDPOINT), null) || {};
  const key = admin ? json_read(join(home, ADMIN_KEY), null) : null;
  if (!port || !Number.isSafeInteger(pid) || pid <= 1 || !started || process_started(pid) !== started || (admin && !key))
    throw new Error(t(SERVICE_UNAVAILABLE));
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/daemon`, { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(input), signal: AbortSignal.timeout(MAX_WAIT_MS + 25_000) });
  } catch { throw new Error(t(SERVICE_UNAVAILABLE)); }
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error_text ? t(result.error_text.template, result.error_text.params) : result.error);
    if (result.code && result.error_text)
      Object.assign(error, { status: response.status, http_status: response.status, code: result.code, error_text: result.error_text, details: {} });
    throw error;
  }
  return result;
}

/** Parse the member command; the resident service independently checks its execution and access tier. */
export async function daemon_cli(home, args, access) {
  const split = args.indexOf('--');
  const { values, positionals } = parseArgs({ args: split < 0 ? args : args.slice(0, split), allowPositionals: true, options: {
    file: { type: 'string' }, name: { type: 'string' }, port: { type: 'string' }, lines: { type: 'string' },
    'ready-pattern': { type: 'string' }, 'wait-ms': { type: 'string' }, replace: { type: 'boolean' },
    'access-file': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const [action, id, ...rest] = positionals;
  if (!action || action === 'help' || values.help) return { help: t(DAEMON_HELP) };
  if (!access || access.transport === 'external' || !access.member || !access.token) throw new Error(t(ACCESS_DENIED));
  const identity = { site: access.site, room: access.room, member: access.member, token: access.token, execution_id: access.execution_id };
  if (action === 'start' && (!id || split < 0) && (!values.file || (positionals.length === 1 && split < 0))) {
    const [command, ...command_args] = split < 0 ? [id, ...rest] : args.slice(split + 1);
    const spec = values.file ? daemon_spec_file(values.file, access.file_scope) : { command, args: command_args, name: values.name,
      ...(values.port === undefined ? {} : { port: Number(values.port) }),
      ...(values['wait-ms'] === undefined ? {} : { wait_ms: Number(values['wait-ms']) }),
      ready_pattern: values['ready-pattern'], replace: values.replace };
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error(t('后台服务启动参数无效'));
    return daemon_request(home, { action, member_access: identity, spec });
  }
  if (split < 0 && !rest.length && ((action === 'list' && !id) || (['logs', 'stop'].includes(action) && id)))
    return daemon_request(home, { action, member_access: identity, id, lines: values.lines });
  throw new Error(t(DAEMON_HELP));
}

function daemon_spec_file(file, scope) {
  const path = realpathSync(file);
  if (scope && !(scope.read || []).some(root => {
    try {
      const local = relative(realpathSync(root), path);
      return !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep);
    } catch { return false; }
  })) throw new Error(t(ACCESS_DENIED));
  if (statSync(path).size > MAX_REQUEST_BYTES) throw new Error(t('后台服务请求过大'));
  return json_read(path, null);
}
