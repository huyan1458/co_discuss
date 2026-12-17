import { randomUUID } from 'node:crypto';

import { branch_of, branches_revision, current_revision, edit_branches, owner_revision, with_branch } from './experience_branches.mjs';
import { hash, lines, read_documents, reject } from './experience_documents.mjs';
import { t } from './i18n.mjs';

const NOTE_LIMIT = 500;
const REASON_LIMIT = 200;
const HOST_OPEN_LIMIT = 10;
const MAX_RANGES = 20;
const MAX_TASKS = 10;
const MAX_ANNOTATIONS = 200;
const ASSIST_TTL_MS = 60 * 60 * 1000;

// What MOSS may propose for the owner to approve; each kind maps onto an ordinary owner action.
const ASSIST_KINDS = {
  commit: { action: 'document_commit', fields: ['branch', 'summary'], branches: ['branch'] },
  discard: { action: 'document_discard', fields: ['branch'], branches: ['branch'] },
  branch_create: { action: 'branch_create', fields: ['name', 'from'], branches: ['from'] },
  branch_default: { action: 'branch_default', fields: ['name'], branches: [] },
  room_branch: { action: 'room_branch', fields: ['room', 'branch'], branches: [] },
  branch_merge: { action: 'branch_merge_apply', fields: ['branch'], branches: ['branch'] },
  official_merge: { action: 'merge_apply', fields: ['branch'], branches: ['branch'] },
};

// ---- annotations ------------------------------------------------------------------------------------------------

const committed_lines = (state, branch) => lines(with_branch(state, branch, sub => read_documents(sub)).strategy);
const span_text = (all, start, end) => all.slice(start - 1, end).join('\n');

/** Where a range's original text is now: its saved place when unchanged, else the nearest identical block, else nowhere. */
function locate(all, range) {
  const size = range.end - range.start + 1;
  if (span_text(all, range.start, range.end) === range.text) return { start: range.start, end: range.end };
  let best = null;
  for (let start = 1; start + size - 1 <= all.length; start++)
    if (span_text(all, start, start + size - 1) === range.text && (best === null || Math.abs(start - range.start) < Math.abs(best - range.start))) best = start;
  return best === null ? null : { start: best, end: best + size - 1 };
}

/** Annotations of one branch against its committed text; a lost range has null `start`/`end`, and `lost` means all are lost. */
export function list_annotations(state, input = {}) {
  const branch = branch_of(state, input.branch);
  const all = committed_lines(state, branch);
  return (state.annotations || []).filter(row => row.branch === branch).map(row => {
    const ranges = row.ranges.map(range => ({ text: range.text, saved_start: range.start, saved_end: range.end,
      ...(locate(all, range) || { start: null, end: null }) }));
    return { ...row, ranges, lost: ranges.every(range => range.start === null) };
  });
}

function clean_note(value) {
  const note = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (!note || [...note].length > NOTE_LIMIT) reject('invalid_annotation', t('批注为 1 至 {limit} 个字符。', { limit: NOTE_LIMIT }));
  return note;
}

/** Ranges as {start,end,text}, text taken from the committed strategy; never trusted from the caller. */
function checked_ranges(all, raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_RANGES) reject('invalid_annotation', t('批注要选 1 至 {limit} 段行。', { limit: MAX_RANGES }));
  return raw.map(item => {
    const start = Number(item?.start), end = Number(item?.end ?? item?.start);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > all.length)
      reject('invalid_annotation', t('批注的行号不在策略范围内。'));
    return { start, end, text: span_text(all, start, end) };
  });
}

const overlaps = (a, b) => a.start <= b.end && b.start <= a.end;

/**
 * Add an annotation over one or more line ranges. `who` is `{author:'owner'}`, `{author:'moss'}` or
 * `{author:'host', source}`; a host's must cite a verified message and its annotations are capped.
 */
export function add_annotation(state, input, who = { author: 'owner' }) {
  const { author, source } = who;
  if (author === 'host' && !(source?.room_id && Number.isSafeInteger(source.message_id)))
    reject('source_required', t('主持人的批注必须引用来源消息。'));
  const branch = branch_of(state, input.branch);
  const all = committed_lines(state, branch);
  const ranges = checked_ranges(all, input.ranges);
  const note = clean_note(input.note);
  const rows = state.annotations ??= [];
  const same = rows.find(row => row.branch === branch && row.ranges.some(old => {
    const place = locate(all, old);
    return place && ranges.some(range => overlaps(place, range));
  }));
  if (same) {
    same.note = `${same.note}\n${note}`.slice(0, NOTE_LIMIT * 4);
    for (const range of ranges)
      if (same.ranges.length < MAX_RANGES && !same.ranges.some(old => old.start === range.start && old.end === range.end)) same.ranges.push(range);
    return { id: same.id, merged: true };
  }
  if (author === 'host' && rows.filter(row => row.author === 'host').length >= HOST_OPEN_LIMIT)
    reject('annotation_limit', t('主持人未处理的批注最多 {limit} 条。', { limit: HOST_OPEN_LIMIT }), 409);
  if (rows.length >= MAX_ANNOTATIONS) reject('annotation_limit', t('批注已满。'), 409);
  const row = { id: randomUUID(), branch, ranges, note, author, created_at: new Date().toISOString(),
    ...(author === 'host' ? { room_id: source.room_id, message_id: source.message_id } : {}) };
  rows.push(row);
  return { id: row.id };
}

