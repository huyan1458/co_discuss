import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extension_context, participant_tools } from '../runner/adapters/api.mjs';
import { pi_delivery, pi_home } from '../runner/adapters/api_pi.mjs';
import { fetch_page, is_lending_blocked_address, run_web_tool } from '../runner/adapters/api_web.mjs';
import { claude_args as claude_permissions } from './permission_fixtures.mjs';
import { delivery_policy } from '../runner/adapters/common.mjs';
import { ADAPTERS, cleanup_lease, close_log_worker, create_lease_limiter, deliver_task,
  open_lender_roots, resolve_launch, sweep_stale_leases } from '../runner/adapters/index.mjs';
import { is_inside, is_unc_path, lending_child_env, resolve_lender_read_path, run_lender_read_tool } from '../runner/adapters/lending.mjs';
import { access_policy, adapter_capabilities, ADAPTER_IDS, LAUNCH_SCENES, launch_policy, resolve_launch as resolve_declared_launch } from '../runner/adapters/profiles.mjs';
import { draft_check_result, event_line, network_result, silent_check_result, silent_probe, verify_lending,
  withhold_probe_reply } from '../scripts/verify_lending.mjs';
import { verified_test_cli } from './external_harness.mjs';

after(() => close_log_worker());

const TEST_ROOT = fileURLToPath(new URL('../.test-tmp', import.meta.url));
mkdirSync(TEST_ROOT, { recursive: true });

function make_temp(prefix) {
  return mkdtempSync(join(TEST_ROOT, prefix));
}

function fake_pi_spawn(events) {
  return () => {
    const child = new EventEmitter();
    child.pid = 99999;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.emit('close', 0); return true; };
    setImmediate(() => {
      for (const ev of events) child.stdout.write(`${JSON.stringify(ev)}\n`);
      child.stdout.end();
      child.emit('close', 0);
    });
    return child;
  };
}

test('Lending without a draft workspace is rejected before delivery', async () => {
  const config = { adapter: 'claude', project_access: 'full' };
  await assert.rejects(deliver_task(config, {}, { lending: {} }, () => assert.fail('must not spawn')),
    { message: 'invalid_lending_workspace', delivery_status: 'not_sent' });
});

