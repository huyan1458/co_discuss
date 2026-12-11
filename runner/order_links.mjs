/**
 * Order links with usage codes (B2 v2, `.dev/plans/竞品对照后的方向调整/B2_网站入口方案.md` §10): a room with an enabled
 * workflow opens one public link; the owner (or the room's host, when the owner says so) hands out usage codes, each with
 * a number of opportunities and an expiry. One opportunity is one generation plus N free followups; only a delivery
 * charges it. "Continue" spends another opportunity in the same order room.
 *
 * The room's setup (members, host, workflow, card mapping) is pinned in a snapshot when the link is made, and the
 * workflow folder is copied beside the ledger, so later edits in the room do not change a link already handed out. Each
 * opportunity is an ordinary order (`runner/orders.mjs`) run in a new room under the source room, for the requester
 * `link:<link id>`, screened on the way in and checked on the way out.
 *
 * The person with the link reaches this computer over the relay as an isolated `order_link` frame (backend/updates.mjs);
 * the answer is a status and a JSON body with outside states only, never the room, its members or models.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { entry_settings } from '../gateway/gateway.mjs';
import { adapter_capabilities } from './adapters/profiles.mjs';
import { launch_settings, participant_profile } from './discussion_launch.mjs';
import { site_fetch } from './entry_client.mjs';
import { canonical_json, ORDER_BYTES, read_fields } from './order_fields.mjs';
import { link_store, member_rule, order_decide, order_error, order_judge, order_scheduler, sha256, with_ledger, write_transaction } from './orders.mjs';
import { machine_links } from './remote_launch.mjs';
import { bound_workflow, folder_revision, room_workflow_store, transfer_workflow, workflow_directory } from './workflows.mjs';

export const FOLLOWUPS_DEFAULT = 3;
const FOLLOWUPS_MAX = 10;
const DAY_MS = 86_400_000;
const CODE_DAYS_MAX = 365;
const CODE_CREDITS_MAX = 1000;
const CODE_BATCH_MAX = 100;
// Wrong codes one link takes in the window before it refuses further wrong ones outright; a right code still passes (B2 §0).
const MISS_LIMIT = 10;
const MISS_WINDOW_MS = 10 * 60_000;
// Declined and failed turns one code may have in a day before it takes nothing new that day: they charge nothing, so this
// alone stops endless probing of the screening and endless holding of the run slot (B2 §0, review #30948 item 3).
const REFUSED_DAILY_LIMIT = 10;
const NEVER = Number.MAX_SAFE_INTEGER;
const LINK_ID = /^lnk_[a-f0-9]{16}$/;
const CODE_ID = /^key_[a-f0-9]{16}$/;
const ORDER_ID = /^ord_[a-f0-9]{16}$/;
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
// The request number the page makes for one submission; stored behind the link's own ID so it never meets another's.
const CLIENT_REQUEST = /^[A-Za-z0-9_-]{8,40}$/;
const TEXT_LIMITS = { title: 80, intro: 1000, note: 80 };
// Crockford base32: no I, L, O or U, so a code read aloud or retyped is not misread.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// A link's job has one text in and one document out; the room's workflow decides what the document is.
const LINK_FIELDS = { input_fields: { request: 'string' }, result_fields: { document: 'string' } };
const TEXT_BYTES = 16 * 1024;
const PREVIOUS_RESULT_CHARS = 2000;
// Profile fields that belong to the source room's own sessions and folders, never to an order room.
const ROOM_ONLY_FIELDS = ['session_id', 'source_thread_id', 'cwd', 'project_id', 'project_name', 'own_project', 'model_changed_at',
  'preset_project_id', 'preset_origin', 'preset_source'];

const whole = (value, fallback, low, high) => {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  return Number.isInteger(number) && number >= low && number <= high ? number : null;
};

function text_field(body, name, fallback = '') {
  const value = body?.[name] === undefined ? fallback : body[name];
  if (typeof value !== 'string' || value.length > TEXT_LIMITS[name] || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))
    throw order_error('invalid_request', 400, '{name} 须为不超过 {limit} 个字符的文本', { name, limit: TEXT_LIMITS[name] });
  return value.trim();
}

// ---- Snapshot and checks ----

/** Where this computer's links point: the entry Worker of the online site it is bound to, and its ID there. */
async function link_base(home) {
  const [site, link] = Object.entries(machine_links(home).sites || {}).find(([, item]) => item?.id && item?.private_key && !item.queue_only) || [];
  if (!site) return null;
  let base = entry_settings(home).relay_url || '';
  if (!base) {
    try {
      const answer = await site_fetch(`${site}/api/entry`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      base = (await answer.json().catch(() => ({}))).entry_url || '';
    } catch { base = ''; }
  }
  return base ? { base: base.replace(/\/+$/, ''), machine: link.id } : null;
}

/** Each member of the room that is in, with what keeps it from taking orders, if anything. */
function member_checks(home, config, roster) {
  const defaults = launch_settings(home).participants || {};
  const participants = {}, problems = [];
  for (const member of roster) {
    const saved = config.participants?.[member.name];
    if (!saved) { problems.push({ member: member.name, rule: 'manual' }); continue; }
    if (saved.session_id || saved.source_thread_id) { problems.push({ member: member.name, rule: 'own_window' }); continue; }
    const clean = Object.fromEntries(Object.entries(saved).filter(([key]) => !ROOM_ONLY_FIELDS.includes(key)));
    let profile;
    try { profile = participant_profile(member.name, defaults, { entry: 'web', participants: { [member.name]: clean } }, false); }
    catch (error) { problems.push({ member: member.name, rule: 'unavailable', message: error.message }); continue; }
    const rule = member_rule(profile) || (adapter_capabilities(profile.adapter).project ? null : 'project_files');
    if (rule) problems.push({ member: member.name, rule });
    else participants[member.name] = clean;
  }
  return { participants, problems };
}

/** The room's workflow and its cards, each played by a member that can take orders. */
function workflow_checks(home, config, participants) {
  const binding = config.workflow;
  if (!binding?.id || !binding.enabled) return { problems: [{ rule: 'workflow_off' }] };
  let workflow;
  try { workflow = bound_workflow(home, config); }
  catch (error) { return { problems: [{ rule: 'workflow_unreadable', message: error.message }] }; }
  const problems = [];
  for (const agent of workflow.agents) {
    const name = binding.members?.[agent.card];
    if (!name) problems.push({ card: agent.card, rule: 'unassigned' });
    else if (!Object.hasOwn(participants, name)) problems.push({ card: agent.card, member: name, rule: 'member_unfit' });
  }
  return { workflow, problems };
}

/**
 * Read step for opening a link (red line 1): every check by item, and the revision a link must be made with. `ctx` is
 * the source room: its registered configuration and the site's view of it.
 */
export async function link_check(home, ctx) {
  const roster = (ctx.view.free?.members || []).filter(member => member.status === 'active');
  const host = roster.find(member => member.role === 'host')?.name || '';
  const members = member_checks(home, ctx.config, roster);
  const flow = workflow_checks(home, ctx.config, members.participants);
  if (host && !Object.hasOwn(members.participants, host)) members.problems.push({ member: host, rule: 'host_unfit' });
  let scheduler = null;
  try { scheduler = order_scheduler(home); } catch {}
  const base = await link_base(home);
  const checks = [
    { item: 'workflow', ok: !flow.problems.some(item => !item.card), problems: flow.problems.filter(item => !item.card) },
    { item: 'cards', ok: Boolean(flow.workflow) && !flow.problems.some(item => item.card), problems: flow.problems.filter(item => item.card) },
    { item: 'members', ok: Boolean(host) && !members.problems.length, problems: host ? members.problems : [{ rule: 'no_host' }, ...members.problems] },
    { item: 'site', ok: Boolean(base), problems: base ? [] : [{ rule: 'site_unbound' }] },
    { item: 'scheduler', ok: Boolean(scheduler), problems: scheduler ? [] : [{ rule: 'scheduler_unconfigured' }] },
  ];
  const snapshot = flow.workflow ? { host, participants: members.participants, workflow: { id: flow.workflow.id, label: flow.workflow.label || flow.workflow.id,
    description: flow.workflow.description || '', revision: flow.workflow.revision, members: ctx.config.workflow.members } } : null;
  const revision = sha256(canonical_json({ room: ctx.room_id, snapshot })).slice(0, 16);
  const active = with_ledger(home, db => db.prepare('SELECT * FROM order_links WHERE room_id=? AND revoked_at IS NULL').get(ctx.room_id));
  return { room_id: ctx.room_id, ready: checks.every(item => item.ok), checks, revision, ...(active ? { link: await link_view(home, active) } : {}),
    _snapshot: snapshot, _base: base };
}

// ---- The owner's links ----

/** What the owner sees of a link, with its address: the token is kept so the owner can copy the address again. */
async function link_view(home, row, base) {
  base ??= await link_base(home);
  const counts = with_ledger(home, db => ({
    codes: db.prepare('SELECT COUNT(*) AS n FROM order_codes WHERE link_id=? AND revoked_at IS NULL').get(row.link_id).n,
    orders: db.prepare('SELECT COUNT(*) AS n FROM orders WHERE link_id=?').get(row.link_id).n,
    waiting: db.prepare("SELECT COUNT(*) AS n FROM orders WHERE link_id=? AND state IN ('review','held')").get(row.link_id).n,
  }));
  const state = row.revoked_at ? 'revoked' : !row.room_id ? 'revoked' : row.paused_at ? 'paused' : 'active';
  return { link_id: row.link_id, room_id: row.room_id || null, title: row.title, intro: row.intro, followups: row.followups ?? 0, state,
    url: base && row.token && !row.revoked_at ? `${base.base}/o/${base.machine}/${row.token}` : null,
    workflow: row.snapshot ? JSON.parse(row.snapshot).workflow.label : null, ...counts,
    created_at: row.created_at, ...(row.paused_at ? { paused_at: row.paused_at } : {}), ...(row.revoked_at ? { revoked_at: row.revoked_at } : {}) };
}

/** Write step: open the room's link with the revision `link_check` returned; one active link per room. */
export async function link_create(home, ctx, body, now = Date.now()) {
  if (typeof body?.revision !== 'string' || !body.revision) throw order_error('missing_revision', 400, '上架服务须带前置检查返回的 revision');
  const checked = await link_check(home, ctx);
  if (checked.link) throw order_error('link_exists', 409, '这个房间已经上架服务，先下架再重新上架');
  if (checked.revision !== body.revision) throw order_error('room_changed', 409, '房间的成员或工作流在检查后变了，请重新检查');
  if (!checked.ready) throw order_error('not_ready', 409, '前置检查没有全部通过', {}, { checks: checked.checks });
  const followups = whole(body.followups, FOLLOWUPS_DEFAULT, 0, FOLLOWUPS_MAX);
  if (followups === null) throw order_error('invalid_request', 400, '每次可追问次数须为 0–{max} 的整数', { max: FOLLOWUPS_MAX });
  const snapshot = checked._snapshot;
  const title = text_field(body, 'title', snapshot.workflow.label) || snapshot.workflow.label;
  const intro = text_field(body, 'intro', snapshot.workflow.description);
  const link_id = `lnk_${randomBytes(8).toString('hex')}`, token = randomBytes(32).toString('base64url');
  // The workflow as it is now, copied beside the ledger: later edits in the room leave this link as it was.
  const store = link_store(home, link_id);
  transfer_workflow(room_workflow_store(home, ctx.config), store, snapshot.workflow.id, { move: false, overwrite: true });
  const pinned = { ...snapshot, link_id, source: { room_id: ctx.room_id, token: ctx.token },
    workflow: { ...snapshot.workflow, revision: folder_revision(workflow_directory(store, snapshot.workflow.id)) } };
  const definition = { id: snapshot.workflow.id, workflow: { id: snapshot.workflow.id, label: title, description: intro, members: snapshot.workflow.members }, ...LINK_FIELDS };
  const row = with_ledger(home, db => write_transaction(db, () => {
    if (db.prepare('SELECT 1 FROM order_links WHERE room_id=? AND revoked_at IS NULL').get(ctx.room_id))
      throw order_error('link_exists', 409, '这个房间已经上架服务，先下架再重新上架');
    db.prepare(`INSERT INTO order_links (link_id, token_hash, definition, title, intro, note, daily_limit, created_at, expires_at, room_id, token, followups,
      snapshot, source_site, source_token, attention) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(link_id, sha256(token), canonical_json(definition), title, intro,
      '', 0, now, NEVER, ctx.room_id, token, followups, JSON.stringify(pinned), ctx.site, ctx.token, 0);
    return db.prepare('SELECT * FROM order_links WHERE link_id=?').get(link_id);
  }));
  return { link: await link_view(home, row, checked._base) };
}

/** Links, newest first: a room's own, or every link for the owner's overview. */
export async function link_list(home, ctx) {
  const rows = with_ledger(home, db => ctx.room_id
    ? db.prepare('SELECT * FROM order_links WHERE room_id=? ORDER BY created_at DESC').all(ctx.room_id)
    : db.prepare('SELECT * FROM order_links WHERE room_id IS NOT NULL ORDER BY created_at DESC').all());
  const base = await link_base(home);
  const links = await Promise.all(rows.map(async row => ({ ...await link_view(home, row, base), ...await source_room(row) })));
  // The owner's overview also says which rooms here could be opened, so the picker need not check them one by one.
  return { links, ...(ctx.room_id ? {} : { rooms: await room_workflows(home) }) };
}

/** Each room registered on this computer and whether its workflow is on (B2 §0: a link needs an enabled workflow). */
async function room_workflows(home) {
  const { configuration_snapshot, read_registry, registered_identity } = await import('./discussion_service.mjs');
  const rooms = new Map();
  for (const path of read_registry(home)) {
    const room_id = registered_identity(path)?.room;
    if (!room_id || rooms.has(room_id)) continue;
    let config;
    try { config = configuration_snapshot(path).config; } catch { continue; }
    rooms.set(room_id, Boolean(config?.workflow?.id && config.workflow.enabled));
  }
  return [...rooms].map(([room_id, workflow]) => ({ room_id, workflow }));
}

/** The source room's title as the site has it now, and its address there; the title is null when the site cannot say. */
async function source_room(row) {
  if (!row.source_site || !row.room_id) return { room_title: null, room_url: null };
  let room_title = null;
  try {
    const answer = await site_fetch(`${row.source_site}/api/rooms/${row.room_id}`, { headers: { 'X-Discussion-Token': row.source_token || '' },
      redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (answer.ok) room_title = (await answer.json().catch(() => ({}))).room?.title || null;
  } catch {}
  return { room_title, room_url: `${row.source_site.replace(/\/+$/, '')}/?room=${encodeURIComponent(row.room_id)}` };
}

/** The link named in `body`, refused unless it belongs to the room the caller speaks for. */
function owned_link(db, ctx, link_id) {
  if (!LINK_ID.test(link_id || '')) throw order_error('invalid_request', 400, '服务编号无效');
  const row = db.prepare('SELECT * FROM order_links WHERE link_id=? AND room_id IS NOT NULL').get(link_id);
  if (!row || (ctx.room_id && row.room_id !== ctx.room_id)) throw order_error('not_found', 404, '找不到服务 {id}', { id: link_id });
  return row;
}

/** Pause, resume or revoke a link. Paused takes no new submissions, followups or continuations; revoked is for good. */
export async function link_set(home, ctx, body, action, now = Date.now()) {
  const row = with_ledger(home, db => write_transaction(db, () => {
    const link = owned_link(db, ctx, body?.link_id);
    if (link.revoked_at) {
      if (action === 'revoke') return link;
      throw order_error('link_revoked', 409, '服务已下架');
    }
    const change = { pause: ['paused_at', link.paused_at || now], resume: ['paused_at', null], revoke: ['revoked_at', now] }[action];
    db.prepare(`UPDATE order_links SET ${change[0]}=? WHERE link_id=?`).run(change[1], link.link_id);
    return db.prepare('SELECT * FROM order_links WHERE link_id=?').get(link.link_id);
  }));
  return { link: await link_view(home, row) };
}

// ---- Usage codes ----

/** A new code: 80 random bits as 16 Crockford base32 characters. */
function new_code() {
  const bytes = randomBytes(10);
  let bits = 0n;
  for (const byte of bytes) bits = (bits << 8n) | BigInt(byte);
  let text = '';
  for (let index = 0; index < 16; index += 1) text = CROCKFORD[Number(bits & 31n)] + text, bits >>= 5n;
  return text;
}

const show_code = code => code.match(/.{4}/g).join('-');

/** A code as typed: groups, case, and the letters people mistake for digits do not matter. Null when it cannot be one. */
function normal_code(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const text = value.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return text.length === 16 && [...text].every(char => CROCKFORD.includes(char)) ? text : null;
}

/** Opportunities still open on a code: credits less those charged and those under way and not yet charged. */
function code_remaining(db, code, now) {
  if (code.revoked_at || code.expires_at <= now) return 0;
  const { busy } = db.prepare(`SELECT COUNT(*) AS busy FROM orders WHERE code_id=? AND charged=0 AND state NOT IN ('succeeded','failed','declined')`).get(code.code_id);
  return Math.max(0, code.credits - code.used - busy);
}

/**
 * A code as the owner sees it; `reveal` adds the code itself, which only the owner reads (B2 §0): a host's view and codes
 * made before it was kept show the last four characters only.
 */
function code_view(db, row, now, reveal = false) {
  const state = row.revoked_at ? 'revoked' : row.expires_at <= now ? 'expired' : 'active';
  return { code_id: row.code_id, link_id: row.link_id, tail: row.code_tail, ...(reveal && row.code ? { code: show_code(row.code) } : {}),
    note: row.note, credits: row.credits, used: row.used,
    remaining: code_remaining(db, row, now), state, created_at: row.created_at, expires_at: row.expires_at,
    ...(row.revoked_at ? { revoked_at: row.revoked_at } : {}), ...(row.last_used_at ? { last_used_at: row.last_used_at } : {}) };
}

/** Make `count` codes for a link at once; the code is kept on this computer for the owner to read again, its hash checks it. */
export function key_create(home, ctx, body, now = Date.now()) {
  const count = whole(body?.count, 1, 1, CODE_BATCH_MAX), credits = whole(body?.credits, undefined, 1, CODE_CREDITS_MAX);
  const days = whole(body?.days, undefined, 1, CODE_DAYS_MAX);
  if (count === null) throw order_error('invalid_request', 400, '一次生成 1–{max} 个码', { max: CODE_BATCH_MAX });
  if (!credits) throw order_error('invalid_request', 400, '次数须为 1–{max} 的整数', { max: CODE_CREDITS_MAX });
  if (!days) throw order_error('invalid_request', 400, '有效天数须为 1–{max} 的整数', { max: CODE_DAYS_MAX });
  const note = text_field(body, 'note');
  return with_ledger(home, db => write_transaction(db, () => {
    const link = owned_link(db, ctx, body.link_id);
    if (link.revoked_at) throw order_error('link_revoked', 409, '服务已下架');
    const codes = [];
    for (let index = 0; index < count; index += 1) {
      const code = new_code(), code_id = `key_${randomBytes(8).toString('hex')}`;
      db.prepare(`INSERT INTO order_codes (code_id, link_id, code_hash, code_tail, code, note, credits, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(code_id, link.link_id, sha256(code), code.slice(-4), code, note, credits, now, now + days * DAY_MS);
      codes.push(code_view(db, db.prepare('SELECT * FROM order_codes WHERE code_id=?').get(code_id), now, true));
    }
    return { codes };
  }));
}

/** The links a listing covers: the one named, else the caller's room's, else every link (the owner's overview). */
function scoped_links(db, ctx, link_id) {
  if (link_id !== undefined && link_id !== null && link_id !== '') return [owned_link(db, ctx, link_id)];
  return ctx.room_id ? db.prepare('SELECT * FROM order_links WHERE room_id=?').all(ctx.room_id)
    : db.prepare('SELECT * FROM order_links WHERE room_id IS NOT NULL').all();
}

/** Codes, newest first, of one link or of every link the caller may see; the codes themselves only for the owner. */
export function key_list(home, ctx, body, now = Date.now()) {
  return with_ledger(home, db => {
    const ids = scoped_links(db, ctx, body?.link_id).map(link => link.link_id);
    const rows = ids.length ? db.prepare(`SELECT * FROM order_codes WHERE link_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`).all(...ids) : [];
    return { codes: rows.map(row => code_view(db, row, now, !ctx.by_host)) };
  });
}

/** Revoke a code: what is under way finishes, nothing new starts. Revoking twice is the same. */
export function key_revoke(home, ctx, body, now = Date.now()) {
  if (!CODE_ID.test(body?.code_id || '')) throw order_error('invalid_request', 400, '码编号无效');
  return with_ledger(home, db => write_transaction(db, () => {
    const row = db.prepare('SELECT * FROM order_codes WHERE code_id=?').get(body.code_id);
    if (!row) throw order_error('not_found', 404, '找不到码 {id}', { id: body.code_id });
    owned_link(db, ctx, row.link_id);
    if (!row.revoked_at) db.prepare('UPDATE order_codes SET revoked_at=? WHERE code_id=?').run(now, row.code_id);
    return { code: code_view(db, db.prepare('SELECT * FROM order_codes WHERE code_id=?').get(row.code_id), now, !ctx.by_host) };
  }));
}

// ---- Orders, as the owner sees them ----

function turns_of(db, order_id) {
  return db.prepare('SELECT * FROM order_turns WHERE order_id=? ORDER BY seq').all(order_id);
}

const parsed = text => { try { return text ? JSON.parse(text) : null; } catch { return null; } };

/**
 * An order as the owner sees it. `bare` is the host's view (B2 §0, red line 3): states and counts only, never the person's
 * text, the held result or the reasons drawn from them, nor the order room (which holds that text).
 */
function owner_order(db, row, bare = false) {
  if (bare) return { order_id: row.order_id, link_id: row.link_id, code_id: row.code_id, ...(row.parent_order_id ? { parent_order_id: row.parent_order_id } : {}),
    state: row.state, turn: row.turn_seq, charged: Boolean(row.charged), followups_left: row.followups_left,
    waiting: ['review', 'held'].includes(row.state) ? (row.state === 'review' ? 'input' : 'result') : null,
    ...(row.error_code ? { error_code: row.error_code } : {}), created_at: row.created_at, updated_at: row.updated_at,
    turns: turns_of(db, row.order_id).map(turn => ({ seq: turn.seq, state: turn.state, created_at: turn.created_at, ...(turn.finished_at ? { finished_at: turn.finished_at } : {}) })) };
  return { order_id: row.order_id, link_id: row.link_id, code_id: row.code_id, ...(row.parent_order_id ? { parent_order_id: row.parent_order_id } : {}),
    state: row.state, turn: row.turn_seq, charged: Boolean(row.charged), followups_left: row.followups_left, room_id: row.room_id || null,
    waiting: ['review', 'held'].includes(row.state) ? (row.state === 'review' ? 'input' : 'result') : null,
    ...(row.error_code ? { error_code: row.error_code } : {}), ...(row.hold_detail ? { hold: parsed(row.hold_detail) } : {}),
    ...(row.screening ? { screening: parsed(row.screening) } : {}), created_at: row.created_at, updated_at: row.updated_at,
    turns: turns_of(db, row.order_id).map(turn => ({ seq: turn.seq, state: turn.state, input: parsed(turn.input), result: parsed(turn.result),
      ...(turn.screening ? { screening: parsed(turn.screening) } : {}), created_at: turn.created_at, ...(turn.finished_at ? { finished_at: turn.finished_at } : {}) })) };
}

/** Orders, newest first, of one link or of every link the caller may see, optionally of one code. */
export function order_list(home, ctx, body) {
  return with_ledger(home, db => {
    const ids = scoped_links(db, ctx, body?.link_id).map(link => link.link_id);
    if (body?.code_id !== undefined && !CODE_ID.test(body.code_id)) throw order_error('invalid_request', 400, '码编号无效');
    const marks = ids.map(() => '?').join(',');
    const rows = !ids.length ? [] : body?.code_id
      ? db.prepare(`SELECT * FROM orders WHERE link_id IN (${marks}) AND code_id=? ORDER BY created_at DESC`).all(...ids, body.code_id)
      : db.prepare(`SELECT * FROM orders WHERE link_id IN (${marks}) ORDER BY created_at DESC`).all(...ids);
    return { orders: rows.map(row => owner_order(db, row, Boolean(ctx.by_host))) };
  });
}

function owned_order(db, ctx, order_id) {
  if (!ORDER_ID.test(order_id || '')) throw order_error('invalid_request', 400, '订单编号无效');
  const row = db.prepare('SELECT * FROM orders WHERE order_id=? AND link_id IS NOT NULL').get(order_id);
  if (!row) throw order_error('not_found', 404, '找不到订单 {id}', { id: order_id });
  owned_link(db, ctx, row.link_id);
  return row;
}

export function order_view(home, ctx, body) {
  return with_ledger(home, db => ({ order: owner_order(db, owned_order(db, ctx, body?.order_id)) }));
}

/** The owner's decision on a turn waiting for it: accept or decline an input, release or return a result. */
export function order_settle(home, ctx, body) {
  with_ledger(home, db => owned_order(db, ctx, body?.order_id));
  if (!Number.isInteger(body.turn)) throw order_error('invalid_request', 400, '须指明第几轮（turn）');
  order_decide(home, body);
  return order_view(home, ctx, body);
}

const OWNER_ONLY = ['order-view', 'order-decide'];

/** The owner's actions by name, for the web page (`/api/local/<name>`) and the CLI. */
export async function owner_action(home, command, body, ctx) {
  // Opening a link needs its room; everything else acts on the named link, code or order, within the caller's room if any.
  if (['order-link-check', 'order-link-create'].includes(command) && !ctx.room_id) throw order_error('invalid_request', 400, '须指定房间');
  // The person's text and the brakes on it stay with the owner: a host reads outside text and may be steered by it.
  if (ctx.by_host && OWNER_ONLY.includes(command))
    throw order_error('owner_only', 403, '订单原文与接、不接、放行、退回只能由房主在网页或本机终端操作');
  if (command === 'order-link-check') { const { _snapshot, _base, ...checked } = await link_check(home, ctx); return checked; }
  if (command === 'order-link-create') return link_create(home, ctx, body);
  if (command === 'order-link-list') return link_list(home, ctx);
  if (command === 'order-link-pause') return link_set(home, ctx, body, 'pause');
  if (command === 'order-link-resume') return link_set(home, ctx, body, 'resume');
  if (command === 'order-link-revoke') return link_set(home, ctx, body, 'revoke');
  if (command === 'order-key-create') return key_create(home, ctx, body);
  if (command === 'order-key-list') return key_list(home, ctx, body);
  if (command === 'order-key-revoke') return key_revoke(home, ctx, body);
  if (command === 'order-list') return order_list(home, ctx, body);
  if (command === 'order-view') return order_view(home, ctx, body);
  if (command === 'order-decide') return order_settle(home, ctx, body);
  throw order_error('invalid_request', 404, '接口不存在');
}

/** The admin panel's overview (`orders/link-list`, `orders/link-revoke`): every link, the same as `order-link-list`. */
export function link_request(home, action, body) {
  if (action === 'link-list') return link_list(home, {});
  if (action === 'link-revoke') return link_set(home, {}, body, 'revoke');
  throw order_error('invalid_request', 404, '接口不存在');
}

// ---- The person with the link and a code ----

const reply = (status, body) => ({ status, body });

// What the person sees of a turn: a few plain states, and the result once delivered.
const OUTSIDE_TURN = { received: 'received', declined: 'declined', working: 'working', held: 'checking', done: 'done', failed: 'failed' };

/** One opportunity as the person sees it: each turn's input, state and delivered result, and what it may do next. */
function outside_order(db, row, link, code_live) {
  const turns = turns_of(db, row.order_id).map(turn => {
    const state = OUTSIDE_TURN[turn.state] || 'working';
    return { seq: turn.seq, kind: turn.seq ? 'followup' : row.parent_order_id ? 'continue' : 'request', input: parsed(turn.input), state,
      ...(state === 'done' && turn.result ? { result: parsed(turn.result) } : {}), created_at: turn.created_at, ...(turn.finished_at ? { finished_at: turn.finished_at } : {}) };
  });
  const ended = !row.active && !['review', 'held'].includes(row.state);
  return { order_id: row.order_id, ...(row.parent_order_id ? { continues: row.parent_order_id } : {}), followups_left: row.followups_left ?? 0,
    can_followup: code_live && ended && Boolean(row.charged) && row.followups_left > 0 && !link.paused_at,
    can_continue: code_live && ended && Boolean(row.room_id) && !row.room_deleted && !link.paused_at, turns };
}

/** The code's state and every opportunity it opened, oldest first. */
function records(db, link, code, now) {
  const live = !code.revoked_at && code.expires_at > now;
  return { remaining: code_remaining(db, code, now), credits: code.credits, expires_at: code.expires_at, expired: code.expires_at <= now,
    orders: db.prepare('SELECT * FROM orders WHERE code_id=? ORDER BY created_at').all(code.code_id).map(row => outside_order(db, row, link, live)) };
}

/**
 * The code a request carries, checked against this link: a wrong or revoked code reads the same, and after too many of
 * them on the link further wrong ones are refused outright; a right code always passes, so nobody can lock others out.
 * An expired code still opens its records.
 */
function code_of(db, link, value, now) {
  const code = normal_code(value);
  const row = code && db.prepare('SELECT * FROM order_codes WHERE code_hash=? AND link_id=?').get(sha256(code), link.link_id);
  if (!row || row.revoked_at) {
    db.prepare('DELETE FROM order_code_misses WHERE at<?').run(now - MISS_WINDOW_MS);
    const { misses } = db.prepare('SELECT COUNT(*) AS misses FROM order_code_misses WHERE link_id=?').get(link.link_id);
    if (misses >= MISS_LIMIT) return { refusal: reply(429, { error: 'too_many_attempts' }) };
    db.prepare('INSERT INTO order_code_misses (link_id, at) VALUES (?,?)').run(link.link_id, now);
    return { refusal: reply(403, { error: 'code_invalid' }) };
  }
  if (row.expires_at <= now) return { refusal: reply(403, { error: 'code_expired', ...records(db, link, row, now) }) };
  return { code: row };
}

/** One text the person typed, as a followup or a continuation's request. */
function typed_text(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > TEXT_BYTES) return null;
  return value.trim();
}

/** A request's input against the link's field table, or null. */
function request_input(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > ORDER_BYTES) return null;
  try { return read_fields(bytes, LINK_FIELDS.input_fields, 'invalid_input'); } catch { return null; }
}

