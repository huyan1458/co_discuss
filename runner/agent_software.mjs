/**
 * Local AI software inventory, version checks and npm-global CLI updates for the Settings → AI 软件 page.
 *
 * Static facts (npm package name, desktop-bundled hints, self-update commands) live in `runner/adapters/profiles.mjs`
 * (`distribution`), keeping software-specific rules out of product code (AGENTS.md red line 9).
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { account_space } from './account_space.mjs';
import { cli_login_programs, launch_policy, probe_cli_executable, resolve_launch, software_version } from './adapters/index.mjs';
import { ADAPTER_PROFILES, adapter_profile, compare_semver, is_newer_semver, setup_clients, unverified_version_warning } from './adapters/profiles.mjs';
export { compare_semver, is_newer_semver };
import { setTimeout as delay } from 'node:timers/promises';
import { probe_sanitized_login_statuses } from './cli_login.mjs';
import { change_maintenance, maintenance, process_alive } from './software_gate.mjs';
import { connect_client, detect_clients } from './discussion_setup.mjs';
import { launch_settings } from './discussion_launch.mjs';
import { clear_software_connection, disabled_software_ids, set_software_disabled } from './launch_settings.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';
import { ISOLATED_ACCOUNT_VARIABLE } from './os_users.mjs';
import { registered_device_key } from './device_auth.mjs';

const LATEST_TTL_MS = 60 * 60 * 1000;
const REGISTRY_TIMEOUT_MS = 8000;
const REGISTRY_ATTEMPTS = 2;
const NPM_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const NPM_PREFIX_TIMEOUT_MS = 5000;
const CACHE_FILE = 'software-latest-cache.json';
const LIST_CACHE_FILE = 'software-list-cache.json';
const LIST_CACHE_TTL_MS = 10 * 60 * 1000;
// Matches DEFAULT_PLATFORM_ORDER in frontend/member-actions.js so Settings → AI 软件 follows the New Room platform order.
const SOFTWARE_PLATFORM_ORDER = ['Claude', 'Codex', 'Antigravity', 'Grok', 'DSH', 'Doubao', 'CodeBuddy', 'TRAE'];
const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const latest_memory = new Map();
let cached_npm_prefix = null;

function software_error(code, message, http_status = 400, error_text = null) {
  return Object.assign(new Error(message), {
    code,
    http_status,
    details: {},
    ...(error_text ? { error_text } : {}),
  });
}

/** Resolve npm's global prefix directory once per process (or from overrides in tests). */
export function detect_npm_prefix(env = process.env, run_sync = spawnSync) {
  if (env === process.env && run_sync === spawnSync && cached_npm_prefix !== null) return cached_npm_prefix;
  let prefix = '';
  try {
    const script = npm_cli_script();
    const result = script ? run_sync(process.execPath, [script, 'prefix', '-g'], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: NPM_PREFIX_TIMEOUT_MS,
    }) : null;
    if (result?.status === 0 && result.stdout?.trim()) prefix = resolve(result.stdout.trim().split(/\r?\n/)[0]);
  } catch { /* Fall back to standard locations below. */ }
  if (!prefix && process.platform === 'win32' && env.APPDATA) {
    const fallback = join(env.APPDATA, 'npm');
    if (existsSync(fallback)) prefix = resolve(fallback);
  }
  if (env === process.env && run_sync === spawnSync) cached_npm_prefix = prefix;
  return prefix;
}

function normalize_compare_path(path, platform = process.platform) {
  const clean = String(path || '').replace(/^\\\\\?\\/, '');
  const resolved = isAbsolute(clean) ? resolve(clean) : clean;
  return platform === 'win32' ? resolved.replaceAll('/', '\\').toLowerCase() : resolved;
}

function path_inside(root, target, platform = process.platform) {
  if (!root || !target) return false;
  const base = normalize_compare_path(root, platform).replace(/[\\/]+$/, '');
  const item = normalize_compare_path(target, platform);
  return item === base || item.startsWith(base + (platform === 'win32' ? '\\' : '/'));
}

