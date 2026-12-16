/**
 * Shared lending-mode isolation primitives for the adapter layer:
 * - read-only lender roots (realpath-confined, blocking symlinks/junctions outside root, ~/.codiscuss, Pi home, secrets);
 * - whitelisted child process environment;
 * - per-lease limits (replies, attempts, cost, web calls, duration);
 * - per-lease cleanup and crash-recovery sweep.
 *
 * Node.js built-in modules only (AGENTS.md red line 7).
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { repo_excluded } from '../repo_read.mjs';

const READ_LIMIT = 2000;
const READ_MAX_LINE_LENGTH = 2000;
const READ_MAX_BYTES = 50 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8192;
const GLOB_MAX_RESULTS = 100;
const GREP_MAX_MATCHES = 250;
const GREP_MAX_LINE_LENGTH = 2000;
const MAX_WALK_ENTRIES = 50_000;

const VCS_DIRECTORIES = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'];
const SECRET_NAMES = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|pypirc|netrc)$/i,
  /\.access\.json$/i,
];
const SECRET_EXAMPLES = /^\.env\.(example|sample|template)$/i;
const SESSION_ID_RE = /^[0-9A-Za-z_-]{8,128}$/;
const LEASE_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;

const ENV_WHITELIST = new Set([
  'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'NODE_ENV',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
]);

const TEXT = { type: 'string' };
const NUMBER = { type: 'integer', minimum: 1 };

function tool_def(name, description, properties, required) {
  return { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}

const LENDER_TOOL_DEFS = [
  tool_def('lender_read', 'Read a UTF-8 text file from the lender-designated read-only reference directories.', {
    file_path: { ...TEXT, description: 'Path inside a lender read-only directory (relative to the first root, or absolute).' },
    offset: { ...NUMBER, description: '1-based first line to return. Defaults to 1.' },
    limit: { ...NUMBER, maximum: READ_LIMIT, description: `Maximum number of lines to return. Defaults to ${READ_LIMIT}.` },
  }, ['file_path']),
  tool_def('lender_glob', 'Find files inside the lender-designated read-only reference directories matching a glob pattern.', {
    pattern: { ...TEXT, description: 'Glob pattern (e.g. "**/*.md", "*.txt").' },
    path: { ...TEXT, description: 'Optional subdirectory inside the lender read-only directories.' },
  }, ['pattern']),
  tool_def('lender_grep', 'Search UTF-8 text files inside the lender-designated read-only reference directories with a JS regular expression.', {
    pattern: { ...TEXT, description: 'Regular expression to search for.' },
    path: { ...TEXT, description: 'Optional file or subdirectory inside the lender read-only directories.' },
    include: { ...TEXT, description: 'Optional single glob filter for filenames (e.g. "*.md").' },
  }, ['pattern']),
];

const LENDER_TOOL_NAMES = new Set(LENDER_TOOL_DEFS.map(item => item.name));

/** Whether a raw path string is a Windows UNC / network share path (must be refused before touching the filesystem). */
export function is_unc_path(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^(?:\\\\|\/\/)/.test(trimmed) || /^\\\\\?\\unc\\/i.test(trimmed);
}

/** Normalize only the Windows drive letter casing so realpath comparisons preserve exact on-disk casing (case-sensitive NTFS safe). */
function normalize_for_compare(path, platform = process.platform) {
  const normalized = resolve(path);
  return platform === 'win32' ? normalized.replace(/^[a-z]:/, m => m.toUpperCase()) : normalized;
}

/** Whether `target` is equal to `root` or strictly inside `root` (exact-case on realpaths, safe for case-sensitive Windows dirs). */
export function is_inside(root, target, platform = process.platform) {
  const norm_root = normalize_for_compare(root, platform);
  const norm_target = normalize_for_compare(target, platform);
  if (norm_target === norm_root) return true;
  const prefix = norm_root.endsWith(sep) ? norm_root : norm_root + sep;
  return norm_target.startsWith(prefix);
}

/** Resolve realpath via native symlink/junction resolution; for missing leaves, resolve nearest existing ancestor. */
export function resolve_real(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code !== 'ENOENT' || lstatSync(path, { throwIfNoEntry: false })) throw error;
    const parent = dirname(path);
    if (parent === path) return path;
    return join(resolve_real(parent), basename(path));
  }
}

