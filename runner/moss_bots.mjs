import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { adapter_of } from './adapters/index.mjs';
import { atomic_json } from './files.mjs';

const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MACHINE_ID = /^[a-f0-9]{32}$/;
const PROBE_TIMEOUT_MS = 45_000;
const PROBE_POLL_MS = 250;

function bots_path(home) { return join(home, 'notify', 'moss-bots.json'); }

function read_bots(home) {
  try { return JSON.parse(readFileSync(bots_path(home), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

function save_bot(home, id, value) {
  const path = bots_path(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(dirname(path), 'moss-bots-lock.sqlite3'));
  try {
    lock.exec('PRAGMA busy_timeout=4000; BEGIN IMMEDIATE');
    const bots = read_bots(home);
    const next = typeof value === 'function' ? value(bots[id]) : value;
    if (next) bots[id] = next;
    else delete bots[id];
    atomic_json(path, bots);
    lock.exec('COMMIT');
  } finally { lock.close(); }
}

function bot_adapter(id) {
  const adapter = adapter_of(id);
  if (adapter?.kind !== 'remote_bot') throw new Error('invalid_remote_bot_adapter');
  return adapter;
}

function get_bot(home, id) {
  const bots = read_bots(home);
  if (typeof id !== 'string' || !BOT_ID.test(id) || !Object.hasOwn(bots, id))
    throw new Error('moss_bot_not_found');
  return bots[id];
}

function bot_view(bot) {
  const { bot_id, room_id, adapter, display_name, external_url, enabled, mcp_url, last_test_at, last_test_ok } = bot;
  return { bot_id, room_id, adapter, display_name, external_url, enabled, mcp_url,
    mcp_token_masked: `••••${bot.mcp_token.slice(-4)}`, has_webhook: Boolean(bot.webhook_token),
    last_test_at, last_test_ok };
}

function https_url(value) {
  if (!value) return '';
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_bot_url');
  return url;
}

/** Return only persisted Bot metadata, with no usable token or Webhook URL. */
export function list_moss_bots(home) {
  return Object.values(read_bots(home)).filter(bot => bot.room_id).map(bot_view);
}

/** Read a single active Bot for the runner's already verified room, never for a browser response. */
export function moss_bot_delivery(home, bot_id, room_id, adapter) {
  const bot = get_bot(home, bot_id);
  if (!bot.enabled || bot.room_id !== room_id || bot.adapter !== adapter) throw new Error('invalid_bot_room_state');
  return bot;
}

/** Save a draft token locally and expose it only in the authorized setup response. */
export function prepare_moss_bot(home, input, connection) {
  const adapter = bot_adapter(input.adapter);
  const origin = https_url(connection?.site)?.origin;
  const machine_id = connection?.machine_id;
  if (machine_id && !MACHINE_ID.test(machine_id)) throw new Error('invalid_bot_machine');
  const bot_id = `bot_${randomBytes(12).toString('hex')}`, mcp_name = `codiscuss_${bot_id}`;
  const mcp_token = randomBytes(32).toString('base64url');
  const mcp_url = origin ? `${origin}/api/bot-mcp/${machine_id ? `${machine_id}/` : ''}${bot_id}` : '';
  save_bot(home, bot_id, { bot_id, adapter: adapter.id, room_id: '', display_name: display_name(input, adapter.label),
    // The draft can complete the MCP handshake, but has no room or execution access.
    external_url: adapter.external_url, enabled: true, mcp_url, mcp_token, last_test_at: null, last_test_ok: false });
  return { ok: true, bot_id, mcp_name, mcp_url, mcp_header_key: 'Authorization',
    mcp_header_value: `Bearer ${mcp_token}`, routine_prompt: adapter.routine_prompt(mcp_name),
    desktop_download_url: adapter.desktop_download_url, relay_ready: Boolean(origin && connection.ready) };
}

/** Register an expiring, roomless probe for the local MCP handler; only its hash is kept on disk. */
export function begin_moss_bot_probe(home, bot_id) {
  const ticket = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(ticket).digest('hex');
  const directory = join(home, 'notify', 'moss-bot-probes');
  const path = join(directory, `${digest}.json`), received = join(directory, `${digest}.received`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  atomic_json(path, { bot_id, expires_at: Date.now() + PROBE_TIMEOUT_MS });
  return { ticket, async wait(signal) {
    while (!signal.aborted && !existsSync(received)) await delay(PROBE_POLL_MS, undefined, { signal });
    return !signal.aborted && existsSync(received);
  }, close() {
    rmSync(path, { force: true });
    rmSync(received, { force: true });
  } };
}

/** Verify both the Webhook response and the ticket-matched MCP return before reporting success. */
export async function test_moss_bot(home, input, { begin_probe, fetcher, timeout_ms = PROBE_TIMEOUT_MS }) {
  const bot = get_bot(home, input.bot_id), adapter = bot_adapter(bot.adapter);
  const settings = adapter.webhook_settings(input);
  const started = Date.now(), signal = AbortSignal.timeout(timeout_ms);
  const probe = await begin_probe(bot.bot_id, signal);
  let accepted = false, status = 0, mcp_received = false;
  try {
    ({ accepted, status } = await adapter.webhook(settings, { ticket: probe.ticket, task: 'ping' }, { fetcher, signal }));
    if (accepted) mcp_received = await probe.wait(signal) === true;
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await probe.close?.();
  }
  const ok = accepted && mcp_received;
  save_bot(home, bot.bot_id, current => current && { ...current, last_test_at: new Date().toISOString(), last_test_ok: ok });
  return { ok, webhook_accepted: accepted, webhook_status: status, mcp_received, elapsed_ms: Date.now() - started,
    error: ok ? '' : accepted ? 'mcp_callback_timeout' : 'webhook_not_accepted' };
}

function display_name(input, fallback) {
  return (typeof input.display_name === 'string' ? input.display_name.trim() : '') || fallback;
}

/** Exchange non-sensitive room metadata with the local backend and keep the Webhook in the local store only. */
export async function change_moss_bot(home, action, input, rooms) {
  if (!['create', 'update', 'delete'].includes(action)) throw new Error('invalid_bot_action');
  const bot = get_bot(home, input.bot_id), adapter = bot_adapter(bot.adapter);
  if (action === 'delete') {
    if (bot.room_id) await rooms.archive(bot.room_id);
    save_bot(home, bot.bot_id, null);
    return { ok: true };
  }
  if (action === 'create' && input.adapter !== bot.adapter) throw new Error('invalid_remote_bot_adapter');
  if ((action === 'create') === Boolean(bot.room_id)) throw new Error('invalid_bot_room_state');
  const credentials = adapter.webhook_settings({ webhook_url: input.webhook_url ?? bot.webhook_url,
    webhook_token: input.webhook_token ?? bot.webhook_token });
  const update = { bot_id: bot.bot_id, adapter: bot.adapter, display_name: display_name(input, bot.display_name),
    external_url: input.external_url === undefined ? bot.external_url : https_url(input.external_url)?.href || '' };
  const room_id = bot.room_id || await rooms.create(update);
  if (bot.room_id) await rooms.update(room_id, update);
  if (typeof room_id !== 'string' || !room_id) throw new Error('missing_bot_room');
  const saved = { ...bot, ...update, ...credentials, room_id, enabled: true };
  save_bot(home, bot.bot_id, saved);
  return { ok: true, bot: bot_view(saved), room_id };
}
