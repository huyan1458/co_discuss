/**
 * Private order links (B2, `.dev/plans/竞品对照后的方向调整/B2_网站入口方案.md`): the owner hands one person a link to one
 * job; that person opens it on the entry Worker's own address, fills in the job's input and gets the result there.
 *
 * The owner makes, lists and revokes links through the panel (`codiscuss admin orders link ...`). Only the token's hash
 * is kept, beside the orders in the private ledger, with the definition pinned when the link was made. A link's orders
 * are ordinary orders (`runner/orders.mjs`) for the requester `link:<link id>`, checked as link orders: metered API
 * members only, the link's daily number and the day's total over every link, the screening and the conservative room.
 *
 * Requests reach this computer over the relay as an isolated `order_link` frame (backend/updates.mjs); the answer is
 * a status and a JSON body, never the room, its members or the owner's evidence.
 */
import { randomBytes } from 'node:crypto';

import { canonical_json, ORDER_BYTES } from './order_fields.mjs';
import { checked_definition, day_start, order_check, order_error, order_link_ready, order_submit, sha256, with_ledger, write_transaction } from './orders.mjs';

export const LINK_DAILY_DEFAULT = 3;
export const LINK_DAILY_MAX = 20;
// Orders every link together may bring in one local calendar day (B2 §4).
export const LINKS_DAILY_TOTAL = 20;
export const LINK_DAYS_DEFAULT = 30;
const LINK_DAYS_MAX = 365;
const DAY_MS = 86_400_000;
const LINK_ID = /^lnk_[a-f0-9]{16}$/;
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
// The request number the page makes for one submission; stored behind the link's own ID so it never meets another's.
const CLIENT_REQUEST = /^[A-Za-z0-9_-]{8,40}$/;
const TEXT_LIMITS = { title: 80, intro: 1000, note: 80 };

const whole = (value, fallback, low, high) => {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < low || number > high) return null;
  return number;
};

function text_field(body, name, fallback = '') {
  const value = body?.[name] === undefined ? fallback : body[name];
  if (typeof value !== 'string' || value.length > TEXT_LIMITS[name] || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))
    throw order_error('invalid_request', 400, '{name} 须为不超过 {limit} 个字符的文本', { name, limit: TEXT_LIMITS[name] });
  return value.trim();
}

/** What the owner sees of one link: never its token, which exists only in the address handed out. */
function link_view(row, db, now) {
  const { used } = db.prepare('SELECT COUNT(*) AS used FROM orders WHERE requester=? AND created_at>=?').get(`link:${row.link_id}`, day_start(now));
  const state = row.revoked_at ? 'revoked' : row.expires_at <= now ? 'expired' : 'active';
  return { link_id: row.link_id, job: JSON.parse(row.definition).id, title: row.title, intro: row.intro, note: row.note, daily_limit: row.daily_limit,
    used_today: used, created_at: row.created_at, expires_at: row.expires_at, ...(row.revoked_at ? { revoked_at: row.revoked_at } : {}), state };
}

/**
 * Make a link for one definition: refused unless every member is a metered API member (`order_link_ready`). Returns the
 * token once; only its hash is kept.
 */
