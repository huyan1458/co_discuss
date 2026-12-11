import { valid_timezone, effective_timezone, zoned_fields } from './schedule_timezone.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { route_scheduled_report, scheduled_report_channel } from './channels.mjs';
import { api } from './discussion_runner.mjs';
import { site_fetch } from './entry_client.mjs';
import { atomic_json } from './files.mjs';
import { launch_settings } from './launch_settings.mjs';
import { t } from './i18n.mjs';

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const POLL_MS = 5_000;
const MAX_BATCH = 100;
const SCHEDULE_GRACE_MS = 30 * 60_000;
// A review MOSS failed to finish (e.g. its software ran out of quota, 12-09) is sent again once MOSS can run.
const REVIEW_RETRY_GAP_MS = 30 * 60_000;
const MAX_REVIEW_RETRIES = 3;
const MAX_MUTES = 50;
const MUTE_TEXT_LENGTH = 200;

export const EXPERIENCE_REVIEW_DUTY = "host-experience-review";

export function proactive_settings(saved = {}) {
  return { enabled: false, active_hours: { start: '09:00', end: '22:00' }, digest_at: '21:00', duties: [], mutes: [], ...saved };
}

/** General settings cannot create or overwrite duties and mutes. */
export function proactive_patch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['enabled', 'active_hours', 'digest_at'].includes(key)) ||
    (Object.hasOwn(value, 'enabled') && typeof value.enabled !== 'boolean') ||
    (Object.hasOwn(value, 'digest_at') && (typeof value.digest_at !== 'string' || !TIME.test(value.digest_at))) ||
    (Object.hasOwn(value, 'active_hours') && !valid_hours(value.active_hours))) throw new Error(t('MOSS 主动汇报设置无效，时间须为 HH:MM'));
  return value;
}

/** Change a single entry while the caller holds the local MOSS settings lock. */
export function revise_proactive_list(settings, field, action, input) {
  if (action === 'remove' && typeof input.id === 'string' && input.id) return settings[field].filter(item => item.id !== input.id);
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (action !== 'add' || !text || (field === 'mutes' && !reason)) throw new Error(t('MOSS 职责或屏蔽记录参数无效'));
  const entry = { id: randomUUID(), text, created_at: new Date().toISOString() };
  if (field === 'duties' && (input.schedule !== undefined || input.deliver !== undefined)) {
    const schedule = input.schedule;
    const days = schedule?.weekdays;
    if (!schedule || typeof schedule.at !== 'string' || !TIME.test(schedule.at) || (days !== undefined && (!Array.isArray(days) || !days.length ||
        days.some(day => !Number.isInteger(day) || day < 0 || day > 6))) ||
        !['window', 'channel'].includes(input.deliver ?? 'window')) throw new Error(t('MOSS 职责或屏蔽记录参数无效'));
    if (schedule.timezone !== undefined && !valid_timezone(schedule.timezone)) throw new Error(t('MOSS 职责或屏蔽记录参数无效'));
    entry.schedule = { at: schedule.at, ...(days ? { weekdays: [...new Set(days)].sort() } : {}), ...(schedule.timezone ? { timezone: schedule.timezone } : {}) };
    entry.deliver = input.deliver ?? 'window';
  }
  return field === 'mutes' ? [...settings[field], { ...entry, text: [...text].slice(0, MUTE_TEXT_LENGTH).join(''), reason }].slice(-MAX_MUTES)
    : [...settings[field], entry];
}

function valid_hours(hours) {
  return hours && Object.keys(hours).length === 2 && [hours.start, hours.end].every(time => typeof time === 'string' && TIME.test(time));
}

function time_of(date, zone) {
  const { hour, minute } = zoned_fields(date, zone);
  return [hour, minute].map(value => String(value).padStart(2, '0')).join(':');
}

export function within_active_hours(hours, date, zone) {
  const time = time_of(date, zone);
  const { start, end } = hours;
  return start === end || (start < end ? start <= time && time < end : time >= start || time < end);
}

/** Find the next eligible digest time, including yesterday's digest if it was delayed overnight. */
function digest_time(settings, now, zone) {
  const clock = (time, days = 0) => {
    const [hour, minute] = time.split(':').map(Number);
    const today = zoned_fields(now, zone);
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + days));
    return zoned_instant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, zone);
  };
  const eligible = offset => {
    const digest = clock(settings.digest_at, offset);
    if (within_active_hours(settings.active_hours, digest, zone)) return digest;
    const start = clock(settings.active_hours.start, offset);
    return start > digest ? start : clock(settings.active_hours.start, offset + 1);
  };
  const minute = Math.floor(+now / 60_000) * 60_000;
  const previous = eligible(-1);
  if (previous >= minute) return +previous;
  const today = eligible(0);
  return +(today >= minute ? today : eligible(1));
}

