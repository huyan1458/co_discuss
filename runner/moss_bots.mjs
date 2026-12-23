import { effective_timezone, zoned_fields } from './schedule_timezone.mjs';
import { launch_settings } from './launch_settings.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { adapter_of } from './adapters/index.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';

const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MACHINE_ID = /^[a-f0-9]{32}$/;
const PROBE_TIMEOUT_MS = 45_000;
const PROBE_POLL_MS = 250;
const CLAIM_LEASE_MS = 30_000;
const CLAIM_RECOVERY_MS = 5 * 60_000;
// Matches the MOSS duty grace window: a stopped, restarting or stalled service still sends a run it missed by this much.
const SCHEDULE_GRACE_MS = 30 * 60_000;
const MAX_SCHEDULES = 32;
const MAX_SCHEDULE_TITLE = 80;
const MAX_SCHEDULE_PROMPT = 32000;
const MAX_HANDOFF_INSTRUCTION = 500;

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
    return next;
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

function bot_health_path(home, bot_id) {
  if (typeof bot_id !== 'string' || !BOT_ID.test(bot_id)) throw new Error('moss_bot_not_found');
  return join(home, 'notify', 'moss-bot-health', `${bot_id}.json`);
}

function bot_health(home, bot) {
  try { return JSON.parse(readFileSync(bot_health_path(home, bot.bot_id), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return bot;
}

/** Save the latest observation separately from Webhook and MCP credentials. */
export function record_moss_bot_health(home, bot_id, error = '') {
  const path = bot_health_path(home, bot_id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  atomic_json(path, { last_test_at: new Date().toISOString(), last_test_ok: !error, last_error: error });
}

export const PROMPT_VERSION = 2;

function prompt_outdated(home, bot_id) {
  try {
    const path = join(home, 'notify', 'moss-bot-health', bot_id + '.version.json');
    return JSON.parse(readFileSync(path, 'utf8')) < PROMPT_VERSION;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return false;
}

function custom_prompt(value) {
  if (typeof value !== 'string' || Array.from(value).length > 4000) throw new Error('invalid_custom_prompt');
  return value;
}

function build_mcp_url(connection, bot_id) {
  const origin = https_url(connection?.site)?.origin;
  const machine_id = connection?.machine_id;
  if (machine_id && !MACHINE_ID.test(machine_id)) throw new Error('invalid_bot_machine');
  return origin ? `${origin}/api/bot-mcp/${machine_id ? `${machine_id}/` : ''}${bot_id}` : '';
}

function bot_view(home, bot, connection = null) {
  const { bot_id, room_id, adapter, display_name, external_url, enabled } = bot;
  const live_mcp_url = connection ? build_mcp_url(connection, bot_id) : '';
  const mcp_url = live_mcp_url || bot.mcp_url;
  const mcp_url_changed = Boolean(live_mcp_url && bot.mcp_url && live_mcp_url !== bot.mcp_url);
  const { last_test_at, last_test_ok, last_error } = bot_health(home, bot);
  const mcp_name = `codiscuss_${bot_id}`;
  const prompts = bot_adapter(adapter);
  return { bot_id, room_id, adapter, display_name, external_url, enabled, mcp_url, mcp_url_changed,
    mcp_name, routine_prompt: prompts.routine_prompt(mcp_name),
    routine_update_prompt: prompts.routine_update_prompt(mcp_name),
    custom_prompt: bot.custom_prompt ?? '', prompt_version: PROMPT_VERSION, prompt_outdated: prompt_outdated(home, bot_id),
    avatar: bot.avatar || '',
    schedules: bot.schedules || [],
    mcp_token_masked: `••••${bot.mcp_token.slice(-4)}`, has_webhook: Boolean(bot.webhook_token),
    last_test_at: last_test_at ?? null, last_test_ok: last_test_ok ?? false, last_error: last_error ?? '' };
}

function https_url(value) {
  if (!value) return '';
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_bot_url');
  return url;
}

/** Return only persisted Bot metadata, with no usable token or Webhook URL. */
export function list_moss_bots(home, connection = null) {
  return Object.values(read_bots(home)).filter(bot => bot.room_id).map(bot => bot_view(home, bot, connection));
}

/** Read a single active Bot for the runner's already verified room, never for a browser response. */
export function moss_bot_delivery(home, bot_id, room_id, adapter) {
  const bot = get_bot(home, bot_id);
  if (!bot.enabled || bot.room_id !== room_id || bot.adapter !== adapter) throw new Error('invalid_bot_room_state');
  return bot;
}

/** Save a draft token locally and expose it only in the authorized setup response.
 *  When `input.bot_id` is passed to reconfigure an existing window:
 *  - If already bound locally, return its current token and live MCP URL without mutating the store (so cancelling is safe).
 *  - If unbound locally (e.g. reopened before finishing a migration rebind), keep its existing draft `mcp_token` when present.
 *  - If missing locally, keep that `bot_id` and save a fresh draft token. */
export function prepare_moss_bot(home, input, connection) {
  const adapter = bot_adapter(input.adapter);
  const requested_id = typeof input.bot_id === 'string' && input.bot_id ? input.bot_id : '';
  if (requested_id && !BOT_ID.test(requested_id)) throw new Error('moss_bot_not_found');
  const existing = requested_id ? read_bots(home)[requested_id] : null;
  if (existing && existing.adapter !== adapter.id) throw new Error('invalid_remote_bot_adapter');
  const bot_id = requested_id || `bot_${randomBytes(12).toString('hex')}`;
  const mcp_name = `codiscuss_${bot_id}`;
  const live_url = build_mcp_url(connection, bot_id);
  const reuse_existing = Boolean(existing?.room_id);
  const existing_token = typeof existing?.mcp_token === 'string' && existing.mcp_token ? existing.mcp_token : '';
  const mcp_token = reuse_existing ? existing.mcp_token : (requested_id && existing_token) ? existing_token : randomBytes(32).toString('base64url');
  const mcp_url = live_url || existing?.mcp_url || '';
  if (!reuse_existing) {
    save_bot(home, bot_id, {
      ...(existing || {}),
      bot_id,
      adapter: adapter.id,
      room_id: '',
      custom_prompt: custom_prompt(input.custom_prompt === undefined ? existing?.custom_prompt ?? '' : input.custom_prompt),
      display_name: display_name(input, existing?.display_name || adapter.label),
      // The draft can complete the MCP handshake, but has no room or execution access.
      external_url: adapter.external_url,
      enabled: true,
      mcp_url,
      mcp_token,
      last_test_at: null,
      last_test_ok: false,
    });
  }
  return { ok: true, bot_id, mcp_name, mcp_url, mcp_header_key: 'Authorization',
    mcp_header_value: `Bearer ${mcp_token}`, routine_prompt: adapter.routine_prompt(mcp_name),
    desktop_download_url: adapter.desktop_download_url, relay_ready: Boolean(live_url && connection?.ready) };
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
export async function test_moss_bot(home, input, { begin_probe, fetcher, timeout_ms = PROBE_TIMEOUT_MS, connection = null }) {
  const bot = get_bot(home, input.bot_id), adapter = bot_adapter(bot.adapter);
  const settings = adapter.webhook_settings(webhook_values(bot, input));
  const started = Date.now(), signal = AbortSignal.timeout(timeout_ms);
  const probe = await begin_probe(bot.bot_id, signal);
  let accepted = false, status = 0, mcp_received = false;
  try {
    const payload = { ticket: probe.ticket, task: 'ping', sent_at: new Date().toISOString() };
    ({ accepted, status } = await adapter.webhook(settings, payload, { fetcher, signal }));
    if (accepted) mcp_received = await probe.wait(signal) === true;
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await probe.close?.();
  }
  const ok = accepted && mcp_received;
  const error = ok ? '' : accepted ? 'mcp_callback_timeout' : adapter.webhook_failure(status).code;
  record_moss_bot_health(home, bot.bot_id, error);
  if (ok && connection) {
    const live_url = build_mcp_url(connection, bot.bot_id);
    if (live_url && live_url !== bot.mcp_url) {
      save_bot(home, bot.bot_id, current => (current ? { ...current, mcp_url: live_url } : current));
    }
  }
  return { ok, webhook_accepted: accepted, webhook_status: status, mcp_received, elapsed_ms: Date.now() - started,
    error };
}

function display_name(input, fallback) {
  return (typeof input.display_name === 'string' ? input.display_name.trim() : '') || fallback;
}

/** Treat blank or omitted Webhook fields as keeping the saved value. */
function webhook_values(bot, input) {
  return {
    webhook_url: input.webhook_url === '' ? bot.webhook_url : input.webhook_url ?? bot.webhook_url,
    webhook_token: input.webhook_token === '' ? bot.webhook_token : input.webhook_token ?? bot.webhook_token,
  };
}

function schedule_values(input, saved = []) {
  if (input === undefined) return saved;
  if (!Array.isArray(input)) throw new Error(t('定时任务列表格式无效'));
  if (input.length > MAX_SCHEDULES) throw new Error(t('定时任务数量不能超过 {limit} 个', { limit: MAX_SCHEDULES }));
  const entries = new Map(saved.map(item => [item.id, item])), seen = new Set();
  return input.map(item => {
    const id = item?.id ?? randomBytes(12).toString('hex');
    const title = typeof item?.title === 'string' ? item.title.trim() : '';
    const prompt = typeof item?.prompt === 'string' ? item.prompt.trim() : '';
    const { at, weekdays } = item?.schedule || {};
    if (typeof id !== 'string' || !BOT_ID.test(id) || seen.has(id) || typeof item.enabled !== 'boolean')
      throw new Error(t('定时任务参数无效'));
    if (title.length > MAX_SCHEDULE_TITLE)
      throw new Error(t('任务标题不能超过 {limit} 字', { limit: MAX_SCHEDULE_TITLE }));
    if (!prompt) throw new Error(t('请填写任务提示词'));
    if (prompt.length > MAX_SCHEDULE_PROMPT)
      throw new Error(t('任务提示词不能超过 {limit} 字（当前 {count} 字）', { limit: MAX_SCHEDULE_PROMPT, count: prompt.length }));
    if (typeof at !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at))
      throw new Error(t('触发时间格式无效，请使用 HH:MM'));
    if (weekdays !== undefined && (!Array.isArray(weekdays) || weekdays.length > 7
      || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)))
      throw new Error(t('重复星期格式无效'));
    seen.add(id);
    const previous = entries.get(id);
    const handoff = handoff_values(item.handoff);
    return { id, title, prompt, enabled: item.enabled, schedule: { at, ...(weekdays?.length ? { weekdays: [...new Set(weekdays)].sort() } : {}) },
      ...(handoff ? { handoff } : {}),
      // Only the Bot's MCP tools (backend/bot_schedules.py) set the creator; the owner's edits keep it.
      ...(previous?.created_by === 'bot' ? { created_by: 'bot', source_message_id: previous.source_message_id } : {}),
      ...(previous?.last_run_at ? { last_run_at: previous.last_run_at, last_status: previous.last_status, last_error: previous.last_error, claim_at: previous.claim_at, claim_slot: previous.claim_slot, claim_text: previous.claim_text } : {}) };
  });
}

/** The owner's “hand the answer to a room” setting of one schedule; empty clears it. Only this owner-only path writes it. */
function handoff_values(input) {
  if (input === undefined || input === null || !input.room_id && !input.instruction) return null;
  const room_id = typeof input.room_id === 'string' ? input.room_id.trim() : '';
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(room_id)) throw new Error(t('请选择要转交的房间'));
  if (instruction.length > MAX_HANDOFF_INSTRUCTION)
    throw new Error(t('转交指令不能超过 {limit} 字', { limit: MAX_HANDOFF_INSTRUCTION }));
  return { room_id, instruction };
}

function schedule_slot(date, zone) {
  const { year, month, day, hour, minute } = zoned_fields(date, zone);
  const time = [hour, minute].map(value => String(value).padStart(2, '0')).join(':');
  return { time, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(), key: `${year}-${month}-${day}T${time}` };
}

function recoverable_claim(item, now) {
  const elapsed = now - Date.parse(item.last_run_at);
  return item.last_status === 'dispatching' && elapsed >= 0 && elapsed <= CLAIM_RECOVERY_MS
    && now - Date.parse(item.claim_at || item.last_run_at) >= CLAIM_LEASE_MS;
}

function schedule_clock_path(home) { return join(home, 'notify', 'moss-bot-schedule-clock.json'); }

/** Civil minutes from the previous poll to now, newest first and at most the grace window, then record this poll. */
function poll_slots(home, now, zone) {
  let checked = NaN;
  try { checked = Date.parse(JSON.parse(readFileSync(schedule_clock_path(home), 'utf8')).checked_at); } catch {}
  const minute = Math.floor(now / 60_000) * 60_000;
  const since = Number.isFinite(checked) && checked <= now ? Math.floor(checked / 60_000) * 60_000 : minute;
  const slots = [];
  for (let at = minute; at >= Math.max(since, minute - SCHEDULE_GRACE_MS); at -= 60_000) slots.push(schedule_slot(new Date(at), zone));
  if (!(checked > now)) {
    mkdirSync(dirname(schedule_clock_path(home)), { recursive: true, mode: 0o700 });
    atomic_json(schedule_clock_path(home), { checked_at: now.toISOString() });
  }
  return slots;
}

/** The newest polled minute this schedule fires in, unless that minute was already claimed. */
function due_slot(item, slots, zone) {
  if (!item.enabled) return null;
  const slot = slots.find(slot => item.schedule.at === slot.time
    && (!item.schedule.weekdays || item.schedule.weekdays.includes(slot.weekday)));
  const done = item.claim_slot || (item.last_run_at ? schedule_slot(new Date(item.last_run_at), zone).key : null);
  return slot && done !== slot.key ? slot : null;
}

function due_schedule(item, now, slots, zone) {
  return Boolean(item.enabled && recoverable_claim(item, now)) || Boolean(due_slot(item, slots, zone));
}

/** Claim a civil minute before posting, so parallel ticks or restarts never send it twice. */
async function run_bot_schedule(home, bot, id, now, dispatch, slots, zone, log) {
  let text;
  const claim_at = now.toISOString();
  let last_run_at, claim_slot;
  save_bot(home, bot.bot_id, current => {
    const item = current?.schedules?.find(entry => entry.id === id);
    if (!current?.enabled || current.room_id !== bot.room_id || !item || !due_schedule(item, now, slots, zone)) return current;
    const recovery = item.enabled && recoverable_claim(item, now);
    last_run_at = recovery ? item.last_run_at : claim_at;
    claim_slot = recovery ? item.claim_slot || schedule_slot(new Date(last_run_at)).key : due_slot(item, slots, zone).key;
    if (!recovery && claim_slot !== slots[0].key) log(`MOSS Bot schedule ${id}: catching up the missed ${claim_slot} run`);
    text = recovery && item.claim_text || item.prompt;
    return { ...current, schedules: current.schedules.map(entry => entry.id === id
      ? { ...entry, last_run_at, claim_at, claim_slot, claim_text: text, last_status: 'dispatching', last_error: undefined } : entry) };
  });
  if (!text) return;
  const key = createHash('sha256').update(JSON.stringify([bot.bot_id, id, claim_slot])).digest('hex');
  let last_status = 'failed';
  try {
    // The same program trigger as a MOSS duty: a dashed scheduled event in the window that wakes the Bot read-only.
    await dispatch(bot.room_id, { author: '用户', text, steward_scheduled: true, duty_id: id, deliver: 'window',
      submission_id: `moss-bot-schedule-${key}` });
    last_status = 'queued';
  } finally {
    save_bot(home, bot.bot_id, current => current && { ...current, schedules: (current.schedules || []).map(entry =>
      entry.id === id && entry.claim_at === claim_at && entry.last_status === 'dispatching' ? { ...entry, claim_text: undefined, last_status } : entry) });
  }
}

/** Dispatch enabled local-time schedules through the same room ingress as manually sent tasks. */
export async function poll_moss_bot_schedules(home, { now = new Date(), dispatch, log = () => {} }) {
  const zone = effective_timezone(launch_settings(home).schedule_timezone);
  const slots = poll_slots(home, now, zone);
  const tasks = Object.values(read_bots(home)).filter(bot => bot.enabled && bot.room_id).flatMap(bot =>
    (bot.schedules || []).filter(item => due_schedule(item, now, slots, zone)).map(item =>
      run_bot_schedule(home, bot, item.id, now, dispatch, slots, zone, log).catch(() => log(`MOSS Bot schedule ${item.id}: dispatch failed`))));
  await Promise.all(tasks);
}

/** Exchange non-sensitive room metadata with the local backend and keep the Webhook in the local store only. */
export async function change_moss_bot(home, action, input, rooms) {
  if (!['create', 'update', 'delete'].includes(action)) throw new Error('invalid_bot_action');
  const bot = get_bot(home, input.bot_id), adapter = bot_adapter(bot.adapter);
  if (action === 'delete') {
    if (bot.room_id) await rooms.archive(bot.room_id);
    save_bot(home, bot.bot_id, null);
    rmSync(bot_health_path(home, bot.bot_id), { force: true });
    rmSync(join(home, 'notify', 'moss-bot-health', bot.bot_id + '.version.json'), { force: true });
    return { ok: true };
  }
  if (action === 'create' && input.adapter !== bot.adapter) throw new Error('invalid_remote_bot_adapter');
  if ((action === 'create') === Boolean(bot.room_id)) throw new Error('invalid_bot_room_state');
  const schedules = input.schedules === undefined ? undefined : schedule_values(input.schedules);
  const prompt = custom_prompt(input.custom_prompt === undefined ? bot.custom_prompt ?? '' : input.custom_prompt);
  const credentials = adapter.webhook_settings(webhook_values(bot, input));
  const update = { bot_id: bot.bot_id, adapter: bot.adapter, display_name: display_name(input, bot.display_name),
    avatar: input.avatar === undefined ? bot.avatar || '' : input.avatar,
    external_url: input.external_url === undefined ? bot.external_url : https_url(input.external_url)?.href || '' };
  const rebind_room_id = action === 'create' && typeof input.rebind_room_id === 'string' ? input.rebind_room_id.trim() : '';
  const room_id = bot.room_id || rebind_room_id || await rooms.create(update);
  if (bot.room_id || rebind_room_id) await rooms.update(room_id, update);
  if (typeof room_id !== 'string' || !room_id) throw new Error('missing_bot_room');
  const saved = save_bot(home, bot.bot_id, current => ({ ...current, ...update, ...credentials, room_id, custom_prompt: prompt, enabled: true,
    schedules: schedule_values(schedules, current?.schedules) }));
  return { ok: true, bot: bot_view(home, saved), room_id };
}
