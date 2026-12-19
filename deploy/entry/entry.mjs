import hosted from '../../backend/entry_worker.mjs';
import site, { read_relay_region, relay_in_region } from '../../backend/worker.mjs';
export { MachineRelay } from '../../backend/updates.mjs';

const BIND_SECONDS = 3600;
const DEFAULT_MAX_MACHINES = 200;
const DEFAULT_CLAIM_PER_IP_RPH = 10;
const HOUR_MS = 3600 * 1000;
const MACHINE_ID_RE = /^[0-9a-f]{32}$/;

const now = () => Math.floor(Date.now() / 1000);
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// Serialize issuing, claiming, revoking and consuming binding tokens on this single-instance entry.
let binding = Promise.resolve();
function exclusive(operation) {
  const current = binding.then(operation);
  binding = current.then(() => {}, () => {});
  return current;
}

// Per-database IP sliding window for `POST /api/entry/claim`.
const claim_windows = new WeakMap();

function check_claim_ip_limit(env, ip) {
  const limit = Number(env.RATE_LIMIT_CLAIM_PER_IP_RPH) || DEFAULT_CLAIM_PER_IP_RPH;
  const key = env.DB || env;
  let by_ip = claim_windows.get(key);
  if (!by_ip) {
    by_ip = new Map();
    claim_windows.set(key, by_ip);
  }
  const at = Date.now();
  const cutoff = at - HOUR_MS;
  const recent = (by_ip.get(ip) || []).filter((ts) => ts > cutoff);
  if (recent.length >= limit) {
    by_ip.set(ip, recent);
    return false;
  }
  recent.push(at);
  by_ip.set(ip, recent);
  if (by_ip.size > 4096) {
    for (const [k, list] of by_ip) {
      if (!list.some((ts) => ts > cutoff)) by_ip.delete(k);
    }
  }
  return true;
}

/**
 * Migrate legacy single-slot `admin_setup` (`id INTEGER PRIMARY KEY CHECK(id=1)`) to a multi-row
 * concurrent token table (`token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL`), and ensure
 * `entry_config` exists for persisting `registration_paused` across container restarts.
 *
 * Any read failure on table metadata propagates instead of silently dropping an existing table, and
 * legacy rows move atomically via `INSERT ... SELECT` inside one `database.batch` transaction.
 */