/** Establish a baseline for newly seen rooms, then keep only changes to relevant states. */
export function observe_attention(state, rooms, due) {
  const attention = {};
  for (const room of rooms) {
    if (room.system_kind || room.archived || !/^[A-Za-z0-9_-]+$/.test(room.id)) continue;
    const current = room.attention || '', previous = state.attention?.[room.id];
    attention[room.id] = current;
    if (previous === undefined || previous === current) continue;
    const type = ['waiting_user', 'failed'].includes(current) ? current : previous === 'running' && !current ? 'completed' : null;
    if (!type) continue;
    const key = `${room.id}:${type}`;
    state.events[key] = { id: randomUUID(), room: room.id, type, message: Number.isInteger(room.latest_id) ? room.latest_id : 0,
      ...(type !== 'waiting_user' ? { due: state.events[key]?.due ?? due } : {}) };
  }
  state.attention = attention;
  for (const [key, event] of Object.entries(state.events)) {
    if (event.type === 'waiting_user' && attention[event.room] !== 'waiting_user') delete state.events[key];
  }
}

function next_trigger(state, now) {
  const events = Object.values(state.events);
  const urgent = events.find(event => event.type === 'waiting_user');
  if (urgent) return { id: randomUUID(), events: [urgent] };
  const due = events.filter(event => (event.due ?? 0) <= +now);
  return due.length ? { id: randomUUID(), events: due.slice(0, MAX_BATCH) } : null;
}

async function read_rooms(site) {
  const response = await site_fetch(`${site}/api/rooms`, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()).rooms;
}

const DAY_MS = 24 * 60 * 60_000;
const REVIEW_LOOKBACK_MS = 7 * DAY_MS;
const REVIEW_KINDS = ['rule', 'workflow'];
const DEFAULT_REVIEW_LENSES = ['friction', 'smooth'];
const REVIEW_LENSES = [...DEFAULT_REVIEW_LENSES, 'costly', 'used_rules'];
const REVIEW_ROOM_LIMIT = 6;
const REVIEW_MIN_NEW_CHAINS = 3;
// `correction`: the owner's short reply to the host that says it went wrong (`review_text_corrections` on the site).
const REVIEW_ACTIVITY_TYPES = ['stop', 'retract', 'rewind', 'redirect', 'good', 'bad', 'correction'];
const ROOM_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const REVIEW_CONTEXT_MARKER = '\n\nreview_context: ';

/** Merge a partial owner patch without weakening either required selection. */
export function review_preferences(saved = {}, input = {}) {
  const fail = () => { throw new Error(t('复盘至少选择一种建议类型和一种查看角度，排除项须为房间编号。')); };
  if (Object.hasOwn(input, 'kinds') && (!input.kinds || Array.isArray(input.kinds) || typeof input.kinds !== 'object' ||
      Object.entries(input.kinds).some(([key, val]) => !REVIEW_KINDS.includes(key) || typeof val !== 'boolean'))) fail();
  const kinds = { rule: true, workflow: true, ...saved.kinds, ...input.kinds };
  const lenses = Object.hasOwn(input, 'lenses') ? input.lenses : saved.lenses ?? DEFAULT_REVIEW_LENSES;
  const excluded = Object.hasOwn(input, 'exclude_rooms') ? input.exclude_rooms : saved.exclude_rooms ?? [];
  const pinned = Object.hasOwn(input, 'pinned_rooms') ? input.pinned_rooms : saved.pinned_rooms ?? [];
  if (!REVIEW_KINDS.some(key => kinds[key]) || !Array.isArray(lenses) || !lenses.length ||
      lenses.some(key => !REVIEW_LENSES.includes(key)) || !Array.isArray(excluded) ||
      excluded.some(id => typeof id !== 'string' || !ROOM_ID.test(id)) || !Array.isArray(pinned) ||
      pinned.some(id => typeof id !== 'string' || !ROOM_ID.test(id))) fail();
  if (pinned.some(id => excluded.includes(id))) throw new Error(t('同一个房间不能同时排除和指定复盘。'));
  return { kinds, lenses: [...new Set(lenses)], exclude_rooms: [...new Set(excluded)], pinned_rooms: [...new Set(pinned)] };
}

