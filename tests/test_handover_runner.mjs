import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { listen_local } from './local_port.mjs';
import { DiscussionStore } from '../runner/discussion_runner.mjs';
import { clear_write_locks, free_task_files, FreeRoomRunner, handover_event_info, write_lock_key } from '../runner/free_runner.mjs';
import { room_handover, room_handover_unlock } from '../runner/discussion_launch.mjs';

async function mock_server(t, handler) {
  const calls = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const url = new URL(request.url, 'http://stub');
    const call = { method: request.method, path: url.pathname, query: url.searchParams, headers: request.headers,
      body: text ? JSON.parse(text) : undefined };
    calls.push(call);
    const reply = await handler(call, calls);
    if (reply === undefined) return;
    const [status, body] = reply;
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body ?? {}));
  });
  await listen_local(server);
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  return { site: `http://127.0.0.1:${server.address().port}`, calls };
}

function temp_dir(t, prefix, cleanup = true) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  if (cleanup) t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function write_registered_config(home, configPath, config) {
  mkdirSync(home, { recursive: true });
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(home, 'rooms.json'), JSON.stringify({ configs: [configPath] }));
}

test('room-handover previews, stages member profiles, calls POST, and restores config on a 409', async t => {
  const directory = temp_dir(t, 'handover-cli-');
  const home = join(directory, 'home'), project = join(directory, 'project');
  mkdirSync(project);
  let postReply = [200, { duplicate: false, message_id: 7, host_id: 2, member_map: { 'Codex-2': 2 },
    stopped_execution_ids: [5], transferred_request_ids: [], review_items: [] }];
  const mock = await mock_server(t, call => {
    if (call.path === '/api/rooms/r1/inbox') return [200, { members: [], executions: [] }];
    if (call.path === '/api/rooms/r1') return [200, { id: 'r1',
      members: [{ id: 1, name: 'Codex', label: '欧包', role: 'host', status: 'active', adapter: 'codex_cli', access: 'runner' }],
      free: { members: [] } }];
    if (call.path === '/api/rooms/r1/handover') {
      if (call.method === 'GET') return [200, { revision: 'rev-1', card_text: 'CARD', card_chars: 4, summary: 'S',
        members: [{ id: 1, name: 'Codex', label: '欧包', status: 'active' }], sources: {}, transfer: [], review: [],
        queued_count: 0, blockers: [] }];
      return postReply;
    }
    return [404, { error: 'not found' }];
  });
  const configPath = join(directory, 'config.json');
  const config = { site: mock.site, room: 'r1', token: 'a'.repeat(64), mode: 'free', api_home: home,
    cwd: project, project_access: 'write', data_directory: join(directory, 'runtime'),
    participants: { Codex: { adapter: 'codex_cli', executable: process.execPath, project_access: 'write', cwd: project } },
    members: { Codex: { token: 'b'.repeat(64), pending: '' } } };
  write_registered_config(home, configPath, config);
  const token = 'a'.repeat(64);

  const preview = await room_handover(home, { site: mock.site, room_id: 'r1', token, preview: true, owner_note: '先别动表' });
  assert.equal(preview.card_text, 'CARD');
  assert.ok(mock.calls.some(call => call.path === '/api/rooms/r1/handover' && call.method === 'GET'
    && call.query.get('owner_note') === '先别动表'));

  const input = { site: mock.site, room_id: 'r1', token, revision: 'rev-1', submission_id: 'sub-12345678',
    retire_ids: [1], host_name: 'Codex-2', cwd: project, owner_note: '只改适配层',
    members: [{ name: 'Codex-2', member_token: 'c'.repeat(64), access: 'runner', session_mode: 'new',
      label: '欧包 2', from_member_id: 1 }],
    participants: { 'Codex-2': { adapter: 'codex_cli', model: 'gpt-5' } } };
  const result = await room_handover(home, input);
  assert.equal(result.message_id, 7);
  const post = mock.calls.findLast(call => call.path === '/api/rooms/r1/handover' && call.method === 'POST');
  assert.deepEqual(post.body.members, [{ name: 'Codex-2', token: 'c'.repeat(64), adapter: 'codex_cli', access: 'runner',
    session_mode: 'new', label: '欧包 2', description: '', from_member_id: 1 }]);
  assert.equal(post.body.host_name, 'Codex-2');
  assert.deepEqual(post.body.retire_ids, [1]);
  assert.equal(post.body.owner_note, '只改适配层');
  const staged = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(staged.participants['Codex-2'].adapter, 'codex_cli');
  assert.equal(staged.participants['Codex-2'].model, 'gpt-5');
  assert.equal(staged.participants['Codex-2'].project_access, 'write');
  assert.equal(staged.participants['Codex-2'].session_id, undefined);
  assert.equal(staged.members['Codex-2'].token, 'c'.repeat(64));
  assert.equal(staged.participants.Codex.project_access, 'write');

  const before = readFileSync(configPath, 'utf8');
  postReply = [409, { error: '房间已有变化，请重新预览交接。', code: 'handover_conflict' }];
  await assert.rejects(room_handover(home, { ...input, submission_id: 'sub-87654321', host_name: 'Codex-3',
    members: [{ name: 'Codex-3', member_token: 'd'.repeat(64), access: 'runner', session_mode: 'new', from_member_id: 1 }] }),
  error => error.status === 409 && error.http_status === 409);
  assert.equal(readFileSync(configPath, 'utf8'), before);
  await assert.rejects(room_handover(home, { ...input, revision: '' }), error => error.http_status === 400);
});