export function create_link(home, body, now = Date.now()) {
  const definition = checked_definition(body?.definition);
  order_link_ready(home, definition);
  const daily_limit = whole(body.daily_limit, LINK_DAILY_DEFAULT, 1, LINK_DAILY_MAX);
  if (daily_limit === null) throw order_error('invalid_request', 400, '每天单数须为 1–{max} 的整数', { max: LINK_DAILY_MAX });
  const days = whole(body.days, LINK_DAYS_DEFAULT, 1, LINK_DAYS_MAX);
  if (days === null) throw order_error('invalid_request', 400, '有效天数须为 1–{max} 的整数', { max: LINK_DAYS_MAX });
  const title = text_field(body, 'title', definition.id) || definition.id;
  const intro = text_field(body, 'intro'), note = text_field(body, 'note');
  const token = randomBytes(32).toString('base64url'), link_id = `lnk_${randomBytes(8).toString('hex')}`;
  return with_ledger(home, db => write_transaction(db, () => {
    db.prepare(`INSERT INTO order_links (link_id, token_hash, definition, title, intro, note, daily_limit, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(link_id, sha256(token), canonical_json(definition), title, intro, note, daily_limit, now, now + days * DAY_MS);
    return { link: link_view(db.prepare('SELECT * FROM order_links WHERE link_id=?').get(link_id), db, now), token };
  }));
}

/** Every link, newest first, with today's count and whether it still works. */
export function list_links(home, now = Date.now()) {
  return with_ledger(home, db => ({ links: db.prepare('SELECT * FROM order_links ORDER BY created_at DESC').all().map(row => link_view(row, db, now)),
    links_daily_total: LINKS_DAILY_TOTAL }));
}

/** Stop a link at once; its orders already accepted go on. Revoking twice is the same. */
export function revoke_link(home, body, now = Date.now()) {
  if (!LINK_ID.test(body?.link_id || '')) throw order_error('invalid_request', 400, '链接编号无效');
  return with_ledger(home, db => write_transaction(db, () => {
    const row = db.prepare('SELECT * FROM order_links WHERE link_id=?').get(body.link_id);
    if (!row) throw order_error('not_found', 404, '找不到链接 {id}', { id: body.link_id });
    if (!row.revoked_at) db.prepare('UPDATE order_links SET revoked_at=? WHERE link_id=?').run(now, row.link_id);
    return { link: link_view(db.prepare('SELECT * FROM order_links WHERE link_id=?').get(row.link_id), db, now) };
  }));
}

/** The panel's entry for links: `link-create`, `link-list` and `link-revoke`. */
export function link_request(home, action, body) {
  if (action === 'link-create') return create_link(home, body);
  if (action === 'link-list') return list_links(home);
  if (action === 'link-revoke') return revoke_link(home, body);
  throw order_error('invalid_request', 404, '接口不存在');
}

// ---- The person with the link ----

/** How many more orders the link takes today: its own number, and what is left of the day's total over all links. */
function remaining(db, row, now) {
  const since = day_start(now);
  const { used } = db.prepare('SELECT COUNT(*) AS used FROM orders WHERE requester=? AND created_at>=?').get(`link:${row.link_id}`, since);
  const { total } = db.prepare("SELECT COUNT(*) AS total FROM orders WHERE requester LIKE 'link:%' AND created_at>=?").get(since);
  return Math.max(0, Math.min(row.daily_limit - used, LINKS_DAILY_TOTAL - total));
}

// What the person sees of an order: a few plain states, and the result once delivered.
const OUTSIDE_STATE = { review: 'received', starting: 'working', running: 'working', archiving: 'working', held: 'checking',
  succeeded: 'done', declined: 'declined', failed: 'failed' };

function outside_view(row) {
  const state = OUTSIDE_STATE[row.state] || 'working';
  return { state, ...(state === 'done' && row.result ? { result: JSON.parse(row.result) } : {}) };
}

const reply = (status, body) => ({ status, body });

// The submission each link is screening now (B2 review F1): Jev is paid per call and a refused "busy" counts nothing,
// so one link lets one submission in at a time. The same request number waits for the same answer; another is busy.
const in_flight = new Map();

/** One request from the link's page: `info`, `submit` or `status`. Errors carry a stable code and no details. */
export async function link_call(home, token, payload, { now = Date.now(), submit = order_submit, judge } = {}) {
  if (typeof token !== 'string' || !LINK_TOKEN.test(token)) return reply(404, { error: 'link_invalid' });
  const row = with_ledger(home, db => db.prepare('SELECT * FROM order_links WHERE token_hash=?').get(sha256(token)));
  // A wrong, revoked or expired token all read the same.
  if (!row || row.revoked_at || row.expires_at <= now) return reply(404, { error: 'link_invalid' });
  const definition = JSON.parse(row.definition), requester = `link:${row.link_id}`;
  const action = payload?.action;
  if (action === 'info') return reply(200, { title: row.title, intro: row.intro, input_fields: definition.input_fields,
    remaining: with_ledger(home, db => remaining(db, row, now)), daily_limit: row.daily_limit });
  const client = payload?.request_id;
  if (!['submit', 'status'].includes(action) || typeof client !== 'string' || !CLIENT_REQUEST.test(client)) return reply(400, { error: 'invalid_request' });
  const request_id = `${row.link_id}.${client}`;
  if (action === 'status') {
    const order = with_ledger(home, db => db.prepare('SELECT * FROM orders WHERE request_id=? AND requester=?').get(request_id, requester));
    if (!order) return reply(404, { error: 'order_not_found' });
    return reply(200, { ...outside_view(order), remaining: with_ledger(home, db => remaining(db, row, now)) });
  }
  const running = in_flight.get(row.link_id), sent = JSON.stringify(payload.input ?? null);
  if (running) return running.client !== client ? reply(409, { error: 'busy' })
    : running.sent === sent ? running.answer : reply(409, { error: 'request_conflict' });
  const answer = submit_link(home, row, client, payload.input, { now, submit, judge });
  in_flight.set(row.link_id, { client, sent, answer });
  try { return await answer; } finally { in_flight.delete(row.link_id); }
}

/** Screen and record one submission through a link; `link_call` lets one at a time per link reach it. */
async function submit_link(home, row, client, input, { now, submit, judge }) {
  const definition = JSON.parse(row.definition), requester = `link:${row.link_id}`, request_id = `${row.link_id}.${client}`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return reply(400, { error: 'invalid_input' });
  const bytes = Buffer.from(JSON.stringify(input), 'utf8');
  if (bytes.length > ORDER_BYTES) return reply(400, { error: 'invalid_input' });
  const body = { definition, input_base64: bytes.toString('base64'), request_id, requester };
  const limits = { requester: row.daily_limit, links_total: LINKS_DAILY_TOTAL };
  const attempt = async () => {
    const checked = order_check(home, body, { link: true });
    if (checked.order) return checked.order;
    return (await submit(home, { ...body, revision: checked.revision }, { link: true, limits, ...(judge ? { judge } : {}) })).order;
  };
  try {
    let order;
    // The revision only covers the moment between the two calls; a change in that moment is read again once.
    try { order = await attempt(); } catch (error) { if (error.order_code !== 'definition_changed') throw error; order = await attempt(); }
    const stored = with_ledger(home, db => db.prepare('SELECT * FROM orders WHERE order_id=?').get(order.order_id));
    return reply(200, { ...outside_view(stored), remaining: with_ledger(home, db => remaining(db, row, now)) });
  } catch (error) {
    const code = error.order_code;
    if (code === 'order_limit' || code === 'links_limit') return reply(429, { error: 'limit' });
    if (code === 'order_busy') return reply(409, { error: 'busy' });
    if (code === 'invalid_input') return reply(400, { error: 'invalid_input' });
    if (code === 'request_conflict') return reply(409, { error: 'request_conflict' });
    // The owner's setup no longer takes link orders (a subscription member, a missing template or workflow).
    if (['subscription_member', 'missing_configuration', 'definition_changed', 'invalid_definition'].includes(code)) return reply(503, { error: 'unavailable' });
    throw error;
  }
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