/** Render the same evidence window as local wall-clock text for MOSS to quote. */
function review_display_times(from, to, timezone) {
  const display_timezone = timezone || new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const pad = number => String(number).padStart(2, '0');
  const format = instant => {
    const { year, month, day, hour, minute } = zoned_fields(new Date(instant), display_timezone);
    return [String(year).padStart(4, '0'), pad(month), pad(day)].join('-') + ' ' + pad(hour) + ':' + pad(minute);
  };
  return { display_timezone, display_from: format(from), display_to: format(to) };
}

/** Freeze the evidence window when the trigger is created, using only records from successful reviews. */
export function review_context(duty, reviews, now = new Date(), manual = false) {
  const end = +now;
  const recorded = reviews.filter(row => row.source?.kind === 'moss' && row.source?.cited === 'scheduled')
    .map(row => Date.parse(row.created_at)).filter(date => date <= end);
  const baseline = Date.parse(!manual ? duty?.activity_from : '');
  const start = Math.max(end - REVIEW_LOOKBACK_MS,
    recorded.length ? Math.max(...recorded) : Number.isFinite(baseline) && baseline <= end ? baseline : end - DAY_MS);
  const room_summaries = {};
  if (!manual) for (const row of reviews) {
    const at = Date.parse(row.created_at);
    const room_id = row.source?.room_id;
    if (row.source?.summary_message_id && room_id && at >= end - REVIEW_LOOKBACK_MS && at <= end &&
        at > (room_summaries[room_id] ?? 0)) room_summaries[room_id] = at;
  }
  const from = new Date(start).toISOString(), to = now.toISOString();
  return { ...review_preferences(duty), from, to, manual, ...review_display_times(from, to, duty?.schedule?.timezone),
    ...(Object.keys(room_summaries).length ? { room_summaries } : {}) };
}

export function review_records(records, context) {
  const after = Date.parse(context.from), through = Date.parse(context.to), excluded = new Set(context.exclude_rooms);
  const selected = context.rooms ? new Set(context.rooms.map(row => row.room_id)) : null;
  return records.filter(row => {
    const at = Date.parse(row.created_at || row.started_at);
    return !excluded.has(row.room_id) && (!selected || selected.has(row.room_id)) && at >= after && at <= through;
  });
}

const metric_order = (...keys) => (a, b) => keys.reduce((order, key) =>
  order || (b[key] ?? -1) - (a[key] ?? -1), 0) || (a.room_id < b.room_id ? -1 : a.room_id > b.room_id ? 1 : 0);

const empty_review_metrics = room_id => ({ room_id, interventions: 0, downvotes: 0, upvotes: 0, clean_chains: 0,
  max_tokens: null, max_elapsed_seconds: null, rule_dispatches: 0, rule_ids: [] });

function review_metrics(chains, dispatches, corrections = []) {
  const rooms = new Map(), by_chain = new Map();
  const room = id => {
    if (!rooms.has(id)) rooms.set(id, empty_review_metrics(id));
    return rooms.get(id);
  };
  for (const { room_id, count, message_ids } of corrections) {
    const row = room(room_id);
    row.interventions += count;
    row.text_corrections = message_ids;
  }
  for (const record of dispatches) {
    const row = room(record.room_id);
    if (record.feedback?.rating === 'bad') row.downvotes++;
    if (record.feedback?.rating === 'good') row.upvotes++;
    if (record.invalidation_reasons?.includes('host_withdraw') && !record.redirect_message_id) row.interventions++;
    if (record.experience_id) {
      row.rule_dispatches++;
      if (!row.rule_ids.includes(record.experience_id)) row.rule_ids.push(record.experience_id);
    }
    const key = record.room_id + ':' + record.chain_id;
    if (!by_chain.has(key)) by_chain.set(key, []);
    by_chain.get(key).push(...(record.members || []));
  }
  for (const chain of chains) {
    const row = room(chain.room_id), events = chain.user_interventions || {};
    const interventions = ['stop', 'retract', 'rewind', 'redirect'].reduce((sum, key) => sum + (events[key] || 0), 0);
    row.interventions += interventions;
    const members = by_chain.get(chain.room_id + ':' + chain.chain_id) || [];
    if (chain.ended && !chain.unhandled_failure && !chain.retried && chain.dispatch_messages === 1 && !interventions && members.length &&
        members.every(member => member.request_status === 'completed' && !member.retried && !member.invalidation_reasons?.length))
      row.clean_chains++;
    const attempts = new Map(members.flatMap(member => member.attempts || []).map(attempt => [attempt.execution_id, attempt]));
    const elapsed = [...attempts.values()].map(attempt => attempt.elapsed_seconds).filter(Number.isFinite);
    if (elapsed.length) row.max_elapsed_seconds = Math.max(row.max_elapsed_seconds ?? 0, elapsed.reduce((sum, seconds) => sum + seconds, 0));
    if (chain.tokens?.with_usage) {
      const tokens = Object.values(chain.tokens).filter(value => value && typeof value === 'object')
        .reduce((sum, usage) => sum + (usage.input || 0) + (usage.output || 0), 0);
      row.max_tokens = Math.max(row.max_tokens ?? 0, tokens);
    }
  }
  return rooms;
}

