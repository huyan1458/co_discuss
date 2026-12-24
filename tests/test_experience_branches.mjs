import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { owner_documents } from '../runner/discussion_launch.mjs';
import { document_view, host_documents, propose_document, read_documents } from '../runner/experience_documents.mjs';
import { branch_for_room, branch_merge_view, branch_view, delivery_documents, edit_branches, history_chain, line_sources, moss_merge, official_update, with_branch }
  from '../runner/experience_branches.mjs';
import { add_annotation, decide_assist, list_annotations, propose_assist } from '../runner/experience_annotations.mjs';
import { prompt_layers } from '../runner/free_runner.mjs';
import { document_history, line_origins, record_strategy_version } from '../runner/strategy_versions.mjs';

const status_of = action => { try { action(); } catch (error) { return error.http_status; } return 0; };
const official_of = () => document_view({ documents: { version: 1, strategy: '## 通用', memory: '' } }).documents.official;
const doc = (state, branch) => branch_view(state, { branch }).documents;
const list_revision = state => branch_view(state).branches.revision;
const LINE = '### 自己做还是派出去';

function active_state() {
  const state = {};
  edit_branches(state, { action: 'document_save', revision: doc(state).revision, strategy: official_of(), memory: '' });
  return state;
}

function save_branch(state, branch, strategy) {
  edit_branches(state, { action: 'document_save', branch, revision: doc(state, branch).revision, strategy });
}

function commit_branch(state, branch, summary) {
  edit_branches(state, { action: 'document_commit', branch, revision: doc(state, branch).revision, summary });
}

test('branches share one version counter, hold uncommitted changes apart from the host and merge into main by revision', () => {
  const state = active_state();
  assert.equal(doc(state).version, 1);
  edit_branches(state, { action: 'branch_create', name: '试验', revision: list_revision(state) });
  assert.equal(doc(state, '试验').version, 1);
  save_branch(state, '试验', doc(state, '试验').strategy + '\n试验一行');
  assert.equal(doc(state, '试验').dirty.count, 1);
  assert.equal(doc(state).dirty.count, 0);
  edit_branches(state, { action: 'room_branch', room: 'room-a', branch: '试验', revision: list_revision(state) });
  // The host reads only what is committed: the room sees no trace of the uncommitted line.
  const before_commit = delivery_documents(state, 'room-a');
  assert.equal(before_commit.version, 1);
  assert.ok(!before_commit.strategy.includes('试验一行'));
  assert.equal(status_of(() => edit_branches(state, { action: 'document_commit', branch: '试验', revision: 'stale' })), 409);
  commit_branch(state, '试验');
  assert.equal(doc(state, '试验').version, 2);
  assert.ok(delivery_documents(state, 'room-a').strategy.includes('试验一行'));
  assert.equal(delivery_documents(state, 'room-b').version, 1);
  save_branch(state, 'main', doc(state).strategy + '\n主线一行');
  commit_branch(state, 'main');
  assert.equal(doc(state).version, 3);
  assert.equal(status_of(() => edit_branches(state, { action: 'branch_create', name: '另一支', revision: 'stale' })), 409);
  edit_branches(state, { action: 'branch_default', name: '试验', revision: list_revision(state) });
  assert.ok(delivery_documents(state, 'room-b').strategy.includes('试验一行'));
  assert.equal(status_of(() => edit_branches(state, { action: 'branch_delete', name: '试验', revision: list_revision(state) })), 409);
  edit_branches(state, { action: 'branch_default', name: 'main', revision: list_revision(state) });
  assert.equal(branch_for_room(state, 'room-a'), '试验');
  edit_branches(state, { action: 'branch_delete', name: '试验', revision: list_revision(state) });
  assert.equal(branch_for_room(state, 'room-a'), 'main');
});

test('a branch merges into main as program-computed items, refusing stale revisions and a dirty main', () => {
  const state = active_state();
  edit_branches(state, { action: 'branch_create', name: 'b', revision: list_revision(state) });
  save_branch(state, 'b', doc(state, 'b').strategy.replace(LINE, LINE + '（分支）'));
  commit_branch(state, 'b');
  const merge = branch_merge_view(state, { branch: 'b' });
  assert.equal(merge.items.length, 1);
  save_branch(state, 'main', doc(state).strategy + '\n未提交');
  assert.equal(status_of(() => edit_branches(state, { action: 'branch_merge_apply', branch: 'b', revision: merge.revision, items: ['i0'] })), 409);
  edit_branches(state, { action: 'document_discard', revision: doc(state).revision });
  assert.equal(status_of(() => edit_branches(state, { action: 'branch_merge_apply', branch: 'b', revision: 'stale', items: ['i0'] })), 409);
  edit_branches(state, { action: 'branch_merge_apply', branch: 'b', revision: merge.revision, items: ['i0'] });
  assert.equal(doc(state).version, 3);
  assert.ok(doc(state).strategy.includes('（分支）'));
});