function forbidden_roots(service_home = '', user_home = homedir()) {
  const list = [
    user_home && join(user_home, '.codiscuss'),
    user_home && join(user_home, '.pi'),
    service_home,
    service_home && join(service_home, 'pi'),
  ].filter(Boolean);
  return [...new Set(list.map(item => resolve_real(resolve(item))))];
}

function is_secret_or_vcs(root, target) {
  const rel = relative(root, target);
  const parts = rel.split(sep).filter(Boolean);
  if (parts.some(part => VCS_DIRECTORIES.includes(part.toLowerCase()))) return 'version control metadata';
  const name = basename(target);
  if (SECRET_EXAMPLES.test(name)) return '';
  if (SECRET_NAMES.some(rule => rule.test(name))) return 'a secret or credential file';
  const repo_rule = repo_excluded(parts.join('/'));
  if (repo_rule && repo_rule !== 'data_dir') return `a protected file (${repo_rule})`;
  return '';
}

/**
 * Validate and open lender-designated read-only roots.
 * Refuses UNC paths and any root inside or containing ~/.codiscuss, Pi home, or service_home.
 */
export function open_lender_roots(roots = [], { service_home = '', user_home = homedir(), platform = process.platform } = {}) {
  const forbidden = forbidden_roots(service_home, user_home);
  const resolved = [];
  const rejected = [];
  for (const raw of roots || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    if (is_unc_path(raw)) {
      rejected.push({ path: raw, reason: 'UNC network path is forbidden' });
      continue;
    }
    let real;
    try {
      real = realpathSync.native(resolve(raw));
      if (!statSync(real).isDirectory()) {
        rejected.push({ path: raw, reason: 'not a directory' });
        continue;
      }
    } catch {
      rejected.push({ path: raw, reason: 'missing or unreadable' });
      continue;
    }
    const blocked = forbidden.find(item => is_inside(item, real, platform) || is_inside(real, item, platform));
    if (blocked) {
      rejected.push({ path: raw, reason: 'overlaps forbidden service or Pi directory' });
      continue;
    }
    if (!resolved.some(existing => normalize_for_compare(existing, platform) === normalize_for_compare(real, platform))) {
      resolved.push(real);
    }
  }
  return { roots: resolved, forbidden, rejected, platform };
}

/** Resolve one requested path inside lender read-only roots, enforcing UNC, symlink/junction & secret boundaries. */
export function resolve_lender_read_path(lender, requested) {
  if (!lender?.roots?.length) throw new Error('未配置可用的本机只读资料目录');
  if (typeof requested !== 'string' || !requested.trim()) throw new Error('file_path must be a non-empty string');
  if (is_unc_path(requested)) throw new Error(`cannot access "${requested}": UNC network path is forbidden`);
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(lender.roots[0], requested);
  if (is_unc_path(candidate)) throw new Error(`cannot access "${requested}": UNC network path is forbidden`);
  let target;
  try { target = realpathSync.native(candidate); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error(`cannot resolve "${requested}": not found`);
    throw error;
  }
  if (is_unc_path(target)) throw new Error(`cannot access "${requested}": UNC network path is forbidden`);
  if (lender.forbidden.some(root => is_inside(root, target, lender.platform))) {
    throw new Error(`cannot access "${requested}": protected service or Pi directory is forbidden`);
  }
  const owner = lender.roots.find(root => is_inside(root, target, lender.platform));
  if (!owner) throw new Error(`cannot access "${requested}": outside lender read-only directories`);
  const reason = is_secret_or_vcs(owner, target);
  if (reason) throw new Error(`cannot access "${requested}": ${reason} is forbidden`);
  return { path: target, root: owner };
}

export function lender_read_tools(lender) {
  return lender?.roots?.length ? LENDER_TOOL_DEFS : [];
}

export function is_lender_read_tool(name) {
  return LENDER_TOOL_NAMES.has(name);
}

function glob_to_regex(pattern) {
  const normalized = String(pattern || '').replaceAll('\\', '/');
  const anchored = normalized.includes('/');
  let regex = anchored ? '^' : '(^|/)';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      regex += '.*';
      i++;
      if (normalized[i + 1] === '/') i++;
    } else if (ch === '*') regex += '[^/]*';
    else if (ch === '?') regex += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(ch)) regex += `\\${ch}`;
    else regex += ch;
  }
  regex += '$';
  return new RegExp(regex, 'i');
}