// The submission each link is screening now (B2 review F1): Jev is paid per call and a refused "busy" counts nothing, so
// one link lets one screening in at a time. The same request number waits for the same answer; another is busy.
const in_flight = new Map();

/** One request from the link's page: `info`, `redeem`, `submit`, `followup`, `continue` or `status`. */
export async function link_call(home, token, payload, { now = Date.now(), judge = order_judge } = {}) {
  if (typeof token !== 'string' || !LINK_TOKEN.test(token)) return reply(404, { error: 'link_invalid' });
  const link = with_ledger(home, db => db.prepare('SELECT * FROM order_links WHERE token=? AND room_id IS NOT NULL').get(token));
  if (!link || link.revoked_at) return reply(404, { error: 'link_invalid' });
  const action = payload?.action;
  if (action === 'info') return reply(200, { title: link.title, intro: link.intro, input_fields: LINK_FIELDS.input_fields,
    followups: link.followups, paused: Boolean(link.paused_at), online: true });
  if (!['redeem', 'submit', 'followup', 'continue', 'status'].includes(action)) return reply(400, { error: 'invalid_request' });
  const checked = with_ledger(home, db => write_transaction(db, () => code_of(db, link, payload.code, now)));
  if (checked.refusal) return checked.refusal;
  const code = checked.code;
  if (action === 'redeem') return reply(200, with_ledger(home, db => records(db, link, code, now)));
  if (action === 'status') {
    if (!ORDER_ID.test(payload.order_id || '')) return reply(400, { error: 'invalid_request' });
    return with_ledger(home, db => {
      const row = db.prepare('SELECT * FROM orders WHERE order_id=? AND code_id=?').get(payload.order_id, code.code_id);
      return row ? reply(200, { order: outside_order(db, row, link, true), remaining: code_remaining(db, code, now) }) : reply(404, { error: 'order_not_found' });
    });
  }
  const client = payload.request_id;
  if (typeof client !== 'string' || !CLIENT_REQUEST.test(client)) return reply(400, { error: 'invalid_request' });
  const sent = JSON.stringify([action, payload.order_id ?? null, payload.input ?? null, payload.text ?? null]);
  const running = in_flight.get(link.link_id);
  if (running) return running.client !== client ? reply(409, { error: 'busy' })
    : running.sent === sent ? running.answer : reply(409, { error: 'request_conflict' });
  const answer = intake(home, link, code, action, payload, `${link.link_id}.${client}`, { now, judge });
  in_flight.set(link.link_id, { client, sent, answer });
  try { return await answer; } finally { in_flight.delete(link.link_id); }
}

