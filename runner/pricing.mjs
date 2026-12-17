/**
 * Background refresh and status inspection for the three-tier model price catalog:
 *   1. Local overrides: ~/.codiscuss/pricing.json
 *   2. Online cache:    ~/.codiscuss/pricing/models-dev.json (fetched every 24h from https://models.dev/api.json)
 *   3. Bundled snapshot: backend/pricing_snapshot.json
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const PRICING_REFRESH_MS = 24 * 60 * 60 * 1000;
export const PRICING_RETRY_MS = 60 * 60 * 1000;
export const PRICING_TIMEOUT_MS = 20_000;
export const PRICING_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_PRICE_PER_MILLION = 5000;
export const MIN_PRICED_MODELS = 50;

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SNAPSHOT_FILE = join(ROOT, 'backend', 'pricing_snapshot.json');
const SETTINGS_FILE = 'local-settings.json';
const OVERRIDE_FILE = 'pricing.json';
const CACHE_REL = ['pricing', 'models-dev.json'];

function plain_object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valid_rate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_MILLION ? value : null;
}

function parse_entry(raw, strict = false) {
  if (!plain_object(raw)) {
    if (strict) throw new Error(t('单价条目必须是 JSON 对象'));
    return null;
  }
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!['input', 'output', 'cache_read', 'cache_write', 'cacheRead', 'cacheWrite'].includes(key)) {
        throw new Error(t('包含未知字段：{field}', { field: key }));
      }
    }
  }
  const input = valid_rate(raw.input);
  const output = valid_rate(raw.output);
  if (input === null || output === null) {
    if (strict) throw new Error(t('input 与 output 须为 0–5000 的非负有限数字'));
    return null;
  }
  const cr_raw = raw.cache_read ?? raw.cacheRead;
  const cw_raw = raw.cache_write ?? raw.cacheWrite;
  const cache_read = cr_raw == null ? 0 : valid_rate(cr_raw);
  const cache_write = cw_raw == null ? 0 : valid_rate(cw_raw);
  if (cache_read === null || cache_write === null) {
    if (strict) throw new Error(t('cache_read 与 cache_write 须为 0–5000 的非负有限数字'));
    return null;
  }
  return { input, output, cache_read, cache_write };
}

/** Parse raw https://models.dev/api.json payload into a flat validated models map. */
export function parse_models_dev_catalog(catalog, min_models = MIN_PRICED_MODELS) {
  if (!plain_object(catalog)) throw new Error(t('价格目录格式无效'));
  const canonical = new Map();
  const single = new Map();
  let count = 0;

  for (const [provider, group] of Object.entries(catalog)) {
    if (!plain_object(group) || !plain_object(group.models)) continue;
    for (const [model_id, info] of Object.entries(group.models)) {
      if (!model_id || !plain_object(info) || !plain_object(info.cost)) continue;
      const entry = parse_entry(info.cost, false);
      if (!entry) continue;
      count += 1;
      const full_id = `${provider}/${model_id}`;
      canonical.set(full_id, entry);
      const canon = typeof info.canonical_model_id === 'string' ? info.canonical_model_id : '';
      if (canon === full_id || (canon && canon.startsWith(`${provider}/`))) {
        canonical.set(model_id, entry);
      }
      if (!single.has(model_id)) {
        single.set(model_id, entry);
      } else {
        const prev = single.get(model_id);
        if (prev && (prev.input !== entry.input || prev.output !== entry.output
          || prev.cache_read !== entry.cache_read || prev.cache_write !== entry.cache_write)) {
          single.set(model_id, null);
        }
      }
    }
  }

  for (const [model_id, entry] of single) {
    if (entry && !canonical.has(model_id)) canonical.set(model_id, entry);
  }
  if (count < min_models) {
    throw new Error(t('价格目录有效模型数不足（仅 {count} 个）', { count }));
  }
  return Object.fromEntries([...canonical.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function read_settings_file(home) {
  const path = join(home, SETTINGS_FILE);
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return {}; }
}

/** Whether automatic 24-hour background refresh from models.dev is enabled (default true). */
export function pricing_auto_refresh_enabled(home) {
  const settings = read_settings_file(home);
  return typeof settings.pricing_auto_refresh === 'boolean' ? settings.pricing_auto_refresh : true;
}

/** Persist the pricing_auto_refresh toggle in local-settings.json. */
export function set_pricing_auto_refresh(home, enabled) {
  if (typeof enabled !== 'boolean') throw new Error(t('自动更新开关需要布尔值'));
  mkdirSync(home, { recursive: true });
  const current = read_settings_file(home);
  atomic_json(join(home, SETTINGS_FILE), { ...current, pricing_auto_refresh: enabled });
  return pricing_status(home);
}

function inspect_snapshot() {
  try {
    const raw = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const models = plain_object(raw?.models) ? Object.keys(raw.models).length : 0;
    return { snapshot_date: String(raw?.snapshot_date || ''), snapshot_models: models };
  } catch {
    return { snapshot_date: '', snapshot_models: 0 };
  }
}

function inspect_overrides(home) {
  const path = join(home, OVERRIDE_FILE);
  if (!existsSync(path)) return { has_overrides: false, override_models: 0, override_error: null };
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { return { has_overrides: false, override_models: 0, override_error: `pricing.json: ${error.message}` }; }
  if (!plain_object(raw)) return { has_overrides: false, override_models: 0, override_error: t('pricing.json 顶层必须是 JSON 对象') };
  const table = Object.hasOwn(raw, 'models') ? raw.models : raw;
  if (!plain_object(table)) return { has_overrides: false, override_models: 0, override_error: t('pricing.json 的 models 字段必须是 JSON 对象') };
  let count = 0;
  for (const [name, item] of Object.entries(table)) {
    if (!name.trim()) return { has_overrides: false, override_models: 0, override_error: t('pricing.json 含有空白模型名') };
    try { parse_entry(item, true); count += 1; }
    catch (error) { return { has_overrides: false, override_models: 0, override_error: `pricing.json (${name}): ${error.message}` }; }
  }
  return { has_overrides: count > 0, override_models: count, override_error: null };
}

function inspect_cache(home) {
  const path = join(home, ...CACHE_REL);
  if (!existsSync(path)) return { cached_at: null, cached_models: 0 };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!plain_object(raw) || !plain_object(raw.models)) return { cached_at: null, cached_models: 0 };
    const fetched = typeof raw.fetched_at === 'number' && Number.isFinite(raw.fetched_at) && raw.fetched_at > 0
      ? Math.floor(raw.fetched_at) : null;
    const count = Object.keys(raw.models).length;
    return count > 0 ? { cached_at: fetched, cached_models: count } : { cached_at: null, cached_models: 0 };
  } catch {
    return { cached_at: null, cached_models: 0 };
  }
}

