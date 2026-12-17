import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';

import { admin_cli } from '../runner/admin_cli.mjs';
import { authenticate_room_daemon, launch_discussion, room_daemons } from '../runner/discussion_launch.mjs';
import { api, load_config } from '../runner/discussion_runner.mjs';
import { register_room } from '../runner/discussion_service.mjs';
import { member_runtime, process_started } from '../runner/free_runner.mjs';
import { computer_command } from '../runner/relay_channel.mjs';
import { relayed_command, run_launch_command } from '../runner/remote_launch.mjs';
import { destroy_room_daemons } from '../runner/room_destruction.mjs';
import { authorize_daemon, daemon_action, daemon_control, daemon_env, daemon_request, reconcile_daemon, RoomDaemons } from '../runner/room_daemons.mjs';

const exec_file = promisify(execFile);
const MEMBER = 'Codex', ROOM = 'room_a', EXECUTION = 7;
const OWNER_TOKEN = 'o'.repeat(48), MEMBER_TOKEN = 'm'.repeat(48);
const SITE = 'http://127.0.0.1:19987';
const scope = { site: SITE, room_id: ROOM, access: 'full', created_by: MEMBER, created_by_label: 'Member', execution_id: EXECUTION };
const keep_alive = 'console.log("ready"); setInterval(() => {}, 10_000)';

function home_for(t) {
  const root = process.env.TMPDIR || join(process.cwd(), '.test-tmp');
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, 'daemon-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function spec(script, overrides = {}) {
  return { name: 'preview', command: process.execPath, args: ['-e', script], ready_pattern: 'ready', wait_ms: 1800, ...overrides };
}

test('only full and adopted original sessions can start and readonly members only read', () => {
  for (const level of ['read', 'write', 'auto', 'full', 'own']) {
    assert.doesNotThrow(() => authorize_daemon('list', level));
    assert.doesNotThrow(() => authorize_daemon('logs', level));
  }
  for (const level of ['read', 'write', 'auto', 'invalid']) assert.throws(() => authorize_daemon('start', level));
  for (const level of ['full', 'own']) assert.doesNotThrow(() => authorize_daemon('start', level));
  assert.throws(() => authorize_daemon('stop', 'read'));
  assert.throws(() => authorize_daemon('stop_all', 'full'));
  for (const action of ['remove', 'clear']) assert.throws(() => authorize_daemon(action, 'own'));
});

test('child inherits system paths but not member, panel or model credentials', async t => {
  const home = home_for(t), manager = new RoomDaemons(home);
  t.after(() => manager.close());
  const secrets = ['DISCUSS_ACCESS_FILE', 'DISCUSS_ACCESS', 'DISCUSS_ENTRY_KEY_FILE', 'DISCUSS_ADMIN_SETUP_KEY',
    'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'TEST_MODEL_SECRET'];
  const env = { Path: 'ok', ...Object.fromEntries(secrets.map(key => [key, 'fake'])) };
  assert.deepEqual(daemon_env(env), { Path: 'ok' });
  const original = process.env.TEST_MODEL_SECRET;
  process.env.TEST_MODEL_SECRET = 'test-only';
  try {
    const launched = await manager.start(scope, spec(`console.log(JSON.stringify(${JSON.stringify(secrets)}.filter(key => process.env[key]))); ${keep_alive}`));
    assert.equal(launched.ok, true);
    assert.match(manager.logs(manager.find(SITE, ROOM, launched.id)).log, /^\[\]\r?\nready/);
  } finally {
    if (original === undefined) delete process.env.TEST_MODEL_SECRET;
    else process.env.TEST_MODEL_SECRET = original;
    await manager.close();
  }
});

test('ready text spans writes, the log stays bounded, and an immediate crash is visible', async t => {
  const home = home_for(t), manager = new RoomDaemons(home);
  try {
    const active = await manager.start(scope, spec('process.stdout.write("x".repeat(600000) + "\\nre"); setTimeout(() => console.log("ady"), 40); setInterval(() => {}, 3000)'));
    assert.equal(active.ready, true);
    const record = manager.find(SITE, ROOM, active.id);
    const { log, truncated } = manager.logs(record, 1);
    assert.equal(log.trim(), 'ready');
    assert.equal(truncated, true);
    assert.ok(statSync(manager.output_path(active.id)).size <= 512 * 1024);
    assert.ok(manager.live.get(active.id).memory.bytes <= 64 * 1024);
    const failed = await manager.start(scope, spec('console.error("launch failed"); process.exit(42)', { name: 'crash' }));
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.exit_code, 42);
    assert.match(manager.logs(manager.find(SITE, ROOM, failed.id)).log, /launch failed/);
  } finally { await manager.close(); }
});

