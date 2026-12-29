/** Unit tests for side-chat adapter capability declarations, `side_chat_fork`, Grok fallback, and agy locks. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { with_agy_launch_gate, with_agy_slot_lock } from '../runner/adapters/antigravity_cli.mjs';
import { ADAPTERS, side_chat_fork } from '../runner/adapters/index.mjs';
import { adapter_capabilities, ADAPTER_IDS } from '../runner/adapters/profiles.mjs';

test('profiles declare side_chat capability for every adapter', () => {
  const native = new Set(['codex_cli', 'claude', 'codebuddy', 'antigravity_cli', 'grok_cli', 'api']);
  for (const id of ADAPTER_IDS) {
    const expected = native.has(id) ? 'native' : 'portable';
    assert.equal(adapter_capabilities(id).side_chat, expected, `${id} side_chat capability`);
  }
  assert.equal(adapter_capabilities('unknown_adapter').side_chat, 'portable');
});

test('side_chat_fork downgrades unsupported adapters, unknown adapters, and missing session_id to portable', async () => {
  const unknown = await side_chat_fork({ adapter: 'nonexistent' }, 'sess-1');
  assert.deepEqual(unknown, {
    mode: 'portable', session_id: '', fork: null, based_on: 'last_completed_turn', fallback_reason: 'unknown_adapter',
  });

  const portable_only = await side_chat_fork({ adapter: 'trae_cli' }, randomUUID());
  assert.equal(portable_only.mode, 'portable');
  assert.equal(portable_only.session_id, '');
  assert.equal(portable_only.fork, null);
  assert.equal(portable_only.based_on, 'last_completed_turn');
  assert.equal(portable_only.fallback_reason, 'adapter_portable_only');

  const no_session = await side_chat_fork({ adapter: 'grok_cli' }, '');
  assert.equal(no_session.mode, 'portable');
  assert.equal(no_session.session_id, '');
  assert.equal(no_session.fallback_reason, 'missing_session_id');
});

test('side_chat_fork uses native fork on Grok tail and downgrades Grok historical-point fork to portable', async () => {
  const original = randomUUID();
  const tail = await side_chat_fork({ adapter: 'grok_cli' }, original, { executions: [] });
  assert.equal(tail.mode, 'native');
  assert.notEqual(tail.session_id, original);
  assert.deepEqual(tail.fork, { from: original });
  assert.equal(tail.based_on, 'last_completed_turn');
  assert.equal(tail.fallback_reason, '');

  const historical = await side_chat_fork({ adapter: 'grok_cli' }, original, { executions: [22] });
  assert.deepEqual(historical, {
    mode: 'portable',
    session_id: '',
    fork: null,
    based_on: 'last_completed_turn',
    fallback_reason: 'rewind_execute_unsupported',
  });
});

test('side_chat_fork catches thrown errors and held_by_other_process lock conflicts', async t => {
  const orig_branch = ADAPTERS.grok_cli.session.branch;
  t.after(() => { ADAPTERS.grok_cli.session.branch = orig_branch; });

  ADAPTERS.grok_cli.session.branch = async () => { throw new Error('session held_by_other_process (pid 1234)'); };
  const locked = await side_chat_fork({ adapter: 'grok_cli' }, randomUUID());
  assert.equal(locked.mode, 'portable');
  assert.equal(locked.fallback_reason, 'held_by_other_process');

  ADAPTERS.grok_cli.session.branch = async () => { throw new Error('SQLITE_BUSY: database is locked'); };
  const busy = await side_chat_fork({ adapter: 'grok_cli' }, randomUUID());
  assert.equal(busy.mode, 'portable');
  assert.match(busy.fallback_reason, /SQLITE_BUSY/);
});

test('side_chat_fork works on antigravity_cli and trims only clearly empty trailing step payloads', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-side-chat-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const session_id = randomUUID();
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${session_id}.db`);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)');
  db.prepare('INSERT INTO trajectory_meta VALUES (?,?)').run('trajectory', session_id);
  db.prepare('INSERT INTO steps VALUES (?,?)').run(0, Buffer.from('hello'));
  db.prepare('INSERT INTO steps VALUES (?,?)').run(1, Buffer.from('world'));
  db.prepare('INSERT INTO steps VALUES (?,?)').run(2, Buffer.alloc(0));
  db.prepare('INSERT INTO steps VALUES (?,?)').run(3, null);
  db.close();

  const forked = await side_chat_fork({ adapter: 'antigravity_cli' }, session_id, { home, env: {} });
  assert.equal(forked.mode, 'native');
  assert.equal(forked.based_on, 'last_completed_turn');
  assert.equal(forked.fallback_reason, '');
  assert.ok(forked.session_id && forked.session_id !== session_id);

  const copy = new DatabaseSync(join(dir, `${forked.session_id}.db`), { readOnly: true });
  try {
    assert.deepEqual(copy.prepare('SELECT idx FROM steps ORDER BY idx').all().map(r => r.idx), [0, 1]);
    assert.equal(copy.prepare('SELECT cascade_id FROM trajectory_meta').get().cascade_id, forked.session_id);
  } finally { copy.close(); }
});

test('with_agy_slot_lock serializes same session FIFO and releases after errors', async () => {
  const order = [];
  const p1 = with_agy_slot_lock('s1', async () => {
    order.push('s1-1-start');
    await delay(25);
    order.push('s1-1-end');
    throw new Error('boom');
  });
  const p2 = with_agy_slot_lock('s1', async () => {
    order.push('s1-2-start');
    order.push('s1-2-end');
    return 'ok';
  });
  await assert.rejects(p1, /boom/);
  assert.equal(await p2, 'ok');
  assert.deepEqual(order, ['s1-1-start', 's1-1-end', 's1-2-start', 's1-2-end']);
});

test('with_agy_launch_gate serializes concurrent cold launches FIFO', async () => {
  const order = [];
  const run = (label, ms) => with_agy_launch_gate(async () => {
    order.push(`${label}-start`);
    await delay(ms);
    order.push(`${label}-end`);
    return label;
  });
  const results = await Promise.all([run('a', 25), run('b', 10), run('c', 5)]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end', 'c-start', 'c-end']);
});