function review_rankings(rows) {
  const tokens = rows.filter(row => row.max_tokens !== null).sort(metric_order('max_tokens', 'max_elapsed_seconds'));
  const time = rows.filter(row => row.max_elapsed_seconds !== null).sort(metric_order('max_elapsed_seconds', 'max_tokens'));
  return {
    friction: rows.filter(row => row.interventions || row.downvotes).sort((a, b) =>
      b.interventions + b.downvotes - a.interventions - a.downvotes || metric_order('interventions')(a, b)),
    smooth: rows.filter(row => row.upvotes || row.clean_chains).sort(metric_order('upvotes', 'clean_chains')),
    costly: [...new Set(Array.from({ length: Math.max(tokens.length, time.length) }, (_, index) => [tokens[index], time[index]])
      .flat().filter(Boolean))],
    used_rules: rows.filter(row => row.rule_dispatches).sort(metric_order('rule_dispatches')),
  };
}

/** Deterministic, round-robin selection, with pinned rooms outside the ordinary limit. */
export function select_review_rooms(context, chains, dispatches, activity = []) {
  const messages = review_records(dispatches, context);
  const corrections = activity.filter(row => row.operation === 'correction' && !context.exclude_rooms?.includes(row.room_id));
  const rooms = review_metrics(review_records(chains, context), messages, corrections);
  const pinned = new Set(context.pinned_rooms || []);
  const with_new_dispatch = new Set(messages.filter(row =>
    Date.parse(row.created_at) > (context.room_summaries?.[row.room_id] ?? 0)).map(row => row.room_id));
  for (const id of Object.keys(context.room_summaries || {})) {
    if (!pinned.has(id) && !with_new_dispatch.has(id) && !corrections.some(row => row.room_id === id)) rooms.delete(id);
  }
  const ranks = review_rankings([...rooms.values()]);
  const enabled = REVIEW_LENSES.filter(lens => context.lenses.includes(lens));
  const pins = context.pinned_rooms || [];
  const queues = enabled.map(lens => ({ lens, rows: ranks[lens].filter(row => !pins.includes(row.room_id)) }));
  const picked = new Map(pins.map(id => [id, new Set()]));
  while (picked.size < REVIEW_ROOM_LIMIT + pins.length && queues.some(queue => queue.rows.length)) {
    for (const { lens, rows } of queues) {
      while (rows.length && picked.has(rows[0].room_id)) picked.get(rows.shift().room_id).add(lens);
      if (rows.length && picked.size < REVIEW_ROOM_LIMIT + pins.length) picked.set(rows.shift().room_id, new Set([lens]));
    }
  }
  return [...picked].map(([room_id, reasons]) => {
    const row = rooms.get(room_id) || empty_review_metrics(room_id);
    return { ...row, rule_ids: (row.rule_ids || []).slice().sort(), pinned: pins.includes(room_id),
      lenses: enabled.filter(lens => reasons.has(lens)) };
  });
}