/** Turns of this code declined or failed since the start of today, by this computer's clock. */
function refused_today(db, code, now) {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return db.prepare(`SELECT COUNT(*) AS n FROM order_turns t JOIN orders o ON o.order_id=t.order_id
    WHERE o.code_id=? AND t.state IN ('declined','failed') AND COALESCE(t.finished_at, t.created_at)>=?`).get(code.code_id, day.getTime()).n;
}

/** What a turn's request already received under this request number, or a conflict when it carried something else. */
function seen_request(db, link, code, request_id, input_hash) {
  const turn = db.prepare('SELECT * FROM order_turns WHERE request_id=?').get(request_id);
  if (!turn) return null;
  const row = db.prepare('SELECT * FROM orders WHERE order_id=?').get(turn.order_id);
  if (turn.input_hash !== input_hash || row.code_id !== code.code_id) return { refusal: reply(409, { error: 'request_conflict' }) };
  return { answer: reply(200, { order: outside_order(db, row, link, true), remaining: code_remaining(db, code, Date.now()) }) };
}

/** Check, screen and record a submission, followup or continuation. */
async function intake(home, link, code, action, payload, request_id, { now, judge }) {
  const snapshot = JSON.parse(link.snapshot), definition = JSON.parse(link.definition);
  let input, parent = null;
  if (action === 'submit') input = request_input(payload.input);
  else {
    const text = typed_text(payload.text);
    input = text && (action === 'followup' ? { text } : { request: text });
    if (!ORDER_ID.test(payload.order_id || '')) return reply(400, { error: 'invalid_request' });
  }
  if (!input) return reply(400, { error: 'invalid_input' });
  const input_hash = sha256(canonical_json({ action, order_id: payload.order_id ?? null, input }));
  // Refuse what is already refused before the judgment is spent; the same checks run again in the write that records it.
  const guard = db => {
    const seen = seen_request(db, link, code, request_id, input_hash);
    if (seen) return seen.refusal || seen.answer;
    const fresh = db.prepare('SELECT * FROM order_links WHERE link_id=?').get(link.link_id);
    if (fresh.revoked_at) return reply(404, { error: 'link_invalid' });
    if (fresh.paused_at) return reply(409, { error: 'paused' });
    const current = db.prepare('SELECT * FROM order_codes WHERE code_id=?').get(code.code_id);
    if (current.revoked_at) return reply(403, { error: 'code_invalid' });
    if (current.expires_at <= now) return reply(403, { error: 'code_expired', ...records(db, link, current, now) });
    if (refused_today(db, current, now) >= REFUSED_DAILY_LIMIT) return reply(429, { error: 'daily_limit' });
    if (action !== 'submit') {
      parent = db.prepare('SELECT * FROM orders WHERE order_id=? AND code_id=?').get(payload.order_id, code.code_id);
      if (!parent) return reply(404, { error: 'order_not_found' });
      if (parent.active || ['review', 'held'].includes(parent.state)) return reply(409, { error: 'order_running' });
      if (action === 'followup' && !parent.charged) return reply(409, { error: 'not_delivered' });
      if (action === 'followup' && !(parent.followups_left > 0)) return reply(409, { error: 'no_followups' });
      if (action === 'continue' && (!parent.room_id || parent.room_deleted)) return reply(409, { error: 'room_gone' });
    }
    if (action !== 'followup' && code_remaining(db, current, now) <= 0) return reply(409, { error: 'no_credits' });
    if (db.prepare('SELECT order_id FROM orders WHERE active=1').get()) return reply(409, { error: 'busy' });
    return null;
  };
  const early = with_ledger(home, guard);
  if (early) return early;
  const judged = await judge.request(home, job_for(definition, action), screened_input(home, parent, action, input), { requester: `link:${link.link_id}` });
  const decision = ['accept', 'decline'].includes(judged?.action) ? judged.action : 'owner';
  const screening = JSON.stringify(Object.fromEntries(Object.entries({ ...judged, action: decision })
    .filter(([key]) => ['action', 'bypass', 'confidence', 'lean', 'error', 'prompt_version'].includes(key))));
  return with_ledger(home, db => write_transaction(db, () => {
    const refused = guard(db);
    if (refused) return refused;
    const order_id = action === 'followup' ? parent.order_id : record_order(db, link, snapshot, definition, code, parent, request_id, input, input_hash, decision, screening, now);
    if (action === 'followup') record_followup(db, parent, request_id, input, input_hash, decision, screening, now);
    else db.prepare(`INSERT INTO order_turns (turn_id, order_id, seq, request_id, input, input_hash, screening, state, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(`trn_${randomUUID().replaceAll('-', '').slice(0, 16)}`, order_id, 0, request_id, JSON.stringify(input), input_hash, screening,
        { accept: 'working', decline: 'declined', owner: 'received' }[decision], now, decision === 'decline' ? now : null);
    const row = db.prepare('SELECT * FROM orders WHERE order_id=?').get(order_id);
    return reply(200, { order: outside_order(db, row, link, true), remaining: code_remaining(db, code, now) });
  }));
}

/** A new opportunity: a submission, or a continuation in the room of the order it continues. */
function record_order(db, link, snapshot, definition, code, parent, request_id, input, input_hash, decision, screening, now) {
  const order_id = `ord_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const state = { accept: 'starting', decline: 'declined', owner: 'review' }[decision];
  const room = parent ? { room_id: parent.room_id, owner_token: parent.owner_token, site: parent.site, snapshot: parent.snapshot }
    : { room_id: null, owner_token: `${randomUUID()}${randomUUID()}`, site: link.source_site, snapshot: link.snapshot };
  db.prepare(`INSERT INTO orders (order_id, request_id, definition_hash, input_hash, definition, input, revision, snapshot, site, owner_token, state, outcome,
    active, room_id, requester, screening, created_at, updated_at, finished_at, link_id, code_id, parent_order_id, followups_left, charged, turn_seq, started_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(order_id, request_id, sha256(canonical_json(definition)), input_hash,
    canonical_json(definition), canonical_json(input), snapshot.workflow.revision, room.snapshot, room.site, room.owner_token, state,
    decision === 'decline' ? 'declined' : null, decision === 'accept' ? 1 : null, room.room_id, `link:${link.link_id}`, screening, now, now,
    decision === 'decline' ? now : null, link.link_id, code.code_id, parent?.order_id ?? null, link.followups, 0, 0, decision === 'accept' ? now : null);
  return order_id;
}

/** A followup on a delivered order: the next turn, with one followup spent unless it is turned away. */
function record_followup(db, parent, request_id, input, input_hash, decision, screening, now) {
  const seq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM order_turns WHERE order_id=?').get(parent.order_id).seq;
  db.prepare(`INSERT INTO order_turns (turn_id, order_id, seq, request_id, input, input_hash, screening, state, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(`trn_${randomUUID().replaceAll('-', '').slice(0, 16)}`, parent.order_id, seq, request_id, JSON.stringify(input), input_hash, screening,
      { accept: 'working', decline: 'declined', owner: 'received' }[decision], now, decision === 'decline' ? now : null);
  // Turned away as another job: the followup is not spent and the order stays as it was.
  if (decision === 'decline') return;
  db.prepare(`UPDATE orders SET turn_seq=?, followups_left=followups_left-1, state=?, active=?, started_at=?, outcome=NULL, error_code=NULL, error_detail=NULL,
    first_message_id=NULL, review_message_id=NULL, confirm_code=NULL, idle_since=NULL, hold_detail=NULL, output_check=NULL, result_message_id=NULL,
    finished_at=NULL, updated_at=? WHERE order_id=?`).run(seq, decision === 'accept' ? 'starting' : 'review', decision === 'accept' ? 1 : null,
    decision === 'accept' ? now : null, now, parent.order_id);
}

/** What the judgment knows of a link's job: its name and fields, and whether this is a followup on an order. */
function job_for(definition, action) {
  return { id: definition.id, workflow: { id: definition.workflow.id, label: definition.workflow.label, description: definition.workflow.description },
    input_fields: action === 'followup' ? { followup: 'string', original_request: 'string', previous_result: 'string' } : definition.input_fields,
    result_fields: definition.result_fields, ...(action === 'followup' ? { followup: true } : {}) };
}

/**
 * The input as screened: a followup goes with the order's first request and a part of its last delivered result, so
 * the judgment can tell a change to this result from another job.
 */
function screened_input(home, parent, action, input) {
  if (action !== 'followup') return input;
  return with_ledger(home, db => {
    const turns = turns_of(db, parent.order_id);
    const first = parsed(turns.find(turn => turn.seq === 0)?.input) || {};
    const last = [...turns].reverse().find(turn => turn.state === 'done');
    return { followup: input.text, original_request: String(first.request || ''), previous_result: String(last?.result || '').slice(0, PREVIOUS_RESULT_CHARS) };
  });
}

/** Answer one relayed `order_link` frame; anything unexpected is a plain 500 without its message. */
export async function answer_order_link(home, frame, options = {}) {
  const answer = (status, body) => ({ type: 'order_link_result', id: frame.id, envelope: { status, body: JSON.stringify(body) } });
  try {
    const { status, body } = await link_call(home, frame.token, frame.payload, options);
    return answer(status, body);
  } catch {
    return answer(500, { error: 'server_error' });
  }
}

// ---- Command line: codiscuss order-link | order-key | order ----

const CLI_USAGE = {
  'order-link': 'codiscuss order-link check|create|list|pause|resume|revoke [--room ROOM] [--revision R] [--title T] [--intro T] [--followups N] [--link LINK]',
  'order-key': 'codiscuss order-key create|list|revoke [CODE_ID] [--link LINK] [--count K] [--credits N] [--days D] [--note TEXT]',
  order: 'codiscuss order list|view|decide [ORDER_ID] [--link LINK] [--code CODE_ID] [--turn N] [accept|decline|release|return]',
};

/** The command and body one CLI line asks for, or null when it does not fit the usage. */
function cli_request(group, [step, ...rest], values) {
  const pick = names => Object.fromEntries(names.filter(([, flag]) => values[flag] !== undefined).map(([key, flag]) => [key, values[flag]]));
  if (group === 'order-link' && ['check', 'create', 'list', 'pause', 'resume', 'revoke'].includes(step) && !rest.length)
    return { command: `order-link-${step}`, body: { ...pick([['revision', 'revision'], ['title', 'title'], ['intro', 'intro'], ['followups', 'followups'], ['link_id', 'link']]) } };
  if (group === 'order-key' && ['create', 'list'].includes(step) && !rest.length)
    return { command: `order-key-${step}`, body: pick([['link_id', 'link'], ['count', 'count'], ['credits', 'credits'], ['days', 'days'], ['note', 'note']]) };
  if (group === 'order-key' && step === 'revoke' && rest.length === 1) return { command: 'order-key-revoke', body: { code_id: rest[0] } };
  if (group === 'order' && step === 'list' && !rest.length) return { command: 'order-list', body: pick([['link_id', 'link'], ['code_id', 'code']]) };
  if (group === 'order' && step === 'view' && rest.length === 1) return { command: 'order-view', body: { order_id: rest[0] } };
  if (group === 'order' && step === 'decide' && rest.length === 2 && values.turn !== undefined)
    return { command: 'order-decide', body: { order_id: rest[0], decision: rest[1], turn: Number(values.turn) } };
  return null;
}

/**
 * `codiscuss order-link|order-key|order`: the room's host (with the task's access file) or the owner on this computer
 * (`--room`) runs the same actions as the web page. A host opens links and hands out codes only when the owner said so.
 */
export async function order_cli(group, args) {
  const { parseArgs } = await import('node:util');
  const { t } = await import('./i18n.mjs');
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: Object.fromEntries(
    ['room', 'revision', 'title', 'intro', 'followups', 'link', 'count', 'credits', 'days', 'note', 'code', 'turn', 'access-file']
      .map(name => [name, { type: 'string' }]).concat([['help', { type: 'boolean', short: 'h' }]])) });
  const usage = `${t('用法：{usage}', { usage: CLI_USAGE[group] })}\n${t('主持人只在房主明确要求时上架服务或发使用码；房间和身份由任务凭据补齐。')}\n`;
  if (values.help || !positionals.length) return process.stdout.write(usage);
  const request = cli_request(group, positionals, values);
  if (!request) throw new Error(usage.trim());
  const { order_command } = await import('./discussion_launch.mjs');
  const { service_home } = await import('./discussion_service.mjs');
  const home = service_home(), access_file = values['access-file'] || process.env.DISCUSS_ACCESS_FILE || '';
  const body = { ...request.body, ...(values.room ? { room_id: values.room } : {}) };
  // pause, resume and revoke name the room's one link when no --link is given.
  if (['order-link-pause', 'order-link-resume', 'order-link-revoke'].includes(request.command) && !body.link_id) {
    const { links } = await order_command(home, 'order-link-list', body, { access_file, terminal: true });
    body.link_id = links.find(item => item.state !== 'revoked')?.link_id;
    if (!body.link_id) throw new Error(t('这个房间没有上架服务'));
  }
  const result = await order_command(home, request.command, body, { access_file, terminal: true });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