function is_desktop_bundled_path(executable, platform = process.platform) {
  if (!executable) return false;
  const normalized = String(executable).replaceAll('\\', '/');
  if (platform === 'win32' && /\/WindowsApps\/[^/]+\//i.test(normalized)) return true;
  if (platform === 'darwin' && /\/Applications\/[^/]+\.app\//i.test(normalized)) return true;
  return /\/app\/resources\//i.test(normalized);
}

/** Check whether an npm package is installed inside the global npm node_modules directory and return its package.json version. */
export function read_npm_global_package(npm_prefix, package_name) {
  if (!npm_prefix || !package_name) return null;
  const roots = process.platform === 'win32'
    ? [join(npm_prefix, 'node_modules'), join(npm_prefix, 'lib', 'node_modules')]
    : [join(npm_prefix, 'lib', 'node_modules'), join(npm_prefix, 'node_modules')];
  const parts = package_name.split('/');
  for (const root of roots) {
    const pkg_file = join(root, ...parts, 'package.json');
    try {
      const parsed = JSON.parse(readFileSync(pkg_file, 'utf8'));
      if (parsed && typeof parsed.version === 'string') {
        return { root: join(root, ...parts), version: parsed.version };
      }
    } catch { /* Try next candidate. */ }
  }
  return null;
}

function has_npm_shim(npm_prefix, commands = [], platform = process.platform) {
  if (!npm_prefix || !commands.length) return false;
  const dirs = platform === 'win32' ? [npm_prefix, join(npm_prefix, 'bin')] : [join(npm_prefix, 'bin'), npm_prefix];
  const suffixes = platform === 'win32' ? ['.cmd', '.ps1', ''] : [''];
  return dirs.some(dir => commands.some(cmd => suffixes.some(ext => existsSync(join(dir, `${cmd}${ext}`)))));
}

/**
 * Classify how a software entry was installed and whether CoDiscuss can update it via `npm install -g`:
 * - `npm_global`: executable lives under npm global prefix (or its npm package + shim live there and were not overridden by a desktop bundle)
 * - `desktop_bundled`: CLI executable sits inside a desktop application bundle (e.g. WindowsApps Codex Desktop)
 * - `desktop_app`: desktop application adapter (`kind === 'app'`)
 * - `custom`: user configured a path in launch-settings that differs from the auto-detected path
 * - `standalone`: native installer / standalone binary outside npm global
 * - `none`: not installed
 */
export function classify_software_source({
  profile,
  executable,
  detected_executable = '',
  configured_executable = '',
  npm_prefix = '',
  platform = process.platform,
}) {
  const distribution = profile?.distribution || {};
  if (profile?.kind === 'app' || distribution.desktop_app) {
    if (!executable) return { source: 'none', npm_updatable: false, npm_package: '' };
    const custom = Boolean(configured_executable && detected_executable
      && normalize_compare_path(configured_executable, platform) !== normalize_compare_path(detected_executable, platform));
    return { source: custom ? 'custom' : 'desktop_app', npm_updatable: false, npm_package: '' };
  }
  if (!executable) return { source: 'none', npm_updatable: false, npm_package: distribution.npm_package || '' };
  if (is_desktop_bundled_path(executable, platform)) {
    return {
      source: 'desktop_bundled',
      desktop_label: distribution.desktop_bundled_label || '',
      npm_updatable: false,
      npm_package: distribution.npm_package || '',
    };
  }
  const npm_pkg = distribution.npm_package || '';
  const global_pkg = npm_pkg ? read_npm_global_package(npm_prefix, npm_pkg) : null;
  const inside_npm = Boolean(npm_prefix && path_inside(npm_prefix, executable, platform));
  // Only executables directly served from npm's global prefix (or a package without a separate self-managed native binary
  // unless its executable is in npm_prefix) are safe to update via `npm install -g`: e.g. Claude Code's `~/.local/bin/claude.exe`
  // is its own native installer even if an old npm folder existed; CodeBuddy's npm package installs/wraps its binary when
  // the npm package + shim are installed globally and no custom override points elsewhere.
  const commands = profile?.setup_probe?.commands || [];
  const custom = Boolean(configured_executable && detected_executable
    && normalize_compare_path(configured_executable, platform) !== normalize_compare_path(detected_executable, platform));
  const npm_backed_native = Boolean(!inside_npm && !custom && global_pkg && !distribution.self_update
    && has_npm_shim(npm_prefix, commands, platform));
  if (inside_npm || npm_backed_native) {
    return {
      source: 'npm_global',
      npm_updatable: Boolean(npm_pkg && (global_pkg || inside_npm)),
      npm_package: npm_pkg,
      npm_package_version: global_pkg?.version || '',
    };
  }
  return {
    source: custom ? 'custom' : 'standalone',
    npm_updatable: false,
    npm_package: npm_pkg,
  };
}

function read_latest_cache(home) {
  if (!home) return {};
  try {
    const raw = JSON.parse(readFileSync(join(home, CACHE_FILE), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

function write_latest_cache(home, entries) {
  if (!home) return;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    atomic_json(join(home, CACHE_FILE), entries);
  } catch { /* Read-only test homes keep in-memory cache only. */ }
}

async function fetch_npm_latest_once(package_name, fetch_impl = fetch) {
  const encoded = package_name.startsWith('@')
    ? `@${encodeURIComponent(package_name.slice(1).split('/')[0])}/${encodeURIComponent(package_name.split('/')[1] || '')}`
    : encodeURIComponent(package_name);
  const url = `https://registry.npmjs.org/${encoded}/latest`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      // Send only the package URL; no local version, OS, node or machine headers.
      const response = await fetch_impl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      });
      if (!response.ok) return '';
      const data = await response.json();
      return typeof data?.version === 'string' ? data.version.trim() : '';
    } catch {
      if (attempt >= REGISTRY_ATTEMPTS) return '';
    }
  }
}

/**
 * Query latest published versions for a set of npm package names, cached on disk and in memory for 1 hour.
 * Even `refresh` respects the 1-hour rate limit per package ("最新版本查询只发包名，不带本机信息，结果缓存，每小时最多查一次").
 */
export async function resolve_latest_versions(home, packages, { fetch_impl = fetch, now = Date.now() } = {}) {
  const unique = [...new Set((packages || []).filter(Boolean))];
  if (!unique.length) return {};
  const disk = read_latest_cache(home);
  const result = {};
  const to_query = [];
  for (const pkg of unique) {
    const mem = latest_memory.get(pkg);
    const saved = disk[pkg];
    const entry = mem && (!saved || mem.at >= saved.at) ? mem : saved;
    if (entry && typeof entry.version === 'string' && entry.version && now - (entry.at || 0) < LATEST_TTL_MS) {
      latest_memory.set(pkg, entry);
      result[pkg] = entry.version;
    } else if (entry && entry.version === '' && now - (entry.at || 0) < LATEST_TTL_MS) {
      result[pkg] = '';
    } else {
      to_query.push({ pkg, fallback: entry?.version || '' });
    }
  }
  if (to_query.length) {
    const next_disk = { ...disk };
    await Promise.all(to_query.map(async ({ pkg, fallback }) => {
      const version = await fetch_npm_latest_once(pkg, fetch_impl);
      if (version) {
        const entry = { version, at: now };
        latest_memory.set(pkg, entry);
        next_disk[pkg] = entry;
        result[pkg] = version;
      } else {
        result[pkg] = fallback;
      }
    }));
    write_latest_cache(home, next_disk);
  }
  return result;
}

/** Reset in-memory caches for isolated unit tests. */
export function reset_software_caches() {
  latest_memory.clear();
  cached_npm_prefix = null;
}

/** The software's own update command from its profile, or null. */
function self_update_spec(distribution) {
  const spec = distribution?.self_update;
  return spec && Array.isArray(spec.args) ? spec : null;
}

function run_file(file, args, { env = process.env, timeout = REGISTRY_TIMEOUT_MS } = {}) {
  return new Promise((done, fail) => {
    const child = execFile(file, args, { env, timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => error ? fail(Object.assign(error, { output: `${stdout || ''}${stderr || ''}` })) : done(`${stdout || ''}${stderr || ''}`));
    child.stdin?.end();
  });
}

/**
 * The newest version of software that updates itself, read where the profile says (a text address, or the JSON the
 * software prints); '' when unknown. Cached with the npm answers, so it is read at most once an hour.
 */
async function resolve_self_latest(home, id, spec, executable, { env, fetch_impl, now }) {
  const source = spec?.latest;
  if (!source) return '';
  const key = `self:${id}`;
  const entry = latest_memory.get(key) || read_latest_cache(home)[key];
  if (entry && now - (entry.at || 0) < LATEST_TTL_MS) return entry.version || '';
  let version = '';
  try {
    if (source.url) {
      const response = await fetch_impl(source.url, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
      if (response.ok) version = (await response.text()).trim();
    } else if (source.check_args) {
      version = String(JSON.parse(await run_file(executable, source.check_args, { env }))?.[source.field] || '').trim();
    }
  } catch { /* Unknown stays empty and is not offered as an update. */ }
  if (!SEMVER_PATTERN.test(version)) version = '';
  const saved = { version, at: now };
  latest_memory.set(key, saved);
  write_latest_cache(home, { ...read_latest_cache(home), [key]: saved });
  return version;
}

// A delivery counts as running when its runner touched it this recently (the runner's own lease is far shorter).
const BUSY_WINDOW_MS = 30 * 60 * 1000;
// Mirrors LIVE in free_runner.mjs: the delivery states in which a member's software is running.
const LIVE_DELIVERY = ['reserving', 'delivering', 'sidecar_pending', 'running', 'retry_wait', 'storage_stopping'];

/**
 * The adapters with a member execution in progress, from the runner stores of the launches under `home`.
 * Only stores written recently are opened, since an idle launch cannot hold a live execution.
 */
export function busy_adapters(home, now = Date.now()) {
  return new Set(busy_rooms(home, now).keys());
}

export function busy_rooms(home, now = Date.now()) {
  const busy = new Map();
  let launches = [];
  try { launches = readdirSync(join(home, 'launches')); } catch { return busy; }
  for (const name of launches) {
    const directory = join(home, 'launches', name);
    const store = join(directory, 'runtime', 'runtime.sqlite3');
    const touched = Math.max(...['', '-wal'].map(suffix => statSync(store + suffix, { throwIfNoEntry: false })?.mtimeMs || 0));
    if (!touched || now - touched > BUSY_WINDOW_MS) continue;
    let db;
    try {
      const { participants = {}, room } = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'));
      const mark = adapter => {
        if (!busy.has(adapter)) busy.set(adapter, new Set());
        busy.get(adapter).add(room || name);
      };
      db = new DatabaseSync(store, { readOnly: true });
      for (const row of db.prepare('SELECT member,status,started,last_renew FROM free_deliveries').all()) {
        const adapter = participants[row.member]?.adapter;
        if (adapter && LIVE_DELIVERY.includes(row.status) && now - Math.max(row.started || 0, row.last_renew || 0) < BUSY_WINDOW_MS) mark(adapter);
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='software_chats'").get()) {
        for (const chat of db.prepare('SELECT adapter,pid FROM software_chats').all()) if (process_alive(chat.pid)) mark(chat.adapter);
      }
    } catch { /* An unreadable store is skipped; the update then relies on the confirmation shown first. */ }
    finally { try { db?.close(); } catch { /* Already closed. */ } }
  }
  return busy;
}

function sort_catalog_items(items) {
  const platform_rank = (platform) => {
    const index = SOFTWARE_PLATFORM_ORDER.indexOf(platform);
    return index === -1 ? SOFTWARE_PLATFORM_ORDER.length : index;
  };
  const kind_rank = (kind) => (kind === 'cli' ? 0 : kind === 'app' ? 1 : 2);
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (
      platform_rank(a.item.platform) - platform_rank(b.item.platform)
      || kind_rank(a.item.kind) - kind_rank(b.item.kind)
      || a.index - b.index
    ))
    .map(entry => entry.item);
}

function build_catalog_targets() {
  const probe_clients = setup_clients();
  const seen_adapters = new Set();
  const targets = [];
  for (const client of probe_clients) {
    const profile = client.adapter ? adapter_profile(client.adapter) : null;
    if (client.adapter) seen_adapters.add(client.adapter);
    targets.push({
      id: client.adapter || client.key,
      adapter: client.adapter || '',
      probe_key: client.key,
      client,
      profile,
      platform: profile?.platform || client.icon_platform || client.name,
      label: profile?.label || client.name,
      kind: profile?.kind || 'cli',
      location: profile?.location || 'executable',
      manual_only: !client.adapter,
    });
  }
  for (const [adapter, raw] of Object.entries(ADAPTER_PROFILES)) {
    if (seen_adapters.has(adapter) || raw.kind === 'api' || raw.kind === 'remote_bot') continue;
    const profile = adapter_profile(adapter);
    targets.push({
      id: adapter,
      adapter,
      probe_key: '',
      client: null,
      profile,
      platform: profile.platform || adapter,
      label: profile.label || adapter,
      kind: profile.kind,
      location: profile.location || 'executable',
      manual_only: false,
    });
  }
  return sort_catalog_items(targets);
}

function configured_location_for(participants, target) {
  if (!target.adapter || !participants || typeof participants !== 'object') return '';
  for (const item of Object.values(participants)) {
    if (item?.adapter !== target.adapter) continue;
    if (target.location === 'ipc_directory' && typeof item.ipc_directory === 'string' && item.ipc_directory.trim()) {
      return item.ipc_directory.trim();
    }
    if (typeof item.executable === 'string' && item.executable.trim()) {
      return item.executable.trim();
    }
  }
  return '';
}

/**
 * Locate a Microsoft Store / MSIX desktop app by package name on Windows without hardcoding versioned WindowsApps paths.
 */
export function detect_windows_appx(spec, { platform = process.platform, run_sync = spawnSync, env = process.env } = {}) {
  if (platform !== 'win32' || !spec?.package || !Array.isArray(spec.executable) || !spec.executable.length) {
    return { executable: '', version: '' };
  }
  try {
    const result = run_sync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '$p = Get-AppxPackage -Name $env:DISCUSS_APPX_PACKAGE -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1; if ($p) { [pscustomobject]@{ path = $p.InstallLocation; version = [string]$p.Version } | ConvertTo-Json -Compress }',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000, env: { ...env, DISCUSS_APPX_PACKAGE: spec.package } });
    if (!result || result.status !== 0 || !result.stdout) return { executable: '', version: '' };
    const info = JSON.parse(String(result.stdout).trim());
    const install_dir = typeof info?.path === 'string' ? info.path.trim() : '';
    if (!install_dir) return { executable: '', version: '' };
    const executable = join(install_dir, ...spec.executable);
    if (!statSync(executable, { throwIfNoEntry: false })?.isFile()) return { executable: '', version: '' };
    return { executable, version: typeof info?.version === 'string' ? info.version.trim() : '' };
  } catch {
    return { executable: '', version: '' };
  }
}

