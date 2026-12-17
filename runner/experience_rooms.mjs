import { changed_lines, check_revision, checked_summary, clean, hash, lines, official_fields, official_for, official_id,
  read_documents, reject, require_active, save, validate } from './experience_documents.mjs';
import { t } from './i18n.mjs';

const STALE_MS = 15 * 60 * 1000;
const MAX_ITEMS = 50;
const REASON_LIMIT = 200;
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const KINDS = ['add', 'rewrite', 'delete'];

function room_name(input) {
  if (typeof input.room !== 'string' || !ROOM_ID.test(input.room)) reject('invalid_room', t('房间号无效。'));
  return input.room;
}

const room_revision = (room, doc) => hash([room, doc?.version || 0, doc?.strategy || '', Boolean(doc?.enabled)]);

/** Both ends of a merge: the text that will change, the version it was based on, and the version it may adopt. */
function scope(state, room = '') {
  const docs = read_documents(state);
  if (!room) {
    const target = official_id(docs.strategy);
    return { key: 'global', room: '', docs, target, mine: docs.strategy,
      base: docs.official_base_text ?? official_for(docs.strategy), next: official_for(docs.strategy),
      pending: docs.active && !docs.follows_official && docs.official_base !== target && state.official_declined !== target };
  }
  const doc = state.room_documents?.[room];
  const target = hash(docs.strategy).slice(0, 8);
  return { key: room, room, docs, doc, target, mine: doc?.strategy ?? '', base: doc?.base_strategy ?? '', next: docs.strategy,
    pending: Boolean(doc?.enabled) && docs.strategy !== doc.base_strategy && doc.declined_target !== target };
}

const merge_revision = sc => hash([sc.key, sc.target, sc.mine, sc.base, sc.next]);

function suggestion(state, sc) {
  const record = state.merges?.[sc.key];
  if (!record || record.target !== sc.target) return null;
  const stale = record.status === 'running' && Date.now() - Date.parse(record.requested_at) > STALE_MS;
  return { status: stale ? 'failed' : record.status, revision: merge_revision(sc), requested_at: record.requested_at,
    items: record.items || [] };
}

/** The pending state of the owner's strategy against the bundled official text. */
export function official_update(state) {
  const sc = scope(state);
  return { pending: Boolean(sc.pending), id: sc.target, base: sc.docs.official_base, revision: merge_revision(sc),
    suggestion: suggestion(state, sc) };
}

function room_update(state, sc) {
  return { pending: Boolean(sc.pending), target: sc.target, base_version: sc.doc?.base_version || 0,
    revision: merge_revision(sc), suggestion: suggestion(state, sc) };
}

/** The room's own draft as the owner sees it, with its merge state against the global strategy. */
export function room_document_view(state, room) {
  const sc = scope(state, room);
  const { doc, docs } = sc;
  return { room_id: room, enabled: Boolean(doc?.enabled), version: doc?.version || 0, base_version: doc?.base_version || 0,
    revision: room_revision(room, doc), strategy: doc?.strategy ?? '', created_at: doc?.created_at || '',
    summary: doc?.summary || '', changed_lines: doc ? changed_lines(doc.strategy, docs.strategy) : [],
    global_version: docs.version, global_changed: Boolean(doc?.enabled) && docs.strategy !== doc.base_strategy,
    update: room_update(state, sc) };
}

/** What the room's host receives: this room's own draft when its switch is on, else the global strategy. */
export function delivery_documents(state, room_id = '') {
  const docs = read_documents(state);
  const draft = room_id && state.room_documents?.[room_id];
  return draft?.enabled ? { ...docs, strategy: draft.strategy, version: draft.version } : docs;
}

/** Give a document saved before official tracking its base, under the settings lock. True when it changed. */
export function ensure_official_base(state) {
  const stored = state.documents;
  if (!(stored?.version > 0) || stored.official_base !== undefined) return false;
  Object.assign(stored, official_fields(read_documents(state).strategy));
  return true;
}

// Line diff of `theirs` against `mine`, as items to apply to `mine`.
function line_diff(mine, theirs) {
  const a = lines(mine), b = lines(theirs);
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const items = [];
  let i = 0, j = 0, hunk = null;
  const flush = () => {
    if (!hunk) return;
    const start = hunk.start + 1, end = hunk.start + hunk.removed;
    items.push({ id: 'i' + items.length, kind: !hunk.removed ? 'add' : !hunk.added.length ? 'delete' : 'rewrite', start, end,
      before: a.slice(hunk.start, end).join('\n'), after: hunk.added.join('\n') });
    hunk = null;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { flush(); i++; j++; continue; }
    hunk ??= { start: i, removed: 0, added: [] };
    if (j < b.length && (i === a.length || table[i][j + 1] >= table[i + 1][j])) hunk.added.push(b[j++]);
    else { hunk.removed++; i++; }
  }
  flush();
  return items;
}

