/** Service link ingress. Room credentials stay in the local ledger and the website enforces quota. */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { attachment_limit } from './attachment_policy.mjs';
import { launch_discussion, load_cached_account_quotas, platform_of } from './discussion_launch.mjs';
import { site_fetch } from './entry_client.mjs';
import { t, with_channel_locale } from './i18n.mjs';
import { service_profile_status } from './order_links.mjs';
import { link_store, local_site, sha256, with_ledger, write_transaction } from './orders.mjs';
import { collect_upload_parts, sweep_uploads, UPLOAD_GRID_BYTES, upload_store } from './relay_channel.mjs';
import { folder_revision, get_workflow, workflow_cards, workflow_directory } from './workflows.mjs';

export const SERVICE_ACTIONS = new Set(['redeem', 'rooms', 'room-create', 'room', 'message', 'upload']);
const REQUEST_ID = /^[A-Za-z0-9_-]{8,40}$/;
const FIRST_ROOM = '$first';
const API_TIMEOUT_MS = 15_000;
// A code is refused for the day once its refusals (wrong code aside) and its uncharged messages reach this (B2 §0.3).
export const REFUSED_DAILY_LIMIT = 10;
// Rooms one code may keep unarchived at once (B2 §0.3, Fable #31126); more wait for an old one to archive.
export const ROOMS_PER_CODE = 5;
const gates = new Map();
// A guest's file (B2 §0.6a step 2): sent in parts of at most 64 KiB raw (the page's 96 KiB request limit), each file at
// most 20 MiB (and the owner's attachment limit), a few unfinished at once per room. A code's files uploaded today
// (counted by the site) and those still arriving here (their full size) share one daily limit.
export const SERVICE_FILE_BYTES = 20 * 1024 * 1024;
const SERVICE_DAILY_BYTES = 100 * 1024 * 1024;
const UPLOAD_ID = /^[A-Za-z0-9_-]{16,80}$/;
const OPEN_UPLOADS_PER_ROOM = 5;
const UPLOAD_TIMEOUT_MS = 60_000;
const UPLOAD_ERRORS = new Set(['room_not_found', 'too_large', 'upload_limit', 'paused', 'unlisted', 'too_many_attempts',
  'code_expired', 'code_exhausted', 'storage_full']);
const guest_uploads = upload_store();

export const reply = (status, body) => ({ status, body });

/** Order authorization changes and mutating relay requests for one link on this computer. */
export async function service_gate(home, link_id, work) {
  const key = `${home}/${link_id}`;
  const prior = gates.get(key) || Promise.resolve();
  const result = prior.then(work);
  const tail = result.catch(() => {});
  gates.set(key, tail);
  try { return await result; } finally { if (gates.get(key) === tail) gates.delete(key); }
}

function initial_quota(code, now) {
  const expired = code.expires_at <= now;
  return { mode: code.minutes ? 'time' : 'count', state: expired ? 'read_only' : 'active',
    remaining: expired ? 0 : code.minutes ? code.minutes * 60 : code.credits,
    started_at: null, ends_at: null, server_time: now, ...(expired ? { reason: 'code_expired' } : {}) };
}

async function site_call(row, route, options) {
  return at_step(`guest.${route}`, () => request_site(row, route, options));
}

async function at_step(step, run) {
  try { return await run(); }
  catch (error) { error.service_step ??= step; throw error; }
}

