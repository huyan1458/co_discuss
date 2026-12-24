import { card, changed_lines, check_revision, checked_summary, clean, decide, document_view, hash, lines, memory_expired_lines,
  official_fields, official_for, official_id, read_documents, rebase_edit, reject, require_active, save, validate, version_counter }
  from './experience_documents.mjs';
import { t } from './i18n.mjs';

export const MAIN = 'main';
const STALE_MS = 15 * 60 * 1000;
const MAX_ITEMS = 50;
const REASON_LIMIT = 200;
const SUMMARY_LIMIT = 160;
const NAME_LIMIT = 40;
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const KINDS = ['add', 'rewrite', 'delete'];
const HEAD_FIELDS = ['version', 'strategy', 'created_at', 'summary', 'source', 'follows_official', 'official_base', 'official_base_text'];

// ---- branches -------------------------------------------------------------------------------------------------

export function default_branch(state) {
  const name = state.default_branch;
  return name && (name === MAIN || state.branches?.[name]) ? name : MAIN;
}

function branch_exists(state, name) { return name === MAIN || Boolean(state.branches?.[name]); }

export function branch_of(state, name) {
  const branch = name === undefined || name === null ? default_branch(state) : name;
  if (typeof branch !== 'string' || !branch_exists(state, branch)) reject('branch_missing', t('没有这个分支。'), 409);
  return branch;
}

function valid_name(name) {
  if (typeof name !== 'string' || !name || name !== name.trim() || [...name].length > NAME_LIMIT || /[\0-\x1f/]/.test(name))
    reject('invalid_branch', t('分支名为 1 至 {limit} 个字符，不含换行与斜杠。', { limit: NAME_LIMIT }));
  return name;
}

/** The branch a room's host reads: its own choice when that branch still exists, else the default. */
export function branch_for_room(state, room) {
  const own = state.room_branches?.[room];
  return own && branch_exists(state, own) ? own : default_branch(state);
}

/**
 * Run `fn` against one branch as if it were the only document: `state.documents` is the branch head plus the shared
 * memory. Changes to the head, the shared memory and the version counter are written back; proposals are shared.
 */
export function with_branch(state, name, fn) {
  if (name === MAIN) return fn(state);
  const branch = state.branches?.[name];
  if (!branch) reject('branch_missing', t('没有这个分支。'), 409);
  state.document_proposals ??= [];
  const sub = { documents: { ...branch.head, memory: state.documents?.memory ?? '' }, document_proposals: state.document_proposals,
    version_counter: version_counter(state) };
  const result = fn(sub);
  const { memory, ...head } = sub.documents;
  branch.head = head;
  state.documents = { ...state.documents, memory };
  state.version_counter = sub.version_counter;
  return result;
}

const head_copy = documents => Object.fromEntries(HEAD_FIELDS.filter(key => documents[key] !== undefined).map(key => [key, documents[key]]));

export function branches_revision(state) {
  const heads = Object.entries(state.branches || {}).sort().map(([name, branch]) => [name, branch.head.version]);
  return hash([default_branch(state), heads, state.room_branches || {}, state.documents?.version || 0]);
}

// ---- workspace ------------------------------------------------------------------------------------------------

function workspace(state) { return state.workspace ??= { strategy: {} }; }

function workspace_text(state, branch, document) {
  const ws = state.workspace;
  return document === 'memory' ? ws?.memory : ws?.strategy?.[branch];
}

function set_workspace(state, branch, document, text, committed) {
  const ws = workspace(state);
  const target = document === 'memory' ? ws : ws.strategy;
  const key = document === 'memory' ? 'memory' : branch;
  if (text === committed) delete target[key]; else target[key] = text;
}

function drop_workspace(state, branch) {
  delete state.workspace?.strategy?.[branch];
  if (state.workspace) delete state.workspace.memory;
}

export function owner_revision(state, branch) {
  const docs = with_branch(state, branch, sub => read_documents(sub));
  return hash([branch, docs.revision, workspace_text(state, branch, 'strategy') ?? null, workspace_text(state, branch, 'memory') ?? null]);
}

// ---- line diff --------------------------------------------------------------------------------------------------

