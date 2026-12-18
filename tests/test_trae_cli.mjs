import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { recover_turn, session_usage, software_models } from '../runner/adapters/index.mjs';
import { trae_cli } from '../runner/adapters/trae_cli.mjs';

const SESSION = '53aa8096-b98b-4a67-b6f0-5fb0137cae60';
const OTHER = 'cce0868e-71f8-4dfb-9777-4e49e2bfe497';
const ROOT = resolve('.test-tmp', 'trae-cli-tests');
const thread_started = { type: 'thread.started', thread_id: SESSION };
const reply = { type: 'item.completed', item: { type: 'agent_message', text: '本轮回答' } };
const terminal = { type: 'turn.completed', usage: {
  input_tokens: 32, cached_input_tokens: 24, cache_creation_input_tokens: 0, output_tokens: 4,
} };

function directories(t) {
  mkdirSync(ROOT, { recursive: true });
  const directory = mkdtempSync(join(ROOT, 'fixture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = process.platform === 'win32' ? join(directory, 'traex.exe') : process.execPath;
  if (process.platform === 'win32') writeFileSync(executable, '');
  return { directory, config: { adapter: 'trae_cli', project_access: 'full', executable } };
}

function child_process() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { return true; },
  });
  queueMicrotask(() => child.emit('spawn'));
  return child;
}

function emit_events(child, events) {
  for (const event of events) child.stdout.write(JSON.stringify(event) + '\n');
}

function finish(child, code, signal) {
  child.stdout.end();
  child.stderr.end();
  child.emit('close', code, signal);
}

async function run(t, binding = {}, project_access = 'full') {
  const { directory, config } = directories(t);
  const access_path = join(directory, 'access.json');
  writeFileSync(access_path, '{}');
  const notes = [], bindings = [], failures = [], records = [], activities = [], processes = [];
  const task = {
    id: 'test', directory, access_path, prompt: '测试提示',
    on_note: text => notes.push(text), on_binding: id => bindings.push(id),
    on_failure: (reason, options) => failures.push({ reason, ...options }),
    on_recovery: record => records.push(record),
    on_output: (path, chunk) => appendFileSync(path, chunk),
    on_activity: phase => activities.push(phase),
    on_process: child => processes.push(child),
  };
  const spawn = (_program, args) => Object.assign(child_process(), { args });
  const delivery = trae_cli.deliver({ ...config, project_access, model: 'fixture-model' }, binding, task, spawn);
  t.after(() => {
    for (const child of processes) {
      if (!child.stdout.writableEnded) finish(child, 1);
    }
  });
  await delivery;
  return { child: processes[0], notes, failures, records, bindings, activities };
}

test('TRAE CLI binds a resumed turn and reads only its complete usage', async t => {
  const { child, notes, records, bindings, activities } = await run(t, { session_id: SESSION });
  assert.deepEqual(child.args.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(child.args.slice(-4), ['--model', 'fixture-model', SESSION, '-']);
  emit_events(child, [thread_started, { type: 'turn.started' },
    { type: 'item.started', item: { type: 'command_execution', command: 'echo test' } }, reply, terminal]);
  assert.deepEqual(notes, []);
  finish(child, 0);
  assert.deepEqual(bindings, [SESSION]);
  assert.deepEqual(activities, ['thinking', 'command']);
  assert.deepEqual(notes, ['本轮回答']);
  assert.deepEqual(session_usage('trae_cli', SESSION, records[0]), {
    turn: { input: 8, cache_read: 24, cache_write: 0, output: 4 },
  });
  assert.equal(session_usage('trae_cli', OTHER, records[0]), null);
  assert.deepEqual(await recover_turn('trae_cli', records[0]), { status: 'completed', exact: true, text: '本轮回答' });
});

test('TRAE CLI keeps partial, foreign, and ambiguous logs out of recovery', async t => {
  const { child, records, notes } = await run(t);
  emit_events(child, [thread_started, reply]);
  assert.deepEqual(await recover_turn('trae_cli', records[0]), { status: 'unknown', exact: false });
  emit_events(child, [terminal]);
  assert.deepEqual(await recover_turn('trae_cli', records[0]), { status: 'unknown', exact: false });
  assert.deepEqual(await recover_turn('trae_cli', { ...records[0], session_id: OTHER }), { status: 'unknown', exact: false });
  emit_events(child, [thread_started, terminal]);
  assert.deepEqual(await recover_turn('trae_cli', records[0]), { status: 'unknown', exact: false });
  finish(child, 0);
  assert.deepEqual(notes, []);

  const partial_usage = await run(t);
  emit_events(partial_usage.child, [thread_started, { type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } }]);
  finish(partial_usage.child, 0);
  assert.equal(session_usage('trae_cli', SESSION, partial_usage.records[0]), null);
});