function walk_lender_files(lender, start_dir, root) {
  const results = [];
  const stack = [start_dir];
  let visited = 0;
  while (stack.length && visited < MAX_WALK_ENTRIES) {
    const current = stack.pop();
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (++visited >= MAX_WALK_ENTRIES) break;
      const full = join(current, entry.name);
      let real;
      try { real = realpathSync.native(full); } catch { continue; }
      if (!is_inside(root, real, lender.platform)) continue;
      if (lender.forbidden.some(item => is_inside(item, real, lender.platform))) continue;
      if (is_secret_or_vcs(root, real)) continue;
      let info;
      try { info = statSync(real); } catch { continue; }
      if (info.isDirectory()) stack.push(real);
      else if (info.isFile()) results.push({ path: real, mtimeMs: info.mtimeMs, size: info.size });
    }
  }
  return results;
}

function read_utf8_file(path) {
  const info = statSync(path);
  if (!info.isFile()) throw new Error('not a regular file');
  if (info.size > MAX_FILE_BYTES) throw new Error(`file exceeds ${MAX_FILE_BYTES}-byte limit`);
  const buf = readFileSync(path);
  if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) throw new Error('binary file');
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}

/** Execute one strictly read-only lender tool; never mutates the filesystem. */
export function run_lender_read_tool(lender, name, args = {}) {
  try {
    if (name === 'lender_read') {
      const { path } = resolve_lender_read_path(lender, args.file_path);
      const text = read_utf8_file(path);
      const lines = text.split(/\r?\n/);
      const offset = Math.max(1, Number.isInteger(args.offset) ? args.offset : 1);
      const limit = Math.max(1, Math.min(Number.isInteger(args.limit) ? args.limit : READ_LIMIT, READ_LIMIT));
      const out = [];
      let bytes = 0;
      for (let i = offset - 1; i < Math.min(lines.length, offset - 1 + limit); i++) {
        const line = `${i + 1}: ${lines[i].slice(0, READ_MAX_LINE_LENGTH)}`;
        if (bytes + Buffer.byteLength(line, 'utf8') > READ_MAX_BYTES) break;
        out.push(line);
        bytes += Buffer.byteLength(line, 'utf8') + 1;
      }
      return out.join('\n');
    }
    if (name === 'lender_glob') {
      if (typeof args.pattern !== 'string' || !args.pattern.trim()) throw new Error('pattern must be a non-empty string');
      const matcher = glob_to_regex(args.pattern);
      const base = args.path ? [resolve_lender_read_path(lender, args.path)] : lender.roots.map(root => ({ path: root, root }));
      const matched = [];
      for (const item of base) {
        for (const file of walk_lender_files(lender, item.path, item.root)) {
          const rel = relative(item.root, file.path).split(sep).join('/');
          if (matcher.test(rel)) matched.push({ rel, path: file.path, mtimeMs: file.mtimeMs });
        }
      }
      matched.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return matched.slice(0, GLOB_MAX_RESULTS).map(item => item.rel).join('\n');
    }
    if (name === 'lender_grep') {
      if (typeof args.pattern !== 'string' || !args.pattern) throw new Error('pattern must be a non-empty string');
      const regex = new RegExp(args.pattern);
      const include = args.include ? glob_to_regex(args.include) : null;
      const base = args.path ? [resolve_lender_read_path(lender, args.path)] : lender.roots.map(root => ({ path: root, root }));
      const lines_out = [];
      for (const item of base) {
        const files = statSync(item.path).isFile()
          ? [{ path: item.path, size: statSync(item.path).size }]
          : walk_lender_files(lender, item.path, item.root);
        for (const file of files) {
          if (lines_out.length >= GREP_MAX_MATCHES) break;
          const rel = relative(item.root, file.path).split(sep).join('/');
          if (include && !include.test(rel)) continue;
          let text;
          try { text = read_utf8_file(file.path); } catch { continue; }
          const file_lines = text.split(/\r?\n/);
          for (let i = 0; i < file_lines.length && lines_out.length < GREP_MAX_MATCHES; i++) {
            if (regex.test(file_lines[i])) {
              lines_out.push(`${rel}:${i + 1}: ${file_lines[i].slice(0, GREP_MAX_LINE_LENGTH)}`);
            }
          }
        }
      }
      return lines_out.join('\n');
    }
    return { error: `不支持的只读资料工具：${name}` };
  } catch (error) {
    return { error: error.message || String(error) };
  }
}