/** Contiguous differences turning `a` into `b`: where each starts in both, how many `a` lines go, which `b` lines come. */
function hunks(a, b) {
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const found = [];
  let i = 0, j = 0, hunk = null;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { if (hunk) found.push(hunk); hunk = null; i++; j++; continue; }
    hunk ??= { start: i, bstart: j, removed: 0, added: [] };
    if (j < b.length && (i === a.length || table[i][j + 1] >= table[i + 1][j])) hunk.added.push(b[j++]);
    else { hunk.removed++; i++; }
  }
  if (hunk) found.push(hunk);
  return found;
}

// Items that turn `mine` into `theirs`, numbered as lines of `mine`.
function line_diff(mine, theirs) {
  const a = lines(mine);
  return hunks(a, lines(theirs)).map((hunk, index) => ({ id: 'i' + index,
    kind: !hunk.removed ? 'add' : !hunk.added.length ? 'delete' : 'rewrite', start: hunk.start + 1, end: hunk.start + hunk.removed,
    before: a.slice(hunk.start, hunk.start + hunk.removed).join('\n'), after: hunk.added.join('\n') }));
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

function heading_at(all, upto) {
  let section = '', title = '';
  for (let index = 0; index <= upto && index < all.length; index++) {
    if (all[index].startsWith('### ')) title = all[index].slice(4).trim();
    else if (all[index].startsWith('## ')) { section = all[index].slice(3).trim(); title = ''; }
  }
  return { section, title };
}

function dirty_view(committed, strategy, memory) {
  const changes = [];
  for (const [document, before, after] of [['strategy', committed.strategy, strategy], ['memory', committed.memory, memory]]) {
    if (before === after) continue;
    const current = lines(after);
    for (const hunk of hunks(lines(before), current)) {
      const heading = document === 'strategy' ? heading_at(current, hunk.added.length ? hunk.bstart : hunk.bstart - 1) : {};
      changes.push({ document, section: heading.section || '', title: heading.title || '', start: hunk.bstart + 1,
        end: hunk.bstart + hunk.added.length, lines: Math.max(hunk.removed, hunk.added.length) });
    }
  }
  const named = changes.map(change => t('{where}：改 {count} 行', { count: change.lines, where: change.document === 'memory' ? t('记忆')
    : [change.section, change.title].filter(Boolean).join(' · ') || t('策略') }));
  const summary = named.join('；');
  return { count: changes.length, strategy: committed.strategy !== strategy, memory: committed.memory !== memory, changes,
    summary: summary.length > SUMMARY_LIMIT ? summary.slice(0, SUMMARY_LIMIT - 1) + '…' : summary };
}

// ---- where each line came from -----------------------------------------------------------------------------------

/**
 * Trace each line of the newest committed strategy to the commit that wrote it. `commits` is the branch's committed
 * texts oldest first, each `{ strategy, version, source }`. Lines equal to the official text are `official`; the rest
 * are `card` when the commit that wrote them confirmed a card, else `manual`. Neighbouring lines of one origin merge.
 */
export function line_sources(commits, strategy) {
  const written = [];
  let previous = [];
  for (const commit of commits) {
    const current = lines(commit.strategy);
    const next = current.map(() => commit);
    let at = 0, from = 0;
    for (const hunk of hunks(previous, current)) {
      for (; at < hunk.bstart; at++, from++) next[at] = written[from];
      at += hunk.added.length;
      from += hunk.removed;
    }
    for (; at < current.length; at++, from++) next[at] = written[from];
    written.length = 0;
    written.push(...next);
    previous = current;
  }
  const final = lines(strategy);
  const changed = new Set(changed_lines(strategy));
  const origin = index => {
    if (!changed.has(index + 1)) return { source: 'official' };
    const commit = written.length === final.length ? written[index] : null;
    if (commit?.source?.kind === 'card')
      return { source: 'card', room_id: commit.source.room_id, message_id: commit.source.message_id, version: commit.version };
    return { source: 'manual', ...(commit ? { version: commit.version } : {}) };
  };
  const ranges = [];
  final.forEach((_, index) => {
    const item = origin(index);
    const last = ranges.at(-1);
    if (last && ['source', 'room_id', 'message_id', 'version'].every(key => last[key] === item[key])) last.end = index + 1;
    else ranges.push({ start: index + 1, end: index + 1, ...item });
  });
  return ranges;
}

// ---- views ------------------------------------------------------------------------------------------------------

function branch_list(state) {
  const rooms = Object.entries(state.room_branches || {}).filter(([, name]) => branch_exists(state, name));
  const entry = (name, head, from) => ({ name, version: head.version, summary: head.summary || '', created_at: head.created_at || '',
    from: from || '', dirty: workspace_text(state, name, 'strategy') !== undefined || workspace_text(state, name, 'memory') !== undefined,
    rooms: rooms.filter(([, branch]) => branch === name).map(([room]) => room) });
  const main = state.documents?.version ? [entry(MAIN, state.documents, '')] : [];
  return [...main, ...Object.entries(state.branches || {}).sort(([x], [y]) => x.localeCompare(y)).map(([name, branch]) => entry(name, branch.head, branch.from))];
}

/** Owner view of one branch: the editable text, the committed text, what is uncommitted and the branch list. */
export function branch_view(state, input = {}) {
  const branch = branch_of(state, input.branch);
  const committed = with_branch(state, branch, sub => document_view(sub).documents);
  const strategy = workspace_text(state, branch, 'strategy') ?? committed.strategy;
  const memory = workspace_text(state, branch, 'memory') ?? committed.memory;
  const documents = { ...committed, branch, strategy, memory, committed: { strategy: committed.strategy, memory: committed.memory },
    dirty: dirty_view(committed, strategy, memory), revision: owner_revision(state, branch),
    changed_lines: changed_lines(strategy), expired_lines: memory_expired_lines(memory), official_update: official_update(state, branch) };
  const view = { documents, branches: { revision: branches_revision(state), default: default_branch(state), list: branch_list(state) },
    document_proposals: (state.document_proposals || []).map(row => with_branch(state, branch_exists(state, row.branch || MAIN) ? row.branch || MAIN : MAIN,
      sub => ({ ...card(row, read_documents(sub)), branch: row.branch || MAIN }))) };
  if (typeof input.room === 'string' && ROOM_ID.test(input.room))
    view.room_branch = { room: input.room, branch: branch_for_room(state, input.room), explicit: Boolean(state.room_branches?.[input.room]) };
  return view;
}

/** What a room's host receives: the latest committed strategy of its branch plus the committed memory. */
export function delivery_documents(state, room_id = '') {
  const source = needs_migration(state) ? migrated_copy(state) : state;
  return with_branch(source, branch_for_room(source, room_id), sub => read_documents(sub));
}

/** The branches whose commits make up a branch's history: itself, then where it was made from, up to that version. */
export function history_chain(state, name) {
  const chain = [{ name, up_to: null }];
  let branch = state.branches?.[name];
  let limit = Infinity;
  while (branch && chain.length < 50) {
    limit = Math.min(limit, branch.base_version ?? Infinity);
    chain.push({ name: branch.from || MAIN, up_to: Number.isFinite(limit) ? limit : null });
    branch = state.branches?.[branch.from];
  }
  return chain;
}

// ---- migration of the old per-room drafts -----------------------------------------------------------------

function needs_migration(state) {
  return Boolean(state.room_documents && Object.keys(state.room_documents).length && !state.rooms_migrated && state.documents?.version);
}

/** Turn each old room draft into the branch `房间-房间号`, a new commit that keeps its text. True when it changed. */
export function migrate_branches(state) {
  if (!needs_migration(state)) return false;
  state.branches ??= {};
  for (const [room, doc] of Object.entries(state.room_documents).sort(([x], [y]) => x.localeCompare(y))) {
    if (typeof doc?.strategy !== 'string') continue;
    const name = [...('房间-' + room)].slice(0, NAME_LIMIT).join('');
    const version = version_counter(state) + 1;
    state.version_counter = version;
    state.branches[name] = { from: MAIN, base_version: state.documents.version, created_at: doc.created_at,
      head: { version, strategy: doc.strategy, created_at: doc.created_at,
        summary: t('迁移自本房间稿第 {version} 版', { version: doc.version }), ...official_fields(doc.strategy) }, room };
    if (doc.enabled) (state.room_branches ??= {})[room] = name;
  }
  state.rooms_migrated = true;
  return true;
}

function migrated_copy(state) {
  const copy = structuredClone(state);
  migrate_branches(copy);
  return copy;
}

// ---- official merge and branch merge ---------------------------------------------------------------------------

function scope(state, branch) {
  const docs = with_branch(state, branch, sub => read_documents(sub));
  const key = branch === MAIN ? 'global' : branch;
  const target = official_id(docs.strategy);
  const declined = key === 'global' ? state.official_declined : state.declined?.[key];
  return { key, branch, docs, target, mine: docs.strategy, base: docs.official_base_text ?? official_for(docs.strategy),
    next: official_for(docs.strategy),
    pending: docs.active && !docs.follows_official && docs.official_base !== target && declined !== target };
}

const merge_revision = sc => hash([sc.key, sc.target, sc.mine, sc.base, sc.next]);

function suggestion(state, sc) {
  const record = state.merges?.[sc.key];
  if (!record || record.target !== sc.target) return null;
  const stale = record.status === 'running' && Date.now() - Date.parse(record.requested_at) > STALE_MS;
  return { status: stale ? 'failed' : record.status, revision: merge_revision(sc), requested_at: record.requested_at,
    items: record.items || [] };
}

/** The pending state of a branch's strategy against the bundled official text. */
export function official_update(state, branch = MAIN) {
  const sc = scope(state, branch_of(state, branch));
  return { pending: Boolean(sc.pending), id: sc.target, base: sc.docs.official_base, revision: merge_revision(sc),
    suggestion: suggestion(state, sc) };
}

/** Give a document saved before official tracking its base, under the settings lock. True when it changed. */
export function ensure_official_base(state) {
  const stored = state.documents;
  if (!(stored?.version > 0) || stored.official_base !== undefined) return false;
  Object.assign(stored, official_fields(read_documents(state).strategy));
  return true;
}

function require_clean(state, branch) {
  if (workspace_text(state, branch, 'strategy') !== undefined) reject('workspace_dirty', t('该分支有未提交的改动，请先提交或撤销。'), 409);
}

function finish_merge(state, sc, items) {
  require_clean(state, sc.branch);
  const text = validate('strategy', apply_items(sc.mine, items));
  with_branch(state, sc.branch, sub => {
    save(sub, { strategy: text, summary: t('合入官方 {id}', { id: sc.target }) });
    delete sub.documents.official_base_text;
    Object.assign(sub.documents, official_fields(text, { official_base: sc.target, official_base_text: sc.next }));
  });
  delete state.merges[sc.key];
}

function dismiss_merge(state, sc) {
  if (sc.key === 'global') state.official_declined = sc.target;
  else (state.declined ??= {})[sc.key] = sc.target;
  delete state.merges?.[sc.key];
}

function require_ready(state, sc, revision) {
  const found = suggestion(state, sc);
  if (!found || found.status !== 'ready') reject('merge_not_ready', t('还没有可合入的建议。'), 409);
  check_revision(revision, found.revision);
  return found;
}

function merge_action(state, input) {
  const sc = scope(state, branch_of(state, input.branch));
  if (input.action === 'merge_request') {
    require_active(sc.docs);
    check_revision(input.revision, owner_revision(state, sc.branch));
    if (!sc.pending) reject('no_merge_pending', t('没有待合入的新版本。'), 409);
    const found = suggestion(state, sc);
    if (found && ['running', 'ready'].includes(found.status)) return {};
    (state.merges ??= {})[sc.key] = { target: sc.target, status: 'running', requested_at: new Date().toISOString() };
    return { wake: { scope: sc.key, branch: sc.branch } };
  }
  const found = input.action === 'merge_apply' ? require_ready(state, sc, input.revision) : null;
  if (input.action === 'merge_dismiss') check_revision(input.revision, merge_revision(sc));
  const items = found ? chosen(found.items, input.items) : [];
  if (items.length) finish_merge(state, sc, items); else dismiss_merge(state, sc);
  return {};
}

function branch_merge_key(state, input) {
  const branch = branch_of(state, input.branch);
  if (branch === MAIN) reject('invalid_branch', t('不能把 main 合并到自己。'), 409);
  const main = with_branch(state, MAIN, sub => read_documents(sub));
  const theirs = with_branch(state, branch, sub => read_documents(sub));
  return { branch, main, theirs, revision: hash([branch, theirs.revision, main.revision]) };
}

/** The program's own diff of a branch against main, for choosing what to bring over. */
export function branch_merge_view(state, input) {
  const merge = branch_merge_key(state, input);
  return { revision: merge.revision, branch: merge.branch, version: merge.theirs.version, main_version: merge.main.version,
    items: line_diff(merge.main.strategy, merge.theirs.strategy) };
}

function merge_into_main(state, input) {
  const merge = branch_merge_key(state, input);
  check_revision(input.revision, merge.revision);
  const items = chosen(line_diff(merge.main.strategy, merge.theirs.strategy), input.items);
  if (!items.length) return;
  require_clean(state, MAIN);
  with_branch(state, MAIN, sub => save(sub, { strategy: apply_items(merge.main.strategy, items),
    summary: t('合并分支 {name} 第 {version} 版', { name: merge.branch, version: merge.theirs.version }) }));
}

function checked_items(mine, raw) {
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) reject('invalid_items', t('建议条目最多 {limit} 条。', { limit: MAX_ITEMS }));
  const all = lines(mine);
  const items = raw.map(item => {
    const { kind, start, end } = item || {};
    const [before, after, reason] = ['before', 'after', 'reason'].map(key => typeof item?.[key] === 'string' ? clean(item[key]) : '');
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

/** MOSS's read and write sides of a merge suggestion, valid only while the owner's request is pending. */
export function moss_merge(state, input) {
  const sc = scope(state, branch_of(state, input.scope && input.scope !== 'global' ? input.scope : MAIN));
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

// ---- owner actions ----------------------------------------------------------------------------------------------

function nonempty_text(input, key, document) {
  return Object.hasOwn(input, key) ? validate(document, clean(input[key])) : undefined;
}

function save_workspace(state, input, branch) {
  const docs = with_branch(state, branch, sub => read_documents(sub));
  if (!Object.hasOwn(input, 'strategy') && !Object.hasOwn(input, 'memory'))
    reject('invalid_document_action', t('未知的经验操作。'));
  const strategy = nonempty_text(input, 'strategy', 'strategy');
  const memory = nonempty_text(input, 'memory', 'memory');
  if (!docs.active) {
    if (strategy === undefined) require_active(docs);
    with_branch(state, MAIN, sub => save(sub, { strategy, ...(memory === undefined ? {} : { memory }), summary: input.summary }, t('保存策略和记忆')));
    return;
  }
  if (input.commit === true && strategy === undefined && memory !== undefined) {
    require_active(docs);
    if (memory === docs.memory) {
      if (state.workspace) delete state.workspace.memory;
      return;
    }
    const summary = checked_summary(input.summary, t('更新记忆'));
    with_branch(state, branch, sub => save(sub, { strategy: docs.strategy, memory, summary }, summary));
    if (state.workspace) delete state.workspace.memory;
    return;
  }
  if (strategy !== undefined) set_workspace(state, branch, 'strategy', strategy, docs.strategy);
  if (memory !== undefined) set_workspace(state, branch, 'memory', memory, docs.memory);
}

function commit_workspace(state, input, branch) {
  const committed = with_branch(state, branch, sub => document_view(sub).documents);
  const strategy = workspace_text(state, branch, 'strategy') ?? committed.strategy;
  const memory = workspace_text(state, branch, 'memory') ?? committed.memory;
  if (strategy === committed.strategy && memory === committed.memory) reject('nothing_to_commit', t('没有未提交的改动。'), 409);
  const summary = checked_summary(input.summary, dirty_view(committed, strategy, memory).summary || t('保存策略和记忆'));
  with_branch(state, branch, sub => save(sub, { strategy, memory, summary }, summary));
  drop_workspace(state, branch);
}

function confirm_card(state, input) {
  const row = state.document_proposals?.find(item => item.id === input.id);
  const branch = row && branch_exists(state, row.branch || MAIN) ? row.branch || MAIN : MAIN;
  let rebased;
  with_branch(state, branch, sub => {
    const docs = read_documents(sub);
    if (input.action === 'document_confirm') require_active(docs);
    const pending = workspace_text(state, branch, row?.document);
    if (input.action === 'document_confirm' && row?.status === 'pending' && pending !== undefined)
      rebased = rebase_edit(row, pending, Object.hasOwn(input, 'after') ? clean(input.after) : row.after);
    decide(sub, input, docs);
    if (rebased !== undefined) set_workspace(state, branch, row.document, rebased, read_documents(sub)[row.document]);
  });
}

function create_branch(state, input) {
  require_active(read_documents(state));
  check_revision(input.revision, branches_revision(state));
  const name = valid_name(input.name);
  if (branch_exists(state, name)) reject('branch_exists', t('已有同名分支。'), 409);
  const from = branch_of(state, input.from);
  const head = from === MAIN ? head_copy(state.documents) : { ...state.branches[from].head };
  (state.branches ??= {})[name] = { from: from === MAIN ? MAIN : from, base_version: head.version, created_at: new Date().toISOString(), head };
}

function delete_branch(state, input) {
  check_revision(input.revision, branches_revision(state));
  const name = branch_of(state, input.name);
  if (name === MAIN || name === default_branch(state)) reject('branch_protected', t('不能删除 main 或默认分支。'), 409);
  delete state.branches[name];
  delete state.workspace?.strategy?.[name];
  delete state.merges?.[name];
  delete state.declined?.[name];
  for (const [room, branch] of Object.entries(state.room_branches || {})) if (branch === name) delete state.room_branches[room];
  for (const row of state.document_proposals || []) if (row.branch === name && row.status === 'pending') row.status = 'dismissed';
}

function point_room(state, input) {
  check_revision(input.revision, branches_revision(state));
  if (typeof input.room !== 'string' || !ROOM_ID.test(input.room)) reject('invalid_room', t('房间号无效。'));
  if (input.branch === null) delete state.room_branches?.[input.room];
  else (state.room_branches ??= {})[input.room] = branch_of(state, input.branch);
}

function restore_branch(state, input, branch, target) {
  require_active(with_branch(state, branch, sub => read_documents(sub)));
  require_clean(state, branch);
  with_branch(state, branch, sub => save(sub, { strategy: target.strategy, memory: target.memory,
    summary: t('恢复第 {version} 版', { version: target.version }) }));
}

/** The credential an owner action needs right now, so a program acting for the owner (MOSS assist) never invents one. */
export function current_revision(state, input) {
  switch (input.action) {
    case 'document_commit': case 'document_discard': return owner_revision(state, branch_of(state, input.branch));
    case 'branch_merge_apply': return branch_merge_key(state, input).revision;
    case 'merge_apply': return merge_revision(scope(state, branch_of(state, input.branch)));
    default: return branches_revision(state);
  }
}

/** Owner actions on documents and branches. Returns `{ wake }` when a merge suggestion must be requested from MOSS. */
export function edit_branches(state, input, target) {
  const branch = branch_of(state, input.branch);
  const action = input.action;
  const guarded = ['document_save', 'document_commit', 'document_discard', 'document_restore', 'document_stable'];
  if (guarded.includes(action)) check_revision(input.revision, owner_revision(state, branch));
  switch (action) {
    case 'document_save': save_workspace(state, input, branch); break;
    case 'document_commit': commit_workspace(state, input, branch); break;
    case 'document_discard': drop_workspace(state, branch); break;
    case 'document_restore': restore_branch(state, input, branch, target); break;
    case 'document_stable': break;
    case 'document_confirm': case 'document_dismiss': confirm_card(state, input); break;
    case 'branch_create': create_branch(state, input); break;
    case 'branch_default': check_revision(input.revision, branches_revision(state)); state.default_branch = branch_of(state, input.name); break;
    case 'branch_delete': delete_branch(state, input); break;
    case 'room_branch': point_room(state, input); break;
    case 'branch_merge_apply': merge_into_main(state, input); break;
    case 'merge_request': case 'merge_apply': case 'merge_dismiss': return merge_action(state, input);
    default: reject('invalid_document_action', t('未知的经验操作。'));
  }
  return {};
}
