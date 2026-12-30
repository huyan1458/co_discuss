import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { BUILTIN_HOST_STRATEGIES } from './expert_prompts.mjs';
import { t, text_locale } from './i18n.mjs';

const COMMON = '通用';
const APPENDIX = '附录：模型顺位';
const HEADINGS = [COMMON, ...BUILTIN_HOST_STRATEGIES.map(item => item.label), APPENDIX];
const EN_HEADINGS = ['General', 'Balanced', 'Fast', 'Thorough', 'Save tokens', 'Appendix — Model preferences'];
const EXPIRY = /〔至 (\d{4}-\d{2}-\d{2})〕$/u;
const DEFAULT_DAYS = 30;
const SUMMARY_LIMIT = 160;
const MAX_DOCUMENT = 64000;
const official_text = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n?/g, '\n').trimEnd();
const OFFICIAL = official_text('../bundled/host-strategy.md');
const EN_OFFICIAL = official_text('../bundled/host-strategy.en.md');
const english = body => body ? /^## General\s*$/m.test(body) : text_locale() === 'en';
const official_for = body => english(body) ? EN_OFFICIAL : OFFICIAL;
export const lines = body => body ? body.split('\n') : [];
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Identity of the bundled official strategy a document is written in (language by its headings). */
export const official_id = body => hash(official_for(body)).slice(0, 8);
export { official_for };

export function reject(code, message, http_status = 400, details = {}) {
  throw Object.assign(new Error(message), { code, http_status, details });
}

function local_day(days = 0) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function expiry(line) { return line.trimEnd().match(EXPIRY)?.[1]; }
function valid_memory(line) {
  if (!line.trim()) return true;
  const day = expiry(line);
  if (!day) return !/〔至 [^〕]*〕\s*$/.test(line);
  return line.trim().replace(EXPIRY, '').trim() && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}

export function clean(value) {
  if (typeof value !== 'string' || value.length > MAX_DOCUMENT || value.includes('\0'))
    reject('invalid_document', t('文档必须是有效文本，最多 {limit} 个字符。', { limit: MAX_DOCUMENT }));
  return value.replace(/\r\n?/g, '\n');
}

