import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { project_write_path, read_project_bytes, write_new_project_file } from './adapters/api_files.mjs';
import { t } from './i18n.mjs';

const BASE = 'https://api.tryjuice.ai/v1';
const USER_AGENT = 'codiscuss-juice-design/1.0';
const POLL_MS = 4000;
const MAX_WAIT_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 4;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ID = /^gen_[A-Za-z0-9_-]{1,128}$/;
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'deleted']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' };
const ASSET_EXTENSIONS = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif', 'image/svg+xml': '.svg' };

function provider_error(status, body) {
  const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(body?.error?.code) ? body.error.code : undefined;
  const details = Object.fromEntries(['balance_usd', 'estimated_per_design_usd']
    .filter(field => Number.isFinite(body?.error?.details?.[field])).map(field => [field, body.error.details[field]]));
  return Object.assign(new Error(t('Juice 请求失败（HTTP {status}）', { status })), { status, code, details });
}

/** Read the fixed authenticated API, or a public HTTPS asset without forwarding the key. */
async function request(key, path, { body, idempotency, raw = false } = {}) {
  const url = raw ? new URL(path) : new URL(BASE + path);
  if (url.protocol !== 'https:') throw new Error(t('Juice 返回的配图地址无效。'));
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { method: body ? 'POST' : 'GET', redirect: raw ? 'follow' : 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), body: body ? JSON.stringify(body) : undefined,
        headers: { 'User-Agent': USER_AGENT, ...(!raw ? { Authorization: `Bearer ${key}` } : {}),
          ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': idempotency } : {}) } });
    } catch {
      if (attempt >= MAX_RETRIES) throw new Error(t('无法连接 Juice 服务'));
    }
    if (!response) { await sleep(1000 * 2 ** attempt); continue; }
    if (response.ok) return raw ? response : response.json();
    if ((response.status >= 500 || response.status === 429) && attempt < MAX_RETRIES) {
      const retry = response.headers.get('retry-after');
      const retry_ms = /^\d+$/.test(retry || '') ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      await response.body?.cancel();
      await sleep(Math.min(MAX_WAIT_MS, retry_ms > 0 ? retry_ms : 1000 * 2 ** attempt));
      continue;
    }
    throw provider_error(response.status, await response.json().catch(() => null));
  }
}

function image_input(value, read) {
  if (value.startsWith('https://')) return value;
  const type = IMAGE_TYPES[extname(value).toLowerCase()];
  if (!type) throw new Error(t('Juice 参考图须为 PNG、JPEG、WebP、GIF 或 AVIF。'));
  return `data:${type};base64,${read(value, MAX_IMAGE_BYTES).toString('base64')}`;
}

function design_input(input, read) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(field => !['out', 'prompt', 'images', 'reference_ids', 'count'].includes(field)))
    throw new Error(t('Juice 请求须提供 prompt 和 out，可选 images、reference_ids 与 count。'));
  const { out, prompt, images = [], reference_ids = [], count = 1 } = input;
  if (typeof out !== 'string' || !out.trim() || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32_000
      || !Array.isArray(images) || images.length > 4 || images.some(item => typeof item !== 'string' || !item.trim())
      || !Array.isArray(reference_ids) || reference_ids.length > 5 || reference_ids.some(item => typeof item !== 'string' || !ID.test(item))
      || !Number.isInteger(count) || count < 1 || count > 4)
    throw new Error(t('Juice 请求无效，请核对描述、输出目录、参考图、参考编号和版数。'));
  return { out, body: { prompt: prompt.trim(), count, ...(images.length ? { images: images.map(item => image_input(item, read)) } : {}),
    ...(reference_ids.length ? { reference_ids } : {}) } };
}

function save_file(project, path, bytes) {
  const checked = project_write_path(project, path);
  if (!existsSync(checked)) return write_new_project_file(project, path, bytes).shown;
  if (!read_project_bytes(project, path, bytes.length).data.equals(bytes))
    throw new Error(t('Juice 输出文件已存在且内容不同，请换输出目录：{path}', { path }));
  return path;
}

async function save_design(key, project, out, id, assert_active) {
  const generation = await request(key, `/generations/${id}?include=artifacts`);
  if (generation.status !== 'completed') return { id, status: generation.status,
    error: /^[A-Z][A-Z0-9_]{1,80}$/.test(generation.error?.code) ? generation.error.code : undefined };
  const folder = join(out, id);
  let html = generation.artifacts?.html;
  if (typeof html !== 'string' || !html) throw new Error(t('Juice 没有返回设计稿。'));
  const assets = [];
  for (const [index, asset] of (generation.artifacts.assets || []).entries()) {
    const file = `assets/${index}${ASSET_EXTENSIONS[asset.content_type] || '.bin'}`;
    const response = await request(key, asset.url, { raw: true });
    const bytes = Buffer.from(await response.arrayBuffer());
    await assert_active();
    save_file(project, join(folder, file), bytes);
    html = html.split(asset.url).join(file);
    assets.push(file);
  }
  await assert_active();
  const output = save_file(project, join(folder, 'index.html'), Buffer.from(html));
  const redact = value => value.replaceAll(key, '[redacted]');
  const warnings = Array.isArray(generation.warnings) ? generation.warnings.filter(item => typeof item === 'string').map(redact) : [];
  const title = typeof generation.title === 'string' ? redact(generation.title) : undefined;
  return { id, status: 'completed', title, html: output, assets, warnings };
}

/** Generate and save designs within the caller's verified project. Repeat the same request to resume it. */
export async function generate_design(key, input, { project, read, assert_active }) {
  const { out, body } = design_input(input, read);
  const target = project_write_path(project, out);
  if (existsSync(target) && !statSync(target).isDirectory())
    throw new Error(t('Juice 输出路径必须是目录。'));
  const idempotency = createHash('sha256').update(JSON.stringify([target, body])).digest('hex');
  await assert_active();
  try {
    const created = await request(key, '/generations', { body, idempotency });
    const ids = (created.object === 'list' ? created.data : [created])?.map(item => item?.id);
    if (!ids?.length || ids.length > body.count || ids.some(id => typeof id !== 'string' || !ID.test(id)))
      throw new Error(t('Juice 返回的任务编号无效。'));
    const pending = new Set(ids), deadline = Date.now() + MAX_WAIT_MS;
    while (pending.size) {
      await assert_active();
      for (const id of pending) if (TERMINAL.has((await request(key, `/generations/${id}`)).status)) pending.delete(id);
      if (!pending.size) break;
      if (Date.now() >= deadline) return { ok: false, error: t('等待 Juice 超时，原样重跑可以续接。'), ids: [...pending] };
      await sleep(POLL_MS);
    }
    const designs = [];
    for (const id of ids) designs.push(await save_design(key, project, out, id, assert_active));
    return { ok: designs.some(item => item.status === 'completed'), designs };
  } catch (error) {
    if (!error.status) throw error;
    return { ok: false, error: error.message, code: error.code, details: error.details };
  }
}