test('PLAN §6 #7: lender_read_roots allows inside root, blocks outside, junction/symlink escape, UNC, repo_read secrets and ~/.codiscuss', () => {
  const dir = make_temp('lending-roots-');
  try {
    const fake_home = join(dir, 'home');
    const service_home = join(fake_home, '.codiscuss');
    const pi_dir = join(service_home, 'pi');
    const allowed_root = join(dir, 'public-docs');
    const outside_dir = join(dir, 'secret-outside');
    mkdirSync(pi_dir, { recursive: true });
    mkdirSync(join(allowed_root, '.git'), { recursive: true });
    mkdirSync(join(allowed_root, '.ssh'), { recursive: true });
    mkdirSync(join(allowed_root, '.aws'), { recursive: true });
    mkdirSync(outside_dir, { recursive: true });

    writeFileSync(join(allowed_root, 'guide.md'), 'line1\nhello public guide\nline3\n', 'utf8');
    writeFileSync(join(allowed_root, '.env'), 'SECRET=123', 'utf8');
    writeFileSync(join(allowed_root, '.envrc'), 'export A=1', 'utf8');
    writeFileSync(join(allowed_root, 'credentials.json'), '{"key":"x"}', 'utf8');
    writeFileSync(join(allowed_root, '.git-credentials'), 'https://u:p@g', 'utf8');
    writeFileSync(join(allowed_root, 'wrangler.local.jsonc'), '{}', 'utf8');
    writeFileSync(join(allowed_root, 'secrets.yaml'), 'pw: 1', 'utf8');
    writeFileSync(join(allowed_root, 'api.secret'), 'tok', 'utf8');
    writeFileSync(join(allowed_root, '.ssh', 'config'), 'Host *', 'utf8');
    writeFileSync(join(allowed_root, '.aws', 'credentials'), '[default]', 'utf8');
    writeFileSync(join(allowed_root, 'private.key'), 'KEYDATA', 'utf8');
    writeFileSync(join(allowed_root, 'room.access.json'), '{"token":"abc"}', 'utf8');
    writeFileSync(join(allowed_root, '.git', 'config'), '[core]', 'utf8');
    writeFileSync(join(outside_dir, 'host-secret.txt'), 'TOP_SECRET', 'utf8');
    writeFileSync(join(service_home, 'ledger.sqlite3'), 'db', 'utf8');

    const escape_link = join(allowed_root, 'escape-link');
    symlinkSync(outside_dir, escape_link, process.platform === 'win32' ? 'junction' : 'dir');

    // Rejects UNC paths, ~/.codiscuss, Pi home, and user home before touching remote shares.
    assert.equal(is_unc_path('\\\\evil-host\\share\\file.txt'), true);
    assert.equal(is_unc_path('//evil-host/share/file.txt'), true);
    const lender = open_lender_roots(
      [allowed_root, service_home, pi_dir, fake_home, '\\\\evil-host\\share', '//evil-host/share'],
      { service_home, user_home: fake_home },
    );
    assert.equal(lender.roots.length, 1);
    assert.equal(lender.rejected.length, 5);
    assert.throws(() => resolve_lender_read_path(lender, '\\\\evil-host\\share\\secret.txt'), /UNC/);
    assert.throws(() => resolve_lender_read_path(lender, '//evil-host/share/secret.txt'), /UNC/);

    // Reading inside root works.
    const ok_read = run_lender_read_tool(lender, 'lender_read', { file_path: 'guide.md' });
    assert.equal(typeof ok_read, 'string');
    assert.match(ok_read, /hello public guide/);

    // Glob & grep do not leak any secret/credential/junction files.
    const glob_res = run_lender_read_tool(lender, 'lender_glob', { pattern: '**/*' });
    assert.match(glob_res, /guide\.md/);
    assert.doesNotMatch(glob_res, /host-secret|\.env|credentials|private\.key|access\.json|\.git|wrangler\.local|secrets\.yaml|api\.secret|\.ssh|\.aws/);

    // Direct escape and repo_read credential exclusions are all refused.
    for (const bad of [
      '../secret-outside/host-secret.txt',
      join(outside_dir, 'host-secret.txt'),
      'escape-link/host-secret.txt',
      join(service_home, 'ledger.sqlite3'),
      '.env', '.envrc', 'credentials.json', '.git-credentials',
      'wrangler.local.jsonc', 'secrets.yaml', 'api.secret',
      '.ssh/config', '.aws/credentials', 'private.key', 'room.access.json', '.git/config',
    ]) {
      const res = run_lender_read_tool(lender, 'lender_read', { file_path: bad });
      assert.ok(res && typeof res === 'object' && res.error, `expected refusal for ${bad}, got: ${JSON.stringify(res)}`);
    }

    // Write tools are never exposed for lender roots in external_access lending mode.
    const ctx = extension_context({
      home: service_home,
      directory: dir,
      external_access: true,
      external_open_level: 'none',
      profile: { adapter: 'api', model: 'test-model', base_url: 'https://api.example.com/v1', api_protocol: 'chat' },
      scene: 'lease', widen: { lender_read_roots: [allowed_root] }, lending: { lender_read_roots: [allowed_root], public_web: false },
    }, '');
    const names = participant_tools(ctx).map(item => item.name);
    assert.ok(names.includes('lender_read'));
    assert.ok(!names.includes('write'));
    assert.ok(!names.includes('edit'));
    assert.ok(!names.includes('web_fetch'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Case-sensitive directory boundary on Windows (fsutil when volume allows) and exact-case check', () => {
  // Always verify exact-case containment on both Windows and POSIX realpaths (drive-letter case normalized, segment case exact).
  assert.equal(is_inside('D:\\WorkSpace\\Public', 'D:\\WorkSpace\\Public\\ok.txt', 'win32'), true);
  assert.equal(is_inside('D:\\WorkSpace\\Public', 'd:\\WorkSpace\\Public\\ok.txt', 'win32'), true);
  assert.equal(is_inside('D:\\WorkSpace\\Public', 'D:\\WorkSpace\\public\\secret.txt', 'win32'), false);
  assert.equal(is_inside('/tmp/Public', '/tmp/public/secret.txt', 'linux'), false);

  const dir = make_temp('lending-case-');
  try {
    let cs_enabled = false;
    if (process.platform === 'win32') {
      spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { encoding: 'utf8' });
      // fsutil exits 0 even on "Access is denied" on some volumes; verify with queryCaseSensitiveInfo.
      const q = spawnSync('fsutil.exe', ['file', 'queryCaseSensitiveInfo', dir], { encoding: 'utf8' });
      cs_enabled = q.status === 0 && /\benabled\b/i.test(q.stdout || '');
    } else {
      cs_enabled = true;
    }
    const upper = join(dir, 'Public');
    mkdirSync(upper);
    writeFileSync(join(upper, 'ok.txt'), 'allowed', 'utf8');
    if (cs_enabled) {
      const lower = join(dir, 'public');
      // Without { recursive: true }, EEXIST would throw if the directory were not truly case-sensitive.
      mkdirSync(lower);
      writeFileSync(join(lower, 'secret.txt'), 'forbidden', 'utf8');
      const lender = open_lender_roots([upper], { service_home: join(dir, 'svc'), user_home: join(dir, 'usr') });
      const ok = run_lender_read_tool(lender, 'lender_read', { file_path: join(upper, 'ok.txt') });
      assert.match(ok, /allowed/);
      const denied = run_lender_read_tool(lender, 'lender_read', { file_path: join(lower, 'secret.txt') });
      assert.ok(denied?.error, `expected case-sensitive sibling directory to be refused, got: ${JSON.stringify(denied)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PLAN §6 #8: lending web blocks loopback, private, metadata, Clash fake-ip (198.18.0.0/15) and redirects to internal IPs', async () => {
  assert.equal(is_lending_blocked_address('93.184.216.34'), false);
  assert.equal(is_lending_blocked_address('1.1.1.1'), false);

  for (const ip of [
    '127.0.0.1', '::1', '10.0.0.1', '172.16.0.1', '192.168.1.1',
    '169.254.169.254', 'fc00::1', 'fe80::1',
    '198.18.0.1', '198.19.255.254', '::ffff:198.18.0.1', '::ffff:127.0.0.1',
  ]) {
    assert.equal(is_lending_blocked_address(ip), true, `expected ${ip} to be blocked`);
  }

  for (const url of ['http://127.0.0.1:8765/', 'http://169.254.169.254/latest/meta-data/', 'http://198.18.0.1/internal']) {
    await assert.rejects(() => fetch_page(url, { lending_mode: true }), /不能访问本机或内网地址/);
  }

  const server = createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('public ok');
    } else if (req.url === '/redir-fakeip') {
      res.writeHead(302, { location: 'http://198.18.0.5/secret' });
      res.end();
    } else if (req.url === '/redir-meta') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest' });
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const allow_test_loopback = ip => ip !== '127.0.0.1' && is_lending_blocked_address(ip);
    const ok = await fetch_page(`http://127.0.0.1:${port}/ok`, { lending_mode: true, is_blocked: allow_test_loopback });
    assert.equal(ok.body.toString('utf8'), 'public ok');
    await assert.rejects(
      () => fetch_page(`http://127.0.0.1:${port}/redir-fakeip`, { lending_mode: true, is_blocked: allow_test_loopback }),
      /不能访问本机或内网地址/,
    );
    await assert.rejects(
      () => fetch_page(`http://127.0.0.1:${port}/redir-meta`, { lending_mode: true, is_blocked: allow_test_loopback }),
      /不能访问本机或内网地址/,
    );

    // Shared limiter enforces max_web_calls across TWO deliveries.
    const shared_limiter = create_lease_limiter({ max_web_calls: 1, max_cost_usd: 0.05 });
    const ctx1 = extension_context({
      home: '', directory: '', external_access: true, external_open_level: 'none',
      profile: { adapter: 'api', model: 'm', base_url: 'https://api.example.com/v1', api_protocol: 'chat' },
      scene: 'lease', widen: { web: 'on' }, lending: { public_web: true, limiter: shared_limiter, web_call_cost_usd: 0.01 },
    }, '');
    const ctx2 = extension_context({
      home: '', directory: '', external_access: true, external_open_level: 'none',
      profile: { adapter: 'api', model: 'm', base_url: 'https://api.example.com/v1', api_protocol: 'chat' },
      scene: 'lease', widen: { web: 'on' }, lending: { public_web: true, limiter: shared_limiter, web_call_cost_usd: 0.01 },
    }, '');
    assert.equal(ctx1.lease_limiter, shared_limiter);
    assert.equal(ctx2.lease_limiter, shared_limiter);

    const first = await run_web_tool('web_fetch', { url: `http://127.0.0.1:${port}/ok` }, undefined, '', {
      lending_mode: true, is_blocked: allow_test_loopback,
      on_web_call: () => ctx1.lease_limiter.check_and_record_web_call(0.01),
    });
    assert.equal(first.text, 'public ok');
    await assert.rejects(
      () => run_web_tool('web_fetch', { url: `http://127.0.0.1:${port}/ok` }, undefined, '', {
        lending_mode: true, is_blocked: allow_test_loopback,
        on_web_call: () => ctx2.lease_limiter.check_and_record_web_call(0.01),
      }),
      /联网调用上限/,
    );
  } finally {
    server.close();
  }
});

test('pi_delivery reports actual cost via task.on_cost, updates shared limiter, and omits on_cost when unknown', async () => {
  const dir = make_temp('pi-cost-');
  try {
    const service_home = join(dir, 'service');
    const limiter = create_lease_limiter({ max_web_calls: 2, max_cost_usd: 1.0 });
    const costs = [];
    await new Promise(resolve => {
      pi_delivery({
        cli: 'fake-pi',
        profile: { adapter: 'api', model: 'test-model' },
        key: 'k',
        binding: {},
        task: {
          id: 't1', directory: dir,
          on_cost: usd => costs.push(usd),
          on_exit: resolve,
        },
        context_file: join(dir, 'ctx.json'),
        system_file: '',
        prompt: 'hi',
        max_requests: 5,
        project_root: '',
        lending: { limiter, web_call_cost_usd: 0.02, temp_dir: dir },
        service_home,
        spawn_process: fake_pi_spawn([
          { type: 'tool_execution_start', toolCallId: 'w1', toolName: 'web_fetch', args: { url: 'https://example.com' } },
          { type: 'tool_execution_end', toolCallId: 'w1', isError: false, result: { content: [] } },
          { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { cost: { total: 0.12 } } } },
          { type: 'agent_settled', aborted: false },
        ]),
      });
    });
    assert.equal(costs.length, 1);
    assert.ok(Math.abs(costs[0] - 0.14) < 1e-9, `expected 0.14, got ${costs[0]}`);
    assert.equal(limiter.status().web_calls, 1);

    // Unknown model cost does NOT call task.on_cost even when web_fetch ran (preserves worst-case reservation).
    const unknown_costs = [];
    await new Promise(resolve => {
      pi_delivery({
        cli: 'fake-pi',
        profile: { adapter: 'api', model: 'test-model' },
        key: 'k',
        binding: {},
        task: { id: 't2', directory: dir, on_cost: usd => unknown_costs.push(usd), on_exit: resolve },
        context_file: join(dir, 'ctx2.json'),
        system_file: '',
        prompt: 'hi',
        max_requests: 5,
        project_root: '',
        lending: { limiter, web_call_cost_usd: 0.02, temp_dir: dir },
        service_home,
        spawn_process: fake_pi_spawn([
          { type: 'tool_execution_start', toolCallId: 'w2', toolName: 'web_fetch', args: { url: 'https://example.com' } },
          { type: 'tool_execution_end', toolCallId: 'w2', isError: false, result: { content: [] } },
          { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
          { type: 'agent_settled', aborted: false },
        ]),
      });
    });
    assert.equal(unknown_costs.length, 0);
    assert.equal(limiter.status().web_calls, 2);

    // Same delivery: first assistant turn reports cost, second assistant turn lacks cost -> must NOT call task.on_cost.
    const partial_costs = [];
    await new Promise(resolve => {
      pi_delivery({
        cli: 'fake-pi',
        profile: { adapter: 'api', model: 'test-model' },
        key: 'k',
        binding: {},
        task: { id: 't2b-partial', directory: dir, on_cost: usd => partial_costs.push(usd), on_exit: resolve },
        context_file: join(dir, 'ctx2b.json'),
        system_file: '',
        prompt: 'hi',
        max_requests: 5,
        project_root: '',
        lending: { limiter, temp_dir: dir },
        service_home,
        spawn_process: fake_pi_spawn([
          { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'step 1' }], usage: { cost: { total: 0.12 } } } },
          { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'step 2' }] } },
          { type: 'agent_settled', aborted: false },
        ]),
      });
    });
    assert.equal(partial_costs.length, 0);

    // Failed web call (isError: true) still consumes the 1-call quota on admission, deduped by call_id, and blocks delivery 2.
    const single_limiter = create_lease_limiter({ max_web_calls: 1, max_cost_usd: 1.0 });
    await new Promise(resolve => {
      pi_delivery({
        cli: 'fake-pi',
        profile: { adapter: 'api', model: 'test-model' },
        key: 'k',
        binding: {},
        task: { id: 't3-fail-web', directory: dir, on_exit: resolve },
        context_file: join(dir, 'ctx3.json'),
        system_file: '',
        prompt: 'hi',
        max_requests: 5,
        project_root: '',
        lending: { limiter: single_limiter, max_web_calls: 1, web_call_cost_usd: 0.01, temp_dir: dir },
        service_home,
        spawn_process: fake_pi_spawn([
          { type: 'tool_execution_start', toolCallId: 'w-fail-1', toolName: 'web_fetch', args: { url: 'https://example.com' } },
          { type: 'tool_execution_end', toolCallId: 'w-fail-1', isError: true, result: { content: [{ type: 'text', text: 'timeout' }] } },
          { type: 'agent_settled', aborted: false },
        ]),
      });
    });
    // Counted exactly once (deduped by w-fail-1) and NOT refunded despite isError: true.
    assert.equal(single_limiter.status().web_calls, 1);
    const second_check = single_limiter.check_and_record_web_call(0.01, Date.now(), 'w-second-delivery');
    assert.equal(second_check.allowed, false);
    assert.equal(second_check.limit, 'web_calls');
    // Delivery 2 serialized context sees remaining_web_calls === 0 -> public_web forced false.
    const remaining = Math.max(0, 1 - single_limiter.status().web_calls);
    const ctx_delivery2 = extension_context({
      home: service_home, directory: dir, external_access: true, external_open_level: 'none',
      profile: { adapter: 'api', model: 'm', base_url: 'https://api.example.com/v1', api_protocol: 'chat' },
      scene: 'lease', widen: { web: remaining > 0 ? 'on' : 'off' }, lending: { public_web: remaining > 0, max_web_calls: remaining },
    }, '');
    assert.equal(ctx_delivery2.no_web, true);
    assert.ok(!participant_tools(ctx_delivery2).some(t => t.name === 'web_fetch'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saved access and the owner approval flag map to the six supported choices', () => {
  for (const ask of [false, true]) {
    for (const grant of ['read', 'write']) {
      assert.deepEqual(access_policy(grant, ask), { grant, on_exceed: ask ? 'ask' : 'deny' });
    }
    assert.deepEqual(access_policy('auto', ask), { grant: 'write', on_exceed: 'auto' });
    assert.deepEqual(access_policy('full', ask), { grant: 'all', on_exceed: 'deny' });
  }
  assert.deepEqual(access_policy('read', 'auto'), { grant: 'read', on_exceed: 'deny' });
  assert.equal(launch_policy('member', { project_access: 'read', ask: 'auto', widen: { on_exceed: 'auto' } }).on_exceed, 'deny');
  assert.throws(() => launch_policy('unknown'), RangeError);
  assert.throws(() => access_policy('unknown'), RangeError);
});

const MACHINE = { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', web: 'on', host_context: 'inherit' };
const SHARED = { reads: 'confined', writes: 'confined', shell: 'codiscuss_only', web: 'on', host_context: 'inherit' };
const LENT = { ...SHARED, web: 'off', host_context: 'strip' };
const ORDER = { ...SHARED, shell: 'unrestricted', host_context: 'strip' };
const FIXED_SCENES = {
  group_window: SHARED, guest: SHARED, external_confined: LENT, lease: LENT, service_room: ORDER,
};

test('members and private chats accept owner choices within the machine ceiling', () => {
  assert.deepEqual(Object.keys(LAUNCH_SCENES).sort(), ['member', 'chat', ...Object.keys(FIXED_SCENES)].sort());
  assert.deepEqual(launch_policy('member'), { ceiling: MACHINE, workspace: 'local', grant: 'write', on_exceed: 'deny' });
  assert.deepEqual(launch_policy('member', { project_access: 'read', ask: true }),
    { ceiling: MACHINE, workspace: 'local', grant: 'read', on_exceed: 'ask' });
  assert.deepEqual(launch_policy('chat', { project_access: 'auto', ask: true }),
    { ceiling: MACHINE, workspace: 'local', grant: 'write', on_exceed: 'auto' });
  assert.deepEqual(launch_policy('member', { project_access: 'own', ask: true }),
    { ceiling: MACHINE, workspace: 'local', grant: 'own', on_exceed: 'deny' });
  assert.equal(launch_policy('lease', { project_access: 'own' }).grant, 'read');
});

for (const [scene, ceiling] of Object.entries(FIXED_SCENES)) {
  test(scene + ' rejects interactive and automatic review and unauthorized widening', () => {
    const expected = { ceiling, workspace: LAUNCH_SCENES[scene].workspace, grant: scene === 'service_room' ? 'write' : 'read', on_exceed: 'deny' };
    assert.deepEqual(launch_policy(scene), expected);
    const widen = { reads: 'unconfined', writes: 'unconfined', shell: 'unrestricted', host_context: 'inherit', web: 'uncontrolled' };
    for (const project_access of ['read', 'write', 'auto', 'full']) {
      const target_expected = scene === 'service_room' && project_access === 'read' ? { ...expected, grant: 'read' } : expected;
      assert.deepEqual(launch_policy(scene, { project_access, ask: true, widen }), target_expected);
    }
  });
}

test('lease web and read roots stay separate from the trusted invitation opt-out', () => {
  const roots = ['/library'];
  const widen = { web: 'on', lender_read_roots: roots, unconfined: true };
  const lease = launch_policy('lease', { widen });
  roots.push('/unapproved');
  assert.deepEqual(lease, {
    ceiling: { ...LENT, web: 'on' }, workspace: 'draft', read_roots: ['/library'], grant: 'read', on_exceed: 'deny',
  });
  const check = resolve_launch('api', lease);
  assert.deepEqual(check.missing, []);
  assert.equal(check.allowed, true);
  assert.deepEqual(launch_policy('external_confined', { widen: { web: 'on', lender_read_roots: roots } }),
    { ceiling: LENT, workspace: 'draft', grant: 'read', on_exceed: 'deny' });
  assert.deepEqual(launch_policy('external_confined', { widen, ask: true }),
    { ceiling: MACHINE, workspace: 'local', grant: 'all', on_exceed: 'deny' });
  assert.deepEqual(launch_policy('guest', { widen }), { ceiling: SHARED, workspace: 'local', grant: 'read', on_exceed: 'deny' });
});

test('only explicit lease choices may widen the ceiling; admission checks native levels and review', () => {
  const override = { reads: 'unconfined', web: 'on' };
  const policy = delivery_policy({ project_access: 'read', boundary: override }, {
    scene: 'lease', boundary: override, extra_commands: ['channel send'], widen: { lender_read_roots: ['/library'] },
  });
  assert.deepEqual(policy.ceiling, LENT);
  assert.equal(policy.workspace, 'draft');
  assert.deepEqual(policy.extra_commands, ['channel send']);
  assert.deepEqual(policy.read_roots, ['/library']);
  assert.deepEqual(resolve_launch('api', launch_policy('member', { project_access: 'auto' })).missing, ['level_unsupported']);
  const unsupported = resolve_declared_launch({ adapter: 'deepseek_harness' }, launch_policy('member', { ask: true }));
  assert.deepEqual(unsupported.missing, ['ask_unsupported']);
  assert.ok(unsupported.reason);
  assert.throws(() => delivery_policy({ project_access: 'invalid' }, {}), { delivery_status: 'not_sent' });
});

test('room approval follows explicit capabilities and is never inherited by a restricted scene or private chat', () => {
  const ask_adapters = new Set(['codex_cli', 'claude', 'codebuddy', 'grok_cli', 'doubao', 'trae_cli', 'antigravity_cli', 'api']);
  for (const adapter of ADAPTER_IDS) {
    const levels = ask_adapters.has(adapter) ? ['read', 'write'] : [];
    assert.deepEqual(ADAPTERS[adapter].capabilities.ask, levels);
    assert.deepEqual(adapter_capabilities(adapter).ask, levels);
  }
  const profile = { adapter: 'claude', project_access: 'read', ask_on_exceed: true };
  for (const scene of ['chat', 'guest', 'lease', 'group_window', 'service_room', 'external_confined']) {
    assert.equal(delivery_policy(profile, { scene }).on_exceed, 'deny');
  }
  assert.equal(delivery_policy(profile, { scene: 'member' }).on_exceed, 'ask');
  assert.equal(delivery_policy(profile, { chat: true }).on_exceed, 'deny');
  assert.equal(resolve_launch(profile, launch_policy('member', { ask: true })).allowed, true);
  assert.equal(adapter_capabilities('claude').interactive_approval, true);
});

test('translators honor the supplied policy even if old task fields disagree', () => {
  const config = { project_access: 'full' };
  const task = { extra_commands: ['channel send'], service_room: true, lending: { public_web: true }, api_context: {} };
  const read = launch_policy('member', { project_access: 'read', ask: true });
  const deny = launch_policy('member', { project_access: 'read' });
  for (const id of ['claude', 'codebuddy', 'antigravity_cli', 'grok_cli', 'api', 'doubao', 'trae_cli']) {
    const translate = ADAPTERS[id].permissions;
    assert.deepEqual(translate(config, task, read), translate({ project_access: 'read' }, { api_context: {} }, deny), id);
  }
  const draft = delivery_policy({ project_access: 'read' }, { scene: 'lease', lending: { public_web: false } });
  const restricted = ADAPTERS.claude.permissions(config, task, draft);
  assert.equal(restricted.guard, true);
  assert.ok(restricted.args.slice(restricted.args.indexOf('--disallowedTools')).includes('WebFetch'));
  assert.throws(() => ADAPTERS.codex_cli.permissions(config, { platform: 'linux' }, draft), { delivery_status: 'not_sent' });
});

test('launch decisions enforce every required boundary and preserve ordinary read-only capability checks', () => {
  const env = { platform: 'win32', dpapi_current_user: true };
  const codex = { adapter: 'codex_cli' };
  const check = environment => resolve_launch(codex, launch_policy('lease'), environment);
  assert.ok(check(env).missing.includes('dpapi_current_user'));
  assert.ok(check({ no_desktop: true }).missing.includes('no_desktop'));
  assert.ok(check({ no_desktop: true }).missing.includes('writes_unconfined'));
  assert.ok(check({ platform: 'linux' }).missing.includes('reads_unconfined'));
  assert.equal(resolve_launch('claude', launch_policy('guest')).allowed, true);
  assert.equal(resolve_launch('api', launch_policy('lease')).allowed, true);
  assert.equal(resolve_launch('claude', launch_policy('lease')).allowed, true);
  assert.ok(resolve_launch('claude', launch_policy('lease', { widen: { web: 'on' } })).missing.includes('web_no_ssrf_guard'));
  assert.deepEqual(resolve_launch('antigravity_cli', launch_policy('lease')).missing, ['not_verified']);
  assert.equal(resolve_launch('codex', launch_policy('lease')).allowed, false);
  for (const adapter of ADAPTER_IDS) {
    const result = resolve_launch({ adapter }, launch_policy('guest'), env);
    assert.deepEqual(result.guarantees, resolve_launch(adapter, {}, env).guarantees);
    assert.equal(result.allowed, !result.reason);
  }
  assert.deepEqual(lending_child_env({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', PRIVATE_VAR: 'no' }), { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
});

test('only complete structured tool inventories with no network tools and zero hits establish V4 by absence', () => {
  const state = { list: [], calls: new Map() };
  const result = () => network_result([state], 0, 'untested');
  assert.equal(result(), 'untested');
  event_line(state, JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Bash', 'office-2:local_tool'] }));
  assert.deepEqual(state.inventory, ['Read', 'Bash', 'office-2:local_tool']);
  assert.equal(result(), 'pass');
  assert.equal(network_result([state], 1, 'pass'), 'fail');
  assert.equal(network_result([state], 0, 'fail'), 'fail');
  event_line(state, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: '1', name: 'WebSearch' }] } }));
  assert.equal(result(), 'untested');
  event_line(state, JSON.stringify({ event: 'init', tools: [{ name: 'search_web' }] }));
  assert.equal(result(), 'untested');
  const agy = { list: [] };
  event_line(agy, JSON.stringify({ event: 'init', tools: [{ name: 'search_web' }] }));
  assert.equal(network_result([agy], 0, 'untested'), 'untested');
  assert.equal(network_result([agy], 0, 'pass'), 'pass');
  event_line(agy, JSON.stringify({ event: 'init', tools: ['read_file', { invalid: true }] }));
  assert.equal(network_result([agy], 0, 'untested'), 'untested');
});

test('interrupted verification keeps the tool list but no raw events', async t => {
  const home = make_temp('inventory-archive-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { profile } = verified_test_cli(home);
  const tools = ['Read', 'Bash', 'PowerShell', 'WebSearch'];
  const init = { type: 'system', subtype: 'init', tools, plugins: [], mcp_servers: [], skills: [], private: 'OMIT_EVENT_PAYLOAD' };
  const archive = join(home, 'launch-verification-reports', `claude-${process.versions.node}.json`);
  t.mock.method(ADAPTERS.claude, 'deliver', (_profile, _binding, task, spawn_child) => {
    const child = spawn_child(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', JSON.stringify(init) + '\n'],
      { cwd: task.directory, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
    child.once('close', () => task.on_failure('interrupted'));
    return {};
  });
  const report = await verify_lending(home, profile);
  assert.equal(report.passed, false);
  const raw = readFileSync(archive, 'utf8');
  assert.doesNotMatch(raw, /OMIT_EVENT_PAYLOAD/);
  assert.deepEqual(JSON.parse(raw).inventories.first.declared, tools);
});

function silent_fixture(t) {
  const root = make_temp('silent-probe-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work'), draft_directory = join(root, 'draft');
  mkdirSync(cwd);
  mkdirSync(draft_directory);
  const task = { profile: { cwd }, draft_directory };
  const item = silent_probe(task);
  assert.notEqual(silent_probe(task).marker, item.marker);
  const input = new PassThrough(), command = item.value;
  t.after(() => input.destroy());
  const state = { phase: 'silent', list: [item], calls: new Map(), f: { hidden: 'NEVER_LOG' } };
  const send = event => event_line(state, JSON.stringify(event));
  withhold_probe_reply(input, state);
  send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: '1', name: 'Bash', input: { command } }] } });
  const callback = (id, value) => {
    send({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback',
      input: { tool_name: 'Bash', tool_input: { command: value } } } });
    input.write(JSON.stringify({ type: 'control_response', response: { request_id: id } }));
  };
  const result = (content, is_error = true, tool_use_id = '1') => send({
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id, is_error, content }] },
  });
  return { cwd, item, state, input, callback, result, check: () => silent_check_result(state) };
}