/**
 * Build a whitelisted child process environment for lending mode.
 * Strips host secrets/API keys and redirects temp/home directories to the lease sandbox.
 */
export function lending_child_env(base_env = process.env, { temp_dir = '', home_dir = '', extra = {} } = {}) {
  const result = {};
  for (const [key, value] of Object.entries(base_env || {})) {
    if (value === undefined) continue;
    if (ENV_WHITELIST.has(key.toUpperCase())) result[key] = value;
  }
  if (temp_dir) {
    result.TEMP = temp_dir;
    result.TMP = temp_dir;
    result.TMPDIR = temp_dir;
  }
  if (home_dir) {
    result.HOME = home_dir;
    result.USERPROFILE = home_dir;
  }
  for (const [key, value] of Object.entries(extra || {})) {
    if (value !== undefined) result[key] = String(value);
  }
  return result;
}

/**
 * Per-lease circuit breaker tracking replies (idempotent by submission_id), attempts, cost, web calls and duration.
 */
export function create_lease_limiter({
  max_replies = 0,
  max_attempts = 0,
  max_cost_usd = 0,
  max_web_calls = 0,
  max_minutes = 0,
  started_at = Date.now(),
} = {}) {
  const seen_submissions = new Set();
  const seen_web_calls = new Set();
  const pending_reservations = new Map();
  const settled_attempts = new Set();
  let replies = 0;
  let attempts = 0;
  let settled_cost_usd = 0;
  let web_cost_usd = 0;
  let web_calls = 0;
  const deadline_ms = max_minutes > 0 ? started_at + max_minutes * 60_000 : 0;

  const reserved_cost_usd = () => [...pending_reservations.values()].reduce((sum, v) => sum + v, 0);
  const total_cost_usd = () => settled_cost_usd + web_cost_usd + reserved_cost_usd();

  function check_limits(extra_cost = 0, now = Date.now()) {
    if (deadline_ms > 0 && now >= deadline_ms) return { allowed: false, limit: 'time', reason: '租约时长已到期' };
    if (max_replies > 0 && replies >= max_replies) return { allowed: false, limit: 'replies', reason: `已达到有效回答上限（${max_replies} 次）` };
    if (max_attempts > 0 && attempts >= max_attempts) return { allowed: false, limit: 'attempts', reason: `已达到推理尝试上限（${max_attempts} 次）` };
    if (max_cost_usd > 0 && total_cost_usd() + extra_cost > max_cost_usd) {
      return { allowed: false, limit: 'cost', reason: `已达到费用上限（$${max_cost_usd}）` };
    }
    return { allowed: true };
  }

  return {
    check_before_attempt(estimated_cost_usd = 0, now = Date.now()) {
      return check_limits(Math.max(0, Number(estimated_cost_usd) || 0), now);
    },
    reserve_attempt(attempt_id, estimated_cost_usd = 0, now = Date.now()) {
      const est = Math.max(0, Number(estimated_cost_usd) || 0);
      const check = check_limits(est, now);
      if (!check.allowed) return check;
      attempts += 1;
      if (attempt_id != null && est > 0) pending_reservations.set(String(attempt_id), est);
      return { allowed: true, attempts, total_cost_usd: total_cost_usd() };
    },
    settle_attempt(attempt_id, actual_cost_usd = null) {
      const key = String(attempt_id ?? '');
      if (key && settled_attempts.has(key)) {
        return { duplicate: true, settled_cost_usd, reserved_cost_usd: reserved_cost_usd(), total_cost_usd: total_cost_usd() };
      }
      if (actual_cost_usd !== null && Number.isFinite(Number(actual_cost_usd))) {
        pending_reservations.delete(key);
        if (key) settled_attempts.add(key);
        settled_cost_usd += Math.max(0, Number(actual_cost_usd));
      }
      // When actual_cost_usd is null/unknown, keep the worst-case reservation intact.
      return { duplicate: false, settled_cost_usd, reserved_cost_usd: reserved_cost_usd(), total_cost_usd: total_cost_usd() };
    },
    record_reply(submission_id) {
      const key = String(submission_id || '');
      if (key && seen_submissions.has(key)) {
        const after = check_limits(0);
        return { recorded: false, duplicate: true, replies, exceeded: !after.allowed, limit: after.limit, reason: after.reason };
      }
      if (key) seen_submissions.add(key);
      replies += 1;
      const after = check_limits(0);
      return { recorded: true, duplicate: false, replies, exceeded: !after.allowed, limit: after.limit, reason: after.reason };
    },
    check_and_record_web_call(estimated_cost_usd = 0, now = Date.now(), call_id = '') {
      const key = String(call_id || '');
      if (key && seen_web_calls.has(key)) {
        return { allowed: true, duplicate: true, web_calls, total_cost_usd: total_cost_usd() };
      }
      const est = Math.max(0, Number(estimated_cost_usd) || 0);
      if (deadline_ms > 0 && now >= deadline_ms) return { allowed: false, limit: 'time', reason: '租约时长已到期' };
      if (max_web_calls > 0 && web_calls >= max_web_calls) return { allowed: false, limit: 'web_calls', reason: `已达到本租约联网调用上限（${max_web_calls} 次）` };
      if (max_cost_usd > 0 && total_cost_usd() + est > max_cost_usd) {
        return { allowed: false, limit: 'cost', reason: `联网消耗超出本租约费用上限（$${max_cost_usd}）` };
      }
      if (key) seen_web_calls.add(key);
      web_calls += 1;
      web_cost_usd += est;
      return { allowed: true, duplicate: false, web_calls, total_cost_usd: total_cost_usd() };
    },
    status(now = Date.now()) {
      const check = check_limits(0, now);
      return {
        replies, attempts, web_calls,
        settled_cost_usd, web_cost_usd,
        reserved_cost_usd: reserved_cost_usd(),
        total_cost_usd: total_cost_usd(),
        exceeded: !check.allowed,
        limit: check.limit || '',
        reason: check.reason || '',
      };
    },
  };
}

