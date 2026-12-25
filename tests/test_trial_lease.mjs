import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import entry_worker from '../backend/entry_worker.mjs';
import { add_account, create_gateway, read_accounts } from '../gateway/gateway.mjs';
import {
  DEFAULT_MAX_LEASES,
  check_lease_request,
  create_lease,
  create_trial_limiter,
  is_trial_path_blocked,
  list_leases,
  register_lease_runtime,
  restore_all_expired,
  restore_lease,
  trial_child_env,
} from '../runner/trial_lease.mjs';

function make_temp(t, prefix = 'codiscuss-trial-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function make_master_demo(base) {
  const dir = join(base, 'master-coupon-ledger');
  mkdirSync(join(dir, '__pycache__'), { recursive: true });
  writeFileSync(join(dir, 'ledger.py'), 'def balance():\n    return 100\n', 'utf8');
  writeFileSync(join(dir, '__pycache__', 'ledger.cpython-311.pyc'), 'pyc', 'utf8');
  return dir;
}

test('concurrent trial leases honor default cap of 10 and isolate coupon-ledger copies', t => {
  const dir = make_temp(t);
  const master_demo = make_master_demo(dir);
  const config = { root: join(dir, 'trial'), master_demo };
  assert.equal(DEFAULT_MAX_LEASES, 10);

  const created = [];
  for (let i = 0; i < 10; i++) {
    const result = create_lease(config, { visitor_label: `v${i}`, now: 1_000 });
    assert.equal(result.ok, true);
    assert.equal(existsSync(join(result.lease.demo_dir, 'ledger.py')), true);
    assert.equal(existsSync(join(result.lease.demo_dir, '__pycache__')), false);
    created.push(result.lease);
  }
  const eleventh = create_lease(config, { visitor_label: 'v10', now: 1_000 });
  assert.equal(eleventh.ok, false);
  assert.equal(eleventh.status, 429);
  assert.equal(eleventh.error, 'trial_capacity_full');

  // Mutating lease 0 must not affect lease 1 or master.
  writeFileSync(join(created[0].demo_dir, 'ledger.py'), 'MODIFIED', 'utf8');
  assert.equal(readFileSync(join(created[1].demo_dir, 'ledger.py'), 'utf8'), 'def balance():\n    return 100\n');
  assert.equal(readFileSync(join(master_demo, 'ledger.py'), 'utf8'), 'def balance():\n    return 100\n');
});

test('management routes are blocked while core room and discussion routes stay open', () => {
  const blocked = [
    '/_panel',
    '/api/admin/users',
    '/api/local/keys',
    '/api/accounts/list',
    '/api/login',
    '/api/local/browse',
    '/api/local/git/clone',
    '/api/moss/status',
    '/api/experience/propose',
    '/api/services',
    '/api/analytics/report',
  ];
  for (const path of blocked) {
    assert.equal(is_trial_path_blocked(path), true, `expected blocked: ${path}`);
  }
  const allowed = [
    '/',
    '/r/abc123',
    '/api/rooms/abc123',
    '/api/rooms/abc123/messages',
    '/api/rooms/abc123/discussion',
    '/api/workflows/list',
  ];
  for (const path of allowed) {
    assert.equal(is_trial_path_blocked(path), false, `expected allowed: ${path}`);
  }
});

test('expired lease rejects new requests and one-click restore cleans residue in order', async t => {
  const dir = make_temp(t);
  const master_demo = make_master_demo(dir);
  const session_root = join(dir, 'cli-sessions');
  const session_file = join(session_root, 'trial-session-1.jsonl');
  mkdirSync(session_root, { recursive: true });
  writeFileSync(session_file, '{"event":"hello"}\n', 'utf8');

  const config = { root: join(dir, 'trial'), master_demo };
  const { lease } = create_lease(config, { visitor_label: 'alice', minutes: 1, now: 1_000 });
  register_lease_runtime(config, lease.id, { room_id: 'room-a1', cli_session: session_file, pid: 424242 });

  // Active lease allows core route, blocks management route.
  assert.equal(check_lease_request(config, lease.id, '/api/rooms/room-a1', 30_000).allowed, true);
  assert.equal(check_lease_request(config, lease.id, '/api/admin/settings', 30_000).status, 403);
  // Expired lease rejects even core routes.
  const expired = check_lease_request(config, lease.id, '/api/rooms/room-a1', 61_000);
  assert.equal(expired.allowed, false);
  assert.equal(expired.status, 410);
  assert.equal(expired.error, 'lease_expired');

  // Dirty the workspace and room directory.
  writeFileSync(join(lease.demo_dir, 'ledger.py'), 'DIRTY', 'utf8');
  writeFileSync(join(lease.rooms_dir, 'temp.db'), 'dirty', 'utf8');

  const steps = [];
  const report = await restore_lease(config, lease.id, {
    now: 62_000,
    session_roots: [session_root],
    cancel_room: async room_id => { steps.push(`cancel:${room_id}`); },
    kill_pid: async pid => { steps.push(`kill:${pid}`); return true; },
    restore_showcase: async () => { steps.push('showcase'); },
  });
  assert.deepEqual(steps, ['cancel:room-a1', 'kill:424242', 'showcase']);
  assert.equal(report.cancelled, true);
  assert.deepEqual(report.killed_pids, [424242]);
  assert.deepEqual(report.removed_sessions, [session_file]);
  assert.equal(existsSync(session_file), false);
  assert.equal(existsSync(join(lease.rooms_dir, 'temp.db')), false);
  assert.equal(readFileSync(join(lease.demo_dir, 'ledger.py'), 'utf8'), 'def balance():\n    return 100\n');
  assert.equal(report.showcase_restored, true);
});