test('handover card text loads once per member and withdrawn cards are skipped', async t => {
  const directory = temp_dir(t, 'handover-inject-', false);
  const project = join(directory, 'project');
  const extra = join(directory, 'extra');
  mkdirSync(project);
  mkdirSync(extra);
  const cards = {
    7: { id: 7, kind: 'handover', text: 'CARD SEVEN', withdrawn: '' },
    8: { id: 8, kind: 'handover', text: 'CARD EIGHT', withdrawn: 'rewound' },
  };
  const mock = await mock_server(t, call => {
    const match = /^\/api\/rooms\/r1\/messages\/(\d+)$/.exec(call.path);
    if (match && cards[match[1]]) return [200, cards[match[1]]];
    return [404, { error: 'not found' }];
  });
  const config = { site: mock.site, room: 'r1', token: 'a'.repeat(64), directory, project: resolve('.'),
    cwd: project, extra_directories: [{ path: extra, access: 'write' }],
    participants: { New: { adapter: 'claude', project_access: 'write', cwd: project },
      Old: { adapter: 'claude', project_access: 'write', cwd: project } },
    members: { New: { token: 'b'.repeat(64) }, Old: { token: 'c'.repeat(64) } } };
  const store = new DiscussionStore(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const runner = new FreeRoomRunner(config, store, async () => ({ status: 'accepted', session_id: 'fresh' }));

  runner.handover_info = { id: '1', message_id: 7, cutoff: 6, stale: false, new_member_names: ['New'], stopped_execution_ids: [] };
  const card = await runner.handover_for_execution({ name: 'New' }, {}, {});
  assert.equal(card.text, 'CARD SEVEN');
  runner.remember_handover_delivered('New', 7);
  const before = mock.calls.length;
  assert.equal(await runner.handover_for_execution({ name: 'New' }, {}, {}), null, 'second delivery does not inject again');
  assert.equal(mock.calls.length, before);
  assert.equal(await runner.handover_for_execution({ name: 'Old' }, {}, {}), null, 'members outside this handover do not get it');

  runner.handover_info = { id: '2', message_id: 8, cutoff: 7, stale: false, new_member_names: ['New2'], stopped_execution_ids: [] };
  assert.equal(await runner.handover_for_execution({ name: 'New2' }, {}, {}), null, 'withdrawn card is not injected');
  const requests = mock.calls.filter(call => call.path === '/api/rooms/r1/messages/8').length;
  assert.equal(await runner.handover_for_execution({ name: 'New2' }, {}, {}), null);
  assert.equal(mock.calls.filter(call => call.path === '/api/rooms/r1/messages/8').length, requests, 'withdrawn card is remembered');

  const task = free_task_files(config, { name: 'New', role: 'host' }, { id: 1, read_until: 0, requests: [{ id: 1, message_id: 7, purpose: 'ask' }] }, {},
    { handover: card, write_lock: true });
  const written = JSON.parse(readFileSync(task.task_path, 'utf8'));
  assert.deepEqual(written.handover, { id: '1', message_id: 7, cutoff: 6 });
  assert.equal(written.write_lock, true);
  assert.equal(written.project_access, 'read');
  assert.equal(task.profile.project_access, 'read');
  assert.ok(written.extra_directories.every(item => item.access === 'read'));
  assert.match(task.prompt, /CARD SEVEN/);
  assert.match(task.prompt, /message view/);
  assert.match(task.prompt, /write-directory protection lock|旧批交接尚未确认停止/);
  assert.match(written.instructions, /CARD SEVEN/);
});

test('a handover with an unstoppable old execution creates a write lock, releases it after close, and recovers after restart', async t => {
  const directory = temp_dir(t, 'handover-lock-', false);
  const project = join(directory, 'project');
  mkdirSync(project, { recursive: true });
  const events = [{ id: 10, at: Date.now(), kind: 'handover.completed', data: { message_id: 7, cutoff_id: 6,
    receipt: { member_map: { New: 2 }, stopped_execution_ids: [50] } } }];
  const mock = await mock_server(t, call => {
    if (call.path === '/api/rooms/r1/inbox') return [200, { members: [{ id: 2, name: 'New', role: 'host', access: 'runner',
      pending: [], chats: [], held_until: 0 }], observers: [], executions: [], archived: false, file_rewinds: [],
      execution_approvals: {}, chat_approval_decisions: {}, room_revision: 'rev1' }];
    if (call.path === '/api/rooms/r1') return [200, { id: 'r1', title: 'Room', latest_id: 7, free: { host_checkin: null },
      members: [], session: null, goal_state: null, speaking_order: { items: [] }, room_revision: 'rev1' }];
    if (call.path === '/api/rooms/r1/events') return [200, { events, members: {}, last_id: 10 }];
    if (call.path === '/api/rooms/r1/executions/50') return [200, { status: 'cancelled' }];
    return [404, { error: 'not found' }];
  });
  const config = { site: mock.site, room: 'r1', token: 'a'.repeat(64), directory, project: resolve('.'), cwd: project,
    api_home: directory, participants: { Old: { adapter: 'codex_cli', executable: process.execPath, project_access: 'write', cwd: project },
      New: { adapter: 'codex_cli', executable: process.execPath, project_access: 'write', cwd: project } },
    members: { Old: { token: 'b'.repeat(64) }, New: { token: 'c'.repeat(64) } } };
  const store = new DiscussionStore(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const runner = new FreeRoomRunner(config, store, async () => ({ status: 'accepted', session_id: 'fresh' }));
  runner.save('Old', { client_id: 'client-50', execution_id: 50, status: 'running', attempts: 0, started: Date.now(), last_renew: Date.now(), error: '' });
  store.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run('delivery:50', JSON.stringify({ stoppable: true, progress: false, ends: false, member: 'Old' }));
  const child = Object.assign(new EventEmitter(), { kill() { this.killed = true; } });
  runner.track('Old', child, 50);
  const lockKey = write_lock_key(project);
  await runner.tick();
  const lock = JSON.parse(store.db.prepare('SELECT value FROM metadata WHERE key=?').get(lockKey)?.value || 'null');
  assert.ok(lock, 'write lock was stored after the old execution failed to stop');
  assert.deepEqual(lock.execution_ids, [50]);
  assert.equal(lock.reason, 'handover_stop_timeout');
  child.emit('close');
  await runner.tick();
  assert.equal(store.db.prepare('SELECT value FROM metadata WHERE key=?').get(lockKey), undefined, 'lock clears after the old process closes');

  // Restart recovery reads the persisted lock and the recorded owner PID/start time.
  store.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run(lockKey, JSON.stringify({ dir: project,
    handover_id: 7, execution_ids: [60], members: [], created_at: Date.now(), reason: 'handover_stop_timeout' }));
  store.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run('owner:60', JSON.stringify({ instance: 'earlier-runner',
    pids: [process.pid], observed_at_by_pid: { [String(process.pid)]: Date.now() + 5000 } }));
  const restarted = new FreeRoomRunner(config, store, async () => ({ status: 'accepted', session_id: 'fresh' }));
  assert.equal(restarted.refresh_write_locks(), false);
  assert.ok(JSON.parse(store.db.prepare('SELECT value FROM metadata WHERE key=?').get(lockKey)?.value || 'null'), 'live inherited process keeps the lock');
  store.db.prepare('UPDATE metadata SET value=? WHERE key=?').run(JSON.stringify({ instance: 'earlier-runner',
    pids: [process.pid], observed_at_by_pid: { [String(process.pid)]: 0 } }), 'owner:60');
  assert.equal(restarted.refresh_write_locks(), true);
  assert.equal(store.db.prepare('SELECT value FROM metadata WHERE key=?').get(lockKey), undefined, 'dead inherited process releases the lock');

  // Owner explicit unlock clears locks without waiting for the old process.
  store.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run(lockKey, JSON.stringify({ dir: project,
    handover_id: 7, execution_ids: [70], members: [], created_at: Date.now(), reason: 'handover_stop_timeout' }));
  const released = restarted.unlock_write_locks();
  assert.equal(released.length, 1);
  assert.equal(released[0].dir, project);
  assert.equal(store.db.prepare('SELECT value FROM metadata WHERE key=?').get(lockKey), undefined);
  assert.deepEqual(clear_write_locks(store.db), []);
});

test('a locked writable member is not started and room-handover-unlock releases the lock', async t => {
  const directory = temp_dir(t, 'handover-block-', false);
  const home = join(directory, 'home'), project = join(directory, 'project');
  mkdirSync(project);
  const mock = await mock_server(t, call => {
    if (call.path === '/api/rooms/r1/inbox') return [200, { members: [{ id: 2, name: 'New', role: 'host', access: 'runner',
      pending: [{ id: 1, message_id: 7, purpose: 'ask' }], chats: [], held_until: 0 }], observers: [], executions: [],
      archived: false, file_rewinds: [], execution_approvals: {}, chat_approval_decisions: {}, room_revision: 'rev1' }];
    if (call.path === '/api/rooms/r1') return [200, { id: 'r1', title: 'Room', latest_id: 7, free: { host_checkin: null, members: [] },
      members: [], session: null, goal_state: null, speaking_order: { items: [] }, room_revision: 'rev1' }];
    if (call.path === '/api/rooms/r1/events') return [200, { events: [], members: {}, last_id: 0 }];
    if (call.path === '/api/rooms/r1/messages') return [200, { messages: [], page: 1, pages: 1, total: 0, remaining: 0, has_more: false }];
    return [404, { error: 'not found' }];
  });
  const configPath = join(directory, 'config.json');
  const config = { site: mock.site, room: 'r1', token: 'a'.repeat(64), mode: 'free', api_home: home,
    cwd: project, project_access: 'write', data_directory: join(directory, 'runtime'), directory: join(directory, 'runtime'),
    participants: { New: { adapter: 'codex', project_access: 'write', cwd: project },
      Safe: { adapter: 'codex_cli', executable: process.execPath, project_access: 'write', cwd: project } },
    members: { New: { token: 'b'.repeat(64), pending: '' }, Safe: { token: 'c'.repeat(64), pending: '' } } };
  write_registered_config(home, configPath, config);
  const store = new DiscussionStore(join(directory, 'runtime'));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run(write_lock_key(project), JSON.stringify({ dir: project,
    handover_id: 7, execution_ids: [99], members: [], created_at: Date.now(), reason: 'handover_stop_timeout' }));
  store.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?,?)').run('owner:99', JSON.stringify({ instance: 'old-runner',
    pids: [process.pid], observed_at_by_pid: { [String(process.pid)]: Date.now() + 5000 } }));
  const runner = new FreeRoomRunner(config, store);
  assert.equal(runner.member_write_blocked({ name: 'New' }), true, 'Codex App cannot be forced read-only');
  assert.equal(runner.member_write_blocked({ name: 'Safe' }), false, 'a CLI member can continue read-only');
  await runner.tick();
  assert.ok(!mock.calls.some(call => call.method === 'POST' && call.path === '/api/rooms/r1/executions'),
    'the locked writable member is not reserved');
  const released = await room_handover_unlock(home, { site: mock.site, room_id: 'r1', token: 'a'.repeat(64) });
  assert.equal(released.count, 1);
  assert.deepEqual(released.released, [project]);
  assert.equal(store.db.prepare('SELECT value FROM metadata WHERE key=?').get(write_lock_key(project)), undefined);
  assert.equal(runner.member_write_blocked({ name: 'New' }), false);
});

test('handover_event_info reads the latest completed handover event and its stopped executions', () => {
  const info = handover_event_info([
    { id: 1, kind: 'handover.completed', data: { message_id: 7, cutoff_id: 6, receipt: { member_map: { Old: 2 }, stopped_execution_ids: [50] } } },
    { id: 2, kind: 'member.changed', data: {} },
  ]);
  assert.deepEqual(info, { id: '1', message_id: 7, cutoff: 6, stale: false, new_member_names: ['Old'], stopped_execution_ids: [50] });
  assert.equal(handover_event_info([]), null);
});

test('handover scan prefers the room view handover record without another request', async () => {
  const info = await FreeRoomRunner.prototype.scan_handover.call({ config: {} }, {
    free: { handover: { id: 5, message_id: 7, cutoff_id: 6, stale: true,
      member_map: { New: 2 }, stopped_execution_ids: [50] } },
  });
  assert.deepEqual(info, { id: '5', message_id: 7, cutoff: 6, stale: true,
    new_member_names: ['New'], stopped_execution_ids: [50] });
});