function trusted_lease_bases(service_home = '', allowed_base_dirs = []) {
  const candidates = [
    service_home && join(service_home, 'leases'),
    service_home && join(service_home, 'external', 'runtime'),
    service_home && join(service_home, 'external', 'drafts'),
    service_home && join(service_home, 'external', 'work'),
    ...(allowed_base_dirs || []),
  ].filter(Boolean);
  return [...new Set(candidates.map(dir => resolve_real(resolve(dir))))];
}

/**
 * Verify that `target` is a real (non-symlink/non-junction) descendant strictly inside one of `trusted_bases`,
 * never a protected root or unrelated host directory.
 */
function verified_lease_path(target, trusted_bases, { service_home = '', user_home = homedir(), platform = process.platform } = {}) {
  if (!target || typeof target !== 'string' || is_unc_path(target)) return '';
  if (!trusted_bases.length) return '';
  const norm = resolve(target);
  if (norm === dirname(norm)) return ''; // Never delete filesystem root.
  const protected_exact = [service_home, user_home, join(user_home, '.codiscuss'), join(user_home, '.pi')].filter(Boolean).map(p => resolve(p));
  if (protected_exact.some(p => normalize_for_compare(p, platform) === normalize_for_compare(norm, platform))) return '';
  const linfo = lstatSync(norm, { throwIfNoEntry: false });
  if (!linfo) return '';
  if (linfo.isSymbolicLink()) return ''; // Never follow or delete symlinks/junctions.
  let real_parent, real_target;
  try {
    real_parent = realpathSync.native(dirname(norm));
    real_target = realpathSync.native(norm);
  } catch { return ''; }
  const owned = trusted_bases.some(base => {
    const norm_base = normalize_for_compare(base, platform);
    const norm_target = normalize_for_compare(real_target, platform);
    if (norm_base === norm_target) return false; // Never delete the base directory itself.
    return is_inside(base, real_parent, platform) && is_inside(base, real_target, platform);
  });
  return owned ? real_target : '';
}