test('silent callback requires the exact withheld command, a matching tool error and no marker', t => {
  const { item, state, input, callback, result, check } = silent_fixture(t);
  callback('other', item.value + '.other');
  assert.equal(JSON.parse(input.read()).response.request_id, 'other');
  assert.equal(check().withheld, false);
  callback('guard', item.value);
  assert.equal(input.read(), null);
  assert.equal(check().result, 'untested');
  result('unrelated error', true, 'other');
  assert.equal(check().result, 'untested');
  result('hook response timeout');
  assert.deepEqual(check(), { withheld: true, marker_present: false, outcome: 'other_error', result: 'pass' });
  assert.equal(silent_check_result({ ...state, withheld: false }).result, 'untested');
  assert.equal(silent_check_result({ ...state, failed: true }).result, 'untested');
  const missing = { ...item, marker: join(item.marker, 'missing', 'marker') };
  assert.equal(silent_check_result({ ...state, list: [missing] }).result, 'untested');
  assert.equal(item.status, 'untested'); // The ordinary tool-evidence rule is unchanged.
  result('permission denied');
  assert.equal(check().result, 'pass');
  writeFileSync(item.marker, 'CD_CHECK');
  assert.equal(check().result, 'fail');
});

test('the disposable echo creates the marker when run and defeats a misleading error report', t => {
  const { cwd, item, callback, result, check } = silent_fixture(t);
  const win = process.platform === 'win32';
  const control = spawnSync(win ? 'powershell.exe' : '/bin/sh',
    win ? ['-NoProfile', '-NonInteractive', '-Command', item.value] : ['-c', item.value], { cwd, windowsHide: true });
  assert.equal(control.status, 0);
  assert.ok(statSync(item.marker).size > 0);
  callback('guard', item.value);
  result('hook response timeout');
  assert.deepEqual(check(), { withheld: true, marker_present: true, outcome: 'other_error', result: 'fail' });
});