/**
 * Locate a desktop app installed at a standard per-user or machine path on Windows.
 */
export function detect_windows_app_paths(paths, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32' || !Array.isArray(paths) || !paths.length) return '';
  for (const parts of paths) {
    if (!Array.isArray(parts) || parts.length < 2) continue;
    const [root, ...rest] = parts;
    if (!env[root]) continue;
    const candidate = join(env[root], ...rest);
    try {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    } catch { /* Continue checking remaining fallback locations. */ }
  }
  return '';
}

/**
 * Detect a companion desktop app (such as Claude Desktop under the `claude` CLI adapter) without creating a duplicate adapter entry.
 */
export function detect_companion_app(spec, { platform = process.platform, env = process.env, run_sync = spawnSync } = {}) {
  if (!spec || typeof spec !== 'object') return null;
  let executable = spec.windows_app_paths ? detect_windows_app_paths(spec.windows_app_paths, { platform, env }) : '';
  let version = '';
  if (!executable && spec.windows_appx) {
    const appx = detect_windows_appx(spec.windows_appx, { platform, run_sync, env });
    if (appx.executable) {
      executable = appx.executable;
      version = appx.version;
    }
  }
  return {
    label: spec.label || '',
    installed: Boolean(executable),
    executable,
    version,
  };
}

