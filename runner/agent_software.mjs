/**
 * Local AI software inventory, version checks and npm-global CLI updates for the Settings → AI 软件 page.
 *
 * Static facts (npm package name, desktop-bundled hints, self-update commands) live in `runner/adapters/profiles.mjs`
 * (`distribution`), keeping software-specific rules out of product code (AGENTS.md red line 9).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { account_space } from './account_space.mjs';
import { probe_cli_executable, software_version } from './adapters/index.mjs';
import { ADAPTER_PROFILES, adapter_profile, setup_clients } from './adapters/profiles.mjs';
import { detect_clients } from './discussion_setup.mjs';
import { launch_settings } from './discussion_launch.mjs';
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

/** Compare two semver strings (`1.2.3`, `0.3.0-rc.3`, `0.2.2-rc.3`); returns >0 if left > right. */
export function compare_semver(left, right) {
  const a = SEMVER_PATTERN.exec(String(left || '').trim());
  const b = SEMVER_PATTERN.exec(String(right || '').trim());
  if (!a || !b) return 0;
  for (let index = 1; index <= 3; index += 1) {
    const diff = Number(a[index]) - Number(b[index]);
    if (diff !== 0) return diff;
  }
  const pre_a = a[4] || '';
  const pre_b = b[4] || '';
  if (!pre_a && !pre_b) return 0;
  if (!pre_a) return 1;
  if (!pre_b) return -1;
  const parts_a = pre_a.split('.');
  const parts_b = pre_b.split('.');
  for (let index = 0; index < Math.max(parts_a.length, parts_b.length); index += 1) {
    if (index >= parts_a.length) return -1;
    if (index >= parts_b.length) return 1;
    const item_a = parts_a[index];
    const item_b = parts_b[index];
    if (item_a === item_b) continue;
    const num_a = /^\d+$/.test(item_a);
    const num_b = /^\d+$/.test(item_b);
    if (num_a && num_b) return Number(item_a) - Number(item_b);
    if (num_a) return -1;
    if (num_b) return 1;
    return item_a < item_b ? -1 : 1;
  }
  return 0;
}

export function is_newer_semver(candidate, current) {
  return Boolean(candidate && current && compare_semver(candidate, current) > 0);
}

