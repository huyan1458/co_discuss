import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { owner_documents } from '../runner/discussion_launch.mjs';
import { document_view, read_documents } from '../runner/experience_documents.mjs';
import { delivery_documents, edit_rooms, ensure_official_base, moss_merge, official_update, room_document_view, room_merge_view } from '../runner/experience_rooms.mjs';

const status_of = action => { try { action(); } catch (error) { return error.http_status; } return 0; };
const official_of = () => document_view({ documents: { version: 1, strategy: '## 通用', memory: '' } }).documents.official;
const edited = (text, from, to) => text.replace(from, to);

function stale_official_state() {
  const official = official_of();
  const mine = edited(official, '### 自己做还是派出去', '### 自己做还是派出去（房主改）');
  const base_text = official.split('\n').filter(line => line !== '### 自己做还是派出去').join('\n');
  return { documents: { version: 1, strategy: mine, memory: '', created_at: '2026-12-16T00:00:00.000Z', summary: 'v1',
    follows_official: false, official_base: 'oldbase0', official_base_text: base_text } };
}

function suggest(state) {
  const request = edit_rooms(state, { action: 'merge_request', revision: read_documents(state).revision });
  const read = moss_merge(state, { action: 'merge_read', scope: 'global' });
  const line = read.mine_text.split('\n').findIndex(row => row.startsWith('### 自己做还是派出去（房主改）')) + 1;
  moss_merge(state, { action: 'merge_propose', scope: 'global', revision: read.revision, items: [
    { kind: 'rewrite', start: line, end: line, before: read.mine_text.split('\n')[line - 1], after: '### 自己做还是派出去（官方新版）', reason: '官方改了标题' }] });
  return request;
}

test('a modified owner strategy with a newer official text merges by revision, keeps its base and refuses stale choices', () => {
  const state = stale_official_state();
  assert.equal(official_update(state).pending, true);
  assert.deepEqual(suggest(state), { wake: { scope: 'global', room: '' } });
  assert.deepEqual(edit_rooms(state, { action: 'merge_request', revision: read_documents(state).revision }), {});
  const update = official_update(state);
  assert.equal(update.suggestion.status, 'ready');
  const stale = structuredClone(state);
  stale.documents.strategy += '\n房主又改了一行';
  assert.equal(status_of(() => edit_rooms(stale, { action: 'merge_apply', revision: update.suggestion.revision, items: ['i0'] })), 409);
  assert.equal(stale.documents.version, 1);
  edit_rooms(state, { action: 'merge_apply', revision: update.suggestion.revision, items: ['i0'] });
  assert.equal(state.documents.version, 2);
  assert.ok(state.documents.summary.includes(update.id));
  assert.match(state.documents.strategy, /官方新版/);
  assert.equal(official_update(state).pending, false);
});

test('declining a merge hides it until the next official version, and an unmodified strategy follows the official text', () => {
  const state = stale_official_state();
  edit_rooms(state, { action: 'merge_dismiss', revision: official_update(state).revision });
  assert.equal(official_update(state).pending, false);
  const follower = { documents: { version: 3, strategy: '## 旧官方稿', memory: '', follows_official: true } };
  assert.equal(read_documents(follower).strategy, official_of());
  assert.equal(official_update(follower).pending, false);
  const legacy = { documents: { version: 1, strategy: official_of(), memory: '' } };
  assert.equal(ensure_official_base(legacy), true);
  assert.equal(legacy.documents.follows_official, true);
});

test('a room draft is used by that room alone and merges back into the global strategy by revision', () => {
  const state = { documents: { version: 4, strategy: official_of(), memory: '记忆〔至 2099-01-01〕' } };
  edit_rooms(state, { action: 'room_enable', room: 'room-a', revision: read_documents(state).revision });
  assert.equal(delivery_documents(state, 'room-b').version, 4);
  assert.equal(delivery_documents(state, 'room-a').version, 1);
  const room = () => room_document_view(state, 'room-a');
  const own = edited(room().strategy, '### 自己做还是派出去', '### 自己做还是派出去（本房间）');
  edit_rooms(state, { action: 'document_save', room: 'room-a', revision: room().revision, strategy: own });
  assert.equal(room().version, 2);
  const merge = room_merge_view(state, { room: 'room-a' });
  assert.equal(merge.items.length, 1);
  const stale = structuredClone(state);
  stale.documents.version = 5;
  assert.equal(status_of(() => edit_rooms(stale, { action: 'room_merge_apply', room: 'room-a', revision: merge.revision, items: ['i0'] })), 409);
  edit_rooms(state, { action: 'room_merge_apply', room: 'room-a', revision: merge.revision, items: ['i0'] });
  assert.equal(state.documents.version, 5);
  assert.match(state.documents.strategy, /本房间/);
  assert.equal(room().update.pending, false);
  assert.equal(room().global_changed, false);
  assert.equal(room().base_version, 5);
  edit_rooms(state, { action: 'room_disable', room: 'room-a', revision: room().revision });
  assert.equal(delivery_documents(state, 'room-a').version, 5);
  assert.equal(state.room_documents['room-a'].version, 2);
});

test('a room draft is saved to a version history of its own, apart from the global history', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-draft-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const first = await owner_documents(home, { action: 'document_read' });
  await owner_documents(home, { action: 'document_save', revision: first.documents.revision, strategy: first.documents.strategy });
  const global = await owner_documents(home, { action: 'document_read' });
  const enabled = await owner_documents(home, { action: 'room_enable', room: 'room-a', revision: global.documents.revision });
  assert.equal(enabled.room_document.enabled, true);
  const saved = await owner_documents(home, { action: 'document_save', room: 'room-a', revision: enabled.room_document.revision,
    strategy: enabled.room_document.strategy + '\n本房间一行', summary: '房间改标题' });
  assert.equal(saved.room_document.version, 2);
  const room_history = await owner_documents(home, { action: 'document_history', room: 'room-a' });
  assert.deepEqual(room_history.document_history.versions.map(row => [row.version, row.summary, row.scope]),
    [[2, '房间改标题', 'room'], [1, room_history.document_history.versions[1].summary, 'room']]);
  const global_history = await owner_documents(home, { action: 'document_history' });
  assert.deepEqual(global_history.document_history.versions.map(row => row.version), [1]);
  assert.equal(global_history.documents.version, 1);
});
