/**
 * Serve the local computer's official built web manifest and static assets over the encrypted relay.
 *
 * Security invariants:
 * 1. Only files listed in this computer's own `web/web-manifest.json` can be read, indexed strictly
 *    by lowercase 64-hex `sha256` (never by an arbitrary caller-supplied path).
 * 2. Every resolved path must stay inside the package `web/` root or the companion `codiscuss-assets/web`
 *    root (`realpathSync` checked), and its raw bytes must hash to the requested `sha256` before gzipping.
 * 3. Compressed bytes are cached in bounded memory and returned in `RESPONSE_MAX_BYTES` (700 KiB) chunks.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { t } from './i18n.mjs';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_CHUNK_BYTES = 700 * 1024;
const MAX_GZIP_CACHE_BYTES = 32 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function locate_companion_web(root_dir) {
  const direct = join(root_dir, 'web');
  if (existsSync(join(direct, 'pdfjs', 'pdf.min.mjs'))) return direct;
  let cursor = resolve(root_dir);
  for (;;) {
    const base = cursor.split(/[\\/]/).pop();
    if (base !== 'node_modules') {
      const candidate = join(cursor, 'node_modules', 'codiscuss-assets', 'web');
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function inside_root(root_dir, candidate_path) {
  try {
    const real_root = realpathSync(root_dir);
    const real_file = realpathSync(candidate_path);
    const rel = relative(real_root, real_file);
    return Boolean(rel) && !rel.startsWith('..') && !rel.includes(`..${sep}`);
  } catch {
    return false;
  }
}

/**
 * Create an asset reader bound to a package root (defaults to the installed `codiscuss` root).
 * Tests can pass a temporary fixture directory with its own `web/web-manifest.json`.
 */
export function create_web_asset_store(root_dir = PACKAGE_ROOT) {
  const web_root = join(resolve(root_dir), 'web');
  const manifest_path = join(web_root, 'web-manifest.json');
  let cached_mtime = '';
  let cached_manifest = null;
  let by_hash = new Map();
  const gzip_cache = new Map();
  let gzip_cache_bytes = 0;

  function load_index() {
    if (!existsSync(manifest_path)) return null;
    const raw = readFileSync(manifest_path, 'utf8');
    if (raw === cached_mtime && cached_manifest) return cached_manifest;
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest !== 'object' || typeof manifest.files !== 'object') return null;
    const companion = locate_companion_web(root_dir);
    const next_map = new Map();
    for (const [route, meta] of Object.entries(manifest.files)) {
      if (typeof route !== 'string' || !route.startsWith('/') || route.includes('..')) continue;
      if (!meta || typeof meta.sha256 !== 'string' || !SHA256_HEX.test(meta.sha256)) continue;
      if (next_map.has(meta.sha256)) continue;
      const rel = route === '/index.app.html' && !existsSync(join(web_root, 'index.app.html'))
        ? 'index.html'
        : route.slice(1);
      const primary = join(web_root, rel);
      const fallback = companion ? join(companion, rel) : '';
      const resolved = existsSync(primary) && inside_root(web_root, primary)
        ? primary
        : (fallback && existsSync(fallback) && inside_root(companion, fallback) ? fallback : '');
      if (resolved) {
        next_map.set(meta.sha256, {
          file_path: resolved,
          sha256: meta.sha256,
          size: Number(meta.size),
          type: String(meta.type || 'application/octet-stream'),
        });
      }
    }
    cached_mtime = raw;
    cached_manifest = manifest;
    by_hash = next_map;
    gzip_cache.clear();
    gzip_cache_bytes = 0;
    return manifest;
  }

  function compressed_bytes(entry) {
    if (gzip_cache.has(entry.sha256)) {
      const hit = gzip_cache.get(entry.sha256);
      gzip_cache.delete(entry.sha256);
      gzip_cache.set(entry.sha256, hit);
      return hit;
    }
    const raw = readFileSync(entry.file_path);
    const actual_hash = createHash('sha256').update(raw).digest('hex');
    if (actual_hash !== entry.sha256) {
      throw new Error(t('静态资源校验与清单不一致'));
    }
    const zipped = gzipSync(raw);
    while (gzip_cache.size > 0 && gzip_cache_bytes + zipped.length > MAX_GZIP_CACHE_BYTES) {
      const oldest_key = gzip_cache.keys().next().value;
      const oldest = gzip_cache.get(oldest_key);
      gzip_cache.delete(oldest_key);
      gzip_cache_bytes -= oldest.length;
    }
    if (zipped.length <= MAX_GZIP_CACHE_BYTES) {
      gzip_cache.set(entry.sha256, zipped);
      gzip_cache_bytes += zipped.length;
    }
    return zipped;
  }

  return {
    read_manifest() {
      const manifest = load_index();
      if (!manifest) return { status: 404, body: { error: t('本机缺少网页资源清单') } };
      return { status: 200, body: { manifest } };
    },

    read_asset_chunk(payload, max_chunk = DEFAULT_CHUNK_BYTES) {
      if (!payload || typeof payload !== 'object' || Object.hasOwn(payload, 'path') || Object.hasOwn(payload, 'file')) {
        return { status: 400, body: { error: t('静态资源请求参数无效') } };
      }
      const { sha256, offset = 0, encoding = 'gzip' } = payload;
      if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256) || encoding !== 'gzip'
          || !Number.isSafeInteger(offset) || offset < 0) {
        return { status: 400, body: { error: t('静态资源请求参数无效') } };
      }
      const manifest = load_index();
      if (!manifest) return { status: 404, body: { error: t('本机缺少网页资源清单') } };
      const entry = by_hash.get(sha256);
      if (!entry) return { status: 404, body: { error: t('请求的网页资源不在本机清单内') } };
      let bytes;
      try {
        bytes = compressed_bytes(entry);
      } catch (error) {
        return { status: 500, body: { error: error.message } };
      }
      if (offset > bytes.length) {
        return { status: 416, body: { error: t('静态资源分片偏移超出范围'), total: bytes.length } };
      }
      const slice = bytes.subarray(offset, offset + max_chunk);
      return {
        status: 200,
        body: {
          sha256: entry.sha256,
          content_type: entry.type,
          raw_size: entry.size,
          encoding: 'gzip',
          offset,
          total: bytes.length,
          eof: offset + slice.length >= bytes.length,
          data_base64: slice.toString('base64'),
        },
      };
    },
  };
}

const default_store = create_web_asset_store();

export function answer_web_manifest(store = default_store) {
  return store.read_manifest();
}

export function answer_web_asset(payload, max_chunk = DEFAULT_CHUNK_BYTES, store = default_store) {
  return store.read_asset_chunk(payload, max_chunk);
}