test('local stop and room deletion reap the running tree, without changing other rooms', async t => {
  const home = home_for(t), manager = new RoomDaemons(home);
  const script = `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{windowsHide:true,stdio:'ignore'}); console.log('ready '+child.pid); setInterval(()=>{},10000)`;
  try {
    const first = await manager.start(scope, spec(script));
    const other = await manager.start({ ...scope, room_id: 'other' }, spec(keep_alive));
    assert.equal(first.ok && other.ok, true);
    const pid = Number(/ready (\d+)/.exec(manager.logs(manager.find(SITE, ROOM, first.id)).log)[1]);
    const started = process_started(pid);
    assert.ok(started);
    await destroy_room_daemons(manager, { site: SITE, room: ROOM });
    for (let attempt = 0; attempt < 30 && process_is_running(pid, started); attempt++) await delay(60);
    assert.equal(process_is_running(pid, started), false);
    assert.deepEqual(manager.list(SITE, ROOM).daemons, []);
    assert.equal(manager.find(SITE, 'other', other.id).status, 'running');
    assert.equal((await daemon_action(manager, { site: SITE, room_id: 'other' }, { action: 'stop', id: other.id })).status, 'stopped');
  } finally { await manager.close(); }
});

test('deleting refuses a running service, and clearing needs the roster revision and keeps running ones', async t => {
  const home = home_for(t), manager = new RoomDaemons(home);
  const owner = { site: SITE, room_id: ROOM };
  try {
    const live = await manager.start(scope, spec(keep_alive));
    const done = await manager.start(scope, spec(keep_alive, { name: 'done' }));
    const gone = await manager.start(scope, spec(keep_alive, { name: 'gone' }));
    const other = await manager.start({ ...scope, room_id: 'other' }, spec(keep_alive));
    assert.equal(live.ok && done.ok && gone.ok && other.ok, true);
    for (const id of [done.id, gone.id, other.id]) await daemon_action(manager, { site: SITE, room_id: id === other.id ? 'other' : ROOM }, { action: 'stop', id });
    for (const id of [live.id, done.id, gone.id]) assert.ok(existsSync(manager.output_path(id)));

    await assert.rejects(daemon_action(manager, owner, { action: 'remove', id: live.id }), /先关闭|Stop this/);
    assert.equal(manager.find(SITE, ROOM, live.id).status, 'running');
    await assert.rejects(daemon_action(manager, scope, { action: 'remove', id: done.id }), /无权|permission/);

    const removed = await daemon_action(manager, owner, { action: 'remove', id: done.id });
    assert.deepEqual(removed.daemons.map(item => item.id).sort(), [live.id, gone.id].sort());
    assert.equal(removed.revision, manager.list(SITE, ROOM).revision);
    assert.equal(existsSync(manager.output_path(done.id)), false);
    assert.equal(JSON.parse(readFileSync(manager.file, 'utf8')).some(item => item.id === done.id), false);

    await assert.rejects(daemon_action(manager, owner, { action: 'clear' }), error => error.code === 'daemon_revision_required' && error.status === 400);
    await assert.rejects(daemon_action(manager, owner, { action: 'clear', revision: removed.revision.replace(/^./, c => c === '0' ? '1' : '0') }),
      error => error.code === 'daemon_revision_conflict' && error.status === 409);
    assert.ok(manager.find(SITE, ROOM, gone.id), 'a refused clear forgets nothing');

    const cleared = await daemon_action(manager, owner, { action: 'clear', revision: removed.revision });
    assert.equal(cleared.removed, 1);
    assert.deepEqual(cleared.daemons.map(item => [item.id, item.status]), [[live.id, 'running']]);
    assert.equal(existsSync(manager.output_path(gone.id)), false);
    assert.ok(existsSync(manager.output_path(live.id)));
    assert.equal(manager.find(SITE, 'other', other.id).status, 'stopped', 'clearing one room leaves other rooms');
    assert.deepEqual(new RoomDaemons(home).in_scope(SITE, ROOM).map(item => item.id), [live.id], 'the cleared roster is persisted');
  } finally { await manager.close(); }
});