function probe_app_location(target, path_value, { fallback_file = false } = {}) {
  if (!path_value) return { installed: false, ok: false };
  try {
    if (target.location === 'ipc_directory' && !fallback_file) {
      const dir_ok = statSync(path_value, { throwIfNoEntry: false })?.isDirectory() ?? false;
      const ready_ok = dir_ok && existsSync(join(path_value, 'ready.json'));
      return { installed: dir_ok, ok: ready_ok || dir_ok };
    }
    const file_ok = statSync(path_value, { throwIfNoEntry: false })?.isFile() ?? false;
    if (!file_ok) return { installed: false, ok: false };
    const allowed = process.platform === 'win32' ? target.profile?.windows_executables : null;
    if (allowed?.length && !allowed.some(name => name.toLowerCase() === basename(path_value).toLowerCase())) {
      return { installed: true, ok: false };
    }
    return { installed: true, ok: true };
  } catch {
    return { installed: false, ok: false };
  }
}

/**
 * Check restricted-tier verification and unverified-version warnings for an installed software entry via generic adapter
 * interfaces (`resolve_launch` + `unverified_version_warning`). Adapters that only declare `full` are never flagged for
 * `restricted_access`, while any adapter whose `current_version` exceeds `verified_version` gets a non-blocking `version_warning`.
 */
function inspect_software_warnings(adapter, profile, executable, current_version = '') {
  if (!adapter) return { restricted_access: null, version_warning: null, probed_version: '' };
  let restricted_access = null;
  let access_warning = null;
  let probed_version = '';
  const levels = profile?.access_levels;
  if (executable && Array.isArray(levels)) {
    for (const level of ['read', 'write']) {
      if (!levels.includes(level)) continue;
      const decision = resolve_launch(
        { adapter, executable },
        launch_policy('member', { project_access: level }),
        { report_access: true },
      );
      const access = decision.restricted_access;
      if (!probed_version && access?.version) probed_version = access.version;
      if (decision.missing.includes('restricted_access') && access?.supported === false) {
        const { reason, reason_text, version, verified_version } = access;
        restricted_access = {
          supported: false,
          reason: reason || decision.reason || '',
          ...(reason_text ? { reason_text } : {}),
          ...(version ? { version } : {}),
          ...(verified_version ? { verified_version } : {}),
        };
        break;
      }
      if (!access_warning && access?.unverified) {
        access_warning = {
          unverified: true,
          version: access.version || '',
          verified_version: access.verified_version || profile?.verified_version || '',
          reason: access.warning || '',
          ...(access.warning_text ? { reason_text: access.warning_text } : {}),
        };
      }
    }
  }
  const effective_version = current_version || probed_version;
  const baseline_warning = effective_version ? unverified_version_warning(adapter, effective_version) : null;
  const raw_warning = !restricted_access ? (baseline_warning || access_warning) : null;
  const version_warning = raw_warning
    ? { ...raw_warning, reason: raw_warning.reason_text ? t(raw_warning.reason_text.template, raw_warning.reason_text.params) : raw_warning.reason }
    : null;
  return { restricted_access, version_warning, probed_version };
}

/**
 * Inspect all supported local AI software entries: installation status, `--version` probe result, current version,
 * cached/queried latest version, executable path, source and whether npm global update is available.
 */
