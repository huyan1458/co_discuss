import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

test('TRAE CLI rejects restricted access and foreign UUIDs, and does not capture after stop', async t => {
  await assert.rejects(run(t, {}, 'read'), /TRAE CLI/);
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
