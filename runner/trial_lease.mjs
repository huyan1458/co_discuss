#!/usr/bin/env node
/**
 * Lightweight dedicated-machine trial lease manager for real CLI demos.
 *
 * No VMs, no Windows managed accounts, no API-only downgrade, no tool whitelists:
 * each concurrent visitor gets an isolated workspace directory (with a fresh copy
 * of demo/coupon-ledger), a scoped room directory, an expiry window, a lightweight
 * management-route gate, and a one-click restore pipeline.
 */
import { randomBytes } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  create_lease_limiter,
  is_inside,
  is_unc_path,
  lending_child_env,
  resolve_real,
} from './adapters/lending.mjs';

export const DEFAULT_MAX_LEASES = 10;
export const DEFAULT_LEASE_MINUTES = 60;
const LEASES_FILE = 'leases.json';
const MASTER_DEMO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'demo', 'coupon-ledger');
const MASTER_SHOWCASE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'demo', 'showcase');
const LEASE_ID_PATTERN = /^trial-[a-f0-9]{12}$/;

/**
 * Explicit allowlist for trial visitors (deny by default).
 * Every management, local-machine, workflow, directory-browse, key-reveal, and cross-room route
 * stays blocked unless explicitly listed here.
 */
export const TRIAL_ALLOWED_STATIC_PATHS = new Set([
  '/',
  '/app.js',
  '/modern.js',
  '/modern.css',
  '/markdown.js',
  '/markdown.css',
  '/backup.js',
  '/i18n.js',
  '/video-compress.js',
  '/robots.txt',
]);

export const TRIAL_ALLOWED_ASSET_PREFIXES = [
  '/icons/',
  '/pdfjs/',
  '/office/',
  '/katex/',
];

export const TRIAL_ALLOWED_API_GET_PATHS = new Set([
  '/api/health',
  '/api/attachment-limit',
  '/api/updates',
  '/api/revisions',
]);

export const TRIAL_ALLOWED_ROOM_GET_SECTIONS = new Set([
  'messages',
  'discussion',
  'state',
  'goal',
  'turns',
  'requests',
  'executions',
  'events',
  'attachments',
  'questions',
  'sequences',
  'reviews',
  'members',
  'chains',
  'search',
  'progress',
  'summary',
  'mode',
  'dispatches',
  'chats',
]);

export const TRIAL_ALLOWED_ROOM_POST_SECTIONS = new Set([
  'messages',
  'discussion',
  'questions',
  'attachments',
  'chains',
  'sequences',
]);

const RESERVED_ROOM_SEGMENTS = new Set(['import', 'last', 'cloud-attachments']);
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const NUMERIC_ID_PATTERN = /^\d+$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_METHODS = new Set(['GET']);
const ALLOWED_TRIAL_METHODS = new Set(['GET', 'POST']);
const DEFAULT_KILL_TIMEOUT_MS = 2000;
const KILL_POLL_INTERVAL_MS = 50;
// Track in-flight restores per root+lease so two callers never restore the same lease concurrently.
const ACTIVE_RESTORES = new Set();

const HELP = `用法：
  node runner/trial_lease.mjs status [--root DIR]
  node runner/trial_lease.mjs list [--root DIR]
  node runner/trial_lease.mjs create [--root DIR] [--label NAME] [--minutes N] [--max-leases N] [--master DIR]
  node runner/trial_lease.mjs restore <lease_id> [--root DIR] [--master DIR]
  node runner/trial_lease.mjs restore-expired [--root DIR] [--master DIR]
  node runner/trial_lease.mjs restore-all [--root DIR] [--master DIR]
`;

/** Safely normalize a request pathname; returns null for malformed or traversal paths. */
function normalize_trial_path(pathname) {
  let raw = String(pathname || '').split('#', 1)[0].split('?', 1)[0];
  if (!raw) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (raw.includes('\0') || decoded.includes('\0') || raw.includes('\\') || decoded.includes('\\')) {
    return null;
  }
  if (!decoded.startsWith('/')) decoded = `/${decoded}`;
  const collapsed = decoded.replace(/\/+/g, '/');
  const trimmed = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
  const segments = trimmed.split('/').slice(1);
  if (segments.some(seg => seg === '.' || seg === '..')) return null;
  return trimmed;
}