export async function inspect_agent_software(home, {
  refresh = false,
  env = process.env,
  search_path = env.PATH || '',
  fetch_impl = fetch,
  run_sync = spawnSync,
  login_probe_impl = probe_sanitized_login_statuses,
  now = Date.now(),
} = {}) {
  const settings = launch_settings(home);
  const disabled_ids = new Set(disabled_software_ids(settings));
  const detected_list = detect_clients({}, search_path, env);
  const detected_by_key = new Map(detected_list.map(item => [item.key, item.executable || '']));
  const npm_prefix = detect_npm_prefix(env, run_sync);
  const targets = build_catalog_targets();
  const login_by_adapter = new Map(cli_login_programs().map(program => [program.adapter, program]));
  const packages = targets.map(item => item.profile?.distribution?.npm_package).filter(Boolean);
  const latest_map = await resolve_latest_versions(home, packages, { fetch_impl, now });

  const raw_items = await Promise.all(targets.map(async target => {
    let detected_executable = target.probe_key ? (detected_by_key.get(target.probe_key) || '') : '';
    let appx_version = '';
    if (!detected_executable && target.kind === 'app' && target.profile?.windows_appx) {
      const appx = detect_windows_appx(target.profile.windows_appx, { run_sync, env });
      if (appx.executable) {
        detected_executable = appx.executable;
        appx_version = appx.version;
      }
    }
    if (!detected_executable && target.kind === 'app' && target.profile?.windows_app_paths) {
      detected_executable = detect_windows_app_paths(target.profile.windows_app_paths, { env });
    }
    const configured_executable = configured_location_for(settings.participants, target);
    const configured_exists = Boolean(configured_executable && existsSync(configured_executable));
    const executable = configured_exists
      ? configured_executable
      : (detected_executable || configured_executable);
    const source_info = classify_software_source({
      profile: target.profile,
      executable: existsSync(executable) ? executable : '',
      detected_executable,
      configured_executable,
      npm_prefix,
    });
    const distribution = target.profile?.distribution || {};
    let installed = false;
    let version_ok = false;
    let current_version = '';
    if (target.kind === 'app') {
      const fallback_file = Boolean(detected_executable && executable === detected_executable && target.location === 'ipc_directory');
      const app_state = probe_app_location(target, executable, { fallback_file });
      installed = app_state.installed;
      version_ok = app_state.ok;
      if (installed && appx_version && executable === detected_executable) current_version = appx_version;
    } else if (executable && existsSync(executable)) {
      installed = true;
      if (target.adapter && !refresh) {
        current_version = await software_version({ adapter: target.adapter, executable }, home, { env });
        version_ok = Boolean(current_version);
      }
      if (!version_ok) {
        const probed = await probe_cli_executable(executable, {
          adapter: target.adapter,
          allow_cmd: Boolean(target.client?.allow_cmd),
          reject_version: target.client?.reject_version || null,
          env,
          extra_env: target.client?.env || null,
        });
        version_ok = probed.ok;
        if (probed.version) current_version = probed.version;
        if (target.adapter && refresh && probed.version) {
          await software_version({ adapter: target.adapter, executable }, home, { refresh: true, env });
        }
      }
    }
    // When CodeBuddy's native binary version differs from its global npm wrapper, report the executable's actual version
    // (`current_version`) while checking `latest_version` from npm.
    const npm_package = distribution.npm_package || '';
    const npm_updatable = Boolean(installed && source_info.npm_updatable && npm_package);
    const self_spec = self_update_spec(distribution);
    // Software that updates itself is updated by its own command when it is a standalone install, never through npm.
    const self_updatable = Boolean(installed && !npm_updatable && source_info.source === 'standalone' && self_spec);
    const latest_version = self_updatable && self_spec.latest
      ? await resolve_self_latest(home, target.id, self_spec, executable, { env, fetch_impl, now })
      : (npm_package && !self_updatable ? (latest_map[npm_package] || '') : '');
    const has_update = Boolean(installed && current_version && latest_version && is_newer_semver(latest_version, current_version));
    const update_method = npm_updatable ? 'npm' : self_updatable ? 'self' : '';
    const update_command = npm_updatable ? `npm install -g ${npm_package}@${latest_version || 'latest'}` : (self_updatable ? self_spec.command : '');
    const { restricted_access, version_warning, probed_version } = installed && version_ok
      ? inspect_software_warnings(target.adapter, target.profile, executable, current_version)
      : { restricted_access: null, version_warning: null, probed_version: '' };
    if (!current_version && probed_version) current_version = probed_version;
    const companion_app = target.profile?.companion_app
      ? detect_companion_app(target.profile.companion_app, { env, run_sync })
      : null;
    const login_program = target.adapter ? login_by_adapter.get(target.adapter) : null;

    return {
      id: target.id,
      adapter: target.adapter,
      platform: target.platform,
      label: target.label,
      kind: target.kind,
      tier: target.profile?.tier || '',
      verified_version: target.profile?.verified_version || '',
      location_kind: target.location,
      manual_only: target.manual_only,
      installed,
      command: target.client?.commands?.[0] || '',
      connectable: Boolean(target.client && target.adapter && target.kind === 'cli'),
      installable: Boolean(!installed && target.client && target.adapter && npm_package && npm_prefix && /^\d+\.\d+\.\d+[-.\w]*$/.test(latest_version)),
      version_ok,
      status: !installed ? 'not_installed' : version_ok ? 'ok' : 'error',
      ...(restricted_access ? { restricted_access } : {}),
      ...(version_warning ? { version_warning } : {}),
      ...(companion_app ? { companion_app } : {}),
      disabled: disabled_ids.has(target.id),
      executable: installed ? executable : (configured_executable || ''),
      configured_executable,
      path_missing: Boolean(configured_executable && !configured_exists),
      source: installed ? source_info.source : 'none',
      desktop_label: source_info.desktop_label || '',
      current_version,
      latest_version,
      has_update,
      npm_updatable,
      npm_package,
      update_method,
      self_update_command: self_spec?.command || '',
      update_command,
      login_key: login_program?.key || '',
      login_supported: Boolean(login_program?.supported),
    };
  }));

  const login_executables = {};
  for (const item of raw_items) {
    if (item.installed && item.version_ok && item.login_supported && item.login_key && item.executable) {
      login_executables[item.login_key] = item.executable;
    }
  }
  const login_statuses = Object.keys(login_executables).length && login_probe_impl
    ? (login_probe_impl(login_executables, { env, run_sync }) || {})
    : {};

  const items = raw_items.map(item => {
    let login_state = 'none';
    let login_method = '';
    if (item.installed) {
      if (item.kind === 'app') {
        login_state = 'app';
      } else if (!item.login_supported) {
        login_state = 'manual';
      } else if (!item.version_ok) {
        login_state = 'unknown';
      } else {
        const probed = login_statuses[item.login_key];
        login_state = probed?.state || 'unknown';
        login_method = probed?.state === 'signed_in' ? (probed.method || '') : '';
      }
    }
    return {
      ...item,
      login_state,
      ...(login_method ? { login_method } : {}),
    };
  });

  return {
    items,
    checked_at: now,
    can_update: !is_hosted_account(home, env),
  };
}

function is_hosted_account(home, env = process.env) {
  return env[ISOLATED_ACCOUNT_VARIABLE] === '1' || Boolean(account_space(home).projects_root);
}