async function review_dispatch_page(config, context, view, after = 0) {
  const token = config.members?.[config.host]?.token || Object.values(config.members || {})[0]?.token;
  const params = new URLSearchParams({ view, after: String(after), from: context.from, to: context.to });
  const response = await site_fetch(`${config.site}/api/dispatches?${params}`, {
    headers: { 'X-Discussion-Token': token }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  return response.json();
}

async function dispatch_pages(config, context, view) {
  const records = [];
  let after = 0;
  do {
    const page = await review_dispatch_page(config, context, view, after);
    records.push(...review_records(page.records, context));
    after = page.next_after;
  } while (after != null);
  return records;
}

function review_activity(context, chains, rows) {
  const operations = Object.fromEntries(REVIEW_ACTIVITY_TYPES.map(key => [key, 0]));
  for (const { room_id, operation, count } of rows) {
    if (Object.hasOwn(operations, operation) && !context.exclude_rooms.includes(room_id)) operations[operation] += count;
  }
  return { new_chains: chains.filter(row => row.dispatch_messages > 0 && Date.parse(row.started_at) > Date.parse(context.from)).length,
    interventions: Object.values(operations).reduce((sum, count) => sum + count, 0),
    pinned_rooms: context.pinned_rooms.length, operations, min_new_chains: REVIEW_MIN_NEW_CHAINS };
}

/** Prepare the original evidence snapshot, plus activity counters for scheduled runs only. */
export async function prepare_review_context(config, duty, reports, now, manual = false) {
  const context = review_context(duty, reports, now, manual);
  const [chains, dispatches, extra] = await Promise.all([
    dispatch_pages(config, context, 'chains'), dispatch_pages(config, context, 'messages'),
    review_dispatch_page(config, context, 'review-activity'),
  ]);
  return { ...context, ...(!manual ? { activity: review_activity(context, chains, extra.records) } : {}), samples: { chains: chains.length, messages: dispatches.length },
    rooms: select_review_rooms(context, chains, dispatches, extra.records), pin_tokens: duty.pin_tokens || {} };
}

function review_text(duty, context) { return duty.text + REVIEW_CONTEXT_MARKER + JSON.stringify(context); }

export function read_review_context(message, fallback_timezone) {
  const text = message?.texts?.text?.params?.events;
  const split = typeof text === 'string' ? text.lastIndexOf(REVIEW_CONTEXT_MARKER) : -1;
  if (split < 0) return null;
  try {
    const context = JSON.parse(text.slice(split + REVIEW_CONTEXT_MARKER.length));
    if (!Number.isFinite(Date.parse(context.from)) || !(Date.parse(context.from) <= Date.parse(context.to))) return null;
    const samples = Number.isSafeInteger(context.samples?.chains) && Number.isSafeInteger(context.samples?.messages)
      ? { samples: { chains: context.samples.chains, messages: context.samples.messages } } : {};
    const timezone = valid_timezone(context.display_timezone) ? context.display_timezone : fallback_timezone;
    return { ...review_preferences({}, context), from: context.from, to: context.to, manual: context.manual === true, ...samples,
      ...review_display_times(context.from, context.to, timezone),
      ...(Array.isArray(context.rooms) ? { rooms: context.rooms, pin_tokens: context.pin_tokens || {} } : {}) };
  } catch { return null; }
}

function account_reports(home) {
  return launch_settings(home).host_experience?.reviews || [];
}
const wall_ms = ({ year, month, day, hour, minute }) => Date.UTC(year, month - 1, day, hour, minute);

/** Resolve a wall time, using the earlier instant in a fold and moving forward by the gap when absent. */
function zoned_instant(year, month, day, hour, minute, zone) {
  const target = wall_ms({ year, month, day, hour, minute });
  const wall_at = instant => wall_ms(zoned_fields(new Date(instant), zone));
  const offsets = new Set([-DAY_MS, 0, DAY_MS].map(delta => wall_at(target + delta) - (target + delta)));
  const candidates = [...offsets].map(offset => target - offset)
    .map(instant => ({ instant, wall: wall_at(instant) }))
    .filter(candidate => candidate.wall >= target)
    .sort((left, right) => left.wall - right.wall || left.instant - right.instant);
  return new Date(candidates[0].instant);
}
/** Locate one occurrence in the schedule's calendar time (its zone, else this computer's), including across a week boundary. */
export function occurrence(schedule, now, direction) {
  const [hour, minute] = schedule.at.split(':').map(Number);
  const today = zoned_fields(now, schedule.timezone);
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + direction * offset));
    const date = zoned_instant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, schedule.timezone);
    if ((!schedule.weekdays || schedule.weekdays.includes(day.getUTCDay())) && (direction > 0 ? date > now : date <= now)) return date;
  }
}

const day_key = (date, zone) => {
  const { year, month, day } = zoned_fields(date, zone);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
};

function review_day(slot, duty) { return day_key(new Date(slot), duty.schedule.timezone); }