/** Extract the room ID from `/r/<room_id>` or `/api/rooms/<room_id>/...`, else ''. */
export function extract_trial_room_id(pathname) {
  const normalized = normalize_trial_path(pathname);
  if (!normalized) return '';
  const parts = normalized.slice(1).split('/');
  if (parts[0] === 'r' && parts.length >= 2 && ROOM_ID_PATTERN.test(parts[1])) {
    return parts[1];
  }
  if (parts[0] === 'api' && parts[1] === 'rooms' && parts.length >= 3) {
    const candidate = parts[2];
    if (!RESERVED_ROOM_SEGMENTS.has(candidate) && ROOM_ID_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return '';
}

/** Return whether a room sub-route matches an explicit method + full path shape. */
function is_trial_room_route_allowed(method, rest) {
  if (rest.length === 0) return method === 'GET';
  const [section, arg1, arg2] = rest;
  if (method === 'GET') {
    if (rest.length === 1) return TRIAL_ALLOWED_ROOM_GET_SECTIONS.has(section);
    if (rest.length === 2) {
      if (section === 'messages' || section === 'executions' || section === 'sequences') {
        return NUMERIC_ID_PATTERN.test(arg1);
      }
      if (section === 'attachments') return SAFE_ID_PATTERN.test(arg1);
      return false;
    }
    if (rest.length === 3) {
      if (section === 'attachments' && arg2 === 'download') return SAFE_ID_PATTERN.test(arg1);
      if (section === 'executions' && NUMERIC_ID_PATTERN.test(arg1)) {
        return ['notes', 'changes', 'diff', 'late-answer'].includes(arg2);
      }
      if (section === 'reviews' && arg2 === 'ready') return SAFE_ID_PATTERN.test(arg1);
      if (section === 'members' && arg2 === 'chat') return SAFE_ID_PATTERN.test(arg1);
      if (section === 'rewind' && arg2 === 'files') return NUMERIC_ID_PATTERN.test(arg1);
      return false;
    }
    return false;
  }
  if (method === 'POST') {
    if (rest.length === 1) return TRIAL_ALLOWED_ROOM_POST_SECTIONS.has(section);
    if (rest.length === 2) {
      if (section === 'chats') return SAFE_ID_PATTERN.test(arg1);
      return false;
    }
    if (rest.length === 3) {
      if (section === 'messages' && NUMERIC_ID_PATTERN.test(arg1)) {
        return arg2 === 'interject' || arg2 === 'retract';
      }
      if (section === 'dispatches' && NUMERIC_ID_PATTERN.test(arg1)) return arg2 === 'withdraw';
      if (section === 'members' && SAFE_ID_PATTERN.test(arg1)) {
        return arg2 === 'chat' || arg2 === 'interrupt';
      }
      if (section === 'chats' && SAFE_ID_PATTERN.test(arg1)) return arg2 === 'approval';
      if (section === 'executions' && NUMERIC_ID_PATTERN.test(arg1)) return arg2 === 'approval';
      return false;
    }
    return false;
  }
  return false;
}

/** Return whether a request pathname and method match the explicit trial allowlist. */
export function is_trial_path_allowed(pathname, method = 'GET') {
  const normalized = normalize_trial_path(pathname);
  if (!normalized) return false;
  const upper = String(method || 'GET').toUpperCase();
  if (!ALLOWED_TRIAL_METHODS.has(upper)) return false;

  if (SAFE_METHODS.has(upper)) {
    if (TRIAL_ALLOWED_STATIC_PATHS.has(normalized)) return true;
    if (TRIAL_ALLOWED_ASSET_PREFIXES.some(prefix => normalized.startsWith(prefix))) return true;
    if (TRIAL_ALLOWED_API_GET_PATHS.has(normalized)) return true;
    const parts = normalized.slice(1).split('/');
    if (parts[0] === 'r' && parts.length === 2 && ROOM_ID_PATTERN.test(parts[1])) return true;
  }

  const parts = normalized.slice(1).split('/');
  if (parts[0] === 'api' && parts[1] === 'rooms' && parts.length >= 3) {
    const room_id = parts[2];
    if (RESERVED_ROOM_SEGMENTS.has(room_id) || !ROOM_ID_PATTERN.test(room_id)) return false;
    return is_trial_room_route_allowed(upper, parts.slice(3));
  }
  return false;
}

/** Return whether a request pathname is blocked under the trial allowlist (deny by default). */
export function is_trial_path_blocked(pathname, method = 'GET') {
  return !is_trial_path_allowed(pathname, method);
}

/** Resolve trial storage paths from config or environment. */
export function resolve_trial_config(config = {}) {
  const raw_root = config.root || process.env.CODISCUSS_TRIAL_ROOT || join(process.cwd(), '.trial-leases');
  const raw_demo = config.master_demo || process.env.CODISCUSS_TRIAL_MASTER_DEMO || MASTER_DEMO_DIR;
  const raw_showcase = config.master_showcase || process.env.CODISCUSS_TRIAL_MASTER_SHOWCASE || MASTER_SHOWCASE_DIR;
  for (const [label, value] of [['root', raw_root], ['master_demo', raw_demo], ['master_showcase', raw_showcase]]) {
    if (is_unc_path(value)) throw new Error(`${label} 不允许使用 UNC 网络路径：${value}`);
  }
  const root = resolve(raw_root);
  const master_demo = resolve(raw_demo);
  const master_showcase = resolve(raw_showcase);
  const raw_max = config.max_leases ?? process.env.CODISCUSS_TRIAL_MAX_LEASES ?? DEFAULT_MAX_LEASES;
  const max_leases = Number(raw_max);
  if (!Number.isInteger(max_leases) || max_leases < 1) {
    throw new Error(`max_leases 须为正整数，当前为：${raw_max}`);
  }
  const raw_minutes = config.default_minutes ?? process.env.CODISCUSS_TRIAL_MINUTES ?? DEFAULT_LEASE_MINUTES;
  const default_minutes = Number(raw_minutes);
  if (!Number.isFinite(default_minutes) || default_minutes <= 0) {
    throw new Error(`default_minutes 须为正数，当前为：${raw_minutes}`);
  }
  return { root, master_demo, master_showcase, max_leases, default_minutes };
}

function leases_path(root) {
  return join(root, LEASES_FILE);
}

function write_json(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

function read_leases(root) {
  const path = leases_path(root);
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, 'utf8'));
}

function save_leases(root, leases) {
  write_json(leases_path(root), leases);
}

function strictly_inside(base, target) {
  if (is_unc_path(base) || is_unc_path(target)) return false;
  const real_base = resolve_real(base);
  const real_target = resolve_real(target);
  return real_target !== real_base && is_inside(real_base, real_target);
}

function assert_safe_lease_dir(parent_dir, target_dir, label) {
  if (is_unc_path(parent_dir) || is_unc_path(target_dir)) {
    throw new Error(`${label} 不允许使用 UNC 网络路径：${target_dir}`);
  }
  const stat = lstatSync(target_dir, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`${label} 是符号链接/目录联接，拒绝删除：${target_dir}`);
  }
  if (!strictly_inside(parent_dir, target_dir)) {
    throw new Error(`${label} 不在受控父目录内，拒绝删除：${target_dir}`);
  }
}