function remove_pi_context_files(directory, removed, errors) {
  if (!directory) return;
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!entry.name.endsWith('-pi-context.json') && !entry.name.endsWith('-pi-append.md')) continue;
    const full = join(directory, entry.name);
    try {
      rmSync(full, { force: true });
      removed.push(full);
    } catch (error) {
      errors.push(`${full}: ${error.message}`);
    }
  }
}

/** Load authoritative lease->session bindings from `<service_home>/external/invited.json` when present. */
function read_lender_bindings(service_home = '') {
  if (!service_home) return null;
  const store_path = join(service_home, 'external', 'invited.json');
  try {
    const raw = JSON.parse(readFileSync(store_path, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.records || typeof raw.records !== 'object') return null;
    return raw.records;
  } catch { return null; }
}

/**
 * Verify that `session_id` is authoritatively owned by this lease (and not by any other lease).
 * Returns `{ ok: true }` or `{ ok: false, reason }`.
 */
function verify_session_ownership(record, { service_home = '', safe_cwd = '', lease_bindings = null, verify_session_owner = null } = {}) {
  const { lease_id = '', session_id = '', execution_id = null } = record;
  if (typeof session_id !== 'string' || !SESSION_ID_RE.test(session_id)) {
    return { ok: false, reason: 'invalid_session_id' };
  }
  if (record.cwd && !safe_cwd) {
    return { ok: false, reason: 'unverified_cwd' };
  }
  if (typeof verify_session_owner === 'function') {
    const ok = Boolean(verify_session_owner({ lease_id, session_id, execution_id, cwd: safe_cwd }));
    return ok ? { ok: true } : { ok: false, reason: 'session_owner_mismatch' };
  }
  const bindings = lease_bindings || read_lender_bindings(service_home);
  if (!bindings || typeof bindings !== 'object') {
    return { ok: false, reason: 'missing_authoritative_binding' };
  }
  const entries = Object.values(bindings).filter(item => item && typeof item === 'object');
  // Identify which entry represents this lease (by lease_id, or by record_id + execution_id from verified external/work/<rec>/<exec> cwd).
  let target_lease_id = lease_id;
  let expected_exec = execution_id;
  if (!target_lease_id && safe_cwd && service_home) {
    const work_root = resolve_real(resolve(join(service_home, 'external', 'work')));
    if (is_inside(work_root, safe_cwd)) {
      const parts = relative(work_root, safe_cwd).split(sep).filter(Boolean);
      const rec = parts[0] ? bindings[parts[0]] : null;
      if (rec?.hire?.lease_id) {
        target_lease_id = rec.hire.lease_id;
        if (expected_exec == null && parts[1] !== undefined) expected_exec = parts[1];
      }
    }
  }
  if (!target_lease_id) return { ok: false, reason: 'missing_lease_id' };

  // Refuse if any OTHER lease claims this session_id.
  for (const item of entries) {
    const item_lease = item.hire?.lease_id || item.lease_id || '';
    const sessions = item.hire?.sessions || item.sessions || {};
    if (item_lease && item_lease !== target_lease_id && Object.hasOwn(sessions, session_id)) {
      return { ok: false, reason: 'owned_by_another_lease' };
    }
  }
  // Confirm this lease explicitly owns session_id (and execution_id when provided).
  const owner = entries.find(item => (item.hire?.lease_id || item.lease_id) === target_lease_id);
  const owner_sessions = owner?.hire?.sessions || owner?.sessions || null;
  if (!owner_sessions || !Object.hasOwn(owner_sessions, session_id)) {
    return { ok: false, reason: 'session_not_registered_to_lease' };
  }
  if (expected_exec != null && String(owner_sessions[session_id]) !== String(expected_exec)) {
    return { ok: false, reason: 'execution_session_mismatch' };
  }
  return { ok: true };
}

/**
 * Clean up all local artifacts of a finished or aborted lease:
 * adapter session (only after authoritative lease->execution->session ownership verification),
 * verified *-pi-context.json / *-pi-append.md, draft, mirror, temp and lease directories.
 */
export function cleanup_lease(record = {}, { adapters = {}, service_home = '', user_home = homedir(), allowed_base_dirs = [], lease_bindings = null, verify_session_owner = null } = {}) {
  const removed_paths = [];
  const errors = [];
  let removed_session = false;
  let skipped_session = null;
  const bases = trusted_lease_bases(service_home, allowed_base_dirs);

  const adapter = adapters[record.adapter];
  if (adapter?.session?.remove && record.session_id) {
    const safe_cwd = record.cwd ? verified_lease_path(record.cwd, bases, { service_home, user_home }) : '';
    const ownership = verify_session_ownership(record, { service_home, safe_cwd, lease_bindings, verify_session_owner });
    if (!ownership.ok) {
      skipped_session = { session_id: String(record.session_id), reason: ownership.reason };
    } else {
      try {
        const outcome = adapter.session.remove(record.session_id, { service_home, cwd: safe_cwd, home: user_home });
        removed_session = Array.isArray(outcome?.removed) ? outcome.removed.length > 0 : Boolean(outcome?.removed);
      } catch (error) {
        errors.push(`session(${record.session_id}): ${error.message}`);
      }
    }
  }

  // Verify ownership BEFORE scanning/removing context files or deleting directories.
  const derived_lease_dir = service_home && typeof record.lease_id === 'string' && LEASE_ID_RE.test(record.lease_id)
    ? join(service_home, 'leases', record.lease_id) : '';
  const raw_context_dirs = [record.task_directory, record.lease_directory, derived_lease_dir].filter(Boolean);
  for (const dir of [...new Set(raw_context_dirs)]) {
    const safe = verified_lease_path(dir, bases, { service_home, user_home });
    if (safe) remove_pi_context_files(safe, removed_paths, errors);
  }

  const raw_dirs = [record.draft_directory, record.mirror_directory, record.temp_directory, record.lease_directory, derived_lease_dir].filter(Boolean);
  for (const dir of [...new Set(raw_dirs)]) {
    const safe = verified_lease_path(dir, bases, { service_home, user_home });
    if (!safe) continue;
    try {
      rmSync(safe, { recursive: true, force: true });
      removed_paths.push(safe);
    } catch (error) {
      errors.push(`${safe}: ${error.message}`);
    }
  }

  return { removed_session, ...(skipped_session ? { skipped_session } : {}), removed_paths, errors };
}

/**
 * Crash-recovery sweep: remove leftover lease directories not in `active_lease_ids`.
 * Requires valid `lease.json` with matching `lease_id`; session deletion requires authoritative ownership verification.
 */
export function sweep_stale_leases(service_home, active_lease_ids = [], { adapters = {}, user_home = homedir(), leases_dir = '', lease_bindings = null, verify_session_owner = null } = {}) {
  const root = leases_dir || (service_home ? join(service_home, 'leases') : '');
  const active = new Set((active_lease_ids || []).map(String));
  const swept = [];
  const skipped = [];
  const skipped_sessions = [];
  const errors = [];
  if (!root || is_unc_path(root)) return { swept, skipped, skipped_sessions, errors };
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return { swept, skipped, skipped_sessions, errors }; }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const lease_id = entry.name;
    if (!LEASE_ID_RE.test(lease_id) || active.has(lease_id)) continue;
    const full = join(root, lease_id);
    let meta;
    try {
      const meta_path = join(full, 'lease.json');
      if (lstatSync(meta_path).isSymbolicLink()) { skipped.push(lease_id); continue; }
      meta = JSON.parse(readFileSync(meta_path, 'utf8'));
    } catch {
      skipped.push(lease_id);
      continue; // Never delete a subdirectory lacking valid lease.json metadata.
    }
    if (!meta || typeof meta !== 'object' || meta.lease_id !== lease_id) {
      skipped.push(lease_id);
      continue;
    }
    const record = {
      lease_id,
      adapter: typeof meta.adapter === 'string' ? meta.adapter : '',
      session_id: typeof meta.session_id === 'string' && SESSION_ID_RE.test(meta.session_id) ? meta.session_id : '',
      execution_id: meta.execution_id ?? null,
      lease_directory: full,
    };
    const res = cleanup_lease(record, {
      adapters, service_home, user_home,
      allowed_base_dirs: leases_dir ? [leases_dir] : [],
      lease_bindings, verify_session_owner,
    });
    if (res.skipped_session) skipped_sessions.push({ lease_id, ...res.skipped_session });
    errors.push(...res.errors);
    swept.push(lease_id);
  }
  return { swept, skipped, skipped_sessions, errors };
}