function process_is_running(pid, started) {
  if (process.platform === 'win32') return process_started(pid) === started;
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return state.status === 0 && !state.stdout.trim().startsWith('Z') && process_started(pid) === started;
}

test('startup converts a stale ledger to stopped without killing a reused PID', t => {
  const home = home_for(t);
  const manager = new RoomDaemons(home);
  const record = { id: '6d0bd697-98a0-4207-805d-a51711219e3a', site: SITE, room_id: ROOM, pid: 90002, process_started: 'old', status: 'running' };
  manager.records = [record, { ...record, id: 'bd0bd697-98a0-4207-805d-a51711219e3a', pid: 90003, process_started: 'same' }];
  manager.save();
  const killed = [];
  const restored = new RoomDaemons(home, { started: pid => pid === 90003 ? 'same' : 'new', terminate: pid => killed.push(pid) });
  assert.deepEqual(killed, [90003]);
  assert.equal(reconcile_daemon(restored.records[0], () => 'old', () => assert.fail()), false);
  assert.deepEqual(JSON.parse(readFileSync(manager.file, 'utf8')).map(row => row.status), ['stopped', 'stopped']);
});

test('room and total caps count only running daemons', async t => {
  const home = home_for(t), manager = new RoomDaemons(home, { spawn_process() { assert.fail('must not spawn at capacity'); } });
  manager.records = Array.from({ length: 5 }, (_, number) => ({ site: SITE, room_id: ROOM, status: 'running', name: String(number) }));
  await assert.rejects(manager.start(scope, spec(keep_alive)), /上限|limit/);
  manager.records = Array.from({ length: 15 }, (_, number) => ({ site: SITE, room_id: String(number), status: 'running' }));
  await assert.rejects(manager.start(scope, spec(keep_alive)), /上限|limit/);
});

test('admin refuses members of hosted accounts but serves members of the administrator own instance', async t => {
  const home = home_for(t), credential = join(home, 'test-member.json');
  writeFileSync(credential, JSON.stringify({ site: SITE, room: ROOM, member: MEMBER, token: MEMBER_TOKEN }));
  const args = ['--data', home, '--room', 'other-room', 'daemon', 'stop-all'];
  const refusal = /托管账号的房间成员不能使用管理命令|Room members of a hosted account cannot run admin commands/;
  const previous = process.env.DISCUSS_SERVICE_HOME;
  t.after(() => { if (previous === undefined) delete process.env.DISCUSS_SERVICE_HOME; else process.env.DISCUSS_SERVICE_HOME = previous; });
  process.env.DISCUSS_SERVICE_HOME = `${home}-alice`;
  await assert.rejects(admin_cli([...args, `--access-file=${credential}`], {
    client: () => assert.fail('the panel key must not be read'),
  }), refusal);
  await assert.rejects(exec_file(process.execPath, ['runner/codiscuss.mjs', 'admin', ...args],
    { env: { ...process.env, DISCUSS_ACCESS_FILE: credential } }), error => error.code === 1 && refusal.test(error.stderr));
  process.env.DISCUSS_SERVICE_HOME = home;
  let reached = false;
  await assert.rejects(admin_cli(['--data', home, 'status', `--access-file=${credential}`], {
    client: () => { reached = true; throw new Error('panel offline'); },
  }), /panel offline/);
  assert.equal(reached, true, 'the administrator own rooms can run admin commands, e.g. update after a release');
});

test('admin stop-all sends the scoped roster revision without silently retrying a conflict', async t => {
  const home = home_for(t), calls = [];
  const conflict = Object.assign(new Error('stale'), { status: 409 });
  const client = async () => async (path, request) => {
    calls.push([path, request]);
    if (request.action === 'list') return { revision: 'snapshot' };
    throw conflict;
  };
  await assert.rejects(admin_cli(['--data', home, 'daemon', 'stop-all', '--room', ROOM], { client }), conflict);
  assert.deepEqual(calls, [['daemon', { action: 'list', room_id: ROOM }],
    ['daemon', { action: 'stop_all', room_id: ROOM, revision: 'snapshot' }]]);
  const old_client = async () => async (_path, request) => {
    assert.equal(request.action, 'list', 'a previous-version service cannot receive an unversioned stop');
    return { daemons: [] };
  };
  await assert.rejects(admin_cli(['--data', home, 'daemon', 'stop-all'], { client: old_client }),
    /先读取后台服务列表|include its revision/);
});