test('a confirmed card commits to its own branch and refuses lines with uncommitted changes', () => {
  const state = active_state();
  edit_branches(state, { action: 'branch_create', name: 'b', revision: list_revision(state) });
  const lines = doc(state, 'b').strategy.split('\n');
  const index = lines.findIndex(line => line === LINE);
  const propose = () => with_branch(state, 'b', sub => propose_document(sub, { document: 'strategy', start: index + 1, end: index + 1,
    before: LINE, after: LINE + '（卡片）', revision: read_documents(sub).revision }, { room_id: 'r', message_id: 1, execution_id: 1 }));
  const { id } = propose();
  state.document_proposals.find(row => row.id === id).branch = 'b';
  const card = () => branch_view(state, { branch: 'b' }).document_proposals.find(row => row.id === id);
  save_branch(state, 'b', doc(state, 'b').strategy.replace(LINE, LINE + '（手改）'));
  assert.equal(status_of(() => edit_branches(state, { action: 'document_confirm', id, revision: card().revision })), 409);
  edit_branches(state, { action: 'document_discard', branch: 'b', revision: doc(state, 'b').revision });
  edit_branches(state, { action: 'document_confirm', id, revision: card().revision });
  assert.equal(doc(state, 'b').version, 2);
  assert.equal(doc(state).version, 1);
  assert.ok(doc(state, 'b').strategy.includes('（卡片）'));
});

test('uncommitted changes never reach the host prompt, only the latest committed branch version does', () => {
  const state = active_state();
  const home = mkdtempSync(join(tmpdir(), 'branch-prompt-'));
  const settings = { host_experience: state, system_prompts: {} };
  save_branch(state, 'main', doc(state).strategy + '\n只在工作区');
  assert.ok(!prompt_layers(home, settings, 'room-a').host.includes('只在工作区'));
  commit_branch(state, 'main');
  assert.ok(prompt_layers(home, settings, 'room-a').host.includes('只在工作区'));
  assert.ok(host_documents(delivery_documents(state, 'room-a')).host.includes('v2:strategy:'));
  rmSync(home, { recursive: true, force: true });
});

function stale_official_state() {
  const state = active_state();
  const official = official_of();
  state.documents = { ...state.documents, strategy: official.replace(LINE, LINE + '（房主改）'), follows_official: false, official_base: 'oldbase0',
    official_base_text: official.split('\n').filter(line => line !== LINE).join('\n') };
  return state;
}

test('a modified strategy merges a newer official text by revision, and declining waits for the next official version', () => {
  const state = stale_official_state();
  assert.equal(official_update(state).pending, true);
  const request = edit_branches(state, { action: 'merge_request', revision: doc(state).revision });
  assert.deepEqual(request, { wake: { scope: 'global', branch: 'main' } });
  assert.deepEqual(edit_branches(state, { action: 'merge_request', revision: doc(state).revision }), {});
  const read = moss_merge(state, { action: 'merge_read', scope: 'global' });
  const line = read.mine_text.split('\n').findIndex(row => row.startsWith(LINE + '（房主改）')) + 1;
  moss_merge(state, { action: 'merge_propose', scope: 'global', revision: read.revision, items: [
    { kind: 'rewrite', start: line, end: line, before: read.mine_text.split('\n')[line - 1], after: LINE + '（官方新版）', reason: '官方改了标题' }] });
  const update = official_update(state);
  assert.equal(update.suggestion.status, 'ready');
  const stale = structuredClone(state);
  stale.documents.strategy += '\n房主又改了一行';
  assert.equal(status_of(() => edit_branches(stale, { action: 'merge_apply', revision: update.suggestion.revision, items: ['i0'] })), 409);
  edit_branches(state, { action: 'merge_apply', revision: update.suggestion.revision, items: ['i0'] });
  assert.ok(doc(state).strategy.includes('官方新版'));
  assert.equal(official_update(state).pending, false);
  const second = stale_official_state();
  edit_branches(second, { action: 'merge_dismiss', revision: official_update(second).revision });
  assert.equal(official_update(second).pending, false);
});

// ---- migration of old per-room drafts ----------------------------------------------------------------------------

