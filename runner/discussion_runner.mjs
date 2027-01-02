/** Shared room configuration, local bindings and the unified request runner CLI. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { drafts_root } from './account_space.mjs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { adapter_of, capabilities_of, close_log_worker, validate_participant } from './adapters/index.mjs';
import { adapter_profile, MAX_API_MAX_REQUESTS, same_session_family } from './adapters/profiles.mjs';
import { read_api_key } from './discussion_api.mjs';
import { close_workspace_worker } from './workspace_worker.mjs';
import { access_levels, PROJECT_ACCESS, READ_RULE } from './expert_prompts.mjs';
import { validate_scheduler } from './scheduler.mjs';
import { bind_room_workflow } from './workflows.mjs';
import { site_fetch } from './entry_client.mjs';
import { t } from './i18n.mjs';

const PYTHON_PROBE_TIMEOUT_MS = 10_000;
const PROCESS_QUERY_MS = 10_000;
const LOCK_CLOCK_SKEW_MS = 10_000;
const LOCK_IDENTITY_CACHE_MS = 5_000;
const python_paths = new Map();
const lock_identity_cache = new Map();
let self_started_cache = '';

/** Reject Windows Store launchers before probing any executable. */
function python_identity(path) {
  if (!isAbsolute(path) || (process.platform === 'win32' && /[\\/]WindowsApps[\\/]/i.test(path))) return null;
  try {
    const resolved = realpathSync.native(path);
    if (process.platform === 'win32' && /[\\/]WindowsApps[\\/]/i.test(resolved)) return null;
    accessSync(resolved, constants.X_OK);
    const stat = statSync(resolved, { bigint: true });
    return stat.isFile() ? [resolved, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join('\0') : null;
  } catch { return null; }
}

/** Enumerate traditional Windows installs and Python Install Manager runtimes without invoking its aliases. */
function installed_python_paths(env) {
  const dirs = [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Python'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'Python'), env.ProgramFiles, env.ProgramW6432];
  return dirs.filter(Boolean).flatMap(root => {
    try {
      return readdirSync(root).filter(name => /^python(?:core-)?\d/i.test(name))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(name => join(root, name, 'python.exe'));
    } catch { return []; }
  });
}

/** Discover and remember a directly runnable Python 3.10+ interpreter, never starting a WindowsApps alias. */
export function detect_python(preferred = '', { env = process.env, probe = spawnSync, force = false } = {}) {
  const search = env.PATH || env.Path || '';
  const key = JSON.stringify([preferred, search, env.LOCALAPPDATA, env.ProgramFiles, env.ProgramW6432]);
  const cached = python_paths.get(key);
  if (!force && cached && python_identity(cached.path) === cached.identity
    && python_identity(cached.command) === cached.command_identity) return cached.path;
  python_paths.delete(key);
  const windows = process.platform === 'win32';
  const names = windows ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
  const candidates = [preferred, ...search.split(delimiter).filter(Boolean)
    .flatMap(dir => names.map(name => join(dir.replace(/^"|"$/g, ''), name))), ...(windows ? installed_python_paths(env) : [])];
  for (const command of new Set(candidates)) {
    const command_identity = python_identity(command);
    if (!command_identity) continue;
    const result = probe(command, ['-I', '-S', '-X', 'utf8', '-c',
      'import sys; print("%d.%d" % sys.version_info[:2]); sys.stdout.write(sys.executable)'],
      { encoding: 'utf8', windowsHide: true, timeout: PYTHON_PROBE_TIMEOUT_MS, env });
    if (result.status !== 0) continue;
    const match = /^3\.(\d+)\r?\n([\s\S]+)$/.exec(result.stdout);
    if (!match || Number(match[1]) < 10) continue;
    const path = match[2], identity = python_identity(path);
    if (!identity || python_identity(command) !== command_identity) continue;
    python_paths.set(key, { path, identity, command, command_identity });
    return path;
  }
  throw new Error(t('未找到 Python 3.10+；安装后重试，或用 --python 指定可执行文件。'));
}

const POLL_MS = 2000;
// A room's members work in its main project directory and at most this many extra ones.
export const MAX_EXTRA_DIRECTORIES = 8;
let rg_available;
/**
 * Windows PowerShell mis-decodes UTF-8 files, so point the AI at rg when its commands can run it; free rooms and
 * discussions share it. Codex CLI puts its own bundled rg on its commands' PATH (tested 0.163), even where this
 * machine's PATH has none; other software gets the rule only when rg is installed here.
 */
export function read_rule(adapter) {
  if (process.platform !== 'win32') return '';
  rg_available ??= spawnSync('rg', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  return rg_available || capabilities_of(adapter).ripgrep ? READ_RULE : '';
}

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
/** The shared prompt for rounds bridged without named follow-ups: experts answer and question each other. */
export function peer_round_question(round) {
  return `第 ${round} 轮：先读取上一轮其他专家的最新回答，回应你不同意或需要补充的观点；被其他专家 @ 提问时优先回答，也可以 @ 某位专家提出问题。`;
}

/** Explicit per-room configuration is the only source of software paths and capabilities. */
/** Load and validate a room config, allowing unrelated stale member executables so healthy members still run. */
export function load_config(path, options = {}) {
  return validate_config(JSON.parse(readFileSync(path, 'utf8')), dirname(resolve(path)), { allow_missing_executables: true, ...options });
}

/** Keep service-managed answers outside all room credentials, logs and databases. */
export function service_drafts(home, directory) {
  return join(drafts_root(home), room_draft_key(directory));
}

/** Stable room key across project data directory changes. */
export function room_draft_key(directory) {
  return createHash('sha256').update(resolve(directory)).digest('hex');
}

/** Validate a launch draft with the same rules as a registered room configuration. */
export function validate_config(input, base_directory, options = {}) {
  const { allow_missing_executables = false, allow_missing_cwd = false, check_participants } = options;
  const enforced = new Set(check_participants || []);
  const config = structuredClone(input);
  // A saved project path goes stale when the package moves (e.g. renamed from ai_co_discuss to codiscuss); only an explicit cli_project must hold.
  const saved_project = config.project && existsSync(join(config.project, 'runner', 'discuss.py')) ? config.project : '';
  config.project = config.cli_project || saved_project || REPO_ROOT;
  const url = new URL(config.site);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('站点必须是无路径和凭据的 HTTP(S) 根地址');
  if (!/^[A-Za-z0-9_-]+$/.test(config.room ?? '') || typeof config.token !== 'string' || config.token.length < 32) throw new Error('缺少房间及本房间凭据');
  if (!config.project || !existsSync(join(config.project, 'runner', 'discuss.py'))) throw new Error('cli_project 必须指向 AI CoDiscuss 项目；省略时默认使用本仓库');
  // A free room of manual members runs here only for smart scheduling or a preset project directory, which need no local software.
  if (!config.participants || (!Object.keys(config.participants).length && !(config.scheduler || config.cwd))) throw new Error('请配置本机参与软件');
  // Drawing is the room's switch now; a room made while a member's own card named an image model keeps drawing on.
  if (config.image_generation === undefined && Object.values(config.participants || {}).some(item => item?.image_model)) config.image_generation = true;
  Object.assign(config, room_media_fields(config));
  for (const [name, participant] of Object.entries(config.participants)) {
    delete participant.image_model;
    const profile_facts = adapter_profile(participant.adapter);
    const api = profile_facts?.kind === 'api';
    if (api) {
      read_api_key(config.api_home, participant);
      for (const field of ['project_id', 'executable']) delete participant[field];
      // A level carried over from a CLI's settings is dropped; one the API profile offers goes to Pi.
      if (!profile_facts.efforts.includes(participant.effort)) delete participant.effort;
    }
    participant.cwd = participant.cwd ?? config.cwd;
    if (participant.cwd && Array.isArray(config.extra_directories) && config.extra_directories.some(item =>
      item?.access === 'read' && typeof item.path === 'string' && overlapping_directories(item.path, participant.cwd))) participant.project_access = 'read';
    participant.project_name = participant.project_name ?? config.discussion_project;
    participant.project_access = participant.project_access || config.project_access || 'read';
    // `own` is set only when the service takes over a manual member: it keeps its own session's permissions.
    if (![...PROJECT_ACCESS, 'own'].includes(participant.project_access)) throw new Error('project_access 只能为 read、write、auto 或 full');
    if (participant.project_access !== 'own' && !access_levels(participant.adapter).includes(participant.project_access)) {
      const hint = profile_facts?.unsupported_hints?.[participant.project_access];
      throw new Error(hint ? t(hint) : t('该软件不支持此项目权限档位'));
    }
    const needs_cwd = capabilities_of(participant.adapter).project;
    const skip_missing_cwd = !needs_cwd || (allow_missing_cwd && !enforced.has(name));
    if (participant.cwd && !skip_missing_cwd && !statSync(participant.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(t('工作目录不存在：{path}', { path: participant.cwd }));
    }
    const skip_missing = allow_missing_executables && !enforced.has(name)
      && profile_facts?.location === 'executable' && !existsSync(participant.executable ?? '');
    if (!api && !skip_missing) validate_participant(participant, name);
  }
  // Every room is a free-collaboration room; a configuration without member credentials predates it and is not run.
  if (![undefined, 'free'].includes(config.mode)) throw new Error('房间模式只能为 free');
  if (Object.keys(config.participants).some(name => typeof config.members?.[name]?.token !== 'string' || config.members[name].token.length < 32)) {
    throw new Error('房间配置须为每位成员保存成员凭证；旧版配置请重新接入房间');
  }
  if (config.extra_directories !== undefined) check_extra_directories(config.cwd, config.extra_directories, { exists: false });
  // A bound workflow only names a folder and which member plays which card; its content is read at each execution.
  if (config.workflow) config.workflow = bind_room_workflow({}, config.workflow).workflow;
  // How many model requests an API member's execution may make; absent means the adapter's default.
  if (config.api_max_requests !== undefined && !(Number.isInteger(config.api_max_requests)
    && config.api_max_requests >= 0 && config.api_max_requests <= MAX_API_MAX_REQUESTS)) throw new Error(`api_max_requests 须为 0–${MAX_API_MAX_REQUESTS} 的整数，0 表示不限`);
  // Smart scheduling is optional; without it every decision stays with the host.
  if (config.scheduler) config.scheduler = validate_scheduler(config.api_home, config.scheduler);
  return { ...config, mode: 'free', site: url.origin, project: resolve(config.project), directory: resolve(config.data_directory || join(base_directory, `discussion-${config.room}`)) };
}

/** Validate only the supplied room media fields, retaining the legacy enable flag. */
export function room_media_fields(input) {
  const patch = {};
  for (const field of ['image_generation', 'video_generation', 'model_generation']) {
    if (input[field] === undefined) continue;
    if (typeof input[field] !== 'boolean') throw new Error(t('{field} 须为 true 或 false', { field }));
    patch[field] = input[field];
  }
  if (input.image_mode !== undefined) {
    if (!['api', 'codex', 'both'].includes(input.image_mode)) throw new Error(t('image_mode 须为 api、codex 或 both'));
    patch.image_mode = input.image_mode;
  }
  return patch;
}

/** Whether one directory is the other or lies inside it; Windows paths compare without case. */
export function overlapping_directories(left, right) {
  const [a, b] = [left, right].map(path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
  const inside = (outer, inner) => { const rest = relative(outer, inner); return !rest.startsWith('..') && !isAbsolute(rest); };
  return inside(a, b) || inside(b, a);
}

/**
 * Check a room's extra project directories: existing folders given as absolute paths, added to a main directory, and
 * none inside another (a folder inside one already shared adds nothing and would be watched twice).
 * @param {string} cwd - the room's main project directory.
 * @param {unknown} directories - the extra directories as given.
 * @param {{exists?: boolean}} options - `exists: false` skips the existence check, so a saved room whose folder was
 *   later moved still loads (its members then work without it).
 * @returns {string[]} the directories, unchanged.
 */
export function check_extra_directories(cwd, directories, { exists = true } = {}) {
  if (!Array.isArray(directories) || directories.length > MAX_EXTRA_DIRECTORIES) throw new Error(`extra_directories 须为最多 ${MAX_EXTRA_DIRECTORIES} 个目录的列表`);
  if (directories.length && !cwd) throw new Error('添加其他项目目录前须先指定房间的项目目录');
  const seen = cwd ? [cwd] : [];
  for (const entry of directories) {
    const directory = typeof entry === 'string' ? entry : entry?.path;
    if (typeof entry !== 'string' && !['read', 'write'].includes(entry?.access)) throw new Error('项目目录权限须为 read 或 write');
    if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('项目目录须为完整绝对路径');
    if (exists && (!existsSync(directory) || !statSync(directory).isDirectory())) throw new Error(`项目目录 ${directory} 在本机不存在或不是文件夹`);
    const overlap = seen.find(other => overlapping_directories(other, directory));
    if (overlap) throw new Error(`项目目录 ${directory} 与 ${overlap} 重复或互相包含`);
    seen.push(directory);
  }
  return directories;
}

/** Send exactly one bounded website request; never follow redirects with a capability. */
export async function api(config, tail, body, token = config.token, headers = {}) {
  const response = await site_fetch(`${config.site}/api/rooms/${config.room}${tail}`, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', 'X-Discussion-Token': token, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  // A classified refusal keeps its code (e.g. `schedule_stopped`), so the caller can tell it apart without reading prose.
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}: ${result.error || '请求失败'}`),
    { status: response.status, ...(result.code ? { code: result.code } : {}),
      ...(Array.isArray(result.message_ids) ? { message_ids: result.message_ids } : {}) });
  return result;
}

/** Persistent software bindings and room metadata. */
export class DiscussionStore {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, 'runtime.sqlite3'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bindings(participant TEXT PRIMARY KEY,session_id TEXT NOT NULL);`);
  }
  /** Keep local bindings in their original room. */
  scope(config) {
    const scope = `${config.site}/${config.room}`;
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key='scope'").get()?.value;
    if (previous && previous !== scope) throw new Error('数据目录已绑定另一站点或房间；请选择独立目录');
    this.db.prepare("INSERT INTO metadata VALUES ('scope',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(scope);
  }
  /** Do not silently reuse a conversation after its software project or cwd changes. */
  context(config, allow_codex_switch = false) {
    const entries = Object.entries(config.participants).sort(([left], [right]) => left.localeCompare(right))
      .map(([name, item]) => [name, item.adapter, item.project_id || '', item.project_name || '',
        item.cwd ? resolve(item.cwd) : '', item.workdir ? resolve(item.workdir) : '', item.session_id || '']);
    const context = JSON.stringify(entries);
    const previous = this.db.prepare("SELECT value FROM metadata WHERE key='context'").get()?.value;
    if (previous === context) return;
    if (previous && previous !== context) {
      const before = JSON.parse(previous);
      const allowed = allow_codex_switch && before.length === entries.length && before.every((item, index) => {
        const next = entries[index];
        if (JSON.stringify(item) === JSON.stringify(next)) return true;
        const session = this.binding(item[0]).session_id || item[6];
        // A member working in a copy of its invited conversation keeps naming the original, so that may stay as it was.
        return item[0] === next[0] && same_session_family(item[1], next[1])
          && (next[6] === item[6] || session && next[6] === session && (!item[6] || item[6] === session))
          && JSON.stringify(item.slice(2, 6)) === JSON.stringify(next.slice(2, 6));
      });
      // Experts invited during a run only add entries; every existing binding must stay as it was.
      const added = before.every(item => entries.some(next => JSON.stringify(next) === JSON.stringify(item)));
      if (!allowed && !added) throw new Error('已绑定会话的项目、cwd 或身份配置发生变化；请暂停并使用独立运行目录重新接入');
    }
    this.db.prepare("INSERT INTO metadata VALUES ('context',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(context);
  }
  /** Resolve actual session bindings without reading unrelated conversations. */
  binding(participant) { return this.db.prepare('SELECT session_id FROM bindings WHERE participant=?').get(participant) || {}; }
  /** Commit a returned session before later notifications can use it. */
  bind(participant, session_id) { this.db.prepare('INSERT INTO bindings VALUES (?,?) ON CONFLICT(participant) DO UPDATE SET session_id=excluded.session_id').run(participant, session_id); }
  /** Release this instance's database connection. */
  close() { this.db.close(); }
}

/** Read a lock owner, distinguishing a missing file from a partial write or access error. */
export function read_runner_lock(directory) {
  try {
    const pid = Number(readFileSync(join(directory, 'runner.lock'), 'utf8'));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Permission errors are not evidence that a PID is gone. */
export function runner_pid_alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

/**
 * When a process started, as the system reports it ('' when it cannot be read): with the pid it tells a process from a
 * later one that reused the pid.
 */
export function process_started(pid) {
  const target = Number(pid);
  if (!Number.isSafeInteger(target) || target <= 0) return '';
  if (target === process.pid && self_started_cache) return self_started_cache;
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${target} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      { windowsHide: true, encoding: 'utf8', timeout: PROCESS_QUERY_MS })
    : spawnSync('ps', ['-o', 'lstart=', '-p', String(target)], { encoding: 'utf8', timeout: PROCESS_QUERY_MS });
  const started = result.status === 0 ? String(result.stdout || '').trim() : '';
  if (target === process.pid && started) self_started_cache = started;
  return started;
}

function read_lock_meta(lock_path) {
  try {
    const parsed = JSON.parse(readFileSync(`${lock_path}.meta`, 'utf8'));
    return Number.isSafeInteger(parsed?.pid) && parsed.pid > 0 && typeof parsed.started === 'string' && parsed.started
      ? { pid: parsed.pid, started: parsed.started } : null;
  } catch { return null; }
}

function write_lock_meta(lock_path, pid, started) {
  const target = `${lock_path}.meta`;
  const temp = `${target}.${pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ pid, started }), { mode: 0o600 });
    renameSync(temp, target);
  } catch {
    try { unlinkSync(temp); } catch { /* Best-effort metadata; mtime check still protects the lock. */ }
  }
}

function remove_lock_meta(lock_path) {
  try { unlinkSync(`${lock_path}.meta`); } catch (error) { if (error.code !== 'ENOENT') { /* Ignore cleanup failure. */ } }
}

/**
 * Whether a lock file still belongs to a live process rather than a later process that reused its PID.
 * Uses exact start-time metadata when present, and falls back to lock mtime for legacy plain-PID locks.
 * Fails safe (returns true) when process start time cannot be read.
 */
export function runner_lock_owner_alive(lock_path, pid, { query_started = process_started, use_cache = true } = {}) {
  if (!runner_pid_alive(pid)) return false;
  let stat;
  try { stat = statSync(lock_path); } catch (error) { return error.code !== 'ENOENT'; }
  const meta = read_lock_meta(lock_path);
  const meta_started = meta?.pid === pid ? meta.started : '';
  const cache_key = `${resolve(lock_path)}\0${pid}\0${stat.ino}\0${stat.mtimeMs}\0${meta_started}`;
  const now = Date.now();
  if (use_cache && query_started === process_started) {
    const cached = lock_identity_cache.get(cache_key);
    if (cached && now - cached.at < LOCK_IDENTITY_CACHE_MS) return cached.alive;
  }
  const started = query_started(pid);
  let alive = true;
  if (started) {
    if (meta_started) alive = started === meta_started;
    else {
      const started_ms = Date.parse(started);
      alive = !Number.isFinite(started_ms) || started_ms <= stat.mtimeMs + LOCK_CLOCK_SKEW_MS;
    }
  }
  if (query_started === process_started) {
    if (lock_identity_cache.size > 64) {
      for (const [key, entry] of lock_identity_cache) {
        if (now - entry.at >= LOCK_IDENTITY_CACHE_MS) lock_identity_cache.delete(key);
      }
    }
    lock_identity_cache.set(cache_key, { alive, at: now });
  }
  return alive;
}

/**
 * Read a process's command line ('' when unreadable or gone), used as an extra guard before force-terminating a
 * hung lock owner that lacks start-time metadata.
 */
export function process_command_line(pid) {
  const target = Number(pid);
  if (!Number.isSafeInteger(target) || target <= 0) return '';
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId=${target}").CommandLine`],
    { windowsHide: true, encoding: 'utf8', timeout: PROCESS_QUERY_MS })
    : spawnSync('ps', ['-o', 'args=', '-p', String(target)], { encoding: 'utf8', timeout: PROCESS_QUERY_MS });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}

/** Force-terminate a process (and on Windows its process tree). */
export function kill_process_tree(pid) {
  const target = Number(pid);
  if (!Number.isSafeInteger(target) || target <= 1 || target === process.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(target), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: PROCESS_QUERY_MS });
  } else {
    try { process.kill(target, 'SIGKILL'); } catch { /* Already gone. */ }
  }
}

/**
 * Clean a stale `runner.lock`, or when `force` is true and ownership is positively verified (via `.meta` start time or
 * `expected_script` in command line), force-terminate the hung owner and release its lock. Never signals an unrelated PID.
 */
export async function terminate_runner_lock(directory, {
  force = false, expected_script = '', kill_wait_ms = 3_000,
  query_started = process_started, query_command = process_command_line, terminate = kill_process_tree,
} = {}) {
  const path = join(directory, 'runner.lock');
  const pid = read_runner_lock(directory);
  if (pid === null) return { cleaned: false, killed: false, pid: 0 };
  if (!pid || !runner_lock_owner_alive(path, pid, { query_started, use_cache: false })) {
    remove_lock_meta(path);
    try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    lock_identity_cache.clear();
    return { cleaned: true, killed: false, pid: 0, stale_pid: pid };
  }
  if (!force || pid === process.pid) return { cleaned: false, killed: false, pid };
  const meta = read_lock_meta(path);
  const started = query_started(pid);
  const meta_verified = Boolean(meta?.pid === pid && meta.started && started && meta.started === started);
  const command_verified = Boolean(expected_script && query_command(pid).toLowerCase().includes(expected_script.toLowerCase()));
  if (!meta_verified && !command_verified) return { cleaned: false, killed: false, pid, unverified: true };
  terminate(pid);
  for (let waited = 0; waited < kill_wait_ms && runner_pid_alive(pid); waited += 100) await sleep(100);
  if (!runner_pid_alive(pid) && read_runner_lock(directory) === pid) {
    remove_lock_meta(path);
    try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  lock_identity_cache.clear();
  return { cleaned: !runner_pid_alive(pid), killed: true, pid };
}

/** Whether `directory/runner.lock` still belongs to a live process, guarding against PID reuse. */
export function runner_lock_alive(directory, pid = read_runner_lock(directory), options = undefined) {
  return runner_lock_owner_alive(join(directory, 'runner.lock'), pid, options);
}

/** Hold one PID lock per runtime directory, without taking over a live owner. */
export function acquire_lock(directory, { create_directory = true, reclaim_stale = true, query_started = process_started } = {}) {
  if (create_directory) mkdirSync(directory, { recursive: true });
  const path = join(directory, 'runner.lock');
  const pid = read_runner_lock(directory);
  if (pid !== null) {
    if (!reclaim_stale || !pid || runner_lock_owner_alive(path, pid, { query_started, use_cache: false })) throw new Error('此目录已有通知程序运行；不重复启动');
    unlinkSync(path);
  }
  writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
  const started = query_started(process.pid);
  if (started) write_lock_meta(path, process.pid, started);
  else remove_lock_meta(path);
  return () => { if (read_runner_lock(directory) === process.pid) { remove_lock_meta(path); unlinkSync(path); } };
}

/** Pause the active discussion before its local consumer exits. */
export async function pause_if_running(config) {
  const latest = await api(config, '/discussion');
  if (latest.session?.status === 'active') await api(config, '/discussion', { action: 'pause', revision: latest.revision });
}

/** Start or resume the room's discussion with a freshly read control revision. */
async function start_discussion(config, minutes_value) {
  const room = await api(config, '');
  const current = await api(config, '/discussion');
  if (current.session?.status === 'active') return;
  const minutes = Number(minutes_value ?? current.session?.limits.max_minutes ?? room.limits?.max_minutes ?? 0);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) throw new Error('总时长或 --minutes 须在 [0,1440]，0 表示不限时长');
  if (!config.members?.[room.host]?.token) throw new Error('缺少主持人成员凭据；请重新接入房间后开启讨论');
  if (current.session) {
    if (minutes_value !== undefined) await api(config, '/limits', { max_minutes: minutes, revision: current.revision });
    const latest = await api(config, '/discussion');
    return api(config, '/discussion', { action: 'resume', revision: latest.revision });
  }
  return api(config, '/discussion', { action: 'start', revision: current.revision, goal: room.goal,
    named_followup: Boolean(room.named_followup), limits: { max_minutes: minutes,
      max_rounds: room.limits?.max_rounds ?? 0, execution_minutes: room.limits?.execution_minutes ?? 0 } });
}

/** Run an explicitly configured room; install and status never start a discussion. */
export async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: 'string' }, once: { type: 'boolean' }, minutes: { type: 'string' },
  } });
  if (!values.config || !['watch', 'start', 'status', 'pause', 'setup-sidecar'].includes(positionals[0])) {
    throw new Error('用法: discussion_runner.mjs watch|start|status|pause|setup-sidecar --config 私有配置.json [--minutes 60] [--once]');
  }
  const config = load_config(values.config);
  if (positionals[0] === 'setup-sidecar') {
    for (const participant of Object.values(config.participants)) {
      const setup = adapter_of(participant.adapter)?.setup;
      if (setup) process.stdout.write(JSON.stringify(setup(participant)) + '\n');
    }
    return;
  }
  const run = await api(config, '/discussion');
  if (positionals[0] === 'status') { process.stdout.write(JSON.stringify(run) + '\n'); return; }
  if (positionals[0] === 'pause') { await api(config, '/discussion', { action: 'pause', revision: run.revision }); return; }
  const release = acquire_lock(config.directory);
  const store = new DiscussionStore(config.directory);
  const { FreeRoomRunner } = await import('./free_runner.mjs');
  const runner = new FreeRoomRunner(config, store);
  let stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    store.context(config);
    store.scope(config);
    if (positionals[0] === 'start') await start_discussion(config, values.minutes);
    do {
      try { if (await runner.tick() === false) break; }
      catch (error) { process.stderr.write(JSON.stringify({ error: error.message }) + '\n'); if (values.once) throw error; }
      if (!values.once && !stopped) await sleep(POLL_MS);
    } while (!values.once && !stopped);
  } finally {
    if (stopped) {
      try { await pause_if_running(config); }
      catch (error) { process.stderr.write(`停止回执未确认；租约到期后拒绝写入：${error.message}\n`); }
    }
    await runner.stop_children();
    await Promise.all([close_workspace_worker(), close_log_worker()]);
    store.close(); release();
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