function apply_items(body, items) {
  const all = lines(body);
  const conflicts = items.filter(item => item.start - 1 > all.length || item.end > all.length ||
    all.slice(item.start - 1, item.end).join('\n') !== item.before).map(item => item.id);
  if (conflicts.length) reject('merge_conflict', t('所选改动与当前原文不符，请重新读取后再选。'), 409, { conflicts });
  for (const item of [...items].sort((x, y) => y.start - x.start))
    all.splice(item.start - 1, item.end - item.start + 1, ...lines(item.after));
  return all.join('\n');
}

function chosen(items, ids) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) reject('invalid_items', t('须提供要合入的条目编号。'));
  const picked = items.filter(item => ids.includes(item.id));
  if (picked.length !== new Set(ids).size) reject('invalid_items', t('所选条目不存在。'), 409);
  return picked;
}

function checked_items(mine, raw) {
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) reject('invalid_items', t('建议条目最多 {limit} 条。', { limit: MAX_ITEMS }));
  const all = lines(mine);
  const items = raw.map(item => {
    const { kind, start, end } = item || {};
    const text = ['before', 'after', 'reason'].map(key => typeof item?.[key] === 'string' ? clean(item[key]) : '');
    const [before, after, reason] = text;
    const span = all.slice(start - 1, end).join('\n');
    const ok = KINDS.includes(kind) && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 &&
      reason.length <= REASON_LIMIT && !reason.includes('\n') &&
      (kind === 'add' ? end === start - 1 && start <= all.length + 1 && !before && after
        : end >= start && end <= all.length && before === span && (kind === 'delete' ? !after : true));
    if (!ok) reject('invalid_items', t('建议条目无效：位置或原文与当前文本不符。'));
    return { kind, start, end, before, after, reason };
  }).sort((x, y) => x.start - y.start);
  items.forEach((item, index) => {
    item.id = 'i' + index;
    if (index && !(items[index - 1].end < item.start)) reject('invalid_items', t('建议条目的位置不能重叠。'));
  });
  validate('strategy', apply_items(mine, items));
  return items;
}

function require_ready(state, sc, revision) {
  const found = suggestion(state, sc);
  if (!found || found.status !== 'ready') reject('merge_not_ready', t('还没有可合入的建议。'), 409);
  check_revision(revision, found.revision);
  return found;
}

function finish_merge(state, sc, items) {
  const text = validate('strategy', apply_items(sc.mine, items));
  const now = new Date().toISOString();
  if (!sc.room) {
    save(state, { strategy: text, summary: t('合入官方 {id}', { id: sc.target }) });
    const stored = state.documents;
    delete stored.official_base_text;
    Object.assign(stored, official_fields(text, { official_base: sc.target, official_base_text: sc.next }));
  } else {
    const doc = state.room_documents[sc.room];
    const changed = text !== doc.strategy;
    state.room_documents[sc.room] = { ...doc, strategy: text, base_strategy: sc.next, base_version: sc.docs.version,
      ...(changed ? { version: doc.version + 1, created_at: now,
        summary: t('合入全局第 {version} 版', { version: sc.docs.version }) } : {}) };
  }
  delete state.merges[sc.key];
}

function dismiss_merge(state, sc) {
  if (sc.room) state.room_documents[sc.room].declined_target = sc.target;
  else state.official_declined = sc.target;
  delete state.merges?.[sc.key];
}

function merge_action(state, input) {
  const sc = scope(state, input.room === undefined ? '' : room_name(input));
  if (sc.room && !sc.doc?.enabled) reject('room_draft_missing', t('本房间没有启用单独的稿。'), 409);
  if (input.action === 'merge_request') {
    require_active(sc.docs);
    check_revision(input.revision, sc.room ? room_revision(sc.room, sc.doc) : sc.docs.revision);
    if (!sc.pending) reject('no_merge_pending', t('没有待合入的新版本。'), 409);
    const found = suggestion(state, sc);
    if (found && ['running', 'ready'].includes(found.status)) return {};
    (state.merges ??= {})[sc.key] = { target: sc.target, status: 'running', requested_at: new Date().toISOString() };
    return { wake: { scope: sc.key, room: sc.room } };
  }
  const found = input.action === 'merge_apply' ? require_ready(state, sc, input.revision) : null;
  if (input.action === 'merge_dismiss') check_revision(input.revision, merge_revision(sc));
  const items = found ? chosen(found.items, input.items) : [];
  if (items.length) finish_merge(state, sc, items); else dismiss_merge(state, sc);
  return {};
}