test('TRAE CLI reports auth and interruptions without automatic replay or reply capture', async t => {
  const auth = await run(t);
  auth.child.stderr.write('Error: headless Codebase Git authentication failed: git Codebase authentication failed');
  finish(auth.child, 1);
  assert.match(auth.failures[0].reason, /traecli login/);
  assert.equal(auth.failures[0].failure_class, 'auth');
  assert.equal(auth.failures[0].retryable, false);
  assert.deepEqual(auth.notes, []);

  const sandbox = await run(t);
  sandbox.child.stderr.write('windows sandbox failed: CreateRestrictedToken failed: 87');
  finish(sandbox.child, 1);
  assert.match(sandbox.failures[0].reason, /CreateRestrictedToken failed: 87/);
  assert.equal(sandbox.failures[0].retryable, false);

  const interrupted = await run(t);
  emit_events(interrupted.child, [thread_started, reply, { type: 'turn.interrupted' }]);
  finish(interrupted.child, 1);
  assert.equal(interrupted.failures[0].retryable, false);
  assert.deepEqual(interrupted.notes, []);
  assert.deepEqual(await recover_turn('trae_cli', interrupted.records[0]), { status: 'interrupted', exact: true });
});

test('TRAE CLI rejects unsupported access and foreign UUIDs, and does not capture after stop', async t => {
  await assert.rejects(run(t, {}, 'auto'), /TRAE CLI/);
  const mismatch = await run(t, { session_id: OTHER });
  emit_events(mismatch.child, [thread_started, reply, terminal]);
  finish(mismatch.child, 0);
  assert.equal(mismatch.failures.length, 1);
  assert.deepEqual(mismatch.records, []);
  assert.deepEqual(mismatch.notes, []);

  const stopped = await run(t);
  emit_events(stopped.child, [thread_started, { type: 'turn.started' }, reply, terminal]);
  stopped.child.kill();
  finish(stopped.child, 0);
  assert.deepEqual(stopped.notes, []);
  assert.deepEqual(await recover_turn('trae_cli', stopped.records[0]), { status: 'unknown', exact: false });
});

function create_fake_acp_server(handler) {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill(signal = 'SIGTERM') {
      if (child.exitCode === null && child.signalCode === null) {
        child.signalCode = signal;
        child.stdout.end();
        child.stderr.end();
        queueMicrotask(() => child.emit('exit', null, signal));
      }
      return true;
    },
  });
  const pending_server_requests = new Map();
  let next_server_id = 100;
  const send = payload => {
    if (!child.stdout.writableEnded) child.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  const request_client = (method, params) => new Promise(resolve_req => {
    const id = next_server_id++;
    pending_server_requests.set(id, resolve_req);
    send({ jsonrpc: '2.0', id, method, params });
  });
  const rl = createInterface({ input: child.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (Object.hasOwn(msg, 'id') && !msg.method && pending_server_requests.has(msg.id)) {
      const done = pending_server_requests.get(msg.id);
      pending_server_requests.delete(msg.id);
      done(msg);
      return;
    }
    void Promise.resolve(handler(msg, { send, request_client, child }));
  });
  child.stdin.on('end', () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      queueMicrotask(() => child.emit('exit', 0, null));
    }
  });
  queueMicrotask(() => child.emit('spawn'));
  return child;
}