/** Return the current status of all three pricing tiers and the auto-refresh switch. */
export function pricing_status(home) {
  const snap = inspect_snapshot();
  const cache = inspect_cache(home);
  const overrides = inspect_overrides(home);
  return {
    auto_refresh: pricing_auto_refresh_enabled(home),
    snapshot_date: snap.snapshot_date,
    snapshot_models: snap.snapshot_models,
    cached_at: cache.cached_at,
    cached_models: cache.cached_models,
    has_overrides: overrides.has_overrides,
    override_models: overrides.override_models,
    override_error: overrides.override_error,
  };
}

async function read_bounded_json(response, max_bytes) {
  const length = Number(response.headers?.get?.('content-length') || 0);
  if (length > max_bytes) throw new Error(t('价格表响应超出大小上限（{bytes} 字节）', { bytes: length }));
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > max_bytes) throw new Error(t('价格表响应超出大小上限'));
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > max_bytes) throw new Error(t('价格表响应超出大小上限'));
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
}

/**
 * Fetch https://models.dev/api.json without credentials, validate rates, and atomically replace ~/.codiscuss/pricing/models-dev.json.
 */
export async function refresh_pricing_cache(home, {
  fetcher = fetch,
  url = MODELS_DEV_URL,
  timeout_ms = PRICING_TIMEOUT_MS,
  max_bytes = PRICING_MAX_BYTES,
  min_models = MIN_PRICED_MODELS,
  now = () => Math.floor(Date.now() / 1000),
  signal,
} = {}) {
  const parsed_url = new URL(url);
  if (parsed_url.protocol !== 'https:' || parsed_url.hostname !== 'models.dev') {
    throw new Error(t('仅允许从固定 HTTPS 地址 models.dev 拉取价格表'));
  }
  const combined_signal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)])
    : AbortSignal.timeout(timeout_ms);
  const response = await fetcher(parsed_url.href, {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    headers: { accept: 'application/json' },
    signal: combined_signal,
  });
  if (!response.ok) {
    throw new Error(t('拉取模型价格表失败（HTTP {status}）', { status: response.status }));
  }
  const payload = await read_bounded_json(response, max_bytes);
  const models = parse_models_dev_catalog(payload, min_models);
  const fetched_at = now();
  const target = join(home, ...CACHE_REL);
  mkdirSync(dirname(target), { recursive: true });
  atomic_json(target, {
    source: MODELS_DEV_URL,
    unit: 'usd_per_million_tokens',
    fetched_at,
    models,
  });
  return pricing_status(home);
}

/** Check whether the cached models.dev catalog is missing or older than 24 hours. */
export function pricing_cache_due(home, now_sec = Math.floor(Date.now() / 1000)) {
  if (!pricing_auto_refresh_enabled(home)) return false;
  const { cached_at } = inspect_cache(home);
  if (!cached_at) return true;
  return (now_sec - cached_at) * 1000 >= PRICING_REFRESH_MS;
}