export function validate(document, body) {
  if (document === 'strategy') {
    const headings = lines(body).filter(line => /^##(?:\s|$)/.test(line));
    const titles = english(body) ? EN_HEADINGS : HEADINGS;
    if (headings.length !== titles.length || headings.some((line, index) => line.trimEnd() !== '## ' + titles[index]))
      reject('invalid_strategy', t('策略须按顺序保留六个二级标题：{titles}。', { titles: titles.join(' / ') }));
  } else if (document !== 'memory' || !lines(body).every(valid_memory)) {
    reject('invalid_memory', t('每条记忆须写在一行，末尾注明有效日期，例如〔至 2026-12-30〕。'));
  }
  return body;
}

export function checked_summary(summary, fallback) {
  if (summary == null || summary === '') return fallback;
  if (typeof summary !== 'string' || summary.length > SUMMARY_LIMIT || /[\r\n]/.test(summary))
    reject('invalid_summary', t('版本说明最多 {limit} 字，限一行。', { limit: SUMMARY_LIMIT }));
  return summary.trim() || fallback;
}

export function check_revision(given, expected, details = {}) {
  if (!given) reject('document_revision_required', t('请先读取文档或确认卡，再提交对应的 revision。'));
  if (given !== expected) reject('stale_document', t('文档已变更，请核对差异后再确认。'), 409, details);
}

/** Return editable text and its content-bound read receipt, never the private source messages. */
export function read_documents(state) {
  const stored = state.documents || {};
  const { version = 0, memory = '' } = stored;
  const saved = stored.strategy ?? official_for();
  // An unmodified owner document follows the bundled official text, so a package update needs no merge.
  const follows_official = version > 0 && (stored.follows_official ?? saved === official_for(saved));
  const strategy = follows_official ? official_for(saved) : saved;
  return { active: version > 0, version, strategy, memory, memory_revision: stored.memory_revision, revision: hash([version, strategy, memory]),
    follows_official, official_base: follows_official ? official_id(strategy) : stored.official_base ?? official_id(strategy),
    official_base_text: follows_official ? undefined : stored.official_base_text };
}

// Compare within each section; an insertion must not mark every following line as edited.
export function changed_lines(strategy, reference = official_for(strategy)) {
  if (strategy === reference) return [];
  const official = new Map();
  let section = '';
  for (const line of lines(reference)) {
    if (line.startsWith('## ')) section = line;
    const key = section + '\n' + line;
    official.set(key, (official.get(key) || 0) + 1);
  }
  section = '';
  const changed = [];
  lines(strategy).forEach((line, index) => {
    if (line.startsWith('## ')) section = line;
    const key = section + '\n' + line;
    if (official.get(key)) official.set(key, official.get(key) - 1);
    else if (line.trim()) changed.push(index + 1);
  });
  return changed;
}

function range_at(body, row) {
  const all = lines(body);
  const { start, end } = row;
  const current = all.slice(start - 1, end).join('\n');
  const anchor = end < start ? [all[start - 2] ?? null, all[start - 1] ?? null] : null;
  return { current, anchor, valid: start <= all.length + 1 && end <= all.length };
}

// Match whole lines, including overlapping occurrences of a multi-line block.
function unique_line(body, original) {
  if (!body) return null;
  const text = '\n' + body + '\n';
  const needle = '\n' + original + '\n';
  const index = text.indexOf(needle);
  if (index < 0 || text.indexOf(needle, index + 1) >= 0) return null;
  return body.slice(0, index).split('\n').length;
}

function locate(body, row) {
  const { start, end, before, anchor } = row;
  if (end < start && anchor?.[1] === null) return lines(body).length + 1;
  const range = range_at(body, row);
  if (range.valid && range.current === before && JSON.stringify(range.anchor) === JSON.stringify(anchor)) return start;
  if (end >= start) return unique_line(body, before);
  if (anchor?.[0] == null) return null;
  const pair = unique_line(body, anchor.join('\n'));
  return pair === null ? null : pair + 1;
}

export function card(row, docs) {
  const { source, anchor, ...public_row } = row;
  const body = docs[row.document];
  const position = row.status === 'pending' ? locate(body, row) : row.start;
  const conflict = position === null;
  const start = position ?? row.start;
  const end = start + (row.end - row.start);
  const current = conflict ? range_at(body, row).current : row.before;
  // A move alone leaves an already displayed card valid. A conflict never authorizes a positional write.
  return { ...public_row, start, end, current, conflict, revision: hash([row, conflict, current, row.document === 'memory' ? docs.memory_revision : null]) };
}

export function require_active(docs) {
  if (!docs.active) reject('documents_inactive', t('主持策略尚未启用。请房主先保存完整策略作为第 1 版，再提交或确认建议。'), 409);
}

/** Project the owner's editor and cards. Source hashes and insertion context stay local. */
export function document_view(state) {
  const docs = read_documents(state);
  const today = local_day();
  const expired_lines = lines(docs.memory).flatMap((line, index) => expiry(line) < today ? [index + 1] : []);
  const { official_base_text, ...public_docs } = docs;
  return { documents: { ...public_docs, official: official_for(docs.strategy), official_id: official_id(docs.strategy),
    changed_lines: changed_lines(docs.strategy), expired_lines },
    document_proposals: (state.document_proposals || []).map(row => card(row, docs)) };
}

/** Record which official text the owner's strategy derives from, so a later bundled update can be told apart. */
export function official_fields(strategy, base = {}) {
  const official = official_for(strategy);
  if (strategy === official) return { follows_official: true, official_base: official_id(strategy) };
  return { follows_official: false, official_base: base.official_base ?? official_id(strategy),
    official_base_text: base.official_base_text ?? official };
}

/** Highest version number used by any branch. Every commit on every branch takes the next one. */
export function version_counter(state) {
  const heads = Object.values(state.branches || {}).map(branch => branch.head?.version || 0);
  return Math.max(state.version_counter || 0, state.documents?.version || 0, ...heads);
}

export function save(state, input, fallback) {
  const docs = read_documents(state);
  const strategy = validate('strategy', clean(Object.hasOwn(input, 'strategy') ? input.strategy : docs.strategy));
  const memory = validate('memory', clean(Object.hasOwn(input, 'memory') ? input.memory : docs.memory));
  if (docs.active && strategy === docs.strategy && memory === docs.memory) return;
  const version = version_counter(state) + 1;
  state.version_counter = version;
  state.documents = { version, strategy, memory, created_at: new Date().toISOString(),
    summary: checked_summary(input.summary, fallback), ...(input.source ? { source: input.source } : {}), ...official_fields(strategy, docs) };
}

export function revised_text(body, row, after) {
  const all = lines(body);
  if (!range_at(body, row).valid) reject('invalid_document_range', t('行号超出文档范围。'));
  all.splice(row.start - 1, row.end - row.start + 1, ...lines(after));
  return validate(row.document, clean(all.join('\n')));
}

function memory_deadline(text, before) {
  const previous = lines(before);
  return lines(text).map((line, index) => {
    if (!line.trim() || expiry(line) || /〔至 [^〕]*〕\s*$/.test(line)) return line;
    // Only new entries default to 30 days. Editing an existing entry preserves its term.
    const day = index < previous.length ? expiry(previous[index]) : local_day(DEFAULT_DAYS);
    return day ? line.trimEnd() + '〔至 ' + day + '〕' : line;
  }).join('\n');
}

/** Create a source-bound proposal while holding the settings lock. Never activate it here. */
export function propose_document(state, input, source) {
  const docs = read_documents(state);
  if (input.document !== 'memory') require_active(docs);
  check_revision(input.revision, docs.revision);
  const { document, start, end } = input;
  if (!['strategy', 'memory'].includes(document) || !Number.isSafeInteger(start) || start < 1 ||
      !Number.isSafeInteger(end) || end < start - 1)
    reject('invalid_document_range', t('行号超出文档范围。'));
  const body = docs[document];
  const { current, anchor, valid } = range_at(body, input);
  if (!valid || current !== clean(input.before)) reject('stale_document', t('文档已变更，请核对差异后再确认。'), 409, { current });
  const text = clean(input.after);
  const after = document === 'memory' ? memory_deadline(text, current) : text;
  if (body === revised_text(body, input, after)) reject('unchanged_document', t('未提供文档改动。'));
  const row = { id: randomUUID(), room_id: source.room_id, message_id: source.message_id,
    execution_id: source.execution_id, source, document, base_version: docs.version, start, end, anchor,
    before: current, after, summary: checked_summary(input.summary, t('确认文档建议')), status: 'pending' };
  const proposals = state.document_proposals ??= [];
  const existing = proposals.find(item => item.execution_id === row.execution_id && item.room_id === row.room_id &&
    item.message_id === row.message_id && item.document === document && item.base_version === docs.version &&
    item.start === start && item.end === end && item.after === after);
  if (!existing) proposals.push(row);
  return { proposed: true, id: existing?.id ?? row.id, base_version: docs.version };
}

export function decide(state, input, docs) {
  const row = state.document_proposals?.find(item => item.id === input.id);
  if (!row || row.status !== 'pending') reject('stale_proposal', t('建议已处理或不存在。'), 409);
  const target = card(row, docs);
  const { current, revision, conflict } = target;
  const details = { before: row.before, current, after: row.after, revision };
  check_revision(input.revision, revision, details);
  if (input.action === 'document_dismiss') { row.status = 'dismissed'; return; }
  if (conflict)
    reject('document_conflict', t('无法唯一定位提议时的原文，请核对文档后重新提议。'), 409, details);
  const after = Object.hasOwn(input, 'after') ? clean(input.after) : row.after;
  const text = revised_text(docs[row.document], target, after);
  save(state, { [row.document]: text, summary: row.summary, source: { kind: 'card', room_id: row.room_id, message_id: row.message_id } }, row.summary);
  Object.assign(row, { status: 'confirmed', applied_version: state.documents.version, after });
}

/** Apply a confirmed edit to the uncommitted text of the same document, or refuse when it touches changed lines. */
export function rebase_edit(row, body, after) {
  const target = card(row, { [row.document]: body });
  if (target.conflict) reject('uncommitted_overlap', t('这几行有未提交的改动，请先提交或撤销。'), 409);
  return revised_text(body, target, after);
}

/** Memory lines whose validity date has passed. */
export function memory_expired_lines(memory) {
  const today = local_day();
  return lines(memory).flatMap((line, index) => expiry(line) < today ? [index + 1] : []);
}

/** Build the exact numbered lines the room host receives and may cite. */
export function host_documents(docs, selection = '') {
  const mode = BUILTIN_HOST_STRATEGIES.findIndex(item => item.text === selection || item.id === selection || item.label === selection);
  const headings = english(docs.strategy) ? EN_HEADINGS : HEADINGS;
  const wanted = new Set([headings[0], headings[mode + 1], headings.at(-1)]);
  const today = local_day();
  const entries = [];
  let section = '';
  for (const document of ['strategy', 'memory']) {
    lines(docs[document]).forEach((line, index) => {
      if (line.startsWith('## ') && document === 'strategy') section = line.slice(3).trimEnd();
      if (document === 'strategy' ? !wanted.has(section) : expiry(line) < today) return;
      entries.push({ id: `v${docs.version}:${document}:${index + 1}`, text: line });
    });
  }
  const header = t('房主当次要求优先，其次是策略。记忆只作参考。引用用版本和原行号，如 v{version}:strategy:6-7。', { version: docs.version });
  const numbered = entries.filter(row => row.text.trim()).map(row => `[${row.id}] ${row.text}`);
  return { host: [header, ...numbered].join('\n'), entries, version: docs.version,
    custom: mode < 0 ? selection : '' };
}
