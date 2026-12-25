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
 * Management-only routes hidden/blocked for trial visitors.
 * Core room, discussion, workflow, and real CLI operations stay untouched.
 */
export const BLOCKED_TRIAL_PREFIXES = [
  // Management panel
  '/_panel',
  '/api/panel',
  '/api/admin',
  '/api/local/admin',
  // Keys & credentials
  '/api/keys',
  '/api/local/keys',
  '/api/credentials',
  '/api/secrets',
  // Account login / account administration
  '/api/accounts',
  '/api/local/accounts',
  '/api/login',
  '/api/auth',
  // Browsing other drives / filesystem
  '/api/fs',
  '/api/local/fs',
  '/api/local/browse',
  // Git clone / remote repo management
  '/api/git',
  '/api/local/git',
  // MOSS / steward
  '/api/moss',
  '/api/steward',
  // Experience
  '/api/experience',
  '/api/local/experience',
  // Service listings / orders
  '/api/services',
  '/api/local/services',
  '/api/orders',
  // Analytics / stats
  '/api/analytics',
  '/api/stats',
  '/api/local/stats',
];

const HELP = `用法：
  node runner/trial_lease.mjs status [--root DIR]
  node runner/trial_lease.mjs list [--root DIR]
  node runner/trial_lease.mjs create [--root DIR] [--label NAME] [--minutes N] [--max-leases N] [--master DIR]
  node runner/trial_lease.mjs restore <lease_id> [--root DIR] [--master DIR]
  node runner/trial_lease.mjs restore-expired [--root DIR] [--master DIR]
  node runner/trial_lease.mjs restore-all [--root DIR] [--master DIR]
`;

/** Return whether a request pathname belongs to a blocked management route. */
export function is_trial_path_blocked(pathname) {
  let normalized = String(pathname || '').split('?', 1)[0];
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  // Collapse repeated slashes and trim trailing slash (except root).
  normalized = normalized.replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return BLOCKED_TRIAL_PREFIXES.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`));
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

/** Gate a trial visitor request against both lease expiry/state and blocked management paths. */
export function check_lease_request(config, lease_id, pathname, now = Date.now()) {
  const { root } = resolve_trial_config(config);
  const lease = read_leases(root)[lease_id];
  const state = active_status(lease, now);
  if (!state.allowed) return state;
  if (is_trial_path_blocked(pathname)) {
    return { allowed: false, status: 403, error: 'trial_route_forbidden' };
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

function default_kill_pid(pid) {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

/**
 * One-click restore pipeline for one trial lease:
 * 1) mark restoring (immediately rejects new requests);
 * 2) cancel in-flight and queued room tasks;
 * 3) terminate residual trial processes;
 * 4) delete CLI history sessions created for this trial room;
 * 5) wipe trial workspace & room data and restore a fresh coupon-ledger copy from master;
 * 6) restore pinned showcase room (via optional callback).
 */
export async function restore_lease(config, lease_id, deps = {}) {
  const cfg = resolve_trial_config(config);
  const now = deps.now ?? Date.now();
  const leases = read_leases(cfg.root);
  const lease = leases[lease_id];
  if (!lease) throw new Error(`租约不存在：${lease_id}`);

  // Step 1: reject new requests immediately.
  lease.status = 'restoring';
  save_leases(cfg.root, leases);

  const report = {
    lease_id,
    status: 'restored',
    cancelled: false,
    killed_pids: [],
    removed_sessions: [],
    skipped_sessions: [],
    restored_workspace: false,
    showcase_restored: false,
  };

  // Step 2: cancel in-flight and queued tasks for the lease's room.
  if (lease.room_id && typeof deps.cancel_room === 'function') {
    await deps.cancel_room(lease.room_id, lease);
    report.cancelled = true;
  }

  // Step 3: stop residual processes tracked by this lease.
  const kill_pid = deps.kill_pid || default_kill_pid;
  for (const pid of lease.pids || []) {
    if (await kill_pid(pid, lease)) report.killed_pids.push(pid);
  }

  // Step 4: delete recorded CLI history session files/directories.
  // Never allow an empty session_roots whitelist to delete arbitrary paths.
  const session_roots = Array.isArray(deps.session_roots)
    ? deps.session_roots.filter(p => typeof p === 'string' && p.trim() && !is_unc_path(p)).map(p => resolve(p))
    : [];
  for (const session_path of lease.cli_sessions || []) {
    if (is_unc_path(session_path) || session_roots.length === 0) {
      report.skipped_sessions.push(session_path);
      continue;
    }
    const resolved = resolve(session_path);
    const stat = lstatSync(resolved, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      report.skipped_sessions.push(resolved);
      continue;
    }
    const allowed = session_roots.some(base => strictly_inside(base, resolved));
    if (!allowed) {
      report.skipped_sessions.push(resolved);
      continue;
    }
    if (existsSync(resolved)) {
      rmSync(resolved, { recursive: true, force: true });
      report.removed_sessions.push(resolved);
    }
  }

  // Step 5: verify real parent directory ownership before wiping workspace & room data,
  // then restore a fresh coupon-ledger copy from master.
  const leases_root = join(cfg.root, 'leases');
  assert_safe_lease_dir(leases_root, lease.base_dir, 'lease.base_dir');
  assert_safe_lease_dir(lease.base_dir, lease.workspace_dir, 'lease.workspace_dir');
  assert_safe_lease_dir(lease.base_dir, lease.rooms_dir, 'lease.rooms_dir');
  rmSync(lease.workspace_dir, { recursive: true, force: true });
  rmSync(lease.rooms_dir, { recursive: true, force: true });
  mkdirSync(lease.rooms_dir, { recursive: true });
  copy_master_demo(cfg.master_demo, lease.demo_dir);
  report.restored_workspace = true;

  // Step 6: restore pinned showcase room state.
  if (typeof deps.restore_showcase === 'function') {
    await deps.restore_showcase({ master_showcase: cfg.master_showcase, lease });
    report.showcase_restored = true;
  }

  lease.status = 'restored';
  lease.restored_at = now;
  lease.pids = [];
  lease.cli_sessions = [];
  write_json(join(lease.base_dir, 'meta.json'), lease);
  leases[lease_id] = lease;
  save_leases(cfg.root, leases);
  return report;
}

/** Restore every expired active lease; active non-expired leases stay untouched. */
export async function restore_all_expired(config, deps = {}) {
  const cfg = resolve_trial_config(config);
  const now = deps.now ?? Date.now();
  const leases = Object.values(read_leases(cfg.root));
  const expired = leases.filter(item => item.status === 'active' && now >= item.expires_at);
  const reports = [];
  for (const lease of expired) {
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
      blocked_prefixes: BLOCKED_TRIAL_PREFIXES.length,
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