function review_already_sent(previous, date, duty) {
  return previous.skipped_date === date ||
    (previous.last_run_date || (previous.last_run && review_day(previous.last_run, duty))) === date;
}

function next_review(duty, now, previous) {
  const next = occurrence(duty.schedule, now, 1);
  return review_already_sent(previous, review_day(next, duty), duty) ? occurrence(duty.schedule, next, 1) : next;
}

function scheduled_runs(home) {
  const path = join(home, 'steward-proactive.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).scheduled || {} : {};
}

function duty_timezone(duty, configured) {
  if (!duty?.schedule) return duty;
  const timezone = effective_timezone(configured);
  return { ...duty, schedule: { ...duty.schedule, timezone } };
}

/** The delivery receipt is not a completed review; only the matching recorded report confirms completion. */
export function scheduled_review_status(home, duty, reports = [], now = new Date()) {
  duty = duty_timezone(duty, launch_settings(home).schedule_timezone);
  const run = scheduled_runs(home)[EXPERIENCE_REVIEW_DUTY] || {};
  const legacy = [run.last_run, run.skipped_at].filter(Boolean).sort().at(-1);
  const latest = run.last_result || (legacy ? { scheduled_for: legacy, at: null,
    status: legacy === run.last_run ? 'sent' : 'skipped', reason: legacy === run.last_run ? null : 'missed_window' } : null);
  const report = latest?.status === 'sent' && latest.message_id && reports.find(row =>
    row.source?.room_id === latest.room_id && row.source?.message_id === latest.message_id);
  return { ...(duty ? { next_run: next_review(duty, now, run).toISOString() } : {}),
    last_result: report ? { ...latest, status: 'recorded', at: report.created_at } : latest };
}

/** Show run status alongside stored duties without persisting derived fields in settings. */
export function scheduled_duties(home, settings, now = new Date()) {
  const configured = launch_settings(home).schedule_timezone;
  const duties = settings.duties.filter(duty => !duty.disabled).map(duty => duty_timezone(duty, configured));
  if (!duties.some(duty => duty.schedule)) return { ...settings, duties };
  const runs = scheduled_runs(home);
  return { ...settings, duties: duties.map(duty => duty.schedule ? { ...duty,
    last_run: runs[duty.id]?.last_run, skipped_at: runs[duty.id]?.skipped_at, next_run: (duty.id === EXPERIENCE_REVIEW_DUTY ? next_review(duty, now, runs[duty.id] || {}) : occurrence(duty.schedule, now, 1)).toISOString() } : duty) };
}

/** Only the daily review can catch up outside the ordinary grace window. Persist its stable date before sending. */
async function run_review(path, state, duty, { config, now, send, log, home, prepare, inspect }) {
  const due = occurrence(duty.schedule, now, -1);
  const date = review_day(due, duty), changed_at = duty.schedule_changed_at || duty.created_at;
  if (changed_at && date < review_day(changed_at, duty)) return;
  state.scheduled ??= {};
  const previous = state.scheduled[duty.id] || {};
  if (review_already_sent(previous, date, duty)) return retry_review(path, state, duty, date, { config, now, send, log, home, prepare, inspect });
  const pending = previous.pending && (previous.pending_date || review_day(previous.pending, duty)) === date;
  const scheduled_for = pending ? previous.pending : due.toISOString();
  // Keep the old ISO-based submission for an in-flight slot written before date-based deduplication.
  const key = pending && !previous.pending_date ? scheduled_for : date;
  const result = { scheduled_for, at: now.toISOString(), room_id: config.room };
  const row = { ...previous, pending: scheduled_for, pending_date: pending ? previous.pending_date : date };
  if (!pending) delete row.pending_text;
  state.scheduled[duty.id] = row;
  try {
    if (!row.pending_text) {
      const context = pending && !previous.pending_date ? null : await prepare(config,
        previous.activity_from ? { ...duty, activity_from: previous.activity_from } : duty, account_reports(home), now);
      const activity = context?.activity;
      if (activity && activity.new_chains < REVIEW_MIN_NEW_CHAINS && !activity.interventions && !activity.pinned_rooms) {
        state.scheduled[duty.id] = { last_run: previous.last_run, last_run_date: previous.last_run_date,
          activity_from: context.from, skipped_date: date, skipped_at: scheduled_for, last_result: { ...result, status: 'skipped', reason: 'no_activity', activity } };
        atomic_json(path, state);
        return;
      }
      row.pending_text = context ? review_text(duty, context) : duty.text;
    }
    atomic_json(path, state);
    const receipt = await send(config, { duty, text: row.pending_text, slot: scheduled_for, id: duty.id + '-' + key });
    if (receipt.message?.id) {
      Object.assign(row, { last_run: scheduled_for, last_run_date: date,
        last_result: { ...result, status: 'sent', reason: null, message_id: receipt.message.id } });
      delete row.retries;
      delete row.retry_checked_at;
      delete row.retry_pending;
      delete row.pending;
      delete row.pending_date;
      delete row.pending_text;
    } else {
      row.last_result = { ...result, status: 'failed', reason: 'missing_receipt' };
    }
  } catch (error) {
    row.last_result = { ...result, status: 'failed', reason: 'delivery_error',
      ...(Number.isInteger(error?.status) ? { http_status: error.status } : {}) };
    if (previous.last_result?.reason !== row.last_result.reason || previous.last_result?.scheduled_for !== scheduled_for)
      log(`MOSS daily review delivery: ${error?.message ?? error}`);
  }
  atomic_json(path, state);
}

async function run_scheduled(path, state, duties, { config, now, send, skip, log, home, prepare, inspect }) {
  for (const duty of duties.filter(item => item.schedule && !item.disabled)) {
    if (duty.id === EXPERIENCE_REVIEW_DUTY) {
      await run_review(path, state, duty, { config, now, send, log, home, prepare, inspect });
      continue;
    }
    const due = occurrence(duty.schedule, now, -1);
    if (due < new Date(duty.created_at)) continue;
    const slot = due.toISOString();
    state.scheduled ??= {};
    const previous = state.scheduled[duty.id] || {};
    if ([previous.last_run, previous.skipped_at].includes(slot)) continue;
    if (now - due > SCHEDULE_GRACE_MS && previous.pending !== slot) {
      await skip(config, { duty_id: duty.id, slot });
      state.scheduled[duty.id] = { ...previous, skipped_at: slot };
    } else {
      state.scheduled[duty.id] = { ...previous, pending: slot };
      atomic_json(path, state);
      const result = await send(config, { duty, slot, id: duty.id + '-' + slot });
      if (!result.message?.id) continue;
      state.scheduled[duty.id] = { ...previous, last_run: slot };
      delete state.scheduled[duty.id].pending;
    }
    atomic_json(path, state);
  }
}

/**
 * Send the day's review again when MOSS's run of it failed without recording a report and MOSS is not held by a quota.
 * The window starts at the last recorded review, so the new run also covers what the failed one would have read.
 */
async function retry_review(path, state, duty, date, { config, now, send, log, home, prepare, inspect }) {
  const row = state.scheduled[duty.id];
  const last = row?.last_result;
  if (last?.status !== 'sent' || !last.message_id || row.last_run_date !== date || (row.retries || 0) >= MAX_REVIEW_RETRIES) return;
  if (now - Date.parse(row.retry_checked_at || last.at) < REVIEW_RETRY_GAP_MS) return;
  if (account_reports(home).some(report => report.source?.room_id === last.room_id && report.source?.message_id === last.message_id)) return;
  row.retry_checked_at = now.toISOString();
  atomic_json(path, state);
  try {
    // Persist the text before sending, as `run_review` does: a lost receipt resends the same submission, which the site
    // answers with the message it already wrote instead of refusing a different text under the same id.
    let pending = row.retry_pending;
    if (!pending) {
      if (!await inspect(config, last.message_id, now)) return;
      const retries = (row.retries || 0) + 1;
      const context = await prepare(config, duty, account_reports(home), now);
      pending = row.retry_pending = { retries, id: `${duty.id}-${date}-retry-${retries}`, text: review_text(duty, context) };
      atomic_json(path, state);
    }
    const receipt = await send(config, { duty, text: pending.text, slot: last.scheduled_for, id: pending.id });
    if (!receipt.message?.id) return;
    Object.assign(row, { retries: pending.retries,
      last_result: { ...last, at: now.toISOString(), retry: pending.retries, message_id: receipt.message.id } });
    delete row.retry_pending;
  } catch (error) {
    log(`MOSS daily review retry: ${error?.message ?? error}`);
  }
  atomic_json(path, state);
}

/**
 * Whether MOSS's run of the review trigger `message_id` failed and MOSS can run it again: no quota hold, and nothing
 * pending or running for it in this window (the program wakes a failed host once; a resend then would review twice).
 */
async function review_run_failed(config, message_id, now) {
  const room = await api(config, '');
  const requests = room.free?.requests || [];
  const trigger = requests.filter(request => request.message_id === message_id);
  const host = (room.free?.members || []).find(member => member.name === room.host);
  const busy = requests.some(request => request.member === room.host && ['pending', 'delivering'].includes(request.status));
  return trigger.length > 0 && trigger.every(request => request.status === 'failed') && !busy && !(host?.quota_until * 1000 > +now);
}

async function send_trigger(config, batch) {
  if (batch.duty) {
    const deliver = batch.duty.id === EXPERIENCE_REVIEW_DUTY ? (scheduled_report_channel(config.api_home) ? 'channel' : 'window') : batch.duty.deliver;
    const result = await api(config, '/messages', { author: '用户', text: batch.text ?? batch.duty.text,
    steward_scheduled: true, duty_id: batch.duty.id, deliver, submission_id: 'scheduled-' + batch.id });
    const actual_delivery = result.message?.texts?.text?.params?.deliver ?? deliver;
    if (actual_delivery === 'channel' && result.message?.id) route_scheduled_report(config.api_home, config, 'scheduled-' + batch.id, result.message.id);
    return result;
  }

  const text = batch.events.map(event => `${event.type} ${config.site}/?room=${event.room}${event.message ? ` #${event.message}` : ''}`).join('\n');
  return api(config, '/messages', { author: '用户', text, steward_proactive: true, submission_id: `steward-proactive-${batch.id}` });
}

export async function run_experience_review_now(config, duty, reviews) {
  if (config.api_home) duty = duty_timezone(duty, launch_settings(config.api_home).schedule_timezone);
  const context = await prepare_review_context(config, duty, reviews, new Date(), true);
  const result = await send_trigger(config, { duty, text: review_text(duty, context), id: duty.id + '-manual-' + randomUUID() });
  const { pin_tokens: _tokens, ...public_context } = context;
  return { message_id: result.message?.id ?? null, room_id: config.room, ...public_context };
}

/** Sample the local site once for all rooms. Persist before sending so a lost receipt never wakes MOSS twice. */
export async function steward_proactive_tick(home, config, settings, { now = new Date(), rooms = read_rooms, send = send_trigger, skip = (room, occurrence) => api(room, '/steward-schedule-skip', occurrence), log = console.error, prepare = prepare_review_context, current = () => settings, inspect = review_run_failed } = {}) {
  const path = join(home, 'steward-proactive.json');
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  const state = saved?.room === config?.room && saved ? saved : { room: config?.room, events: {}, scheduled: saved?.scheduled || {} };
  const snapshot = JSON.stringify(saved);
  const configured = launch_settings(home).schedule_timezone;
  const zone = effective_timezone(configured);
  if (config) await run_scheduled(path, state, current().duties.map(duty => duty_timezone(duty, configured)), { config, now, send, skip, log, home, prepare, inspect });
  const eligible = value => value.enabled && value.duties.some(item => !item.schedule);
  if (!config || !eligible(settings)) {
    if (!saved) return;
    state.events = {};
    delete state.batch;
    delete state.attention;
    if (JSON.stringify(state) !== snapshot) atomic_json(path, state);
    return;
  }
  observe_attention(state, await rooms(config.site), digest_time(settings, now, zone));
  if (state.batch?.events.some(event => event.type === 'waiting_user' && state.attention[event.room] !== 'waiting_user')) delete state.batch;
  const latest = current();
  const can_send = eligible(latest) && within_active_hours(latest.active_hours, now, zone);
  if (can_send) state.batch ??= next_trigger(state, now) || undefined;
  if (JSON.stringify(state) !== snapshot) atomic_json(path, state);
  if (!state.batch || !can_send) return;
  const receipt = await send(config, state.batch);
  // The site confirmed it did not write. Keep the events and let a new waiting-user event take priority next poll.
  if (receipt.busy) {
    delete state.batch;
    atomic_json(path, state);
    return;
  }
  if (!receipt.message?.id) return;
  for (const event of state.batch.events) {
    const key = `${event.room}:${event.type}`;
    if (state.events[key]?.id === event.id) delete state.events[key];
  }
  delete state.batch;
  atomic_json(path, state);
}

export { POLL_MS as STEWARD_PROACTIVE_POLL_MS, review_run_failed };