function git(directory, ...args) {
  return execFileSync('git', ['--git-dir', directory, ...args], { encoding: 'utf8', windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trimEnd();
}

// A repository as the previous release left it: global versions, then a room draft committed as `CoDiscuss room`.
function legacy_home(t, { room_draft }) {
  const home = mkdtempSync(join(tmpdir(), 'branch-migrate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, 'strategies');
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '--bare', '--template=', '--initial-branch=strategies', directory], { windowsHide: true });
  const strategy = official_of();
  const documents = { version: 1, strategy, memory: '', created_at: '2026-12-16T00:00:00.000Z', summary: '第 1 版' };
  const commit = (snapshot, subject, parent) => {
    const blob = execFileSync('git', ['--git-dir', directory, 'hash-object', '-w', '--stdin'], { input: JSON.stringify(snapshot) + '\n', encoding: 'utf8' }).trim();
    const tree = execFileSync('git', ['--git-dir', directory, 'mktree'], { input: `100644 blob ${blob}\tstrategies.json\n`, encoding: 'utf8' }).trim();
    const id = git(directory, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', subject);
    git(directory, 'update-ref', 'refs/heads/strategies', id);
    return id;
  };
  const base = { system_prompts: { program: '', platforms: {}, host_model_rules: {} }, participants: {} };
  const first = commit({ host_experience: { documents }, ...base }, 'CoDiscuss documents ' + JSON.stringify([1, documents.created_at, '第 1 版']));
  const settings = { host_experience: { documents, revision: 3 } };
  if (room_draft) {
    const draft = { enabled: true, version: 2, base_version: 1, base_strategy: strategy, strategy: strategy + '\n本房间一行',
      created_at: '2026-12-16T05:00:00.000Z', summary: '房间改标题' };
    settings.host_experience.room_documents = { 'room-a': draft };
    commit({ host_experience: { documents, room_documents: { 'room-a': { ...draft } } }, ...base },
      'CoDiscuss room ' + JSON.stringify(['room-a', 2, draft.created_at, draft.summary]), first);
  }
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify(settings));
  return { home, strategy };
}

const rows = home => document_history(home).versions.map(row => [row.version, row.summary]);

test('an old room draft becomes a branch with its text, its history and its room, and a config without drafts is unchanged', async t => {
  const plain = legacy_home(t, { room_draft: false });
  const before = rows(plain.home);
  const read = await owner_documents(plain.home, { action: 'document_read' });
  assert.equal(read.documents.strategy, plain.strategy);
  assert.equal(read.documents.version, 1);
  assert.deepEqual(read.branches.list.map(branch => branch.name), ['main']);
  assert.deepEqual(rows(plain.home), before);

  const old = legacy_home(t, { room_draft: true });
  const view = await owner_documents(old.home, { action: 'document_read', room: 'room-a' });
  assert.deepEqual(view.branches.list.map(branch => [branch.name, branch.from, branch.rooms]), [['main', '', []], ['房间-room-a', 'main', ['room-a']]]);
  assert.deepEqual(view.room_branch, { room: 'room-a', branch: '房间-room-a', explicit: true });
  assert.equal(view.documents.strategy, old.strategy);
  const branch = await owner_documents(old.home, { action: 'document_read', branch: '房间-room-a' });
  assert.equal(branch.documents.strategy, old.strategy + '\n本房间一行');
  assert.equal(branch.documents.version, 2);
  const history = await owner_documents(old.home, { action: 'document_history', branch: '房间-room-a' });
  const [migration, ...earlier] = history.document_history.versions;
  assert.match(migration.summary, /迁移自本房间稿第 2 版|Migrated from room draft version 2/);
  assert.deepEqual([migration.version, migration.branch], [2, '房间-room-a']);
  assert.deepEqual(earlier.map(row => [row.version, row.summary, row.branch]), [[2, '房间改标题', '房间-room-a'], [1, '第 1 版', 'main']]);
  assert.deepEqual(rows(old.home), before);
  const again = await owner_documents(old.home, { action: 'document_read' });
  assert.equal(again.branches.list.length, 2);
  assert.equal(JSON.parse(readFileSync(join(old.home, 'launch-settings.json'), 'utf8')).host_experience.room_documents['room-a'].version, 2);
  await assert.rejects(owner_documents(old.home, { action: 'room_enable', room: 'room-a', revision: 'x' }), { code: 'legacy_room_retired' });
});

test('each line traces to the commit that wrote it, and a new branch adds no second history row for its fork version', t => {
  const home = mkdtempSync(join(tmpdir(), 'branch-origin-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = active_state();
  const record = () => record_strategy_version(home, { host_experience: state });
  record();
  const lines = doc(state).strategy.split('\n');
  const card_at = lines.indexOf(LINE) + 1;
  const { id } = propose_document(state, { document: 'strategy', start: card_at, end: card_at, before: LINE, after: LINE + '（卡片）',
    revision: read_documents(state).revision }, { room_id: 'room-a', message_id: 36997, execution_id: 1 });
  const card = branch_view(state).document_proposals.find(row => row.id === id);
  edit_branches(state, { action: 'document_confirm', id, revision: card.revision });
  record();
  const manual_at = lines.length;
  save_branch(state, 'main', doc(state).strategy.split('\n').map((line, index) => index + 1 === manual_at ? line + '（手改）' : line).join('\n'));
  commit_branch(state, 'main');
  record();
  edit_branches(state, { action: 'branch_create', name: '分支', revision: list_revision(state) });
  record();
  save_branch(state, '分支', doc(state, '分支').strategy + '\n分支一行');
  commit_branch(state, '分支');
  record();
  const chain = name => history_chain(state, name);
  assert.deepEqual(document_history(home, chain('分支')).versions.map(row => [row.version, row.branch]), [[4, '分支'], [3, 'main'], [2, 'main'], [1, 'main']]);
  const rows = document_history(home, chain('main')).versions;
  assert.deepEqual(rows.map(row => row.version), [3, 2, 1]);
  const sources = line_sources(line_origins(home, rows), doc(state).committed.strategy);
  const at = line => sources.find(range => range.start <= line && line <= range.end);
  assert.deepEqual(at(card_at), { start: card_at, end: card_at, source: 'card', room_id: 'room-a', message_id: 36997, version: 2 });
  assert.deepEqual(at(manual_at), { start: manual_at, end: manual_at, source: 'manual', version: 3 });
  assert.equal(at(1).source, 'official');
});

test('an annotation of several ranges follows its original text, and a lost range is reported', () => {
  const state = active_state();
  const strategy = doc(state).strategy;
  const at = strategy.split('\n').indexOf(LINE) + 1;
  const { id } = add_annotation(state, { ranges: [{ start: at, end: at }, { start: 1, end: 2 }], note: '这里要再想想' });
  save_branch(state, 'main', '新增一行\n' + strategy);
  commit_branch(state, 'main');
  const moved = list_annotations(state)[0].ranges.map(range => [range.start, range.end]);
  assert.deepEqual(moved, [[at + 1, at + 1], [2, 3]]);
  save_branch(state, 'main', doc(state).strategy.split('\n').filter(line => line !== LINE).join('\n'));
  commit_branch(state, 'main');
  const after = list_annotations(state)[0];
  assert.equal(after.id, id);
  assert.equal(after.ranges[0].start, null);
  assert.equal(after.lost, false);
});

test('a host annotation needs a source message and is capped, MOSS needs neither, and overlapping lines merge', () => {
  const state = active_state();
  const source = { room_id: 'room-a', message_id: 40001 };
  const one = start => ({ ranges: [{ start, end: start }], note: `第 ${start} 行` });
  assert.equal(status_of(() => add_annotation(state, one(1), { author: 'host', source: { room_id: 'room-a' } })), 400);
  for (let start = 1; start <= 10; start++) add_annotation(state, one(start), { author: 'host', source });
  assert.equal(status_of(() => add_annotation(state, one(11), { author: 'host', source })), 409);
  add_annotation(state, one(11), { author: 'moss' });
  assert.equal(add_annotation(state, one(1), { author: 'host', source }).merged, true);
  assert.equal(list_annotations(state).length, 11);
});

test('an assist card runs nothing until the owner approves, runs once on approval and is stale after the branch changes', () => {
  const state = active_state();
  save_branch(state, 'main', doc(state).strategy + '\n待提交一行');
  const card = { tasks: [{ kind: 'commit', branch: 'main', summary: '代办提交' }], reason: '这些改动已确认' };
  const first = propose_assist(state, card).id;
  assert.equal(doc(state).version, 1);
  assert.equal(status_of(() => decide_assist(state, { id: 'forged', decision: 'approve' })), 409);
  decide_assist(state, { id: first, decision: 'approve' });
  assert.equal(doc(state).version, 2);
  assert.equal(status_of(() => decide_assist(state, { id: first, decision: 'approve' })), 409);
  save_branch(state, 'main', doc(state).strategy + '\n又一行');
  const second = propose_assist(state, card).id;
  save_branch(state, 'main', doc(state).strategy + '\n工作区变了');
  assert.equal(status_of(() => decide_assist(state, { id: second, decision: 'approve' })), 409);
  assert.equal(doc(state).version, 2);
});

test('document_save with commit:true on memory commits immediately without committing an uncommitted strategy draft', () => {
  const state = active_state();
  const committed_strategy = doc(state).strategy;
  const strategy_draft = `${committed_strategy}\n未提交的策略行`;
  save_branch(state, 'main', strategy_draft);
  assert.equal(doc(state).dirty.strategy, true);

  edit_branches(state, { action: 'document_save', revision: doc(state).revision, memory: '即时生效〔至 2099-12-31〕', commit: true });
  const after = doc(state);
  assert.equal(after.dirty.memory, false);
  assert.equal(after.dirty.strategy, true);
  assert.equal(after.strategy, strategy_draft);
  assert.equal(delivery_documents(state, 'r1').memory, '即时生效〔至 2099-12-31〕');
  assert.equal(delivery_documents(state, 'r1').strategy, committed_strategy);
});