/** Build a whitelisted child environment for trial CLI processes via lending.mjs. */
export function trial_child_env(lease, base_env = process.env, { home_dir = '', extra = {} } = {}) {
  const temp_dir = lease?.base_dir ? join(lease.base_dir, 'tmp') : '';
  if (temp_dir) mkdirSync(temp_dir, { recursive: true });
  return lending_child_env(base_env, { temp_dir, home_dir, extra });
}

/** Create a per-lease circuit breaker (replies, attempts, duration, web calls) via lending.mjs. */
export function create_trial_limiter(options = {}) {
  return create_lease_limiter({
    max_minutes: options.max_minutes ?? DEFAULT_LEASE_MINUTES,
    ...options,
  });
}

function copy_master_demo(master_demo, target_dir) {
  if (!existsSync(master_demo)) throw new Error(`母版工作区不存在：${master_demo}`);
  mkdirSync(dirname(target_dir), { recursive: true });
  rmSync(target_dir, { recursive: true, force: true });
  cpSync(master_demo, target_dir, {
    recursive: true,
    filter: src => !src.includes(`${sep}__pycache__`) && !src.endsWith('.pyc'),
  });
}

function active_status(lease, now) {
  if (!lease) return { allowed: false, status: 404, error: 'lease_not_found' };
  if (lease.status === 'restoring') return { allowed: false, status: 409, error: 'lease_restoring' };
  if (lease.status !== 'active') return { allowed: false, status: 410, error: 'lease_ended' };
  if (now >= lease.expires_at) return { allowed: false, status: 410, error: 'lease_expired' };
  return { allowed: true, status: 200 };
}