function save_room(state, input, strategy, fallback) {
  const room = room_name(input);
  const doc = state.room_documents?.[room];
  if (!doc) reject('room_draft_missing', t('本房间没有单独的稿。'), 409);
  check_revision(input.revision, room_revision(room, doc));
  validate('strategy', strategy);
  if (strategy === doc.strategy) return;
  state.room_documents[room] = { ...doc, strategy, version: doc.version + 1, created_at: new Date().toISOString(),
    summary: checked_summary(input.summary, fallback) };
}

function enable_room(state, input) {
  const room = room_name(input);
  const docs = read_documents(state);
  require_active(docs);
  check_revision(input.revision, docs.revision);
  const previous = state.room_documents?.[room];
  if (previous?.enabled) return;
  (state.room_documents ??= {})[room] = { enabled: true, version: (previous?.version || 0) + 1, base_version: docs.version,
    base_strategy: docs.strategy, strategy: docs.strategy, created_at: new Date().toISOString(),
    summary: t('从第 {version} 版分出', { version: docs.version }) };
}

function merge_into_global(state, input) {
  const room = room_name(input);
  const docs = read_documents(state);
  const doc = state.room_documents?.[room];
  if (!doc) reject('room_draft_missing', t('本房间没有单独的稿。'), 409);
  require_active(docs);
  check_revision(input.revision, hash([room_revision(room, doc), docs.revision]));
  const items = chosen(line_diff(docs.strategy, doc.strategy), input.items);
  if (!items.length) return;
  save(state, { strategy: apply_items(docs.strategy, items),
    summary: t('并回自房间 {room} 第 {version} 版', { room, version: doc.version }) });
  // A draft now identical to global has nothing left to merge, so its base moves to the new global version.
  const merged = read_documents(state);
  if (doc.strategy === merged.strategy)
    state.room_documents[room] = { ...doc, base_version: merged.version, base_strategy: merged.strategy };
}

/** The program's own diff of a room draft against the global strategy, for choosing what to bring back. */
export function room_merge_view(state, input) {
  const room = room_name(input);
  const docs = read_documents(state);
  const doc = state.room_documents?.[room];
  if (!doc) reject('room_draft_missing', t('本房间没有单独的稿。'), 409);
  return { revision: hash([room_revision(room, doc), docs.revision]), room_version: doc.version,
    base_version: doc.base_version, global_version: docs.version, items: line_diff(docs.strategy, doc.strategy) };
}

/** Owner actions on room drafts and merges. Returns `{ wake }` when a merge suggestion must be requested from MOSS. */
export function edit_rooms(state, input, target) {
  switch (input.action) {
    case 'room_enable': enable_room(state, input); return {};
    case 'room_disable': {
      const room = room_name(input);
      const doc = state.room_documents?.[room];
      if (!doc) reject('room_draft_missing', t('本房间没有单独的稿。'), 409);
      check_revision(input.revision, room_revision(room, doc));
      state.room_documents[room] = { ...doc, enabled: false };
      return {};
    }
    case 'document_save':
      if (Object.hasOwn(input, 'memory') || !Object.hasOwn(input, 'strategy'))
        reject('invalid_document_action', t('本房间稿只有策略，没有记忆。'));
      save_room(state, input, clean(input.strategy), t('保存本房间稿'));
      return {};
    case 'document_restore':
      save_room(state, input, target.strategy, t('恢复第 {version} 版', { version: target.version }));
      return {};
    case 'document_stable': return {};
    case 'room_merge_apply': merge_into_global(state, input); return {};
    default: return merge_action(state, input);
  }
}

/** MOSS's read and write sides of a merge suggestion, valid only while the owner's request is pending. */
export function moss_merge(state, input) {
  const sc = scope(state, input.scope && input.scope !== 'global' ? input.scope : '');
  const record = state.merges?.[sc.key];
  if (!record || record.target !== sc.target || record.status !== 'running' || !sc.pending)
    reject('no_merge_request', t('没有等待建议的合入请求。'), 409);
  const revision = merge_revision(sc);
  if (input.action === 'merge_read')
    return { target: sc.target, base_text: sc.base, mine_text: sc.mine, new_text: sc.next, revision };
  check_revision(input.revision, revision);
  record.items = checked_items(sc.mine, input.items ?? []);
  record.status = 'ready';
  return { proposed: true, items: record.items.length };
}
