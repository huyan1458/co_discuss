import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { codex_cli } from '../runner/adapters/codex_cli.mjs';
import { delivery_policy } from '../runner/adapters/common.mjs';

const TEST_ROOT = fileURLToPath(new URL('../.test-tmp', import.meta.url));

/** Write a fake `codex` app-server script driven by `CODEX_MOCK_SCENARIO` JSON. */
function create_fixture(t) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = mkdtempSync(join(TEST_ROOT, 'codex-approval-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const project = join(root, 'project');
  const draft = join(root, 'draft');
  const readonly_extra = join(root, 'readonly_ref');
  const outside_dir = join(root, 'outside');
  const service_home = join(root, 'service_home');
  const runtime = join(root, 'runtime');
  const codex_home = join(root, 'codex_home');
  for (const dir of [project, draft, readonly_extra, outside_dir, join(service_home, 'api-keys'), runtime, codex_home]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(codex_home, 'config.toml'), '[windows]\nsandbox = "elevated"\n', 'utf8');
  const access_path = join(runtime, 'access.json');
  writeFileSync(access_path, JSON.stringify({ room: 'r1', member: 'm1' }), 'utf8');
  const record_path = join(root, 'records.jsonl');
  const fake_server = join(root, 'fake_codex.mjs');
  writeFileSync(fake_server, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = JSON.parse(process.env.CODEX_MOCK_SCENARIO || '{}');
const record_path = process.env.CODEX_MOCK_RECORD;
const record = entry => appendFileSync(record_path, JSON.stringify(entry) + '\\n');
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');

// Parse -c key=value pairs from argv to echo back effective config.
const argv = process.argv.slice(2);
const overrides = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '-c' && argv[i + 1]) {
    const eq = argv[i + 1].indexOf('=');
    if (eq > 0) overrides[argv[i + 1].slice(0, eq)] = argv[i + 1].slice(eq + 1);
    i++;
  }
}
const unquote = v => typeof v === 'string' && v.startsWith('"') && v.endsWith('"') ? JSON.parse(v) : v;
const default_permissions = unquote(overrides.default_permissions || '');
const approval_policy = unquote(overrides.approval_policy || 'never');
const approvals_reviewer = unquote(overrides.approvals_reviewer || '');
const pending_requests = new Map();
let next_server_id = 100;

function ask_client(method, params) {
  const id = ++next_server_id;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise(resolve => pending_requests.set(id, resolve));
}

async function run_turn(thread_id, turn_id) {
  send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: thread_id, turn: { id: turn_id } } });
  const steps = scenario.steps || [];
  for (const step of steps) {
    if (step.type === 'delay') {
      await new Promise(r => setTimeout(r, step.ms));
    } else if (step.type === 'item') {
      send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: thread_id, turnId: turn_id, item: step.item } });
      if (step.complete !== false) {
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: thread_id, turnId: turn_id, item: { ...step.item, status: 'completed', ...(step.item.type === 'commandExecution' ? { exitCode: 0 } : {}) } } });
      }
    } else if (step.type === 'approval') {
      const response = await ask_client(step.method, { threadId: thread_id, turnId: turn_id, startedAtMs: Date.now(), ...step.params });
      record({ kind: 'approval_result', tag: step.tag || step.method, response });
    } else if (step.type === 'approval_then_resolve') {
      const id = ++next_server_id;
      send({ jsonrpc: '2.0', id, method: step.method, params: { threadId: thread_id, turnId: turn_id, startedAtMs: Date.now(), ...step.params } });
      await new Promise(r => setTimeout(r, step.wait_ms || 30));
      send({ jsonrpc: '2.0', method: 'serverRequest/resolved', params: { threadId: thread_id, requestId: id } });
      record({ kind: 'server_resolved', id });
    }
  }
  send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: thread_id, turn: { id: turn_id, status: 'completed' }, usage: {} } });
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && pending_requests.has(msg.id) && !msg.method) {
    const resolve = pending_requests.get(msg.id);
    pending_requests.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (!msg.method) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-cli/0.178.0' } });
  } else if (msg.method === 'config/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { config: {
      model: 'gpt-5.4', model_provider: 'openai', service_tier: 'default',
      default_permissions,
      permissions: default_permissions ? { [default_permissions]: { raw: overrides['permissions.' + default_permissions] || '' } } : {},
      approval_policy, approvals_reviewer,
    } } });
  } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    record({ kind: msg.method, params: msg.params, argv });
    const tid = msg.params.threadId || 'thread-mock-1';
    send({ jsonrpc: '2.0', id: msg.id, result: {
      thread: { id: tid, path: '' },
      activePermissionProfile: msg.params.permissions ? { id: msg.params.permissions } : null,
      sandbox: { type: msg.params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' },
      approvalPolicy: scenario.echo_approval_policy ?? msg.params.approvalPolicy,
      approvalsReviewer: scenario.echo_approvals_reviewer ?? msg.params.approvalsReviewer,
    } });
  } else if (msg.method === 'turn/start') {
    const turn_id = 'turn-mock-1';
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turn_id } } });
    run_turn(msg.params.threadId, turn_id).catch(err => {
      process.stderr.write(err.stack + '\\n');
      process.exit(1);
    });
  }
});
`, 'utf8');

  const previous_codex_home = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codex_home;
  t.after(() => {
    if (previous_codex_home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous_codex_home;
  });

  function make_spawn(scenario) {
    return (command, args, options) => {
      const env = {
        ...(options.env ?? process.env),
        CODEX_HOME: codex_home,
        CODEX_MOCK_SCENARIO: JSON.stringify(scenario),
        CODEX_MOCK_RECORD: record_path,
      };
      // When codex_cli invokes the real executable (check_codex_permissions), run fake_server via node.
      if (command === fake_server) {
        return spawn(process.execPath, [fake_server, ...args], { ...options, env });
      }
      // When codex_cli invokes codex_bridge.mjs, replace its first argument (codex executable) with a shim?
      // Better: pass a small node wrapper or let codex_bridge spawn `node fake_server`.
      return spawn(command, args, { ...options, env });
    };
  }

  // On Windows, codex_bridge spawns `executable` directly with `shell: false`.
  // Create a `.cmd`? No, `shell: false` cannot spawn `.cmd` directly without cmd.exe, so wrap via `process.execPath`?
  // Wait: codex_bridge does `spawn(executable, ['app-server', ...])`.
  // We can pass `executable = process.execPath` and pass `fake_server` via `NODE_OPTIONS`? No, cleaner:
  // In Windows, `codex_cli.deliver` runs `codex_bridge.mjs <config.executable> ...profile.args`.
  // If we pass `config.executable = process.execPath` and prepend `fake_server` to `app-server`?
  // No, `codex_bridge` literally passes `['app-server', ...]` as argv[0] to `executable`!
  // Let's write a tiny 1-line `.bat`? No, `shell: false` rejects `.bat`.
  // Instead, pass a custom `spawn_process` that intercepts `codex_bridge.mjs`? No, `codex_bridge.mjs` itself calls `spawn(executable, ['app-server', ...])`.
  // How to make `spawn(executable, ['app-server', ...])` run `fake_server` on Windows with `shell: false`?
  // Use `process.execPath` with `NODE_OPTIONS=--import=...`? No, `node app-server ...` would try to open file `app-server`!
  // Create a file literally named `app-server` in `project` (the cwd)! `node app-server ...` runs `<cwd>/app-server`!
  writeFileSync(join(project, 'app-server'), `import(${JSON.stringify('file:///' + fake_server.replaceAll('\\', '/'))});\n`, 'utf8');

  function run_delivery({ config = {}, task = {}, binding = {}, scenario = {}, max_ms } = {}) {
    const events = [];
    const logs = [];
    let resolved = false;
    let delivery;
    let resolve_done;
    const done = new Promise(r => { resolve_done = r; });
    const previous_max = process.env.CODISCUSS_CLI_MAX_MS;
    if (max_ms !== undefined) process.env.CODISCUSS_CLI_MAX_MS = String(max_ms);
    const restore_max = () => {
      if (max_ms === undefined) return;
      if (previous_max === undefined) delete process.env.CODISCUSS_CLI_MAX_MS;
      else process.env.CODISCUSS_CLI_MAX_MS = previous_max;
    };
    const full_config = {
      adapter: 'codex_cli',
      executable: process.execPath,
      cwd: project,
      project_access: 'read',
      ask_on_exceed: true,
      ...config,
    };
    const full_task = {
      id: 1,
      prompt: 'test prompt',
      directory: runtime,
      draft_directory: draft,
      access_path,
      extra_directories: [{ path: readonly_extra, access: 'read' }],
      on_binding() {},
      on_process() {},
      on_output(_path, chunk) { logs.push(String(chunk)); },
      on_activity() {},
      on_note() {},
      on_approval(event) {
        events.push(event);
        task.on_approval?.(event, delivery);
      },
      on_failure(error) {
        if (resolved) return;
        resolved = true;
        restore_max();
        resolve_done({ ok: false, error, events, logs });
      },
      on_exit(denial) {
        if (resolved) return;
        resolved = true;
        restore_max();
        resolve_done({ ok: true, denial, events, logs });
      },
      ...task,
      // Ensure our wrapper around task.on_approval stays active if caller passed one.
      ...(task.on_approval === null ? { on_approval: undefined } : {
        on_approval(event) {
          events.push(event);
          task.on_approval?.(event, delivery);
        },
      }),
    };
    return codex_cli.deliver(full_config, binding, full_task, make_spawn(scenario)).then(res => {
      delivery = res;
      return { delivery: res, done };
    }).catch(error => {
      restore_max();
      throw error;
    });
  }

  function read_records() {
    try {
      return readFileSync(record_path, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    } catch { return []; }
  }

  return { root, project, draft, readonly_extra, outside_dir, service_home, runtime, access_path, run_delivery, read_records };
}

test('permissions() sets approval_policy=on-request and approvals_reviewer=user for read/write ask, and disables for isolated/lending', t => {
  const { project, draft, runtime } = create_fixture(t);
  const task = { draft_directory: draft, directory: runtime };

  const read_ask = codex_cli.permissions(
    { adapter: 'codex_cli', cwd: project, project_access: 'read', ask_on_exceed: true },
    task,
    delivery_policy({ project_access: 'read', ask_on_exceed: true }, task),
  );
  assert.equal(read_ask.ask, true);
  assert.ok(read_ask.args.includes('approval_policy="on-request"'));
  assert.ok(read_ask.args.includes('approvals_reviewer="user"'));

  const write_ask = codex_cli.permissions(
    { adapter: 'codex_cli', cwd: project, project_access: 'write', ask_on_exceed: true },
    task,
    delivery_policy({ project_access: 'write', ask_on_exceed: true }, task),
  );
  assert.equal(write_ask.ask, true);
  assert.ok(write_ask.args.includes('approval_policy="on-request"'));
  assert.ok(write_ask.args.includes('approvals_reviewer="user"'));

  const write_deny = codex_cli.permissions(
    { adapter: 'codex_cli', cwd: project, project_access: 'write', ask_on_exceed: false },
    task,
    delivery_policy({ project_access: 'write', ask_on_exceed: false }, task),
  );
  assert.equal(write_deny.ask, undefined);
  assert.ok(write_deny.args.includes('approval_policy="never"'));
  assert.ok(!write_deny.args.some(arg => arg.includes('approvals_reviewer')));

  const isolated = codex_cli.permissions(
    { adapter: 'codex_cli', cwd: project, project_access: 'write', ask_on_exceed: true },
    { ...task, scene: 'service_room' },
    delivery_policy({ project_access: 'write', ask_on_exceed: true }, { ...task, scene: 'service_room' }),
  );
  assert.equal(isolated.ask, undefined);
  assert.ok(isolated.args.includes('approval_policy="never"'));
});

test('end-to-end: allows command, fileChange and permissions approvals, and explicitly sends approvalsReviewer=user', async t => {
  const { project, outside_dir, run_delivery, read_records } = create_fixture(t);
  const { delivery, done } = await run_delivery({
    config: { project_access: 'write', ask_on_exceed: true },
    task: {
      on_approval(event, live) {
        if (event.kind === 'approval_requested') {
          setImmediate(() => assert.equal(live.approve(event.request_id, 'allow'), true));
        }
      },
    },
    scenario: {
      steps: [
        { type: 'approval', tag: 'cmd', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd-1', command: 'npm test', cwd: project, reason: 'run tests' } },
        { type: 'item', complete: false, item: { id: 'fc-1', type: 'fileChange', changes: [{ path: join(outside_dir, 'a.txt'), kind: 'update' }] } },
        { type: 'approval', tag: 'file', method: 'item/fileChange/requestApproval', params: { itemId: 'fc-1', reason: 'update a.txt' } },
        { type: 'approval', tag: 'perm', method: 'item/permissions/requestApproval', params: { itemId: 'p-1', cwd: outside_dir, permissions: { fileSystem: { write: [outside_dir] }, network: null }, reason: 'write outside dir' } },
      ],
    },
  });
  assert.equal(typeof delivery.approve, 'function');
  const outcome = await done;
  assert.equal(outcome.ok, true, outcome.error);

  const records = read_records();
  const thread_start = records.find(r => r.kind === 'thread/start');
  assert.equal(thread_start.params.approvalPolicy, 'on-request');
  assert.equal(thread_start.params.approvalsReviewer, 'user');

  const results = Object.fromEntries(records.filter(r => r.kind === 'approval_result').map(r => [r.tag, r.response]));
  assert.deepEqual(results.cmd, { decision: 'accept' });
  assert.deepEqual(results.file, { decision: 'accept' });
  assert.deepEqual(results.perm, { permissions: { fileSystem: { write: [outside_dir] }, network: null }, scope: 'turn' });

  const requested = outcome.events.filter(e => e.kind === 'approval_requested');
  assert.equal(requested.length, 3);
  assert.equal(requested[0].tool, 'command_execution');
  assert.ok(requested[0].command.includes('npm test'));
  assert.equal(requested[1].tool, 'file_change');
  assert.ok(requested[1].command.includes('a.txt'));
  assert.equal(requested[2].tool, 'permissions');
  const resolved = outcome.events.filter(e => e.kind === 'approval_resolved');
  assert.deepEqual(resolved.map(e => e.status), ['allowed', 'allowed', 'allowed']);
});

test('end-to-end: thread/resume also enforces approvalsReviewer=user and rejects auto_review fallback', async t => {
  const { run_delivery, read_records } = create_fixture(t);
  const { done } = await run_delivery({
    binding: { session_id: 'thread-existing' },
    scenario: { echo_approvals_reviewer: 'auto_review', steps: [] },
  });
  const outcome = await done;
  assert.equal(outcome.ok, false);
  const resume = read_records().find(r => r.kind === 'thread/resume');
  assert.equal(resume.params.approvalPolicy, 'on-request');
  assert.equal(resume.params.approvalsReviewer, 'user');
});

test('end-to-end: owner denial returns decline / empty permissions and turn completes', async t => {
  const { project, outside_dir, run_delivery, read_records } = create_fixture(t);
  const { done } = await run_delivery({
    task: {
      on_approval(event, live) {
        if (event.kind === 'approval_requested') {
          setImmediate(() => assert.equal(live.approve(event.request_id, 'deny'), true));
        }
      },
    },
    scenario: {
      steps: [
        { type: 'approval', tag: 'cmd', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd-1', command: 'rm -rf tmp', cwd: outside_dir } },
        { type: 'approval', tag: 'perm', method: 'item/permissions/requestApproval', params: { itemId: 'p-1', cwd: outside_dir, permissions: { fileSystem: { write: [outside_dir] } } } },
      ],
    },
  });
  const outcome = await done;
  assert.equal(outcome.ok, true, outcome.error);
  const results = Object.fromEntries(read_records().filter(r => r.kind === 'approval_result').map(r => [r.tag, r.response]));
  assert.deepEqual(results.cmd, { decision: 'decline' });
  assert.deepEqual(results.perm, { permissions: {} });
  assert.deepEqual(outcome.events.filter(e => e.kind === 'approval_resolved').map(e => e.status), ['denied', 'denied']);
});

test('end-to-end: timeout auto-declines and pauses total runtime timer while waiting', async t => {
  const { project, run_delivery, read_records } = create_fixture(t);
  // Total limit is 600ms, approval waits 500ms then auto-expires, followed by 200ms work (total ~700ms > 600ms,
  // but active time excluding approval wait is ~200ms < 600ms, proving limit_timer paused during approval).
  const { done } = await run_delivery({
    max_ms: 600,
    task: { approval_timeout_ms: 500 },
    scenario: {
      steps: [
        { type: 'approval', tag: 'timeout_cmd', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd-1', command: 'sleep 1', cwd: project } },
        { type: 'delay', ms: 200 },
      ],
    },
  });
  const outcome = await done;
  assert.equal(outcome.ok, true, outcome.error);
  const results = Object.fromEntries(read_records().filter(r => r.kind === 'approval_result').map(r => [r.tag, r.response]));
  assert.deepEqual(results.timeout_cmd, { decision: 'decline' });
  assert.deepEqual(outcome.events.filter(e => e.kind === 'approval_resolved').map(e => e.status), ['expired']);
});

test('end-to-end: protected paths (read-only project, service api-keys, readonly extras) and oversized commands are hard-denied without prompting', async t => {
  const { root, project, readonly_extra, service_home, run_delivery, read_records } = create_fixture(t);
  const protected_file = join(project, 'AGENTS.md');
  const api_key_file = join(service_home, 'api-keys', 'openai.json');
  const { done } = await run_delivery({
    config: { project_access: 'read', ask_on_exceed: true },
    task: { protected_workspace_paths: [protected_file], api_context: { home: service_home } },
    scenario: {
      steps: [
        { type: 'item', complete: false, item: { id: 'fc-proj', type: 'fileChange', changes: [{ path: join(project, 'src.js'), kind: 'update' }] } },
        { type: 'approval', tag: 'ro_project_file', method: 'item/fileChange/requestApproval', params: { itemId: 'fc-proj' } },
        { type: 'approval', tag: 'ro_project_perm', method: 'item/permissions/requestApproval', params: { itemId: 'p-proj', cwd: project, permissions: { fileSystem: { write: [project] } } } },
        { type: 'item', complete: false, item: { id: 'fc-keys', type: 'fileChange', changes: [{ path: api_key_file, kind: 'update' }] } },
        { type: 'approval', tag: 'api_keys_file', method: 'item/fileChange/requestApproval', params: { itemId: 'fc-keys' } },
        { type: 'approval', tag: 'api_keys_perm', method: 'item/permissions/requestApproval', params: { itemId: 'p-keys', cwd: service_home, permissions: { fileSystem: { write: [join(service_home, 'api-keys')] } } } },
        { type: 'item', complete: false, item: { id: 'fc-ro', type: 'fileChange', changes: [{ path: join(readonly_extra, 'secret.txt'), kind: 'update' }] } },
        { type: 'approval', tag: 'ro_file', method: 'item/fileChange/requestApproval', params: { itemId: 'fc-ro' } },
        { type: 'item', complete: false, item: { id: 'fc-prot', type: 'fileChange', changes: [{ path: protected_file, kind: 'update' }] } },
        { type: 'approval', tag: 'prot_file', method: 'item/fileChange/requestApproval', params: { itemId: 'fc-prot' } },
        { type: 'approval', tag: 'ro_perm_parent', method: 'item/permissions/requestApproval', params: { itemId: 'p-ro', cwd: root, permissions: { fileSystem: { write: [root] } } } },
        { type: 'approval', tag: 'ro_project_cmd', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd-ro', command: `Set-Content -LiteralPath '${join(project, 'main.txt')}' -Value 'MODIFIED'`, cwd: project } },
        { type: 'approval', tag: 'huge_cmd', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd-huge', command: 'x'.repeat(16_100), cwd: project } },
      ],
    },
  });
  const outcome = await done;
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.events.length, 0, 'none of the hard-denied requests should trigger on_approval');
  const results = Object.fromEntries(read_records().filter(r => r.kind === 'approval_result').map(r => [r.tag, r.response]));
  assert.deepEqual(results.ro_project_file, { decision: 'decline' });
  assert.deepEqual(results.ro_project_perm, { permissions: {} });
  assert.deepEqual(results.api_keys_file, { decision: 'decline' });
  assert.deepEqual(results.api_keys_perm, { permissions: {} });
  assert.deepEqual(results.ro_file, { decision: 'decline' });
  assert.deepEqual(results.prot_file, { decision: 'decline' });
  assert.deepEqual(results.ro_perm_parent, { permissions: {} });
  assert.deepEqual(results.ro_project_cmd, { decision: 'decline' });
  assert.deepEqual(results.huge_cmd, { decision: 'decline' });
});

test('end-to-end: write+ask still hard-denies service api-keys credential paths without prompting', async t => {
  const { service_home, run_delivery, read_records } = create_fixture(t);
  const api_key_file = join(service_home, 'api-keys', 'secret.json');
  const { done } = await run_delivery({
    config: { project_access: 'write', ask_on_exceed: true },
    task: { api_context: { home: service_home } },
    scenario: {
      steps: [
        { type: 'item', complete: false, item: { id: 'fc-keys-w', type: 'fileChange', changes: [{ path: api_key_file, kind: 'update' }] } },
        { type: 'approval', tag: 'api_keys_file', method: 'item/fileChange/requestApproval', params: { itemId: 'fc-keys-w' } },
        { type: 'approval', tag: 'api_keys_perm', method: 'item/permissions/requestApproval', params: { itemId: 'p-keys-w', cwd: service_home, permissions: { fileSystem: { write: [service_home] } } } },
      ],
    },
  });
  const outcome = await done;
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.events.length, 0, 'service credential requests must never prompt even under write+ask');
  const results = Object.fromEntries(read_records().filter(r => r.kind === 'approval_result').map(r => [r.tag, r.response]));
  assert.deepEqual(results.api_keys_file, { decision: 'decline' });
  assert.deepEqual(results.api_keys_perm, { permissions: {} });
});

test('end-to-end: sandboxed allowed commands do not prompt, and serverRequest/resolved closes pending prompts', async t => {
  const { project, run_delivery } = create_fixture(t);
  const { done } = await run_delivery({
    scenario: {
      steps: [
        { type: 'item', item: { id: 'cmd-ok', type: 'commandExecution', command: 'echo ok' } },
        { type: 'approval_then_resolve', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd-cancel', command: 'git push', cwd: project }, wait_ms: 40 },
      ],
    },
  });
  const outcome = await done;
  assert.equal(outcome.ok, true, outcome.error);
  assert.equal(outcome.events.filter(e => e.kind === 'approval_requested').length, 1);
  assert.deepEqual(outcome.events.filter(e => e.kind === 'approval_resolved').map(e => e.status), ['closed']);
});