test('admin remove sends the id and admin clear reads the roster revision first', async t => {
  const home = home_for(t), calls = [];
  const client = async () => async (path, request) => {
    calls.push([path, request]);
    return request.action === 'list' ? { revision: 'snapshot' } : { ok: true };
  };
  await admin_cli(['--data', home, 'daemon', 'remove', 'abc', '--room', ROOM], { client, print: () => {} });
  await admin_cli(['--data', home, 'daemon', 'clear', '--room', ROOM], { client, print: () => {} });
  assert.deepEqual(calls, [['daemon', { action: 'remove', room_id: ROOM, id: 'abc', lines: undefined }],
    ['daemon', { action: 'list', room_id: ROOM }], ['daemon', { action: 'clear', room_id: ROOM, revision: 'snapshot' }]]);
  await assert.rejects(admin_cli(['--data', home, 'daemon', 'remove'], { client }), /用法|Usage/);
});

async function room_fixture(t, home) {
  const permissions = { tier: 'full', actual: 'full', execution: 'dispatched', restricted: false };
  const server = createServer((request, response) => {
    const owner = request.headers['x-discussion-token'] === OWNER_TOKEN;
    const action = request.url.split('/').at(-1);
    const active_member = { name: MEMBER, label: 'Managed member', access: 'runner', status: 'active' };
    const body = action === 'guest' ? { phase: permissions.restricted ? 'active' : 'closed', mode: 'conservative' }
      : action === String(EXECUTION) ? { status: permissions.execution, member: MEMBER, lease_until: Math.floor(Date.now() / 1000) + 120 }
        : action === 'inbox' ? {} : { free: { members: [active_member] }, labels: { [MEMBER]: 'Managed member' } };
    response.writeHead(owner ? 200 : 403, { 'Content-Type': 'application/json' }).end(JSON.stringify(owner ? body : { error: 'denied' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const site = `http://127.0.0.1:${server.address().port}`, path = join(home, 'room.json');
  const saved = { site, room: ROOM, cwd: home, token: OWNER_TOKEN, data_directory: join(home, 'runtime'),
    participants: { [MEMBER]: { adapter: 'codex_cli', executable: process.execPath, project_access: 'full' } },
    members: { [MEMBER]: { token: MEMBER_TOKEN } } };
  writeFileSync(path, JSON.stringify(saved));
  const config = register_room(home, path);
  const task = join(member_runtime(config, MEMBER), `free-${EXECUTION}.task.json`);
  const update = (input = {}) => {
    Object.assign(permissions, input);
    saved.participants[MEMBER].project_access = permissions.tier;
    writeFileSync(path, JSON.stringify(saved));
    writeFileSync(task, JSON.stringify({ member: MEMBER, project_access: permissions.actual, execution_id: EXECUTION }));
  };
  update();
  return { site, update, member: { site, room: ROOM, member: MEMBER, token: MEMBER_TOKEN, execution_id: EXECUTION } };
}

test('room-daemons action and relayed command share owner checks and cannot start a program', async t => {
  const home = home_for(t);
  const manager = new RoomDaemons(home);
  const { site, update, member } = await room_fixture(t, home);
  const stop = await daemon_control(home, manager, input => authenticate_room_daemon(home, input));
  try {
    const req = (action, extra = {}) => daemon_request(home, { action, member_access: member, ...extra });
    const body = { site, room_id: ROOM, token: OWNER_TOKEN };
    for (const tier of ['read', 'write', 'auto']) {
      update({ tier, actual: tier });
      await assert.rejects(req('start', { spec: spec(keep_alive) }));
      assert.deepEqual((await req('list')).daemons, []);
    }
    update({ tier: 'full', actual: 'write' });
    await assert.rejects(req('start', { spec: spec(keep_alive) }), 'an in-flight write task is not promoted by editing the current profile');
    update({ actual: 'full', restricted: true });
    await assert.rejects(req('start', { spec: spec(keep_alive) }));
    update({ restricted: false });
    await assert.rejects(room_daemons(home, { ...body, action: 'start' }));
    await assert.rejects(room_daemons(home, { ...body, token: MEMBER_TOKEN, action: 'list' }), /403/);

    const access_file = join(home, 'test-member.json'), spec_file = join(home, 'start.json');
    writeFileSync(access_file, JSON.stringify(member));
    writeFileSync(spec_file, JSON.stringify(spec(keep_alive)));
    const launched = JSON.parse((await exec_file(process.execPath, ['runner/codiscuss.mjs', 'daemon', 'start', '--file', spec_file],
      { env: { ...process.env, DISCUSS_SERVICE_HOME: home, DISCUSS_ACCESS_FILE: access_file } })).stdout);
    assert.equal(launched.ok, true);
    update({ execution: 'done' });
    assert.equal((await req('list')).daemons[0].pid, launched.pid, 'daemon survives the execution and CLI exit');
    const relay = relayed_command(site, 'room-daemons', { ...body, action: 'logs', id: launched.id, access_file, site: 'https://example.invalid' });
    assert.deepEqual([relay.command, relay.input.site, relay.input.access_file], ['room-daemons', site, undefined]);
    assert.match((await room_daemons(home, relay.input)).log, /ready/);
    assert.equal((await daemon_request(home, { action: 'list', room_id: ROOM }, { admin: true })).daemons[0].id, launched.id);
    const { revision } = await room_daemons(home, { ...body, action: 'list' });
    assert.equal((await room_daemons(home, { ...body, action: 'stop_all', revision })).stopped, 1);
    assert.equal((await room_daemons(home, { ...body, action: 'list' })).daemons[0].status, 'stopped');
  } finally { await stop(); }
  assert.equal(existsSync(join(home, 'room-daemons-endpoint.json')), false);
  await assert.rejects(daemon_request(home, { action: 'list' }));
});

async function python_site(home) {
  const script = 'import sys; from backend.server import DiscussionServer,init_database; '
    + 'init_database(sys.argv[1],seed=False); server=DiscussionServer(("127.0.0.1",0),sys.argv[1],local_launch=True); '
    + 'print(server.server_port,flush=True); server.serve_forever()';
  const child = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-u', '-c', script, join(home, 'site.sqlite3')],
    { windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  const first = await Promise.race([once(child.stdout, 'data').then(([data]) => Number(String(data).trim())),
    closed.then(() => { throw new Error(errors); })]);
  return { site: `http://127.0.0.1:${first}`, async close() { child.kill(); await closed; } };
}

test('the Python local room-daemons route checks its browser and forwards every owner action', async t => {
  const home = home_for(t);
  const { site, close } = await python_site(home);
  const manager = new RoomDaemons(home);
  const cleanup = await daemon_control(home, manager, input => authenticate_room_daemon(home, input));
  try {
    const result = await launch_discussion(home, { site, entry: 'web', cwd: home,
      participants: { [MEMBER]: { adapter: 'codex_cli', executable: process.execPath } },
      room: { title: 'Daemon route integration', mode: 'free', host: MEMBER, members: [MEMBER],
        limits: { max_rounds: 3, max_minutes: 15 }, submission_id: 'daemon-room-route' } },
    { start_service: async () => ({ running: true }) });
    const saved = JSON.parse(readFileSync(result.config_path, 'utf8'));
    saved.participants[MEMBER].project_access = 'full';
    writeFileSync(result.config_path, JSON.stringify(saved));
    const config = load_config(result.config_path);
    const room_id = config.room;
    const post = async (body, headers = { 'X-CoDiscuss-Local': '1' }) => {
      const response = await fetch(`${site}/api/local/room-daemons`, { method: 'POST', body: JSON.stringify({ room_id, ...body }),
        headers: { 'Content-Type': 'application/json', ...headers } });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await post({ action: 'list' }, {})).status, 403);
    assert.equal((await post({ action: 'start', spec: spec(keep_alive) })).status, 400);
    assert.equal((await post({ action: 'list', token: 'x'.repeat(48) })).status, 400);
    await api(config, '/messages', { author: '用户', text: 'Start a preview', submission_id: 'daemon-route-preview' });
    const member = (await api(config, '')).free.members[0];
    const execution = await api(config, '/executions', { member_id: member.id, client_id: 'daemon-test-run' });
    const task = join(member_runtime(config, MEMBER), `free-${execution.id}.task.json`);
    writeFileSync(task, JSON.stringify({ member: MEMBER, project_access: 'full', execution_id: execution.id }));
    const member_access = { site, room: room_id, member: MEMBER, token: config.members[MEMBER].token, execution_id: execution.id };
    const start = options => daemon_request(home, { action: 'start', member_access, spec: spec(keep_alive, options) });
    const first = await start({});
    const original = await post({ action: 'list' });
    assert.equal(original.status, 200);
    assert.equal(typeof original.body.revision, 'string');
    const second = await start({ name: 'second' });
    assert.equal(first.ok && second.ok, true);
    const missing = await post({ action: 'stop_all' });
    assert.deepEqual([missing.status, missing.body.code], [400, 'daemon_revision_required']);
    const stale = await post({ action: 'stop_all', revision: original.body.revision });
    assert.deepEqual([stale.status, stale.body.code], [409, 'daemon_revision_conflict']);
    assert.ok(stale.body.error);
    assert.deepEqual(manager.list(site, room_id).daemons.map(item => item.status), ['running', 'running'],
      'a stale revision cannot stop either the listed daemon or the later daemon');
    await api(config, '/stop', {});
    assert.deepEqual(manager.list(site, room_id).daemons.map(item => item.status), ['running', 'running'],
      'stopping all AI executions does not stop room daemons');
    const listed = await post({ action: 'list' });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.daemons.map(item => item.id), [second.id, first.id]);
    assert.match((await post({ action: 'logs', id: first.id })).body.log, /ready/);
    const initial_home = process.env.DISCUSS_SERVICE_HOME;
    process.env.DISCUSS_SERVICE_HOME = home;
    try {
      writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(site).port) }));
      const relay = request => run_launch_command({
        ...computer_command(home, 'https://paired.example', 'room-daemons', { room_id, ...request }), device: 'paired-test',
      });
      const remote = await relay({ action: 'logs', id: first.id });
      assert.equal(remote.status, 200, JSON.stringify(remote.body));
      assert.match(remote.body.log, /ready/);
      const remote_missing = await relay({ action: 'stop_all' });
      assert.deepEqual([remote_missing.status, remote_missing.body.code], [400, 'daemon_revision_required']);
      const remote_stale = await relay({ action: 'stop_all', revision: original.body.revision });
      assert.deepEqual([remote_stale.status, remote_stale.body.code], [409, 'daemon_revision_conflict']);
      assert.deepEqual(manager.list(site, room_id).daemons.map(item => item.status), ['running', 'running']);
    } finally {
      if (initial_home === undefined) delete process.env.DISCUSS_SERVICE_HOME;
      else process.env.DISCUSS_SERVICE_HOME = initial_home;
    }
    const stopped = await post({ action: 'stop', id: first.id });
    assert.equal(stopped.body.status, 'stopped');
    assert.notEqual(stopped.body.revision, listed.body.revision);
    const stopped_all = await post({ action: 'stop_all', revision: stopped.body.revision });
    assert.equal(stopped_all.body.stopped, 1);
    assert.notEqual(stopped_all.body.revision, stopped.body.revision);
    assert.equal(stopped_all.body.revision, (await post({ action: 'list' })).body.revision);
    const removed = await post({ action: 'remove', id: first.id });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(removed.body.daemons.map(item => item.id), [second.id]);
    process.env.DISCUSS_SERVICE_HOME = home;
    try {
      const relay = request => run_launch_command({
        ...computer_command(home, 'https://paired.example', 'room-daemons', { room_id, ...request }), device: 'paired-test',
      });
      const remote_stale = await relay({ action: 'clear', revision: stopped_all.body.revision });
      assert.deepEqual([remote_stale.status, remote_stale.body.code], [409, 'daemon_revision_conflict']);
      const remote_clear = await relay({ action: 'clear', revision: removed.body.revision });
      assert.equal(remote_clear.status, 200, JSON.stringify(remote_clear.body));
      assert.deepEqual([remote_clear.body.removed, remote_clear.body.daemons], [1, []]);
    } finally {
      if (initial_home === undefined) delete process.env.DISCUSS_SERVICE_HOME;
      else process.env.DISCUSS_SERVICE_HOME = initial_home;
    }
  } finally {
    await cleanup();
    await close();
  }
});