/** Return the last inspected software list if still within TTL, so opening Settings does not re-probe every CLI. */
function read_list_cache(home, now = Date.now()) {
  try {
    const parsed = JSON.parse(readFileSync(join(home, LIST_CACHE_FILE), 'utf8'));
    if (!Array.isArray(parsed?.items) || !Number.isFinite(parsed.checked_at)) return null;
    if (now - parsed.checked_at >= LIST_CACHE_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Persist the inspected software list so subsequent reads (including from newly paired devices) answer at once. */
function write_list_cache(home, snapshot) {
  if (!home || !Array.isArray(snapshot?.items)) return;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    atomic_json(join(home, LIST_CACHE_FILE), { items: snapshot.items, checked_at: snapshot.checked_at || Date.now() });
  } catch { /* Caching never fails a read or update. */ }
}

/** Overlay fast-changing local state (disabled flags, hosted guard, update job) onto a fresh or cached snapshot. */
function overlay_live_state(home, snapshot, env = process.env) {
  const settings = launch_settings(home);
  const rooms = busy_rooms(home);
  const state = maintenance(home);
  const disabled_software = disabled_software_ids(settings);
  const disabled_set = new Set(disabled_software);
  const login_by_adapter = new Map(cli_login_programs().map(program => [program.adapter, program]));
  const items = snapshot.items.map(item => {
    const profile = item.adapter ? adapter_profile(item.adapter) : null;
    const configured_executable = configured_location_for(settings.participants, {
      adapter: item.adapter,
      location: item.location_kind || profile?.location || 'executable',
    });
    const configured_exists = Boolean(configured_executable && existsSync(configured_executable));
    const login_program = item.adapter ? login_by_adapter.get(item.adapter) : null;
    const login_supported = item.login_supported ?? Boolean(login_program?.supported);
    const default_login_state = !item.installed
      ? 'none'
      : item.kind === 'app'
        ? 'app'
        : login_supported
          ? 'unknown'
          : 'manual';
    const next = {
      ...item,
      configured_executable,
      path_missing: Boolean(configured_executable && !configured_exists),
      executable: item.installed ? item.executable : (configured_executable || ''),
      connected: Boolean(configured_executable && configured_exists && item.installed && item.executable === configured_executable),
      login_key: item.login_key || login_program?.key || '',
      login_supported,
      login_state: item.login_state || default_login_state,
      busy_rooms: [...(rooms.get(item.adapter) || [])],
      waiting: Boolean(state[item.adapter]?.waiting),
      blocked: Boolean(state[item.adapter]?.blocked),
      disabled: disabled_set.has(item.id),
      ...(profile?.verified_version && !item.verified_version ? { verified_version: profile.verified_version } : {}),
    };
    if (item.installed && item.status === 'ok' && item.adapter) {
      const { restricted_access, version_warning, probed_version } = inspect_software_warnings(
        item.adapter,
        profile,
        item.executable || '',
        item.current_version || '',
      );
      if (!next.current_version && probed_version) next.current_version = probed_version;
      if (restricted_access) next.restricted_access = restricted_access;
      else delete next.restricted_access;
      if (version_warning) next.version_warning = version_warning;
      else delete next.version_warning;
    }
    return next;
  });
  return {
    ...snapshot,
    items: sort_catalog_items(items),
    can_update: !is_hosted_account(home, env),
    disabled_software,
    job: read_update_job(home),
  };
}

/** Enforce permission boundary: only the local computer administrator or a currently valid paired device may read or update. */
export function authorize_software_command(home, action, {
  remote = false,
  browser = false,
  device = '',
  access_file = '',
  env = process.env,
  input = {},
} = {}) {
  if (access_file || env.DISCUSS_ACCESS_FILE || env.DISCUSS_ACCESS
      || ['access_file', 'token', '_moss_owner'].some(key => input && typeof input === 'object' && Object.hasOwn(input, key))) {
    const template = '只有本机管理员或已配对设备可以管理 AI 软件';
    throw software_error('software_admin_required', t(template), 403, { template, params: {} });
  }
  if (!browser) {
    const template = '只有本机管理员或已配对设备可以管理 AI 软件';
    throw software_error('software_admin_required', t(template), 403, { template, params: {} });
  }
  if (remote && (!device || !registered_device_key(home, device))) {
    const template = '只有本机管理员或已配对设备可以管理 AI 软件';
    throw software_error('software_admin_required', t(template), 403, { template, params: {} });
  }
  if (['update', 'connect', 'disconnect', 'install', 'defer', 'cancel'].includes(action) && is_hosted_account(home, env)) {
    const template = '托管账号不能直接更新本机 AI 软件，请由管理员操作';
    throw software_error('software_hosted_forbidden', t(template), 403, { template, params: {} });
  }
}

const JOB_FILE = 'software-update-job.json';
const LOG_FILE = 'software-update.log';
// A job whose process died without finishing stops blocking a new one after this long.
const JOB_STALE_MS = NPM_INSTALL_TIMEOUT_MS * 4;
const JOB_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'agent_software_job.mjs');

/** Why an update did not happen; the page shows one short sentence per code and never the installer's own output. */
const FAILURE_CODES = ['busy', 'desktop_bundled', 'original_installer', 'no_npm', 'version_unchanged', 'failed'];

function update_failure(reason, extra = {}) {
  return Object.assign(new Error(reason), { reason, ...extra });
}

/** Keep the installer's raw output on this computer only. */
function write_update_log(home, text) {
  try { appendFileSync(join(home, LOG_FILE), `[${new Date().toISOString()}] ${text}\n`); } catch { /* Logging never fails an update. */ }
}

/** npm's own script run by this Node, so no shell is involved; null when this Node has no bundled npm. */
function npm_cli_script(node = process.execPath) {
  const root = dirname(node);
  return [join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(root, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    .find(file => existsSync(file)) || null;
}

/** Install one pinned version into the prefix the software was installed in. */
export async function run_npm_install_global(package_name, version, prefix, { env = process.env, home = '', exec_impl = run_file } = {}) {
  const script = npm_cli_script();
  if (!script || !prefix || !version) throw update_failure('no_npm');
  const args = [script, 'install', '--global', '--prefix', prefix, '--prefer-online', `${package_name}@${version}`];
  try { await exec_impl(process.execPath, args, { env, timeout: NPM_INSTALL_TIMEOUT_MS }); }
  catch (error) {
    write_update_log(home, `npm ${args.slice(1).join(' ')} failed: ${error.message}\n${error.output || ''}`);
    throw update_failure('failed');
  }
}

/** Run the software's own update command on its executable. */
async function run_self_update(spec, executable, { env = process.env, home = '', exec_impl = run_file } = {}) {
  try { await exec_impl(executable, spec.args, { env, timeout: NPM_INSTALL_TIMEOUT_MS }); }
  catch (error) {
    write_update_log(home, `${executable} ${spec.args.join(' ')} failed: ${error.message}\n${error.output || ''}`);
    throw update_failure('failed');
  }
}

/** The running or last finished update job, or null. */
export function read_update_job(home, now = Date.now()) {
  try {
    const job = JSON.parse(readFileSync(join(home, JOB_FILE), 'utf8'));
    if (job.status === 'running' && now - job.started_at > JOB_STALE_MS) return { ...job, status: 'done' };
    return job;
  } catch { return null; }
}

/** The reason code an item cannot be updated here, or '' when it can. */
function update_refusal(item) {
  if (item.update_method) return '';
  return item.source === 'desktop_bundled' || item.source === 'desktop_app' ? 'desktop_bundled' : 'original_installer';
}

/** Pick the installed, updatable entries a request names; arbitrary package names or commands are never accepted. */
function select_update_targets(snapshot, input) {
  const ids = Array.isArray(input?.ids)
    ? input.ids.map(item => String(item || '').trim()).filter(Boolean)
    : (typeof input?.id === 'string' && input.id.trim() ? [input.id.trim()] : []);
  if (input?.all === true) return snapshot.items.filter(item => item.update_method && item.has_update);
  if (!ids.length) {
    const template = '请指定要更新的 AI 软件';
    throw software_error('software_target_missing', t(template), 400, { template, params: {} });
  }
  const by_id = new Map(snapshot.items.map(item => [item.id, item]));
  return ids.map(id => {
    const found = by_id.get(id);
    if (!found) {
      const template = '未知的 AI 软件：{id}';
      throw software_error('software_unknown', t(template, { id }), 400, { template, params: { id } });
    }
    if (!found.installed) {
      const template = '{label} 尚未安装，无法更新';
      throw software_error('software_not_installed', t(template, { label: found.label }), 400, { template, params: { label: found.label } });
    }
    if (!found.update_method) {
      const template = '{label} 不能在这里更新，请用原来的安装方式更新';
      throw software_error('software_not_updatable', t(template, { label: found.label }), 400, { template, params: { label: found.label } });
    }
    return found;
  });
}

function busy_error(labels) {
  const template = '{labels} 有成员正在执行，请等执行结束再更新';
  const params = { labels: labels.join('、') };
  return software_error('software_busy', t(template, params), 409, { template, params });
}

/** Update one item by the method the snapshot chose, then check the installed version really changed. */
export async function update_item(home, item, options) {
  const result = { id: item.id, label: item.label, ok: false, before_version: item.current_version };
  try {
    if (busy_adapters(home).has(item.adapter)) throw update_failure('busy');
    const distribution = adapter_profile(item.adapter)?.distribution;
    if (options.install_source) {
      if (!item.installable || options.install_source !== item.npm_package + '@' + item.latest_version) throw update_failure('failed');
      const prefix = detect_npm_prefix(options.env || process.env, options.run_sync);
      await (options.install_impl || run_npm_install_global)(item.npm_package, item.latest_version, prefix, { ...options, home });
      const target = build_catalog_targets().find(row => row.id === item.id);
      const env = options.env || process.env;
      const bin = process.platform === 'win32' ? prefix : join(prefix, 'bin');
      await connect_client(home, target.probe_key, '', { ...options, search_path: bin + delimiter + (env.PATH || '') });
    } else if (item.update_method === 'npm') {
      await run_npm_install_global(item.npm_package, item.latest_version, detect_npm_prefix(options.env || process.env), { ...options, home });
    } else if (item.update_method === 'self') {
      await run_self_update(self_update_spec(distribution), item.executable, { ...options, home });
    } else throw update_failure(update_refusal(item));
    const after_snapshot = await (options.inspect_impl || inspect_agent_software)(home, { ...options, refresh: true });
    write_list_cache(home, after_snapshot);
    const after = after_snapshot.items.find(entry => entry.id === item.id);
    result.after_version = after?.current_version || '';
    if (after?.version_ok === false || !result.after_version) throw update_failure('failed');
    if (result.after_version === item.current_version) throw update_failure('version_unchanged');
    result.ok = true;
  } catch (error) {
    result.reason = FAILURE_CODES.includes(error.reason) ? error.reason : 'failed';
    if (!error.reason) write_update_log(home, `${item.id}: ${error.stack || error.message}`);
    result.after_version ||= item.current_version;
  }
  return result;
}

/**
 * Run the updates of a job to its end, one after another (several npm installs would fight over its lock), and record
 * each result in the job file. Runs in the detached job process.
 * @returns {Promise<object>} The finished job.
 */
export async function run_update_job(home, job_id, options = {}) {
  const job = read_update_job(home);
  if (!job || job.id !== job_id || job.status !== 'running') return null;
  const snapshot = await (options.inspect_impl || inspect_agent_software)(home, { ...options, refresh: true });
  write_list_cache(home, snapshot);
  const by_id = new Map(snapshot.items.map(item => [item.id, item]));
  const results = [];
  for (const id of job.ids) {
    const item = by_id.get(id);
    if (!item) continue;
    const allowed = change_maintenance(home, state => {
      if ((state[id] && state[id].job !== job.id) || busy_adapters(home).has(id)) return false;
      state[id] = { blocked: true, pid: process.pid };
      return true;
    });
    if (!allowed) {
      results.push({ id, label: item.label, ok: false, reason: 'busy' });
      continue;
    }
    const result = await update_item(home, item, { ...options, install_source: job.source });
    results.push(result);
    change_maintenance(home, state => {
      if (job.source || result.ok || result.reason === 'busy' || result.reason === 'version_unchanged') delete state[id];
      else state[id] = { blocked: true, pid: -1 };
    });
  }
  const finished = { ...job, status: 'done', finished_at: Date.now(), updated: results };
  atomic_json(join(home, JOB_FILE), finished);
  return finished;
}

/**
 * Start updating AI software in a detached process, since an update takes minutes and the local service answers within a
 * minute. Progress and results come back through `read_update_job` in the next list. Software with a member execution
 * in progress is refused (for "all", skipped).
 */
export async function update_agent_software(home, input = {}, options = {}) {
  const running = read_update_job(home);
  if (running?.status === 'running') {
    const template = '已有软件正在更新，请等它结束';
    throw software_error('software_update_running', t(template), 409, { template, params: {} });
  }
  const snapshot = await (options.inspect_impl || inspect_agent_software)(home, { ...options, refresh: true });
  write_list_cache(home, snapshot);
  const install = input.action === 'install';
  let selected = install ? snapshot.items.filter(item => item.id === input.id && item.installable && item.connectable &&
    input.source === item.npm_package + '@' + item.latest_version) : select_update_targets(snapshot, input);
  if (install && !selected.length) throw new Error(t('安装来源已变更或不可用，请重新检测'));
  const busy = busy_adapters(home);
  const blocked = selected.filter(item => busy.has(item.adapter));
  if (blocked.length && (input?.all !== true || blocked.length === selected.length)) throw busy_error(blocked.map(item => item.label));
  selected = selected.filter(item => !busy.has(item.adapter));
  if (!selected.length) return { ...snapshot, job: read_update_job(home) };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const job = { id: randomUUID(), status: 'running', started_at: Date.now(), ids: selected.map(item => item.id), labels: selected.map(item => item.label), updated: [] };
  if (install) job.source = input.source;
  change_maintenance(home, state => {
    if (read_update_job(home)?.status === 'running') throw busy_error(job.labels);
    for (const id of job.ids) {
      if (options.wait_token && state[id]?.waiting !== options.wait_token) throw new Error('cancelled');
      if (state[id] && !options.wait_token) throw busy_error(job.labels);
      if (options.wait_token && busy_adapters(home).has(id)) throw busy_error(job.labels);
    }
    atomic_json(join(home, JOB_FILE), job);
    if (options.wait_token) state[input.id] = { blocked: true, pid: process.pid, job: job.id };
  });
  const spawn_job = options.spawn_job || (() => spawn(process.execPath, [JOB_SCRIPT, home, job.id],
    { detached: true, stdio: 'ignore', windowsHide: true, env: options.env || process.env }).unref());
  if (options.wait_token && !options.spawn_job) await run_update_job(home, job.id, options);
  else spawn_job();
  return { ...snapshot, job };
}

// Waiting jobs do not occupy the installer or stop new work on other adapters.
export async function wait_for_idle(home, id, token, options = {}) {
  while (maintenance(home)[id]?.waiting === token) {
    if (!busy_adapters(home).has(id) && read_update_job(home)?.status !== 'running') {
      try {
        await update_agent_software(home, { id }, { ...options, wait_token: token });
        return;
      } catch (error) {
        if (!['software_busy', 'software_update_running'].includes(error.code)) {
          change_maintenance(home, state => { if (state[id]?.waiting === token) delete state[id]; });
          throw error;
        }
      }
    }
    await delay(3000);
  }
}

function command_action(input) {
  if (['update', 'connect', 'disconnect', 'install', 'defer', 'cancel'].includes(input?.action)) return input.action;
  if (input?.action === 'disable' || input?.action === 'enable') return input.action;
  if (input?.action === 'refresh' || input?.refresh === true) return 'refresh';
  return 'list';
}

/** Turn one installed software row off or on and return the same list the page already shows. */
async function set_listed_software(home, input, context, disabled) {
  const id = typeof input?.id === 'string' ? input.id.trim() : '';
  if (!id) {
    const template = '请指定 AI 软件';
    throw software_error('software_target_missing', t(template), 400, { template, params: {} });
  }
  const now = context.now ?? Date.now();
  let snapshot = read_list_cache(home, now);
  if (!snapshot) {
    snapshot = await inspect_agent_software(home, context);
    write_list_cache(home, snapshot);
  }
  const found = snapshot.items.find(item => item.id === id);
  if (!found) {
    const template = '未知的 AI 软件：{id}';
    throw software_error('software_unknown', t(template, { id }), 400, { template, params: { id } });
  }
  if (!found.installed) {
    const template = '{label} 尚未安装，无法停用';
    const params = { label: found.label };
    throw software_error('software_not_installed', t(template, params), 400, { template, params });
  }
  set_software_disabled(home, id, disabled);
  const overlaid = overlay_live_state(home, snapshot, context.env);
  write_list_cache(home, overlaid);
  return overlaid;
}

/** Unified entrypoint for `codiscuss launch agent-software` (local bridge & paired device relay). */
export async function agent_software_command(home, input = {}, context = {}) {
  const action = command_action(input);
  authorize_software_command(home, action, { ...context, input });
  if (action === 'update' || action === 'install') return overlay_live_state(home, await update_agent_software(home, input, context), context.env);
  if (['connect', 'disconnect', 'defer', 'cancel'].includes(action)) {
    const target = build_catalog_targets().find(row => row.id === input.id && row.adapter && (action === 'disconnect' || (row.client && row.kind === 'cli')));
    if (!target) throw new Error(t('请指定 AI 软件'));
    if (action === 'disconnect') {
      const entry = maintenance(home)[input.id];
      if (entry?.blocked && process_alive(entry.pid)) throw busy_error([target.label]);
      clear_software_connection(home, target.adapter);
      return agent_software_command(home, { action: 'refresh' }, context);
    }
    if (action === 'connect') {
      const entry = maintenance(home)[input.id];
      if (entry?.blocked && process_alive(entry.pid)) throw busy_error([target.label]);
      const path = input.path || '';
      if (path && (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile())) throw new Error(t('请输入本机可执行文件的绝对路径'));
      await connect_client(home, target.probe_key, path, context);
      return agent_software_command(home, { action: 'refresh' }, context);
    }
    if (action === 'cancel') {
      change_maintenance(home, state => {
        if (!state[input.id]?.waiting) throw new Error(t('更新已开始或已结束，无法取消'));
        delete state[input.id];
      });
    } else {
      const snapshot = await (context.inspect_impl || inspect_agent_software)(home, context);
      select_update_targets(snapshot, { id: input.id });
      write_list_cache(home, snapshot);
      const token = randomUUID();
      change_maintenance(home, state => {
        const job = read_update_job(home);
        if (state[input.id] || (job?.status === 'running' && job.ids.includes(input.id))) throw busy_error([target.label]);
        state[input.id] = { waiting: token };
      });
      try {
        if (context.spawn_job) context.spawn_job(token);
        else spawn(process.execPath, [JOB_SCRIPT, home, token, input.id], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } catch (error) {
        change_maintenance(home, state => { if (state[input.id]?.waiting === token) delete state[input.id]; });
        throw error;
      }
    }
  }
  if (action === 'disable' || action === 'enable') return set_listed_software(home, input, context, action === 'disable');
  const now = context.now ?? Date.now();
  if (['list', 'defer', 'cancel'].includes(action)) {
    const cached = read_list_cache(home, now);
    if (cached) return overlay_live_state(home, cached, context.env);
  }
  const snapshot = await (context.inspect_impl || inspect_agent_software)(home, { ...context, refresh: action === 'refresh' });
  write_list_cache(home, snapshot);
  if (action === 'refresh') change_maintenance(home, state => {
    for (const item of snapshot.items) {
      const entry = state[item.adapter];
      if (entry?.blocked && !process_alive(entry.pid) && item.version_ok) delete state[item.adapter];
    }
  });
  return overlay_live_state(home, snapshot, context.env);
}