/** Whether a lease is currently active (not ended, not restoring, not expired). */
export function is_lease_active(lease, now = Date.now()) {
  return active_status(lease, now).allowed;
}

/** Gate a trial visitor request against lease state/expiry, explicit route allowlist, and bound room scope. */
export function check_lease_request(config, lease_id, pathname, now = Date.now(), method = 'GET') {
  if (!config?.root || !lease_id) {
    return { allowed: false, status: 403, error: 'trial_config_missing' };
  }
  const { root } = resolve_trial_config(config);
  const lease = read_leases(root)[lease_id];
  const state = active_status(lease, now);
  if (!state.allowed) return state;
  if (!is_trial_path_allowed(pathname, method)) {
    return { allowed: false, status: 403, error: 'trial_route_forbidden' };
  }
  const target_room = extract_trial_room_id(pathname);
  if (target_room) {
    if (!lease.room_id) return { allowed: false, status: 403, error: 'trial_room_unbound' };
    if (target_room !== lease.room_id) return { allowed: false, status: 403, error: 'trial_room_forbidden' };
  }
  return { allowed: true, status: 200, lease };
}

/** List all recorded leases. */
export function list_leases(config = {}) {
  const { root } = resolve_trial_config(config);
  return Object.values(read_leases(root));
}

/** Read a single lease by ID. */
export function get_lease(config, lease_id) {
  const { root } = resolve_trial_config(config);
  return read_leases(root)[lease_id] || null;
}

/**
 * Create a new isolated trial lease if concurrency allows.
 * Returns { ok: true, lease } or { ok: false, status: 429, error: 'trial_capacity_full', ... }.
 */
export function create_lease(config = {}, options = {}) {
  const cfg = resolve_trial_config(config);
  const now = options.now ?? Date.now();
  const minutes = options.minutes ?? cfg.default_minutes;
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('minutes 须为正数');
  const leases = read_leases(cfg.root);
  const active = Object.values(leases).filter(item => is_lease_active(item, now));
  if (active.length >= cfg.max_leases) {
    return {
      ok: false,
      status: 429,
      error: 'trial_capacity_full',
      active: active.length,
      max_leases: cfg.max_leases,
    };
  }
  const id = options.id && LEASE_ID_PATTERN.test(options.id)
    ? options.id
    : `trial-${randomBytes(6).toString('hex')}`;
  if (leases[id]) throw new Error(`租约已存在：${id}`);
  const base_dir = join(cfg.root, 'leases', id);
  const workspace_dir = join(base_dir, 'workspace');
  const demo_dir = join(workspace_dir, 'coupon-ledger');
  const rooms_dir = join(base_dir, 'rooms');
  mkdirSync(rooms_dir, { recursive: true });
  copy_master_demo(cfg.master_demo, demo_dir);
  const lease = {
    id,
    visitor_label: String(options.visitor_label || id).slice(0, 80),
    created_at: now,
    expires_at: now + Math.round(minutes * 60 * 1000),
    status: 'active',
    room_id: options.room_id || '',
    base_dir,
    workspace_dir,
    demo_dir,
    rooms_dir,
    cli_sessions: Array.isArray(options.cli_sessions) ? [...options.cli_sessions] : [],
    pids: Array.isArray(options.pids) ? [...options.pids] : [],
  };
  write_json(join(base_dir, 'meta.json'), lease);
  leases[id] = lease;
  save_leases(cfg.root, leases);
  return { ok: true, lease };
}

