import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { codex_profile as codex_permissions } from './permission_fixtures.mjs';
import { codex_cli } from '../runner/adapters/codex_cli.mjs';
import { NO_DESKTOP_VARIABLE } from '../runner/adapters/profiles.mjs';

const TEST_ROOT = fileURLToPath(new URL('../.test-tmp', import.meta.url));
const WINDOWS = { skip: process.platform !== 'win32' };
const not_sent = error => error.delivery_status === 'not_sent';
const normalized = path => realpathSync.native(path).replaceAll('\\', '/');

function fixture(t) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = mkdtempSync(join(TEST_ROOT, 'codex-lending-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const previous = process.env[NO_DESKTOP_VARIABLE];
  delete process.env[NO_DESKTOP_VARIABLE];
  t.after(() => {
    if (previous === undefined) delete process.env[NO_DESKTOP_VARIABLE];
    else process.env[NO_DESKTOP_VARIABLE] = previous;
  });
  const [work, draft, refs, home] = ['project', 'draft', 'shared materials', 'private'].map(name => join(root, name));
  for (const path of [work, draft, refs, home]) mkdirSync(path);
  const config = { adapter: 'codex_cli', executable: 'codex.exe', cwd: work, project_access: 'full' };
  const task = {
    draft_directory: draft, knowledge_directory: home, extra_directories: [{ path: work, access: 'write' }],
    lending: { service_home: home, lender_read_roots: [refs] }, scene: 'lease', widen: { lender_read_roots: [refs] },
    on_process() {},
  };
  return { config, task, draft, refs, home };
}

test('Codex lending grants just drafts and designated read roots, offline and without fallback', t => {
  const { config, task, draft, refs } = fixture(t);
  const { name, args } = codex_permissions(config, task, 'win32');
  assert.ok(name);
  assert.ok(args.includes('windows.sandbox="mxc"'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(args.includes('web_search="disabled"'));
  assert.ok(args.includes('default_permissions=' + JSON.stringify(name)));
  const entries = JSON.stringify(normalized(draft)) + '="write",' + JSON.stringify(normalized(refs)) + '="read"';
  assert.ok(args.includes('permissions.' + name + '={filesystem={' + entries + '},network={enabled=false}}'));
  assert.doesNotMatch(args.join(' '), /:root|extends=|prefer_mxc|bypass|auto_review/);
  const shell = args.find(arg => arg.startsWith('shell_environment_policy='));
  assert.match(shell, /inherit="none"/);
  assert.match(shell, /include_only=\["SYSTEMROOT","TEMP","TMP"\]/);
  assert.notEqual(codex_permissions(config, task, 'win32').name, name);
});

test('The confined scene alone selects confinement and never widens access when no lending data is available', t => {
  const { config, task, draft } = fixture(t);
  delete task.lending;
  delete task.widen;
  const { mxc } = codex_permissions(config, task, 'win32');
  assert.deepEqual(mxc.filesystem, { [normalized(draft)]: 'write' });
  assert.throws(() => codex_permissions(config, task, 'linux'), not_sent);
  process.env[NO_DESKTOP_VARIABLE] = '1';
  assert.throws(() => codex_permissions(config, task, 'win32'), not_sent);
});

test('Invalid roots or unavailable web access fail before delivery, even under full access', t => {
  const { config, task, home, draft } = fixture(t);
  for (const path of [home, draft, join(home, 'missing'), 'relative']) {
    task.widen.lender_read_roots = [path];
    assert.throws(() => codex_permissions(config, task, 'win32'), not_sent);
  }
  task.widen.lender_read_roots = [];
  assert.throws(() => codex_permissions(config, { ...task, draft_directory: '' }, 'win32'), not_sent);
  task.widen.web = 'on';
  assert.throws(() => codex_permissions(config, task, 'win32'), not_sent);
});

test('Ordinary Codex runs keep existing read, auto and full policies without forcing MXC', t => {
  const { config, draft } = fixture(t);
  const ordinary = project_access => codex_permissions({ ...config, project_access }, { draft_directory: draft }, 'win32').args;
  const read = ordinary('read').join(' ');
  assert.match(read, /extends=":read-only".*":root"="read".*network=\{enabled=true\}/);
  assert.doesNotMatch(read, /windows\.sandbox|prefer_mxc/);
  assert.ok(ordinary('auto').includes('approvals_reviewer="auto_review"'));
  assert.deepEqual(ordinary('full'), ['--dangerously-bypass-approvals-and-sandbox']);
});

function fake_child() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0,
  });
}