const DEFAULT_OPTIONS = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
];

async function run_acp(t, { config_extra = {}, task_extra = {}, binding = {}, on_prompt }) {
  const { directory, config } = directories(t);
  const project = join(directory, 'project');
  const draft = join(directory, 'draft');
  const skills = join(directory, 'skills');
  const readonly_extra = join(directory, 'readonly_extra');
  const protected_path = join(project, 'protected');
  const runtime_dir = join(directory, 'runtime');
  const api_home = join(directory, 'service_home');
  const api_keys = join(api_home, 'api-keys');
  const outside = join(directory, 'outside');
  for (const dir of [project, draft, skills, readonly_extra, protected_path, runtime_dir, api_keys, outside]) {
    mkdirSync(dir, { recursive: true });
  }
  const access_path = join(runtime_dir, 'access.json');
  writeFileSync(access_path, '{}');

  const notes = [], bindings = [], failures = [], approvals = [], exits = [];
  let spawned_args = [];
  let resolve_done;
  const done = new Promise(res => { resolve_done = res; });

  const spawn = (_program, args) => {
    spawned_args = args;
    return create_fake_acp_server(async (msg, io) => {
      if (msg.method === 'initialize') {
        io.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'traecli-acp', title: 'TRAE CLI', version: '0.221.0' },
            _meta: { steering: { supported: true } },
          },
        });
      } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
        if (config_extra.auth_fail) {
          io.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
          return;
        }
        const session_id = msg.params?.sessionId || SESSION;
        io.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: session_id } });
      } else if (msg.method === 'session/prompt') {
        await on_prompt(msg, io, { project, draft, skills, readonly_extra, protected_path, runtime_dir, api_home, api_keys, outside });
      }
    });
  };

  const task = {
    id: 'acp-test',
    directory: runtime_dir,
    draft_directory: draft,
    skill_directories: [skills],
    extra_directories: [{ path: readonly_extra, access: 'read' }],
    protected_workspace_paths: [protected_path],
    api_context: { home: api_home },
    access_path,
    prompt: '执行测试',
    on_note: text => notes.push(text),
    on_binding: id => bindings.push(id),
    on_failure: (reason, options) => { failures.push({ reason, ...options }); resolve_done(); },
    on_output: (path, chunk) => appendFileSync(path, chunk),
    on_activity: () => {},
    on_process: () => {},
    on_exit: () => { exits.push(true); resolve_done(); },
    on_approval: event => approvals.push(event),
    ...task_extra,
  };

  const delivery = await trae_cli.deliver(
    { ...config, cwd: project, project_access: 'read', ask_on_exceed: true, model: 'fixture-model', ...config_extra },
    binding,
    task,
    spawn,
  );

  return {
    delivery, done, spawned_args, notes, bindings, failures, approvals, exits, access_path,
    dirs: { project, draft, skills, readonly_extra, protected_path, runtime_dir, api_home, api_keys, outside },
  };
}