async function request_site(row, route, options) {
  const { body, guest = false, fetch_site = site_fetch } = options;
  const base = guest ? '/api/external/rooms/' : '/api/rooms/';
  const path = guest ? `/guest/${route}` : `/guest/service-${route}`;
  const response = await fetch_site(`${row.site}${base}${encodeURIComponent(row.room_id)}${path}`, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(API_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', 'X-Discussion-Token': guest ? row.guest_token : row.owner_token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (response.ok && result.ok) return result.data;
  const error = response.status === 404 ? 'room_not_found' : { submission_conflict: 'request_conflict', guest_ended: 'room_not_found',
    guest_forbidden: 'room_not_found' }[result.code] || result.code;
  if (!['room_not_found', 'code_expired', 'code_exhausted', 'request_conflict', 'invalid_input', 'paused', 'unlisted', 'too_many_attempts'].includes(error))
    throw new Error('Service room API failed');
  const status = error === 'room_not_found' ? 404 : error === 'too_many_attempts' ? 429 : response.status;
  throw Object.assign(new Error(error), { service_response: reply(status, { error, ...(result.quota ? { quota: result.quota } : {}) }) });
}

/** The state request body: `since` (the day's start) makes the site count the code's uncharged messages that day. */
const state_body = options => (options.since === undefined ? {} : { since: options.since });
/** Whether the code reached its daily limit, counting the refusals this computer saw and the site's uncharged messages. */
const over_limit = (options, usage) => (options.refusals || 0) + (usage?.free_today || 0) >= REFUSED_DAILY_LIMIT;

function room_rows(home, code_id) {
  return with_ledger(home, db => db.prepare('SELECT * FROM order_service_rooms WHERE code_id=? AND bound=1 ORDER BY rowid').all(code_id));
}

async function room_states(home, code, options) {
  const rows = room_rows(home, code.code_id);
  const states = await Promise.all(rows.map(async row => {
    try { return await site_call(row, 'state', { ...options, body: state_body(options) }); }
    catch (error) { if (error.service_response?.status === 404) return null; throw error; }
  }));
  return states.filter(Boolean);
}

async function list_rooms(home, code, options) {
  const states = await room_states(home, code, options);
  return { rooms: states.filter(state => state.connected).map(state => state.room),
    quota: states[0]?.quota ?? initial_quota(code, options.now), usage: states[0]?.usage };
}

function reserve_room(home, link, code, request_id) {
  return with_ledger(home, db => write_transaction(db, () => {
    const read = db.prepare('SELECT * FROM order_service_rooms WHERE code_id=? AND request_id=?');
    const existing = read.get(code.code_id, request_id);
    if (existing) return existing;
    db.prepare(`INSERT INTO order_service_rooms (code_id,request_id,launch_id,site,owner_token,guest_token)
      VALUES (?,?,?,?,?,?)`).run(code.code_id, request_id, randomUUID(), link.source_site || local_site(home),
      randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url'));
    return read.get(code.code_id, request_id);
  }));
}

async function make_room(home, row, link, code, options) {
  const snapshot = JSON.parse(link.snapshot);
  if (!snapshot.service_room) return reply(403, { error: 'service_unavailable' });
  if (!row.room_id) row = await at_step('launch-room', () => launch_room(home, row, link, snapshot, options));
  const state = await site_call(row, 'bind', { ...options, body: { code_id: code.code_id, token_hash: sha256(row.guest_token),
    label: t('访客'), activates_by: code.expires_at, minutes: code.minutes,
    credits: code.credits, timeout_minutes: snapshot.timeout_minutes } });
  mark_bound(home, row.launch_id);
  if (row.pending_failover) {
    await site_call(row, 'failover', { ...options, body: row.pending_failover }).catch(() => {});
  }
  return state.connected ? reply(200, { room: state.room, quota: state.quota, paused: Boolean(link.paused_at) })
    : reply(404, { error: 'room_not_found' });
}

/**
 * Where new rooms of a service read its workflow: the copy made at listing, or the separate copy a later change of template
 * made (`workflow.store`). Each copy keeps its own folder, so rooms already opened from an earlier one read it unchanged.
 */
export function service_workflow_store(home, link_id, workflow) {
  const base = link_store(home, link_id);
  if (!workflow?.store) return base;
  const project_dir = join(base.project_dir, 'versions', workflow.store);
  return { service_home: home, project_dir, project_id: sha256(resolve(project_dir).toLowerCase()).slice(0, 16) };
}

async function launch_room(home, row, link, snapshot, options) {
  const store = snapshot.workflow ? service_workflow_store(home, link.link_id, snapshot.workflow) : null;
  if (store && folder_revision(workflow_directory(store, snapshot.workflow.id), true) !== snapshot.workflow.revision)
    throw new Error('The pinned service workflow changed');
  const host_name = snapshot.host;
  const primary_host = snapshot.participants?.[host_name];
  const all_candidates = [primary_host, ...(Array.isArray(snapshot.host_candidates) ? snapshot.host_candidates : [])].filter(Boolean);
  let chosen_host = primary_host;
  let chosen_index = 0;
  let primary_reason = '';
  const quotas = !options.launch ? await load_cached_account_quotas(home, row.site) : undefined;
  if (!options.launch && all_candidates.length) {
    const statuses = all_candidates.map(cand => service_profile_status(home, cand, { quotas }));
    primary_reason = statuses[0]?.reason || 'unavailable';
    const index = statuses.findIndex(st => st.ready);
    if (index < 0) {
      with_ledger(home, db => db.prepare('DELETE FROM order_service_rooms WHERE launch_id=? AND room_id IS NULL').run(row.launch_id));
      throw Object.assign(new Error('service_busy'), {
        service_response: reply(503, { error: 'service_busy', ...(options.quota ? { quota: options.quota } : {}) }),
      });
    }
    chosen_index = index;
    const { platform: _ignored_platform, ...picked } = all_candidates[index];
    chosen_host = picked;
  }
  const participants = { ...snapshot.participants, ...(chosen_host ? { [host_name]: chosen_host } : {}) };
  const workflow_members = { ...(snapshot.workflow?.members || {}) };
  const unresolved_cards = [];
  if (!options.launch) {
    const loaded_wf = store && snapshot.workflow?.id ? get_workflow(store, snapshot.workflow.id) : null;
    const cards_by_id = new Map((loaded_wf ? workflow_cards(loaded_wf) : []).map(item => [item.card, item]));
    const card_by_member = new Map(Object.entries(workflow_members).map(([card, member]) => [member, card]));
    for (const [name, profile] of Object.entries(participants)) {
      if (name === host_name) continue;
      const st = service_profile_status(home, profile, { quotas });
      if (!st.ready) {
        delete participants[name];
        const card_id = card_by_member.get(name);
        if (card_id) {
          delete workflow_members[card_id];
          const agent = cards_by_id.get(card_id);
          unresolved_cards.push({
            card: card_id,
            label: agent?.label || card_id,
            platform: platform_of(agent?.name || name) || name,
            reason: st.reason || 'unconfigured',
            ...(st.model || profile?.model ? { model: st.model || profile?.model } : {}),
            ...(agent?.sub_workflow ? { sub_workflow: agent.sub_workflow } : {}),
          });
        }
      }
    }
  }
  const cwd = join(home, 'orders', 'service-rooms', row.launch_id);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const names = Object.keys(participants);
  const room = { title: link.title, mode: 'free', host: host_name, members: names,
    experts: Object.fromEntries(names.map(name => [name, 'cli'])), submission_id: `service-${row.launch_id}`,
    host_strategy: snapshot.host_strategy, service_folder: true };
  const workflow = store ? { id: snapshot.workflow.id, scope: 'project', project_id: store.project_id, members: workflow_members,
    ...(unresolved_cards.length ? { unresolved_cards } : {}) } : undefined;
  const service_host_candidates = all_candidates.map(({ platform, ...rest }) => ({ ...(platform ? { platform } : {}), ...rest }));
  const launched = await (options.launch || launch_discussion)(home, { site: row.site, entry: 'web', cwd, token: row.owner_token,
    participants, project_access: 'write', room, workflow }, { ...options.launch_options,
    service_room: true, service_workflow_project: store?.project_dir, service_host_candidates });
  const room_id = launched.room?.id || launched.room_id;
  if (!room_id) throw new Error('Service room launch did not return a room ID');
  with_ledger(home, db => db.prepare('UPDATE order_service_rooms SET room_id=? WHERE launch_id=?').run(room_id, row.launch_id));
  const pending_failover = chosen_index > 0 && primary_host ? {
    role: 'host', member: host_name, reason: primary_reason || 'pre_launch_failover',
    from_adapter: primary_host.adapter || '', from_model: primary_host.model || '',
    to_adapter: chosen_host.adapter || '', to_model: chosen_host.model || '',
    attempt: chosen_index,
  } : null;
  return { ...row, room_id, ...(pending_failover ? { pending_failover } : {}) };
}

async function open_room(home, link, code, request_id, options) {
  const existing = with_ledger(home, db => db.prepare('SELECT * FROM order_service_rooms WHERE code_id=? AND request_id=?').get(code.code_id, request_id));
  if (existing?.room_id) {
    try {
      const state = await site_call(existing, 'state', { ...options, body: {} });
      if (!existing.bound) mark_bound(home, existing.launch_id);
      return state.connected ? reply(200, { room: state.room, quota: state.quota, paused: Boolean(link.paused_at) })
        : reply(404, { error: 'room_not_found' });
    } catch (error) {
      if (existing.bound || error.service_response?.status !== 404) throw error;
    }
  }
  const { rooms, quota, usage } = await list_rooms(home, code, options);
  // An unlisted service's codes only read the rooms they already have (B2 §0.2, owner #31151).
  if (link.revoked_at) return reply(403, { error: 'unlisted', quota });
  if (over_limit(options, usage)) return reply(429, { error: 'too_many_attempts' });
  if (link.paused_at) return reply(403, { error: 'paused', quota });
  if (quota.state === 'read_only') return reply(403, { error: quota.reason, quota });
  if (rooms.filter(room => !room.archived).length >= ROOMS_PER_CODE) return reply(403, { error: 'room_limit', quota });
  return make_room(home, existing || reserve_room(home, link, code, request_id), link, code, { ...options, quota });
}

function mark_bound(home, launch_id) {
  with_ledger(home, db => db.prepare('UPDATE order_service_rooms SET bound=1 WHERE launch_id=?').run(launch_id));
}

async function read_room(row, payload, options) {
  const resource = payload.resource ?? 'room';
  if (!['room', 'messages', 'executions'].includes(resource)) return reply(400, { error: 'invalid_request' });
  const params = new URLSearchParams();
  for (const field of ['after', 'before', 'limit']) {
    if (payload[field] === undefined) continue;
    if (!Number.isSafeInteger(payload[field]) || payload[field] < (field === 'after' ? 0 : 1) || (field === 'limit' && payload[field] > 100))
      return reply(400, { error: 'invalid_request' });
    params.set(field, payload[field]);
  }
  const state = await site_call(row, 'state', { ...options, body: {} });
  if (!state.connected) return reply(404, { error: 'room_not_found' });
  const data = await site_call(row, params.size ? `${resource}?${params}` : resource, { ...options, guest: true });
  return reply(200, { [resource]: resource === 'room' ? { ...state.room, members: data.members } : data, quota: state.quota });
}

async function scoped_room(home, link, code, payload, options) {
  if (typeof payload.room_id !== 'string') return reply(404, { error: 'room_not_found' });
  const row = with_ledger(home, db => db.prepare('SELECT * FROM order_service_rooms WHERE code_id=? AND room_id=? AND bound=1')
    .get(code.code_id, payload.room_id));
  if (!row) return reply(404, { error: 'room_not_found' });
  if (payload.action === 'room') return read_room(row, payload, options);
  if (payload.action === 'upload') return upload_part(home, row, link, payload, options);
  if (typeof payload.request_id !== 'string' || !REQUEST_ID.test(payload.request_id)) return reply(400, { error: 'invalid_request' });
  const { usage } = await site_call(row, 'state', { ...options, body: state_body(options) });
  const body = { text: payload.text, mentions: payload.mentions, submission_id: payload.request_id, paused: Boolean(link.paused_at),
    limited: over_limit(options, usage), unlisted: Boolean(link.revoked_at),
    ...(payload.attachment_ids === undefined ? {} : { attachment_ids: payload.attachment_ids }) };
  return reply(200, await site_call(row, 'message', { ...options, body }));
}

/** The unfinished uploads here whose scope starts with `prefix` (a code's, or one of its rooms'). */
const open_uploads = prefix => [...guest_uploads.open.values()].filter(item => item.scope.startsWith(prefix));

/**
 * Take one part of a guest's file for its room. Every part is refused as a message would be (unlisted, over the day's
 * refusals, paused, the code read-only), and then all the code's unfinished files are dropped. A file not seen before
 * must also fit the size, the room's unfinished count and the code's daily bytes; it expires ten minutes after its
 * first part. Once whole it goes to the site as the guest's attachment, which checks again and counts the day's bytes.
 */
async function upload_part(home, row, link, payload, options) {
  const { upload_id, file_name } = payload;
  if (typeof upload_id !== 'string' || !UPLOAD_ID.test(upload_id) || typeof file_name !== 'string' || !file_name.trim()
      || file_name.length > 255) return reply(400, { error: 'invalid_request' });
  const max_size = Math.min(attachment_limit(home) * 1024 * 1024, SERVICE_FILE_BYTES);
  const code_scope = `${row.code_id}/`, room_scope = `${code_scope}${row.room_id}/`;
  const state = await site_call(row, 'state', { ...options, body: state_body(options) });
  const refusal = !state.connected ? 'room_not_found' : link.revoked_at ? 'unlisted' : over_limit(options, state.usage)
    ? 'too_many_attempts' : link.paused_at ? 'paused' : state.quota.state === 'read_only' ? state.quota.reason : '';
  if (refusal) {
    for (const [id, item] of guest_uploads.open) if (item.scope.startsWith(code_scope)) guest_uploads.open.delete(id);
    if (refusal === 'room_not_found') return reply(404, { error: refusal });
    return reply(refusal === 'too_many_attempts' ? 429 : 403, { error: refusal, quota: state.quota });
  }
  sweep_uploads(guest_uploads, options.now);
  if (!guest_uploads.open.has(upload_id) && !guest_uploads.finished.has(upload_id)) {
    if (!Number.isSafeInteger(payload.size) || payload.size < 0) return reply(400, { error: 'invalid_request' });
    if (payload.size > max_size) return reply(413, { error: 'too_large' });
    if (open_uploads(room_scope).length >= OPEN_UPLOADS_PER_ROOM) return reply(429, { error: 'too_many_uploads' });
    const arriving = open_uploads(code_scope).reduce((sum, item) => sum + item.size, 0);
    if ((state.usage?.uploaded_today || 0) + arriving + payload.size > SERVICE_DAILY_BYTES) return reply(403, { error: 'upload_limit' });
  }
  const part = { id: upload_id, index: payload.index, total: payload.total, size: payload.size, data: payload.data };
  const result = await collect_upload_parts(guest_uploads, part, { scope: `${room_scope}${file_name}`, max_size,
    part_max: UPLOAD_GRID_BYTES, fixed_expiry: true, now: options.now,
    hand_over: bytes => hand_over_upload(row, link, upload_id, file_name, bytes, options) });
  return !result || result.body?.incomplete ? reply(400, { error: 'invalid_request' }) : result;
}

/** Give a guest's whole file to the site as the guest's attachment of this room; only its public fields come back. */
async function hand_over_upload(row, link, upload_id, file_name, bytes, options) {
  const { fetch_site = site_fetch } = options;
  const params = new URLSearchParams({ file_name, submission_id: `guest-upload-${upload_id}`, since: String(options.since ?? 0),
    ...(link.paused_at ? { paused: '1' } : {}), ...(link.revoked_at ? { unlisted: '1' } : {}) });
  const response = await fetch_site(`${row.site}/api/rooms/${encodeURIComponent(row.room_id)}/guest/service-upload?${params}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS), body: bytes,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Discussion-Token': row.owner_token },
  });
  const result = await response.json().catch(() => ({}));
  if (response.ok && result.ok) return reply(200, { attachment: result.data.attachment });
  const error = result.code === 'guest_forbidden' ? 'room_not_found' : result.code === 'invalid_input' ? 'invalid_request' : result.code;
  if (error === 'invalid_request') return reply(400, { error });
  if (!UPLOAD_ERRORS.has(error)) throw new Error('Service room upload failed');
  const status = { room_not_found: 404, too_large: 413, too_many_attempts: 429, storage_full: 507 }[error] || 403;
  return reply(status, { error, ...(result.quota ? { quota: result.quota } : {}) });
}

export async function service_room_call(home, link, code, payload, options) {
  try {
    const result = await with_channel_locale(home, async () => {
      if (payload.action === 'room-create') {
        if (typeof payload.request_id !== 'string' || !REQUEST_ID.test(payload.request_id)) return reply(400, { error: 'invalid_request' });
        return open_room(home, link, code, payload.request_id, options);
      }
      if (payload.action === 'room' || payload.action === 'message' || payload.action === 'upload') {
        const result = await scoped_room(home, link, code, payload, options);
        if (result.status === 200) result.body.paused = Boolean(link.paused_at);
        return result;
      }
      const listed = await list_rooms(home, code, options);
      if (payload.action === 'redeem' && !listed.rooms.length && !room_rows(home, code.code_id).length) {
        const result = await open_room(home, link, code, FIRST_ROOM, options);
        if (result.status !== 200) return result;
        return reply(200, { rooms: [result.body.room], quota: result.body.quota, paused: result.body.paused });
      }
      return reply(200, { ...listed, paused: Boolean(link.paused_at) });
    });
    if (link.revoked_at && result.status === 200) result.body.unlisted = true;
    return result;
  } catch (error) {
    if (!error.service_response) options.on_error?.(error, error.service_step || payload.action);
    return error.service_response || (['message', 'room-create', 'redeem'].includes(payload.action)
      ? reply(504, { error: 'acceptance_unknown' }) : reply(503, { error: 'computer_offline' }));
  }
}

/** Administrative list with each code's usage and room pointers, never relay credentials. */
export async function service_room_list(home, codes, { by_host, options = {} } = {}) {
  const groups = await Promise.all(codes.map(async code => {
    const states = await room_states(home, code, options);
    return states.map(({ room, quota, connected }) => ({ ...room, room_id: room.id, code_id: code.code_id, link_id: code.link_id,
      code_tail: code.code_tail, note: code.note, connected, quota,
      state: room.archived ? 'archived' : room.state === 'running' ? 'working' : room.state }));
  }));
  const rooms = groups.flat().sort((left, right) => right.last_activity_at - left.last_activity_at);
  const active = rooms.filter(room => ['working', 'queued'].includes(room.state)).length;
  return { active, total: rooms.length, ...(by_host ? {} : { rooms }) };
}

export async function service_code_usage(home, code) {
  const states = await room_states(home, code, {});
  const state_from_room = states[0];
  const quota = state_from_room?.quota;
  if (!quota) return code;
  const state = ['revoked', 'invalid'].includes(code.state) ? code.state : quota.reason === 'code_expired' ? 'expired'
    : quota.reason === 'code_exhausted' ? 'spent' : 'active';
  return { ...code, state, rooms: states.length, started_at: quota.started_at, ...(quota.ends_at ? { expires_at: quota.ends_at } : {}),
    ...(quota.mode === 'count' ? { used: state_from_room.usage.used, remaining: quota.remaining } : { remaining_seconds: quota.remaining }),
    last_used_at: state_from_room.usage.last_used_at || code.last_used_at };
}
