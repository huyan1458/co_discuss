import { createPublicKey, generateKeyPairSync, privateDecrypt, publicEncrypt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { read_saved_api_key, save_api_key } from './discussion_api.mjs';
import { SENIOR_DESIGNER_ROLE } from './expert_prompts.mjs';
import { t } from './i18n.mjs';

const ENDPOINT = 'https://api.tryjuice.ai/v1';
const CHECK_TIMEOUT_MS = 15_000;
const RSA_BITS = 3072;
const OAEP_MAX_BYTES = RSA_BITS / 8 - 2 * 32 - 2;
const NO_JUICE = Object.freeze({ JUICE_API_KEY: null });
const directory = home => join(home, 'design-service');
const database = home => join(directory(home), 'settings.sqlite3');

/** Read the current local settings without creating them. */
function read_settings(home, project) {
  if (!home || !existsSync(database(home))) return project({});
  const db = new DatabaseSync(database(home), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN');
    const ready = db.prepare("SELECT 1 FROM sqlite_master WHERE name='settings'").get();
    return project(ready ? db.prepare('SELECT pem, ref FROM settings').get() || {} : {});
  } finally { db.close(); }
}

/** Expose only a configured flag and the public key needed to seal a browser update. */
export function design_settings(home, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['clear', 'sealed_key'].includes(key))
      || ('clear' in input && typeof input.clear !== 'boolean')
      || ('sealed_key' in input && (input.clear || typeof input.sealed_key !== 'string' || !input.sealed_key)))
    throw new Error(t('Juice 配置无效'));
  if (!Object.hasOwn(input, 'sealed_key') && !input.clear) {
    const current = read_settings(home, row => row.pem ? public_settings(row) : null);
    if (current) return current;
  }
  return write_settings(home, input);
}

function public_settings({ pem, ref }) {
  return { configured: Boolean(ref), public_key: createPublicKey(pem).export({ format: 'jwk' }) };
}

function write_settings(home, input) {
  const dir = directory(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database(home));
  const discard = ref => { if (ref) rmSync(join(dir, 'api-keys', ref + '.json'), { force: true }); };
  let new_ref;
  try {
    if (process.platform !== 'win32') chmodSync(database(home), 0o600);
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS settings (pem TEXT, ref TEXT)');
    let row = db.prepare('SELECT pem, ref FROM settings').get();
    if (!row) {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: RSA_BITS });
      row = { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), ref: '' };
      db.prepare('INSERT INTO settings VALUES (?, ?)').run(row.pem, row.ref);
    }
    if (Object.hasOwn(input, 'sealed_key')) {
      let key;
      try { key = privateDecrypt({ key: row.pem, oaepHash: 'sha256' }, Buffer.from(input.sealed_key, 'base64')).toString('utf8'); }
      catch { throw new Error(t('Juice 密钥密文无效')); }
      if (!key.trim() || /[\r\n]/.test(key)) throw new Error(t('Juice API Key 无效'));
      new_ref = save_api_key(dir, { base_url: ENDPOINT, api_key: key }).api_key_ref;
    }
    const ref = input.clear ? '' : new_ref || row.ref;
    db.prepare('UPDATE settings SET ref=?').run(ref);
    db.exec('COMMIT');
    new_ref = null;
    if (ref !== row.ref) discard(row.ref);
    return public_settings({ ...row, ref });
  } catch (error) { discard(new_ref); throw error; }
  finally { db.close(); }
}

/** Convert a locally supplied admin file to the same RSA-OAEP payload as the browser. */
export function seal_admin_design_settings(home, { api_key, ...fields }) {
  if (api_key === undefined) return fields;
  if (typeof api_key !== 'string' || !api_key.trim() || Buffer.byteLength(api_key) > OAEP_MAX_BYTES)
    throw new Error(t('Juice API Key 无效'));
  const { public_key } = design_settings(home);
  const key = createPublicKey({ key: public_key, format: 'jwk' });
  return { ...fields, sealed_key: publicEncrypt({ key, oaepHash: 'sha256' }, Buffer.from(api_key)).toString('base64') };
}

function design_key(home) {
  return read_settings(home, ({ ref }) => ref ? read_saved_api_key(directory(home), ENDPOINT, ref) : '');
}

/** Check the saved credential without billing or returning upstream account data. */
export async function design_check(home, fetcher = fetch) {
  try {
    const key = design_key(home);
    if (!key) return { ok: false, error: t('请先填写 Juice API Key') };
    const response = await fetcher(ENDPOINT + '/me', { method: 'GET', redirect: 'error',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'AI-CoDiscuss Juice/1', Accept: 'application/json' } });
    await response.body?.cancel();
    return response.ok ? { ok: true } : { ok: false, error: t('Juice 检查失败（HTTP {status}）', { status: response.status }) };
  } catch { return { ok: false, error: t('无法检查 Juice 服务') }; }
}

/** Pin a selected card to the room backend's immutable member ID in the private runner configuration. */
export function bind_design_member(config, member) {
  if (Number.isSafeInteger(member?.id) && member.access === 'runner' && member.status === 'active' && config.members?.[member.name]
      && config.members[member.name].builtin_role === SENIOR_DESIGNER_ROLE) {
    config.members[member.name].design_specialist_id = member.id;
    return true;
  }
  return false;
}

/** Whether the live seat is the one authorized when the card was added. */
export function is_design_member(config, member) {
  return Number.isSafeInteger(member?.id) && config.members?.[member.name]?.design_specialist_id === member.id;
}

/** Report saved key availability without loading the key into the task payload. */
export function design_configured(home) {
  return read_settings(home, ({ ref }) => Boolean(ref));
}

/** Resolve the credential at child-process launch, removing inherited values from all other tasks. */
export function design_environment(config, member) {
  if (!is_design_member(config, member)) return NO_JUICE;
  const key = design_key(config.api_home);
  return key ? { JUICE_API_KEY: key } : NO_JUICE;
}