// Only config/read and a local sandbox command. Never open a thread or start a turn.
function mock_preflight(effective, log, exit = 0, echo = true) {
  return (_exe, args) => {
    const child = fake_child();
    if (args[0] === 'app-server') {
      child.stdin.on('data', data => {
        const { method, id } = JSON.parse(data);
        log.push(method);
        const result = method === 'initialize' ? { userAgent: 'codex/0.177.4' } : { config: effective };
        queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result }) + '\n'));
      });
    } else {
      log.push('sandbox');
      assert.ok(args.includes('windows.sandbox="mxc"'));
      assert.ok(args.includes('sandbox') && args.includes('--include-managed-config'));
      assert.equal(args[args.indexOf('--permission-profile') + 1], effective.default_permissions);
      queueMicrotask(() => {
        if (echo) child.stdout.write(args.at(-1) + '\r\n');
        child.emit('close', exit);
      });
    }
    return child;
  };
}

function preflight_fixture(t) {
  const { config, task, draft, refs } = fixture(t);
  config.project_access = 'auto';
  const invocation = codex_cli.invocation(config, { session_id: 'private' }, task);
  const input = JSON.parse(invocation.input);
  assert.equal(input.thread_id, '');
  assert.equal(input.full, false);
  assert.equal(input.auto, undefined);
  const name = input.permissions;
  const profile = { filesystem: { glob_scan_max_depth: null, [normalized(draft)]: 'write', [normalized(refs)]: 'read' },
    network: { enabled: false } };
  const effective = {
    windows: { sandbox: 'mxc' }, default_permissions: name, permissions: { [name]: profile },
    web_search: 'disabled', approval_policy: 'never',
    shell_environment_policy: { inherit: 'none', include_only: ['SYSTEMROOT', 'TEMP', 'TMP'],
      set: { SYSTEMROOT: process.env.SystemRoot, TEMP: normalized(draft), TMP: normalized(draft) } },
  };
  return { invocation, effective, profile };
}

test('MXC must actually start before the first model call', WINDOWS, async t => {
  const { invocation, effective } = preflight_fixture(t);
  const log = [];
  await invocation.check(mock_preflight(effective, log));
  assert.deepEqual(log, ['initialize', 'config/read', 'sandbox']);
  await assert.rejects(invocation.check(mock_preflight(effective, [], 1)), not_sent);
  await assert.rejects(invocation.check(mock_preflight(effective, [], 0, false)), not_sent);
});

test('Managed overrides cannot widen MXC permissions or silently change sandboxes', WINDOWS, async t => {
  const { invocation, effective, profile } = preflight_fixture(t);
  for (const [object, key, value] of [
    [effective.windows, 'sandbox', 'elevated'], [profile.filesystem, ':root', 'read'],
    [profile, 'extends', ':workspace'], [profile.network, 'enabled', true], [effective, 'web_search', 'live'],
    [effective, 'approval_policy', 'on-request'], [effective.shell_environment_policy, 'include_only', ['*']],
  ]) {
    const original = object[key], log = [];
    object[key] = value;
    await assert.rejects(invocation.check(mock_preflight(effective, log)), not_sent);
    assert.deepEqual(log, ['initialize', 'config/read']);
    if (original === undefined) delete object[key];
    else object[key] = original;
  }
});