test('TRAE CLI ACP handles allow, deny, auto-allow, and protected hard-deny end-to-end', async t => {
  const outcomes = {};
  let resolve_delivery;
  const delivery_ready = new Promise(res => { resolve_delivery = res; });

  const ctx = await run_acp(t, {
    config_extra: { project_access: 'read', ask_on_exceed: true },
    on_prompt: async (msg, io, dirs) => {
      const delivery = await delivery_ready;
      // 1. Protected directories & read-tier project write -> hard deny without asking owner
      outcomes.protected_skill = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.skills, 'evil.md') } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.protected_ro = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.readonly_extra, 'x.txt') } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.protected_ws = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: `echo hi > "${join(dirs.protected_path, 'p.txt')}"` } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.protected_runtime = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.runtime_dir, 'access.json') } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.protected_project_ro = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.project, 'blocked.txt'), content: 'no' } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.protected_api_keys_write = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.api_keys, 'secret.json'), content: '{}' } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.protected_api_keys_read = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(dirs.api_keys, 'secret.json') } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.empty_read = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Read', kind: 'read', rawInput: {} },
        options: DEFAULT_OPTIONS,
      });

      // 2. Allowed project read, draft write & codiscuss room command -> auto allow without asking owner
      outcomes.auto_project_read = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: join(dirs.project, 'README.md') } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.auto_draft = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.draft, 'reply.md') } },
        options: DEFAULT_OPTIONS,
      });
      outcomes.auto_cmd = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: `codiscuss message post --body-file "${join(dirs.draft, 'reply.md')}"` } },
        options: DEFAULT_OPTIONS,
      });

      // 3. Out-of-tier write outside project (non-protected) -> asks owner, owner allows
      const ask_allow = io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.outside, 'allow.txt'), content: 'ok' } },
        options: DEFAULT_OPTIONS,
      });
      await new Promise(res => setTimeout(res, 15));
      const req1 = ctx.approvals.find(e => e.kind === 'approval_requested');
      assert.ok(req1, 'expected approval_requested for non-protected external write in read tier');
      assert.equal(delivery.approve(req1.request_id, 'allow'), true);
      assert.equal(delivery.approve(req1.request_id, 'allow'), false);
      outcomes.asked_allow = await ask_allow;

      // 4. Shell command with chaining -> asks owner, owner denies
      const ask_deny = io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'codiscuss room view && whoami' } },
        options: DEFAULT_OPTIONS,
      });
      await new Promise(res => setTimeout(res, 15));
      const req2 = ctx.approvals.filter(e => e.kind === 'approval_requested')[1];
      assert.ok(req2, 'expected second approval_requested for chained shell command');
      assert.equal(delivery.approve(req2.request_id, false), true);
      outcomes.asked_deny = await ask_deny;

      io.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 回合完成' } } },
      });
      io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    },
  });
  resolve_delivery(ctx.delivery);
  await ctx.done;

  assert.deepEqual(ctx.spawned_args, [
    'acp', 'serve',
    '-c', 'approval_policy="on-request"',
    '-c', 'sandbox_mode="read-only"',
    '-c', 'model="fixture-model"',
  ]);
  assert.deepEqual(ctx.bindings, [SESSION]);
  assert.equal(JSON.parse(readFileSync(ctx.access_path, 'utf8')).session_id, SESSION);
  assert.equal(outcomes.protected_skill.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.protected_ro.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.protected_ws.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.protected_runtime.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.protected_project_ro.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.protected_api_keys_write.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.protected_api_keys_read.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.empty_read.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.auto_project_read.result.outcome.optionId, 'allow_once');
  assert.equal(outcomes.auto_draft.result.outcome.optionId, 'allow_once');
  assert.equal(outcomes.auto_cmd.result.outcome.optionId, 'allow_once');
  assert.equal(outcomes.asked_allow.result.outcome.optionId, 'allow_once');
  assert.equal(outcomes.asked_deny.result.outcome.optionId, 'reject_once');

  const requested = ctx.approvals.filter(e => e.kind === 'approval_requested');
  const resolved = ctx.approvals.filter(e => e.kind === 'approval_resolved');
  assert.equal(requested.length, 2);
  assert.deepEqual(resolved.map(e => e.status), ['allowed', 'denied']);
  assert.deepEqual(ctx.notes, ['ACP 回合完成']);
  assert.deepEqual(ctx.failures, []);
  assert.equal(ctx.exits.length, 1);
});