/** Resolve npm's global prefix directory once per process (or from overrides in tests). */
export function detect_npm_prefix(env = process.env, run_sync = spawnSync) {
  if (env === process.env && run_sync === spawnSync && cached_npm_prefix !== null) return cached_npm_prefix;
  let prefix = '';
  try {
    const result = run_sync('npm', ['prefix', '-g'], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      shell: process.platform === 'win32',
      timeout: NPM_PREFIX_TIMEOUT_MS,
    });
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
  return targets;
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

function probe_app_location(target, path_value) {
  if (!path_value) return { installed: false, ok: false };
  try {
    if (target.location === 'ipc_directory') {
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
 * Inspect all supported local AI software entries: installation status, `--version` probe result, current version,
 * cached/queried latest version, executable path, source and whether npm global update is available.
 */
export async function inspect_agent_software(home, {
  refresh = false,
  env = process.env,
  search_path = env.PATH || '',
  fetch_impl = fetch,
  run_sync = spawnSync,
  now = Date.now(),
} = {}) {
  const settings = launch_settings(home);
  const detected_list = detect_clients({}, search_path, env);
  const detected_by_key = new Map(detected_list.map(item => [item.key, item.executable || '']));
  const npm_prefix = detect_npm_prefix(env, run_sync);
  const targets = build_catalog_targets();
  const packages = targets.map(item => item.profile?.distribution?.npm_package).filter(Boolean);
  const latest_map = await resolve_latest_versions(home, packages, { fetch_impl, now });

  const items = await Promise.all(targets.map(async target => {
    const detected_executable = target.probe_key ? (detected_by_key.get(target.probe_key) || '') : '';
    const configured_executable = configured_location_for(settings.participants, target);
    const executable = configured_executable && existsSync(configured_executable)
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
      const app_state = probe_app_location(target, executable);
      installed = app_state.installed;
      version_ok = app_state.ok;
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
    const latest_version = npm_package ? (latest_map[npm_package] || '') : '';
    const has_update = Boolean(installed && current_version && latest_version && is_newer_semver(latest_version, current_version));
    const npm_updatable = Boolean(installed && source_info.npm_updatable && npm_package);
    const update_command = npm_updatable
      ? `npm install -g ${npm_package}@latest`
      : (distribution.self_update || (npm_package && source_info.source !== 'desktop_bundled' ? `npm install -g ${npm_package}@latest` : ''));

    return {
      id: target.id,
      adapter: target.adapter,
      platform: target.platform,
      label: target.label,
      kind: target.kind,
      tier: target.profile?.tier || '',
      location_kind: target.location,
      manual_only: target.manual_only,
      installed,
      version_ok,
      status: !installed ? 'not_installed' : version_ok ? 'ok' : 'error',
      executable: installed ? executable : (configured_executable || ''),
      source: installed ? source_info.source : 'none',
      desktop_label: source_info.desktop_label || '',
      current_version,
      latest_version,
      has_update,
      npm_updatable,
      npm_package,
      self_update_command: distribution.self_update || '',
      update_command,
    };
  }));

  return {
    items,
    checked_at: now,
    can_update: !is_hosted_account(home, env),
  };
}

function is_hosted_account(home, env = process.env) {
  return env[ISOLATED_ACCOUNT_VARIABLE] === '1' || Boolean(account_space(home).projects_root);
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
  if (action === 'update' && is_hosted_account(home, env)) {
    const template = '托管账号不能直接更新本机 AI 软件，请由管理员操作';
    throw software_error('software_hosted_forbidden', t(template), 403, { template, params: {} });
  }
}

function run_npm_install_global(package_name, { env = process.env, spawn_impl = spawn } = {}) {
  return new Promise((done, fail) => {
    const args = ['install', '--global', '--prefer-online', `${package_name}@latest`];
    const child = spawn_impl('npm', args, {
      env,
      shell: process.platform === 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timed_out = false;
    const timer = setTimeout(() => {
      timed_out = true;
      try { child.kill(); } catch { /* Process may have exited. */ }
    }, NPM_INSTALL_TIMEOUT_MS);
    child.stdout?.on('data', chunk => { output = (output + chunk).slice(-4000); });
    child.stderr?.on('data', chunk => { output = (output + chunk).slice(-4000); });
    child.on('error', error => {
      clearTimeout(timer);
      fail(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (timed_out) {
        const template = '更新 {pkg} 超时，请在终端运行 npm install -g {pkg}@latest 查看详情';
        const params = { pkg: package_name };
        return fail(software_error('software_update_timeout', t(template, params), 504, { template, params }));
      }
      if (code === 0) return done();
      const excerpt = output.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
      const template = 'npm 更新 {pkg} 失败（退出码 {code}）：{reason}';
      const params = { pkg: package_name, code: code ?? 1, reason: excerpt || 'unknown error' };
      fail(software_error('software_update_failed', t(template, params), 400, { template, params }));
    });
  });
}

const JOB_FILE = 'software-update-job.json';
// A job whose process died without finishing stops blocking a new one after this long.
const JOB_STALE_MS = NPM_INSTALL_TIMEOUT_MS * 4;
const JOB_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'agent_software_job.mjs');

/** The running or last finished update job, or null. */
export function read_update_job(home, now = Date.now()) {
  try {
    const job = JSON.parse(readFileSync(join(home, JOB_FILE), 'utf8'));
    if (job.status === 'running' && now - job.started_at > JOB_STALE_MS) return { ...job, status: 'done' };
    return job;
  } catch { return null; }
}

/** Pick the installed, npm-updatable entries a request names; arbitrary package names are never accepted. */
function select_update_targets(snapshot, input) {
  const ids = Array.isArray(input?.ids)
    ? input.ids.map(item => String(item || '').trim()).filter(Boolean)
    : (typeof input?.id === 'string' && input.id.trim() ? [input.id.trim()] : []);
  if (input?.all === true) return snapshot.items.filter(item => item.npm_updatable && item.has_update);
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
    if (!found.npm_updatable || !found.npm_package) {
      const template = '{label} 不是通过 npm 全局安装的，无法在此一键更新';
      throw software_error('software_not_npm', t(template, { label: found.label }), 400, { template, params: { label: found.label } });
    }
    return found;
  });
}

/**
 * Run the npm updates of a job to its end and record each result in the job file. Runs in the detached job process.
 * @returns {Promise<object>} The finished job.
 */
export async function run_update_job(home, job_id, options = {}) {
  const job = read_update_job(home);
  if (!job || job.id !== job_id) return null;
  const snapshot = await inspect_agent_software(home, { ...options, refresh: true });
  const by_id = new Map(snapshot.items.map(item => [item.id, item]));
  const results = [];
  for (const id of job.ids) {
    const item = by_id.get(id);
    if (!item?.npm_updatable || !item.npm_package) continue;
    try {
      await run_npm_install_global(item.npm_package, options);
      results.push({ id, label: item.label, package: item.npm_package, ok: true, before_version: item.current_version });
    } catch (error) {
      results.push({ id, label: item.label, package: item.npm_package, ok: false, before_version: item.current_version,
        error: error.message, ...(error.error_text ? { error_text: error.error_text } : {}) });
    }
  }
  const after = await inspect_agent_software(home, { ...options, refresh: true });
  const after_by_id = new Map(after.items.map(item => [item.id, item]));
  for (const entry of results) entry.after_version = after_by_id.get(entry.id)?.current_version || entry.before_version;
  const finished = { ...job, status: 'done', finished_at: Date.now(), updated: results };
  atomic_json(join(home, JOB_FILE), finished);
  return finished;
}

/**
 * Start updating one or all npm-globally-installed AI CLIs in a detached process, since npm takes minutes and the local
 * service answers within a minute. Progress and results come back through `read_update_job` in the next list.
 */
export async function update_agent_software(home, input = {}, options = {}) {
  const running = read_update_job(home);
  if (running?.status === 'running') {
    const template = '已有软件正在更新，请等它结束';
    throw software_error('software_update_running', t(template), 409, { template, params: {} });
  }
  const snapshot = await inspect_agent_software(home, { ...options, refresh: true });
  const selected = select_update_targets(snapshot, input);
  if (!selected.length) return { ...snapshot, job: read_update_job(home) };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const job = { id: randomUUID(), status: 'running', started_at: Date.now(), ids: selected.map(item => item.id), labels: selected.map(item => item.label), updated: [] };
  atomic_json(join(home, JOB_FILE), job);
  const spawn_job = options.spawn_job || (() => spawn(process.execPath, [JOB_SCRIPT, home, job.id],
    { detached: true, stdio: 'ignore', windowsHide: true, env: options.env || process.env }).unref());
  spawn_job();
  return { ...snapshot, job };
}

/** Unified entrypoint for `codiscuss launch agent-software` (local bridge & paired device relay). */
export async function agent_software_command(home, input = {}, context = {}) {
  const action = input?.action === 'update' ? 'update' : input?.action === 'refresh' || input?.refresh === true ? 'refresh' : 'list';
  authorize_software_command(home, action, { ...context, input });
  if (action === 'update') return update_agent_software(home, input, context);
  const snapshot = await inspect_agent_software(home, { ...context, refresh: action === 'refresh' });
  return { ...snapshot, job: read_update_job(home) };
}