export function delete_annotation(state, input) {
  const rows = state.annotations || [];
  const index = rows.findIndex(row => row.id === input.id);
  if (index < 0) reject('annotation_missing', t('没有这条批注。'), 409);
  rows.splice(index, 1);
}

// ---- MOSS assist cards --------------------------------------------------------------------------------------------

function checked_task(state, raw) {
  const spec = ASSIST_KINDS[raw?.kind];
  if (!spec) reject('invalid_assist', t('代办事项的类型无效。'));
  const task = { kind: raw.kind };
  for (const key of spec.fields) {
    if (raw[key] === undefined) continue;
    if (!(typeof raw[key] === 'string' || (key === 'branch' && raw[key] === null && raw.kind === 'room_branch')))
      reject('invalid_assist', t('代办事项的参数无效。'));
    task[key] = raw[key];
  }
  for (const key of spec.branches) if (key !== 'from' || task.from !== undefined) task[key] = branch_of(state, task[key]);
  return task;
}

/** The state a card was written against: the branch list and the text and workspace of each branch it touches. */
function basis_of(state, tasks) {
  const names = new Set(tasks.flatMap(task => ASSIST_KINDS[task.kind].branches.map(key => task[key]).filter(Boolean)));
  return hash([branches_revision(state), [...names].sort().map(name => [name, owner_revision(state, name)])]);
}

function card_status(state, card) {
  if (card.status !== 'pending') return card.status;
  if (Date.now() - Date.parse(card.created_at) > ASSIST_TTL_MS) return 'stale';
  // A branch the card names may have been deleted since; that is a change too, not an error that hides every card.
  try { return card.basis === basis_of(state, card.tasks) ? 'pending' : 'stale'; } catch { return 'stale'; }
}

export function list_assists(state) {
  return Object.values(state.assists || {}).map(card => ({ ...card, status: card_status(state, card) }));
}

/** MOSS's proposal: a card naming the operations, the lines concerned and why. Nothing runs until the owner approves it. */
export function propose_assist(state, input) {
  const tasks = Array.isArray(input.tasks) ? input.tasks.map(task => checked_task(state, task)) : [];
  if (!tasks.length || tasks.length > MAX_TASKS) reject('invalid_assist', t('代办事项为 1 至 {limit} 项。', { limit: MAX_TASKS }));
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || [...reason].length > REASON_LIMIT) reject('invalid_assist', t('请用 1 至 {limit} 个字写明理由。', { limit: REASON_LIMIT }));
  const ranges = Array.isArray(input.ranges) ? input.ranges.slice(0, MAX_RANGES).map(item => {
    const start = Number(item?.start), end = Number(item?.end ?? item?.start);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) reject('invalid_assist', t('代办事项的参数无效。'));
    return { start, end };
  }) : [];
  const id = randomUUID();
  (state.assists ??= {})[id] = { id, tasks, reason, ranges, branch: tasks.find(task => task.branch)?.branch ?? branch_of(state),
    status: 'pending', basis: basis_of(state, tasks), created_at: new Date().toISOString() };
  return { id, status: 'pending' };
}

/**
 * The owner's decision on a card. Approving runs every listed task here with credentials the program reads itself;
 * a card whose branches changed since it was written returns 409 and runs nothing.
 */
export function decide_assist(state, input) {
  const card = state.assists?.[input.id];
  if (!card || card.status !== 'pending') reject('no_assist', t('没有待你同意的代办卡片。'), 409);
  if (input.decision === 'dismiss') { card.status = 'dismissed'; return; }
  if (input.decision !== 'approve') reject('invalid_assist', t('请选择同意或忽略。'));
  if (card_status(state, card) !== 'pending') reject('assist_stale', t('卡片涉及的分支已变化，请让 MOSS 重新提出。'), 409);
  for (const task of card.tasks) {
    const { kind, ...params } = task;
    const call = { ...params, action: ASSIST_KINDS[kind].action };
    call.revision = current_revision(state, call);
    edit_branches(state, call);
  }
  card.status = 'done';
}