test('TRAE CLI ACP expires unapproved requests, enforces 16000-char limit, and pauses run timer while waiting', async t => {
  const outcomes = {};
  let resolve_delivery;
  const delivery_ready = new Promise(res => { resolve_delivery = res; });

  const ctx = await run_acp(t, {
    config_extra: { project_access: 'write', ask_on_exceed: true },
    task_extra: { approval_timeout_ms: 160, max_run_ms: 100 },
    on_prompt: async (msg, io, dirs) => {
      const delivery = await delivery_ready;
      // 1. Project write in write tier -> auto allow
      outcomes.write_project = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.project, 'app.js') } },
        options: DEFAULT_OPTIONS,
      });

      // 2. Oversized shell command (> 16000 chars) -> hard reject without asking
      outcomes.oversized_shell = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: `echo ${'a'.repeat(16_010)}` } },
        options: DEFAULT_OPTIONS,
      });

      // 3. Pending approval pauses max_run_ms (100ms) -> wait 130ms, then allow; should NOT time out
      const ask_paused = io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'npm test' } },
        options: DEFAULT_OPTIONS,
      });
      await new Promise(res => setTimeout(res, 130));
      const req_paused = ctx.approvals.find(e => e.kind === 'approval_requested');
      assert.ok(req_paused);
      assert.equal(ctx.failures.length, 0, 'run timer must stay paused while waiting for approval');
      assert.equal(delivery.approve(req_paused.request_id, 'allow'), true);
      outcomes.paused_allow = await ask_paused;

      // 4. Unanswered approval expires after approval_timeout_ms (160ms) -> auto reject_once
      outcomes.expired = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'git status' } },
        options: DEFAULT_OPTIONS,
      });

      io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    },
  });
  resolve_delivery(ctx.delivery);
  await ctx.done;

  assert.deepEqual(ctx.spawned_args.slice(0, 6), [
    'acp', 'serve',
    '-c', 'approval_policy="on-request"',
    '-c', 'sandbox_mode="workspace-write"',
  ]);
  assert.equal(outcomes.write_project.result.outcome.optionId, 'allow_once');
  assert.equal(outcomes.oversized_shell.result.outcome.optionId, 'reject_once');
  assert.equal(outcomes.paused_allow.result.outcome.optionId, 'allow_once');
  assert.equal(outcomes.expired.result.outcome.optionId, 'reject_once');
  const resolved = ctx.approvals.filter(e => e.kind === 'approval_resolved');
  assert.deepEqual(resolved.map(e => e.status), ['allowed', 'expired']);
  assert.deepEqual(ctx.failures, []);
});

test('TRAE CLI ACP denies out-of-tier calls when ask_on_exceed is false and classifies auth failure', async t => {
  const outcomes = {};
  const ctx = await run_acp(t, {
    config_extra: { project_access: 'read', ask_on_exceed: false },
    on_prompt: async (msg, io, dirs) => {
      outcomes.denied = await io.request_client('session/request_permission', {
        sessionId: SESSION,
        toolCall: { title: 'Write', kind: 'edit', rawInput: { file_path: join(dirs.project, 'nope.txt') } },
        options: DEFAULT_OPTIONS,
      });
      io.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    },
  });
  await ctx.done;
  assert.equal(ctx.delivery.approve, undefined);
  assert.equal(outcomes.denied.result.outcome.optionId, 'reject_once');
  assert.deepEqual(ctx.approvals, []);

  await assert.rejects(
    run_acp(t, { config_extra: { project_access: 'read', ask_on_exceed: true, auth_fail: true }, on_prompt: async () => {} }),
    error => error.failure_class === 'auth' && /traecli login/.test(error.message),
  );
});

test('TRAE CLI queries the native model catalog and leaves an empty catalog unavailable', async t => {
  const { config, directory } = directories(t);
  for (const catalog of [[], [{ id: 'fixture-model', name: 'Fixture' }, { name: 'No ID' }]]) {
    const spawn = (executable, args) => {
      assert.equal(executable, config.executable);
      assert.deepEqual(args, ['models', '--json']);
      const child = child_process();
      child.once('spawn', () => {
        child.stdout.write(JSON.stringify(catalog) + '\n');
        finish(child, 0);
      });
      return child;
    };
    const result = await software_models(config, { cwd: directory, spawn });
    if (catalog.length) assert.deepEqual(result.models, [{ id: 'fixture-model', label: 'Fixture' }]);
    else {
      assert.deepEqual(result.models, []);
      assert.ok(result.error);
    }
  }
});