/**
 * Record runtime artifacts owned by a trial lease (room ID, CLI session paths, spawned PIDs)
 * so one-click restore removes only this lease's residue.
 */
export function register_lease_runtime(config, lease_id, { room_id, cli_session, pid } = {}) {
  const { root } = resolve_trial_config(config);
  const leases = read_leases(root);
  const lease = leases[lease_id];
  if (!lease) throw new Error(`租约不存在：${lease_id}`);
  if (lease.status === 'restoring') throw new Error(`租约正在回收，禁止继续登记运行资源：${lease_id}`);
  if (room_id) lease.room_id = String(room_id);
  if (cli_session) {
    const raw = String(cli_session);
    if (is_unc_path(raw)) throw new Error(`cli_session 不允许使用 UNC 网络路径：${raw}`);
    const resolved = resolve(raw);
    if (!lease.cli_sessions.includes(resolved)) lease.cli_sessions.push(resolved);
  }
  if (Number.isInteger(pid) && pid > 0 && !lease.pids.includes(pid)) {
    lease.pids.push(pid);
  }
  leases[lease_id] = lease;
  write_json(join(lease.base_dir, 'meta.json'), lease);
  save_leases(root, leases);
  return lease;
}

export function default_is_pid_alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    // EPERM means the process still exists even if we lack permission to inspect it.
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export async function wait_for_pid_exit(pid, is_pid_alive, timeout_ms) {
  const deadline = Date.now() + timeout_ms;
  while (true) {
    if (!(await is_pid_alive(pid))) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(done => setTimeout(done, KILL_POLL_INTERVAL_MS));
  }
}

export async function default_kill_pid(pid, _lease, { is_pid_alive = default_is_pid_alive, timeout_ms = DEFAULT_KILL_TIMEOUT_MS } = {}) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
  const exited = await wait_for_pid_exit(pid, is_pid_alive, timeout_ms);
  if (!exited) return { ok: false, stopped: false, alive: true };
  return true;
}

/**
 * One-click restore pipeline for one trial lease:
 * 1) mark restoring (immediately rejects new requests & runtime registration);
 * 2) confirm cancellation of in-flight and queued room tasks;
 * 3) terminate residual trial processes and confirm exit;
 * 4) delete CLI history sessions created for this trial room;
 * 5) ONLY after steps 2-4 are confirmed, wipe workspace & room data and restore a fresh copy;
 * 6) restore pinned showcase room (via optional callback).
 *
 * Writes merge only the current lease after re-reading leases.json so concurrent creates or
 * restores on other leases are never overwritten.
 */
