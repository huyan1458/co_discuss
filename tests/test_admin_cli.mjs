import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { admin_cli, panel_client } from '../runner/admin_cli.mjs';
import { create_panel } from '../runner/admin_panel.mjs';
import { owner_key_file } from '../runner/entry_client.mjs';

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(t) {
  const data = mkdtempSync(join(tmpdir(), 'admin-room-'));
  const previous = process.env.DISCUSS_SERVICE_HOME;
  process.env.DISCUSS_SERVICE_HOME = data;
  const registry = join(data, 'notify', 'moss-windows.json');
  const read = () => JSON.parse(readFileSync(registry, 'utf8'));
  const write = value => {
    mkdirSync(join(data, 'notify'), { recursive: true });
    writeFileSync(registry, JSON.stringify(value));
  };
  const window = { channel: 'telegram', chat_id: '123' };
  const rooms = [
    { id: 'group-1', title: 'Design', archived: false, system_kind: 'steward_group', window, share_link: 'private' },
    { id: 'r2', title: 'Review', archived: false, system_kind: '' },
    { id: 'old', title: 'Past', archived: true, system_kind: 'steward_private' },
  ];
  const calls = [];
  const site = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push([req.method, req.url, raw && JSON.parse(raw)]);
    assert.equal(req.headers['x-codiscuss-local'], '1');
    assert.equal(req.headers['x-discussion-token'], undefined);
    if (req.url === '/api/rooms') return res.end(JSON.stringify({ rooms }));
    const [, , , id, action] = req.url.split('/');
    const row = rooms.find(r => r.id === id);
    if (!row || row.pinned) {
      res.statusCode = row ? 409 : 404;
      return res.end(JSON.stringify({ error: row ? 'pinned' : 'missing' }));
    }
    if (row.rebound) write({ 'telegram:123': { room: 'new', enabled: true } });
    if (action === 'archive') row.archived = true;
    else if (action === 'delete') rooms.splice(rooms.indexOf(row), 1);
    else assert.fail(req.url);
    res.end(JSON.stringify(action === 'archive' ? row : { id, deleted: true }));
  });
  const key = 'test-panel-key';
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(done => probe.close(done));
  const panel = create_panel({ data, key, port });
  t.after(() => {
    for (const server of [panel, site]) { server.close(); server.closeAllConnections(); }
    if (previous === undefined) delete process.env.DISCUSS_SERVICE_HOME;
    else process.env.DISCUSS_SERVICE_HOME = previous;
    rmSync(data, { recursive: true, force: true });
  });
  writeFileSync(join(data, 'local-settings.json'), JSON.stringify({ port: await listen(site) }));
  await listen(panel, port);
  writeFileSync(join(data, 'admin-panel.json'), JSON.stringify({ port, key, pid: process.pid }));
  const run = (...args) => admin_cli(['room', ...args, '--data', data], { print() {} });
  return { data, run, call: await panel_client(data), calls, rooms, registry, read, write, port };
}

test('room list reads the site without a registry and projects only directory fields', async t => {
  const { run, calls, registry } = await fixture(t);
  assert.deepEqual((await run('list', '--kind', 'steward_group')).rooms, [
    { id: 'group-1', title: 'Design', archived: false, system_kind: 'steward_group', window: { channel: 'telegram', chat_id: '123' } },
  ]);
  assert.deepEqual(calls[0], ['GET', '/api/rooms', '']);
  assert.equal((await run('list')).rooms.length, 2);
  assert.equal((await run('list', '--kind', 'free')).rooms[0].id, 'r2');
  assert.equal((await run('list', '--archived')).rooms.length, 3);
  await assert.rejects(run('list', '--kind', 'typo'), { status: 400 });
  assert.equal(existsSync(registry), false);
});

test('room destroy needs explicit confirmation at both boundaries and a panel session', async t => {
  const { call, calls, port } = await fixture(t);
  await assert.rejects(admin_cli(['room', 'destroy', 'group-1'], { client: () => assert.fail('opened panel') }), { status: 400 });
  for (const confirm of [undefined, false, 'true', 1])
    await assert.rejects(call('room/destroy', { room: 'group-1', confirm }), { status: 400 });
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/room/destroy`, { method: 'POST' })).status, 401);
  assert.deepEqual(calls, []);
});

test('room commands reject malformed identifiers before site access', async t => {
  const { run, call, calls } = await fixture(t);
  for (const room of ['../x', 'a/b', 'r?x', 'a%2fb', 'a'.repeat(65), '']) {
    await assert.rejects(run('archive', room), { status: 400 });
    await assert.rejects(call('room/destroy', { room, confirm: true }), { status: 400 });
  }
  await assert.rejects(run('destroy', 'group-1', '--account', 'other', '--confirm'), { status: 400 });
  assert.deepEqual(calls, []);
});

test('room commands do not fall back to unsigned requests with a broken owner key', async t => {
  const { data, run, calls } = await fixture(t);
  mkdirSync(dirname(owner_key_file(data)), { recursive: true });
  writeFileSync(owner_key_file(data), '{}');
  await assert.rejects(run('list'));
  assert.deepEqual(calls, []);
});

for (const action of ['archive', 'destroy']) test(`room ${action} disables only matching registrations`, async t => {
  const { run, calls, read, write } = await fixture(t);
  const other = { room: 'r2', enabled: true };
  write({ 'telegram:123': { room: 'group-1', enabled: true, title: 'Design' }, 'telegram:234': other });
  const result = await run(action, 'group-1', ...(action === 'archive' ? [] : ['--confirm']));
  assert.equal(action === 'archive' ? result.archived : result.deleted, true);
  assert.deepEqual(calls.at(-1), ['POST', '/api/rooms/group-1/' + (action === 'archive' ? 'archive' : 'delete'), { actor: '用户' }]);
  assert.deepEqual(read(), { 'telegram:123': { room: 'group-1', enabled: false, title: 'Design' }, 'telegram:234': other });
  await run('archive', 'r2');
  assert.deepEqual(read()['telegram:234'], other);
});

test('room operations handle missing registry and subsequent destruction of archived group', async t => {
  const { run, registry } = await fixture(t);
  await run('archive', 'group-1');
  assert.equal((await run('list', '--kind', 'steward_group')).rooms.length, 0);
  assert.equal((await run('destroy', 'group-1', '--confirm')).deleted, true);
  assert.equal(existsSync(registry), false);
});

test('room errors retain site status and reason without disabling the group', async t => {
  const { run, rooms, write, read } = await fixture(t);
  rooms[0].pinned = true;
  write({ 'telegram:123': { room: 'group-1', enabled: true } });
  await assert.rejects(run('destroy', 'group-1', '--confirm'), { status: 409, message: 'pinned' });
  await assert.rejects(run('archive', 'missing'), { status: 404, message: 'missing' });
  assert.equal(read()['telegram:123'].enabled, true);
});

test('room cleanup leaves a newly rebound window enabled', async t => {
  const { run, rooms, write, read } = await fixture(t);
  rooms[0].rebound = true;
  write({ 'telegram:123': { room: 'group-1', enabled: true } });
  await run('destroy', 'group-1', '--confirm');
  assert.deepEqual(read()['telegram:123'], { room: 'new', enabled: true });
});