test('restore refuses empty session_roots and UNC paths, and wrappers reuse lending primitives', async t => {
  const dir = make_temp(t);
  const master_demo = make_master_demo(dir);
  const outside_file = join(dir, 'keep-me.jsonl');
  writeFileSync(outside_file, '{"keep":true}\n', 'utf8');

  const config = { root: join(dir, 'trial'), master_demo };
  const { lease } = create_lease(config, { visitor_label: 'guard', now: 1_000 });
  register_lease_runtime(config, lease.id, { cli_session: outside_file });
  assert.throws(() => register_lease_runtime(config, lease.id, { cli_session: '\\\\server\\share\\file' }), /UNC/);

  // Without session_roots whitelist, restore must NOT delete recorded session files.
  const report = await restore_lease(config, lease.id, { now: 2_000 });
  assert.equal(existsSync(outside_file), true);
  assert.deepEqual(report.removed_sessions, []);
  assert.deepEqual(report.skipped_sessions, [outside_file]);

  // trial_child_env strips host secrets and redirects temp dirs to the lease folder.
  const env = trial_child_env(lease, {
    PATH: 'C:\\Windows\\System32',
    OPENAI_API_KEY: 'sk-secret',
    CODISCUSS_PANEL_KEY: 'panel-secret',
  });
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CODISCUSS_PANEL_KEY, undefined);
  assert.equal(env.TEMP, join(lease.base_dir, 'tmp'));

  // create_trial_limiter enforces duration/attempt/reply limits.
  const limiter = create_trial_limiter({ max_replies: 1, max_attempts: 2, max_minutes: 1, started_at: 1_000 });
  assert.equal(limiter.check_before_attempt(0, 30_000).allowed, true);
  assert.equal(limiter.check_before_attempt(0, 61_000).allowed, false);
});

test('restore_all_expired restores only expired leases', async t => {
  const dir = make_temp(t);
  const master_demo = make_master_demo(dir);
  const config = { root: join(dir, 'trial'), master_demo };
  const old_lease = create_lease(config, { visitor_label: 'old', minutes: 1, now: 1_000 }).lease;
  const fresh_lease = create_lease(config, { visitor_label: 'fresh', minutes: 30, now: 1_000 }).lease;

  const reports = await restore_all_expired(config, { now: 120_000 });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].lease_id, old_lease.id);
  const statuses = Object.fromEntries(list_leases(config).map(item => [item.id, item.status]));
  assert.equal(statuses[old_lease.id], 'restored');
  assert.equal(statuses[fresh_lease.id], 'active');
});

test('entry_worker preserves trusted cf-connecting-ip while stripping other cf-* and forwarded headers', async () => {
  let captured_meta = null;
  const env = {
    SHARED_RELAY: '0',
    RELAY: {
      idFromName: () => 'id',
      get: () => ({
        fetch: async (_url, init) => {
          const raw = init.headers['X-Entry-Request'];
          if (raw) captured_meta = JSON.parse(decodeURIComponent(raw));
          return new Response('ok', { status: 200 });
        },
      }),
    },
  };
  const machine = '0'.repeat(32);
  const req = new Request(`https://entry.example.com/_entry/login`, {
    method: 'GET',
    headers: {
      Cookie: `codiscuss_machine=${machine}`,
      'cf-connecting-ip': '203.0.113.42',
      'cf-ray': 'abc-ray',
      'x-forwarded-for': '10.0.0.1',
      'x-real-ip': '10.0.0.2',
    },
  });
  const res = await entry_worker.fetch(req, env);
  assert.equal(res.status, 200);
  const header_map = new Map(captured_meta.headers);
  assert.equal(header_map.get('cf-connecting-ip'), '203.0.113.42');
  assert.equal(header_map.has('cf-ray'), false);
  assert.equal(header_map.has('x-forwarded-for'), false);
  assert.equal(header_map.has('x-real-ip'), false);
});