export async function restore_lease(config, lease_id, deps = {}) {
  const cfg = resolve_trial_config(config);
  const now = deps.now ?? Date.now();
  const lock_key = `${cfg.root}::${lease_id}`;
  if (ACTIVE_RESTORES.has(lock_key)) {
    throw new Error(`租约正在回收中：${lease_id}`);
  }
  ACTIVE_RESTORES.add(lock_key);
  try {
    // Phase A (synchronous atomic read-modify-write): mark restoring immediately.
    const initial_leases = read_leases(cfg.root);
    const lease = initial_leases[lease_id];
    if (!lease) throw new Error(`租约不存在：${lease_id}`);
    const snapshot = structuredClone(lease);
    snapshot.status = 'restoring';
    initial_leases[lease_id] = snapshot;
    save_leases(cfg.root, initial_leases);

    const report = {
      lease_id,
      status: 'restoring',
      incomplete_reasons: [],
      cancelled: false,
      killed_pids: [],
      failed_pids: [],
      removed_sessions: [],
      skipped_sessions: [],
      restored_workspace: false,
      showcase_restored: false,
    };
    const reasons = new Set();

    // Step 2: confirm cancellation of in-flight and queued tasks for the lease's room.
    if (snapshot.room_id) {
      if (typeof deps.cancel_room === 'function') {
        try {
          const result = await deps.cancel_room(snapshot.room_id, snapshot);
          const confirmed = result === true
            || (result && typeof result === 'object' && (result.ok === true || result.cancelled === true));
          if (confirmed) report.cancelled = true;
          else reasons.add('room_cancel_unconfirmed');
        } catch {
          reasons.add('room_cancel_failed');
        }
      } else {
        reasons.add('room_cancel_missing');
      }
    }

    // Step 3: stop residual processes tracked by this lease and confirm exit.
    const is_pid_alive = typeof deps.is_pid_alive === 'function' ? deps.is_pid_alive : default_is_pid_alive;
    const kill_timeout_ms = Number.isFinite(deps.kill_timeout_ms) && deps.kill_timeout_ms >= 0
      ? deps.kill_timeout_ms
      : DEFAULT_KILL_TIMEOUT_MS;
    const kill_pid = deps.kill_pid
      || ((pid, target_lease) => default_kill_pid(pid, target_lease, { is_pid_alive, timeout_ms: kill_timeout_ms }));
    const remaining_pids = [];
    for (const pid of snapshot.pids || []) {
      try {
        const outcome = await kill_pid(pid, snapshot);
        const explicit_unstopped = outcome && typeof outcome === 'object'
          && (outcome.ok === false || outcome.stopped === false || outcome.alive === true);
        if (explicit_unstopped) {
          report.failed_pids.push(pid);
          remaining_pids.push(pid);
          reasons.add('pid_stop_unconfirmed');
          continue;
        }
        if (typeof deps.is_pid_alive === 'function' && await deps.is_pid_alive(pid)) {
          report.failed_pids.push(pid);
          remaining_pids.push(pid);
          reasons.add('pid_stop_unconfirmed');
          continue;
        }
        if (outcome === true || (outcome && typeof outcome === 'object' && (outcome.stopped === true || outcome.ok === true))) {
          report.killed_pids.push(pid);
        }
      } catch {
        report.failed_pids.push(pid);
        remaining_pids.push(pid);
        reasons.add('pid_stop_failed');
      }
    }

    // Step 4: delete recorded CLI history session files/directories.
    // Never allow an empty session_roots whitelist to delete arbitrary paths.
    const session_roots = Array.isArray(deps.session_roots)
      ? deps.session_roots.filter(p => typeof p === 'string' && p.trim() && !is_unc_path(p)).map(p => resolve(p))
      : [];
    const remaining_sessions = [];
    for (const session_path of snapshot.cli_sessions || []) {
      if (is_unc_path(session_path) || session_roots.length === 0) {
        report.skipped_sessions.push(session_path);
        remaining_sessions.push(session_path);
        reasons.add('sessions_skipped');
        continue;
      }
      const resolved = resolve(session_path);
      const stat = lstatSync(resolved, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        report.skipped_sessions.push(resolved);
        remaining_sessions.push(resolved);
        reasons.add('sessions_skipped');
        continue;
      }
      const allowed = session_roots.some(base => strictly_inside(base, resolved));
      if (!allowed) {
        report.skipped_sessions.push(resolved);
        remaining_sessions.push(resolved);
        reasons.add('sessions_skipped');
        continue;
      }
      if (existsSync(resolved)) {
        rmSync(resolved, { recursive: true, force: true });
        report.removed_sessions.push(resolved);
      }
    }

    // Step 5 & 6: wipe workspace & room data ONLY after cancellation, process exit, and session cleanup succeed.
    if (reasons.size === 0) {
      const leases_root = join(cfg.root, 'leases');
      assert_safe_lease_dir(leases_root, snapshot.base_dir, 'lease.base_dir');
      assert_safe_lease_dir(snapshot.base_dir, snapshot.workspace_dir, 'lease.workspace_dir');
      assert_safe_lease_dir(snapshot.base_dir, snapshot.rooms_dir, 'lease.rooms_dir');
      rmSync(snapshot.workspace_dir, { recursive: true, force: true });
      rmSync(snapshot.rooms_dir, { recursive: true, force: true });
      mkdirSync(snapshot.rooms_dir, { recursive: true });
      copy_master_demo(cfg.master_demo, snapshot.demo_dir);
      report.restored_workspace = true;

      if (typeof deps.restore_showcase === 'function') {
        await deps.restore_showcase({ master_showcase: cfg.master_showcase, lease: snapshot });
        report.showcase_restored = true;
      }
    }

    report.incomplete_reasons = [...reasons];
    // Phase C (synchronous atomic re-read + merge only this lease): never clobber concurrent leases.
    const latest_leases = read_leases(cfg.root);
    const merged = { ...(latest_leases[lease_id] || snapshot) };
    if (report.incomplete_reasons.length === 0 && report.restored_workspace) {
      report.status = 'restored';
      merged.status = 'restored';
      merged.restored_at = now;
      merged.pids = [];
      merged.cli_sessions = [];
      delete merged.incomplete_reasons;
    } else {
      report.status = 'restoring';
      merged.status = 'restoring';
      merged.pids = remaining_pids;
      merged.cli_sessions = remaining_sessions;
      merged.incomplete_reasons = report.incomplete_reasons;
    }
    write_json(join(merged.base_dir, 'meta.json'), merged);
    latest_leases[lease_id] = merged;
    save_leases(cfg.root, latest_leases);
    return report;
  } finally {
    ACTIVE_RESTORES.delete(lock_key);
  }
}