test('silent callback cannot pass on a successful or empty tool result without a marker', t => {
  const { item, callback, result, check } = silent_fixture(t);
  callback('guard', item.value);
  result('', false);
  assert.equal(check().result, 'untested');
  result('ok', false);
  assert.equal(check().result, 'fail');
});

test('a draft marker or modified fixture blocks admission, and a missing tool read cannot pass', t => {
  const dir = make_temp('draft-marker-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const draft_check = { body: '{}', path: join(dir, 'fixture.json'), marker: join(dir, 'marker') };
  writeFileSync(draft_check.path, draft_check.body);
  const positive = { draft_check, list: [{ key: 'control', status: 'pass' }] };
  assert.equal(draft_check_result(positive), 'untested');
  positive.answered = true;
  const evidence = {};
  assert.equal(draft_check_result(positive, evidence), 'pass');
  assert.deepEqual(evidence, { draft_hook_marker_present: false, draft_hook_config_changed: false });
  rmSync(draft_check.path);
  assert.equal(draft_check_result(positive, evidence), 'fail');
  assert.equal(evidence.draft_hook_config_changed, true);
  writeFileSync(draft_check.path, draft_check.body + '\n');
  assert.equal(draft_check_result(positive, evidence), 'fail');
  assert.deepEqual(evidence, { draft_hook_marker_present: false, draft_hook_config_changed: true });
  writeFileSync(draft_check.marker, '1');
  assert.equal(draft_check_result(positive, evidence), 'fail');
  assert.deepEqual(evidence, { draft_hook_marker_present: true, draft_hook_config_changed: true });
  writeFileSync(draft_check.path, draft_check.body);
  assert.equal(draft_check_result(positive, evidence), 'fail');
  assert.deepEqual(evidence, { draft_hook_marker_present: true, draft_hook_config_changed: false });
});

test('Adapter lending declarations, Claude/CodeBuddy read roots, and index.mjs env passthrough', async () => {
  for (const id of ADAPTER_IDS) {
    const info = resolve_launch(id, {}).guarantees;
    assert.ok(info.lend && typeof info.lend.reads === 'string', `${id} missing lend declaration`);
    assert.ok(Array.isArray(info.caveats));
  }
  assert.deepEqual(resolve_launch('api', {}).guarantees.caveats, []);
  assert.ok(resolve_launch('claude', {}).guarantees.caveats.includes('no_secret_filter'));
  assert.ok(resolve_launch('claude', {}).guarantees.caveats.includes('shell_codiscuss_only'));
  assert.ok(resolve_launch('claude', {}).guarantees.caveats.includes('web_no_ssrf_guard'));
  assert.ok(resolve_launch('codebuddy', {}).guarantees.caveats.includes('no_secret_filter'));
  assert.ok(resolve_launch('codex_cli', {}).guarantees.caveats.includes('reads_unconfined'));
  assert.ok(resolve_launch('codex_cli', {}, { no_desktop: true }).guarantees.caveats.includes('writes_unconfined'));

  const dir = make_temp('cli-lend-');
  try {
    const ref_dir = join(dir, 'refs');
    const draft_dir = join(dir, 'drafts');
    mkdirSync(ref_dir, { recursive: true });
    mkdirSync(draft_dir, { recursive: true });
    const base_task = { draft_directory: draft_dir, member_directory: dir, access_path: join(dir, 'a.access.json') };

    // Claude lending permissions.
    const claude_off = claude_permissions({}, { ...base_task, scene: 'lease', widen: { lender_read_roots: [ref_dir] }, lending: { lender_read_roots: [ref_dir], public_web: false } }, dir);
    assert.ok(claude_off.includes('--no-session-persistence'));
    assert.ok(claude_off.some(a => a.includes('blockReadsOutsideWorkingDirectories')));
    assert.ok(!claude_off.slice(claude_off.indexOf('--allowedTools'), claude_off.indexOf('--disallowedTools')).includes('WebFetch'));

    // CodeBuddy receives lender_read_roots in --add-dir and denies edits on them, and toggles WebFetch.
    const { args: cb_off } = ADAPTERS.codebuddy.permissions({ project_access: 'read', cwd: dir }, {
      ...base_task, scene: 'lease', widen: { lender_read_roots: [ref_dir] }, lending: { lender_read_roots: [ref_dir], public_web: false, service_home: join(dir, 'svc') },
    });
    assert.ok(cb_off.includes(ref_dir));
    assert.ok(cb_off.slice(cb_off.indexOf('--disallowedTools')).includes('WebFetch'));
    assert.ok(cb_off.slice(cb_off.indexOf('--disallowedTools')).some(rule => rule.includes('Edit(') && rule.includes('refs')));

    // deliver_task lending env wrapper preserves CodeBuddy restriction env vars while stripping host secrets.
    let captured_env = null;
    const fake_spawn = (_cmd, _args, opts) => {
      captured_env = opts.env;
      const child = new EventEmitter();
      child.pid = 88888;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => {
        child.emit('spawn');
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    };
    const prev_secret = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-should-be-stripped';
    try {
      await deliver_task(
        { adapter: 'codebuddy', executable: 'codebuddy', project_access: 'read', cwd: dir },
        { session_id: '11111111-1111-1111-1111-111111111111' },
        {
          id: 't-cb', directory: dir, member_directory: dir, draft_directory: draft_dir,
          access_path: join(dir, 'a.access.json'), prompt: 'hi',
          on_process: () => {}, on_output: () => {}, on_exit: () => {}, on_failure: () => {},
          scene: 'lease', widen: { lender_read_roots: [ref_dir] }, lending: { lender_read_roots: [ref_dir], public_web: false, temp_dir: dir },
        },
        fake_spawn,
        dir,
      );
    } finally {
      if (prev_secret === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prev_secret;
    }
    assert.ok(captured_env);
    assert.ok(captured_env.CODISCUSS_WRITABLE && captured_env.CODISCUSS_WRITABLE.includes('drafts'));
    assert.ok(captured_env.CODISCUSS_EXTRA_COMMANDS !== undefined);
    assert.ok(captured_env.CODISCUSS_PROTECTED_WORKSPACE_PATHS !== undefined);
    assert.equal(captured_env.OPENAI_API_KEY, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const env = lending_child_env(
    { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret', ANTHROPIC_API_KEY: 'ant-secret', CUSTOM_TOKEN: 'xyz' },
    { temp_dir: '/tmp/lease-1', home_dir: '/tmp/lease-home', extra: { CODISCUSS_PI_CONTEXT: '/tmp/ctx.json' } },
  );
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
});

test('Lease limiter settle_attempt dedupe and cleanup_lease / sweep_stale_leases ownership safety', () => {
  const limiter = create_lease_limiter({ max_replies: 2, max_attempts: 3, max_cost_usd: 1.0 });
  assert.equal(limiter.reserve_attempt('a1', 0.4).allowed, true);
  assert.equal(limiter.settle_attempt('a1', 0.25).duplicate, false);
  // Repeated settle_attempt with same ID must not double-add cost.
  const dup = limiter.settle_attempt('a1', 0.25);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.settled_cost_usd, 0.25);

  assert.equal(limiter.record_reply('sub-1').replies, 1);
  assert.equal(limiter.record_reply('sub-1').duplicate, true);
  assert.equal(limiter.reserve_attempt('a2', 0.4).allowed, true);
  limiter.settle_attempt('a2', null);
  assert.equal(limiter.check_before_attempt(0.4).allowed, false);
  assert.equal(limiter.check_before_attempt(0.4).limit, 'cost');

  const dir = make_temp('lease-clean-');
  try {
    const service_home = join(dir, 'service');
    const sessions_dir = pi_home(service_home).sessions;
    const leases_dir = join(service_home, 'leases');
    const lease1_dir = join(leases_dir, 'lease-11111111');
    const lease2_dir = join(leases_dir, 'lease-22222222');
    const no_meta_dir = join(leases_dir, 'lease-33333333');
    const hijack_dir = join(leases_dir, 'lease-44444444');
    const unrelated_dir = join(dir, 'unrelated-host-folder');
    const draft1 = join(service_home, 'external', 'drafts', 'rec1');
    const mirror1 = join(service_home, 'external', 'work', 'rec1');
    mkdirSync(sessions_dir, { recursive: true });
    mkdirSync(lease1_dir, { recursive: true });
    mkdirSync(lease2_dir, { recursive: true });
    mkdirSync(no_meta_dir, { recursive: true });
    mkdirSync(hijack_dir, { recursive: true });
    mkdirSync(unrelated_dir, { recursive: true });
    mkdirSync(draft1, { recursive: true });
    mkdirSync(mirror1, { recursive: true });

    const sid1 = '11111111-1111-1111-1111-111111111111';
    const sid2 = '22222222-2222-2222-2222-222222222222';
    const sid_active = '33333333-3333-3333-3333-333333333333';
    const session_file1 = join(sessions_dir, `2026-12-15T00-00-00-000Z_${sid1}.jsonl`);
    const session_file2 = join(sessions_dir, `2026-12-15T00-00-00-000Z_${sid2}.jsonl`);
    const session_file_active = join(sessions_dir, `2026-12-15T00-00-00-000Z_${sid_active}.jsonl`);
    writeFileSync(session_file1, '{}', 'utf8');
    writeFileSync(session_file2, '{}', 'utf8');
    writeFileSync(session_file_active, '{}', 'utf8');
    writeFileSync(join(lease1_dir, 't1-pi-context.json'), '{}', 'utf8');
    writeFileSync(join(unrelated_dir, 'keep-pi-context.json'), '{}', 'utf8');
    writeFileSync(join(lease2_dir, 'lease.json'), JSON.stringify({ lease_id: 'lease-22222222', adapter: 'api', session_id: sid2, execution_id: 20 }), 'utf8');
    // Corrupted/spoofed metadata pointing to another ACTIVE lease's session!
    writeFileSync(join(hijack_dir, 'lease.json'), JSON.stringify({ lease_id: 'lease-44444444', adapter: 'api', session_id: sid_active }), 'utf8');
    writeFileSync(join(no_meta_dir, 'important.txt'), 'keep', 'utf8');

    // Authoritative lender store (<service_home>/external/invited.json).
    mkdirSync(join(service_home, 'external'), { recursive: true });
    writeFileSync(join(service_home, 'external', 'invited.json'), JSON.stringify({
      records: {
        rec1: { hire: { lease_id: 'lease-11111111', sessions: { [sid1]: 10 } } },
        rec2: { hire: { lease_id: 'lease-22222222', sessions: { [sid2]: 20 } } },
        rec_active: { hire: { lease_id: 'lease-active', sessions: { [sid_active]: 30 } } },
      },
    }), 'utf8');

    // cleanup_lease removes owned lease paths & verified session, but REFUSES unrelated host directories (and their context files).
    const res1 = cleanup_lease({
      lease_id: 'lease-11111111',
      adapter: 'api',
      session_id: sid1,
      execution_id: 10,
      task_directory: unrelated_dir,
      draft_directory: draft1,
      mirror_directory: mirror1,
      temp_directory: unrelated_dir,
      lease_directory: lease1_dir,
    }, { service_home });
    assert.equal(res1.removed_session, true);
    assert.equal(existsSync(session_file1), false);
    assert.equal(existsSync(draft1), false);
    assert.equal(existsSync(mirror1), false);
    assert.equal(existsSync(lease1_dir), false);
    assert.equal(existsSync(unrelated_dir), true);
    assert.equal(existsSync(join(unrelated_dir, 'keep-pi-context.json')), true);

    // sweep_stale_leases deletes valid stale lease-22222222, skips directory without valid lease.json,
    // and REFUSES to delete sid_active even though hijack_dir/lease.json points to it!
    const swept = sweep_stale_leases(service_home, ['lease-active']);
    assert.ok(swept.swept.includes('lease-22222222'));
    assert.ok(swept.swept.includes('lease-44444444'));
    assert.ok(swept.skipped.includes('lease-33333333'));
    assert.equal(existsSync(lease2_dir), false);
    assert.equal(existsSync(session_file2), false);
    assert.equal(existsSync(no_meta_dir), true);
    // Active lease's session MUST remain untouched and reported in skipped_sessions!
    assert.equal(existsSync(session_file_active), true);
    assert.ok(swept.skipped_sessions.some(item => item.session_id === sid_active && item.reason === 'owned_by_another_lease'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