test('gateway caps login failure map entries and expires stale records', async t => {
  const dir = make_temp(t, 'codiscuss-gw-cap-');
  const data = join(dir, '.codiscuss');
  add_account(data, 'alice', 18999);
  let clock = 1_000_000;
  const gateway = create_gateway({ data, now: () => clock, max_failure_entries: 3 });
  await new Promise(done => gateway.listen(0, '127.0.0.1', done));
  t.after(() => gateway.close());
  const origin = `http://127.0.0.1:${gateway.address().port}`;
  const attempt = async (ip, password = 'wrong') => (await fetch(`${origin}/_entry/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip },
    body: new URLSearchParams({ name: 'alice', password }),
  })).status;

  // Lock 198.51.100.1 after 5 failures (the 6th attempt returns 429).
  for (let i = 0; i < 5; i++) assert.equal(await attempt('198.51.100.1'), 401);
  assert.equal(await attempt('198.51.100.1'), 429);
  // Push 3 more distinct IPs to evict the oldest entry when cap is 3.
  assert.equal(await attempt('198.51.100.2'), 401);
  assert.equal(await attempt('198.51.100.3'), 401);
  assert.equal(await attempt('198.51.100.4'), 401);
  // The evicted IP starts fresh instead of staying locked forever in an unbounded map.
  assert.equal(await attempt('198.51.100.1'), 401);
  // Advancing past TTL expires remaining records too.
  clock += 11 * 60 * 1000;
  assert.equal(await attempt('198.51.100.2'), 401);
});

test('gateway enforces trial route blocking and lease expiry before forwarding to instance', async t => {
  const dir = make_temp(t, 'codiscuss-gw-trial-');
  const data = join(dir, '.codiscuss');
  const trial_root = join(dir, 'trial');
  const master_demo = make_master_demo(dir);
  let clock = 10_000;
  const { lease } = create_lease({ root: trial_root, master_demo }, { visitor_label: 'guest1', minutes: 1, now: clock });

  const hits = [];
  const instance = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise(done => instance.listen(0, '127.0.0.1', done));
  t.after(() => instance.close());

  const guest = add_account(data, 'guest1', instance.address().port);
  const accounts = read_accounts(data);
  accounts.guest1.trial = true;
  accounts.guest1.trial_lease_id = lease.id;
  writeFileSync(join(data, 'gateway-accounts.json'), JSON.stringify(accounts, null, 2));

  const gateway = create_gateway({ data, now: () => clock, trial_root });
  await new Promise(done => gateway.listen(0, '127.0.0.1', done));
  t.after(() => gateway.close());
  const origin = `http://127.0.0.1:${gateway.address().port}`;

  const login = await fetch(`${origin}/_entry/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: 'guest1', password: guest.password }),
  });
  assert.equal(login.status, 303);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

  // Core room route reaches the instance.
  const ok_res = await fetch(`${origin}/api/rooms/abc`, { headers: { Cookie: cookie } });
  assert.equal(ok_res.status, 200);
  assert.deepEqual(hits, ['/api/rooms/abc']);

  // Management routes are blocked right at the gateway and never hit the instance.
  for (const blocked of ['/_panel', '/api/admin/users', '/api/local/keys', '/api/local/browse', '/api/local/git/clone', '/api/moss/status', '/api/experience/propose', '/api/services', '/api/analytics']) {
    const res = await fetch(`${origin}${blocked}`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 403, `expected 403 for ${blocked}`);
    assert.equal((await res.json()).error, 'trial_route_forbidden');
  }
  assert.deepEqual(hits, ['/api/rooms/abc']);

  // Once the lease expires, even core routes are rejected before reaching the instance.
  clock += 61_000;
  const expired_res = await fetch(`${origin}/api/rooms/abc`, { headers: { Cookie: cookie } });
  assert.equal(expired_res.status, 410);
  assert.equal((await expired_res.json()).error, 'lease_expired');
  assert.deepEqual(hits, ['/api/rooms/abc']);
});