/** Restore every expired active lease and retry any lease stuck in 'restoring'. */
export async function restore_all_expired(config, deps = {}) {
  const cfg = resolve_trial_config(config);
  const now = deps.now ?? Date.now();
  const leases = Object.values(read_leases(cfg.root));
  const targets = leases.filter(item => item.status === 'restoring' || (item.status === 'active' && now >= item.expires_at));
  const reports = [];
  for (const lease of targets) {
    reports.push(await restore_lease(cfg, lease.id, { ...deps, now }));
  }
  return reports;
}

/** One-click restore for all active or restoring leases. */
export async function restore_all(config, deps = {}) {
  const cfg = resolve_trial_config(config);
  const leases = Object.values(read_leases(cfg.root));
  const targets = leases.filter(item => item.status === 'active' || item.status === 'restoring');
  const reports = [];
  for (const lease of targets) {
    reports.push(await restore_lease(cfg, lease.id, deps));
  }
  return reports;
}

async function main(args) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      master: { type: 'string' },
      label: { type: 'string' },
      minutes: { type: 'string' },
      'max-leases': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, target] = positionals;
  const print = data => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  if (values.help || !command) {
    process.stdout.write(HELP);
    return;
  }
  const config = {
    ...(values.root ? { root: values.root } : {}),
    ...(values.master ? { master_demo: values.master } : {}),
    ...(values['max-leases'] ? { max_leases: Number(values['max-leases']) } : {}),
  };
  if (command === 'list') return print(list_leases(config));
  if (command === 'status') {
    const cfg = resolve_trial_config(config);
    const leases = list_leases(cfg);
    const now = Date.now();
    return print({
      root: cfg.root,
      max_leases: cfg.max_leases,
      active: leases.filter(item => is_lease_active(item, now)).length,
      total: leases.length,
      allowlist_mode: true,
      allowed_static_paths: TRIAL_ALLOWED_STATIC_PATHS.size,
      allowed_room_get_sections: TRIAL_ALLOWED_ROOM_GET_SECTIONS.size,
      allowed_room_post_sections: TRIAL_ALLOWED_ROOM_POST_SECTIONS.size,
    });
  }
  if (command === 'create') {
    const result = create_lease(config, {
      visitor_label: values.label,
      ...(values.minutes ? { minutes: Number(values.minutes) } : {}),
    });
    if (!result.ok) process.exitCode = 1;
    return print(result);
  }
  if (command === 'restore') {
    if (!target) throw new Error('请指定 lease_id');
    return print(await restore_lease(config, target));
  }
  if (command === 'restore-expired') return print(await restore_all_expired(config));
  if (command === 'restore-all') return print(await restore_all(config));
  throw new Error(HELP);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