async function ensure_entry_tables(database) {
  await database.prepare('CREATE TABLE IF NOT EXISTS entry_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  const cols = await database.prepare("PRAGMA table_info('admin_setup')").all();
  if (!Array.isArray(cols?.results)) {
    throw new Error('Failed to read admin_setup schema');
  }
  const list = cols.results;
  if (!list.length) {
    await database.prepare('CREATE TABLE IF NOT EXISTS admin_setup (token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL)').run();
    return;
  }
  const has_legacy_check = list.some((col) => col.name === 'id');
  if (has_legacy_check) {
    await database.batch([
      database.prepare('DROP TABLE IF EXISTS admin_setup_v2'),
      database.prepare('CREATE TABLE admin_setup_v2 (token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL)'),
      database.prepare('INSERT OR IGNORE INTO admin_setup_v2 (token_hash, created_at) SELECT token_hash, created_at FROM admin_setup'),
      database.prepare('DROP TABLE admin_setup'),
      database.prepare('ALTER TABLE admin_setup_v2 RENAME TO admin_setup'),
    ]);
  }
}

async function is_registration_paused(database) {
  const row = await database.prepare("SELECT value FROM entry_config WHERE key='registration_paused'").first();
  if (row === null || row === undefined) return false;
  return row.value === '1';
}

async function set_registration_paused(database, paused) {
  await ensure_entry_tables(database);
  await database
    .prepare("INSERT INTO entry_config (key, value) VALUES ('registration_paused', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(paused ? '1' : '0')
    .run();
  return { ok: true, registration_paused: Boolean(paused) };
}

async function purge_expired_setup_tokens(database, current_time = now()) {
  await database.prepare('DELETE FROM admin_setup WHERE created_at <= ?').bind(current_time - BIND_SECONDS).run();
}

async function mint_access_code({ DB, PUBLIC_URL }) {
  await ensure_entry_tables(DB);
  const current_time = now();
  await purge_expired_setup_tokens(DB, current_time);
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  await DB.prepare('INSERT INTO admin_setup (token_hash, created_at) VALUES (?, ?)').bind(hex(new Uint8Array(digest)), current_time).run();
  const origin = String(PUBLIC_URL || '').replace(/\/+$/, '');
  return { ok: true, code: `${origin}/#codiscuss-bind=${token}`, expires_in: BIND_SECONDS };
}

async function issue_link(env) {
  const minted = await mint_access_code(env);
  return Response.json({ code: minted.code, expires_in: minted.expires_in }, { headers: { 'Cache-Control': 'no-store' } });
}

async function handle_public_claim(request, env) {
  if (env.SHARED_RELAY !== '1') {
    return Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  return exclusive(async () => {
    let paused;
    let total;
    try {
      await ensure_entry_tables(env.DB);
      paused = await is_registration_paused(env.DB);
      const count_row = await env.DB.prepare('SELECT COUNT(*) AS count FROM local_machines').first();
      if (!count_row || !Number.isFinite(Number(count_row.count))) {
        throw new Error('Invalid local_machines count');
      }
      total = Number(count_row.count);
    } catch {
      return Response.json(
        { ok: false, error: 'service_unavailable', message: '官方共享中转暂时无法读取注册状态，请稍后再试' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    if (paused) {
      return Response.json(
        { ok: false, error: 'registration_paused', message: '官方共享中转暂停新设备接入，请稍后再试或使用自建入口' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const max_machines = Number(env.MAX_MACHINES) || DEFAULT_MAX_MACHINES;
    if (total >= max_machines) {
      return Response.json(
        { ok: false, error: 'capacity_reached', message: '官方共享中转接入名额已满，请稍后再试或使用自建入口' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const ip = (request.headers.get('CF-Connecting-IP') || 'unknown').trim() || 'unknown';
    if (!check_claim_ip_limit(env, ip)) {
      return Response.json(
        { ok: false, error: 'rate_limited', message: '领码过于频繁，请稍后再试' },
        { status: 429, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    try {
      const minted = await mint_access_code(env);
      return Response.json(minted, { status: 200, headers: { 'Cache-Control': 'no-store' } });
    } catch {
      return Response.json(
        { ok: false, error: 'service_unavailable', message: '官方共享中转暂时无法签发接入码，请稍后再试' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  });
}

const ALL_RELAY_REGIONS = ['auto', 'apac', 'apac-ne', 'apac-se', 'wnam', 'enam', 'weur', 'eeur', 'oc', 'sam', 'afr', 'me'];

async function disconnect_relay_machine(env, machine_id, regions) {
  if (!env.RELAY) return { ok: true, failed_regions: [] };
  const failed_regions = [];
  for (const reg of regions) {
    try {
      const response = await relay_in_region(env.RELAY, machine_id, reg)
        .fetch('https://relay.internal/', { method: 'POST', headers: { 'X-Relay-Role': 'relocate' } });
      if (!response || !response.ok) {
        failed_regions.push(reg);
      }
    } catch {
      failed_regions.push(reg);
    }
  }
  return { ok: failed_regions.length === 0, failed_regions };
}

async function revoke_machine(env, machine_id) {
  if (!MACHINE_ID_RE.test(machine_id)) {
    return Response.json({ ok: false, error: 'invalid_machine_id' }, { status: 400 });
  }
  const db = env.DB;
  // 1. Gather child machines and every target's active region BEFORE deleting credentials; abort if any read fails.
  let ids;
  const target_regions = new Map();
  try {
    const children_res = await db.prepare('SELECT machine_id FROM machine_parents WHERE parent_id=?').bind(machine_id).all();
    if (!Array.isArray(children_res?.results)) throw new Error('Failed to read child machines');
    const children = children_res.results.map((row) => row.machine_id).filter((id) => MACHINE_ID_RE.test(id));
    ids = [...new Set([machine_id, ...children])];
    for (const id of ids) {
      const dev_row = await db.prepare('SELECT 1 AS has_manifest FROM machine_devices WHERE machine_id=?').bind(id).first();
      if (dev_row) {
        const reg = await read_relay_region(env, id);
        target_regions.set(id, new Set([reg, 'apac', 'auto']));
      } else {
        // Retry after credentials/manifests were already deleted: sweep all valid regions so no live socket can survive.
        target_regions.set(id, new Set(ALL_RELAY_REGIONS));
      }
    }
  } catch {
    return Response.json(
      { ok: false, error: 'revoke_lookup_failed', message: '无法读取电脑及关联子机状态，未修改凭据，请重试' },
      { status: 503 },
    );
  }

  // 2. Atomically delete credentials in one transaction FIRST so any subsequent reconnect attempt fails auth immediately.
  const child_tables = ['machine_parents', 'machine_keys', 'machine_sign_keys', 'machine_devices', 'machine_commands', 'remote_launches'];
  const statements = [];
  for (const id of ids) {
    statements.push(db.prepare('DELETE FROM machine_setup WHERE parent_id=?').bind(id));
    for (const table of child_tables) {
      statements.push(db.prepare(`DELETE FROM ${table} WHERE machine_id=?`).bind(id));
    }
    statements.push(db.prepare('DELETE FROM local_machines WHERE id=?').bind(id));
  }
  let removed = false;
  try {
    const results = await db.batch(statements);
    removed = results.some((res) => Number(res?.meta?.changes || 0) > 0);
  } catch {
    return Response.json(
      { ok: false, error: 'revoke_delete_failed', message: '撤销电脑数据库凭据失败，请重试' },
      { status: 503 },
    );
  }

  // 3. Disconnect active MachineRelay sockets and verify every region returned HTTP 2xx.
  const disconnect_failed = [];
  for (const id of ids) {
    const outcome = await disconnect_relay_machine(env, id, target_regions.get(id));
    if (!outcome.ok) {
      disconnect_failed.push({ machine_id: id, regions: outcome.failed_regions });
    }
  }
  if (disconnect_failed.length > 0) {
    return Response.json(
      {
        ok: false,
        error: 'disconnect_incomplete',
        machine_id,
        revoked_ids: ids,
        removed,
        disconnect_failed,
      },
      { status: 502 },
    );
  }
  return Response.json({ ok: true, machine_id, revoked_ids: ids, removed, disconnect_failed: [] });
}

/** Validate `candidate_origin` against `HOSTED_ENTRY_URL` and `HOSTED_PUBLIC_ORIGINS` (exact origin or `https://*.domain` wildcard). */
export function resolve_hosted_public_origin(request, env) {
  const configured = String(env.HOSTED_ENTRY_URL || '').trim().replace(/\/+$/, '');
  const primary_origin = String(env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const allow_raw = String(env.HOSTED_PUBLIC_ORIGINS || '')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const supplied = String(request.headers.get('X-CoDiscuss-Public-Origin') || '').trim().replace(/\/+$/, '');
  const matches_rule = (origin_str, rule) => {
    if (!rule) return false;
    if (rule === origin_str) return true;
    const wildcard = /^(https?):\/\/\*\.([a-z0-9.-]+(?::\d+)?)$/i.exec(rule);
    if (!wildcard) return false;
    try {
      const parsed = new URL(origin_str);
      const [, scheme, suffix] = wildcard;
      if (parsed.protocol !== `${scheme.toLowerCase()}:`) return false;
      const host_port = parsed.host.toLowerCase();
      const target = suffix.toLowerCase();
      return host_port.endsWith(`.${target}`) && host_port.length > target.length + 1;
    } catch {
      return false;
    }
  };

  if (supplied) {
    try {
      const parsed = new URL(supplied);
      const normalized = parsed.origin;
      // Never allow the hosted accounts' entry to share the exact same origin as the paired-device primary entry!
      if (primary_origin && normalized.toLowerCase() === primary_origin.toLowerCase()) return '';
      if ((configured && normalized.toLowerCase() === configured.toLowerCase()) || allow_raw.some((rule) => matches_rule(normalized, rule))) {
        return normalized;
      }
    } catch {
      return '';
    }
    return '';
  }

  if (configured) {
    try {
      const normalized = new URL(configured).origin;
      if (primary_origin && normalized.toLowerCase() === primary_origin.toLowerCase()) return '';
      return normalized;
    } catch {
      return '';
    }
  }
  return '';
}

/** Separate loopback socket (`127.0.0.1:8788`). Never dispatch these operations based on a forwarded header. */
export const management = {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/status') {
      await ensure_entry_tables(env.DB);
      const row = await env.DB.prepare('SELECT count(*) AS computers FROM local_machines').first();
      const paused = await is_registration_paused(env.DB);
      return Response.json({ computers: Number(row?.computers || 0), registration_paused: paused });
    }
    if (request.method === 'POST' && path === '/init') {
      const statements = await request.json();
      await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
      await ensure_entry_tables(env.DB);
      return Response.json({ ok: true });
    }
    if (request.method === 'POST' && path === '/link') return exclusive(() => issue_link(env));
    if (request.method === 'GET' && path === '/machines') {
      const rows = await env.DB
        .prepare('SELECT m.id, m.name, m.created_at, m.seen_at, p.parent_id FROM local_machines m LEFT JOIN machine_parents p ON p.machine_id=m.id ORDER BY m.created_at DESC')
        .all();
      const paused = await is_registration_paused(env.DB);
      return Response.json({ ok: true, registration_paused: paused, machines: rows?.results || [] });
    }
    if (request.method === 'POST' && path === '/revoke') {
      const body = await request.json().catch(() => ({}));
      return exclusive(() => revoke_machine(env, String(body?.machine_id || '').trim()));
    }
    if (request.method === 'POST' && path === '/pause') {
      return exclusive(async () => Response.json(await set_registration_paused(env.DB, true)));
    }
    if (request.method === 'POST' && path === '/resume') {
      return exclusive(async () => Response.json(await set_registration_paused(env.DB, false)));
    }
    return new Response(null, { status: 404 });
  },
};

/** Separate loopback socket (`127.0.0.1:8789`) dedicated to hosted account sign-in (`backend/entry_worker.mjs`). */
export const hosted_entry = {
  async fetch(request, env) {
    const public_origin = resolve_hosted_public_origin(request, env);
    if (!public_origin) {
      return Response.json(
        { error: 'hosted_entry_unconfigured', message: '未配置独立的托管登录域名（HOSTED_ENTRY_URL 或受信任的 HOSTED_PUBLIC_ORIGINS）' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const url = new URL(request.url);
    const forwarded = new Request(public_origin + url.pathname + url.search, request);
    return hosted.fetch(forwarded, env);
  },
};

/** Primary entry socket (`127.0.0.1:8787`). Uses only the configured `PUBLIC_URL` origin. */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const clean_path = url.pathname.replace(/^\/+|\/+$/g, '');
    if (request.method === 'POST' && clean_path === 'api/entry/claim') {
      return handle_public_claim(request, env);
    }
    const forwarded = new Request(env.PUBLIC_URL + url.pathname + url.search, request);
    const assets = { fetch: (page) => env.ASSETS.fetch(new URL('index.html', page.url).href) };
    const serve = () => site.fetch(forwarded, { ...env, ASSETS: assets });
    if (request.method !== 'POST' || clean_path !== 'api/machines') return serve();
    return exclusive(async () => {
      await ensure_entry_tables(env.DB);
      await purge_expired_setup_tokens(env.DB);
      return serve();
    });
  },
};
