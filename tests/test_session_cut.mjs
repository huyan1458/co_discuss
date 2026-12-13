/** Branch member sessions before taken-back executions, from each software's own session format; originals stay intact. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { branch_session, execution_marker, session_exists, session_preview, software_sessions, wipe_software_histories } from '../runner/adapters/index.mjs';
import { adapter_capabilities } from '../runner/adapters/profiles.mjs';
import { claude } from '../runner/adapters/claude.mjs';
import { codex_cli, codex_usage, session_path } from '../runner/adapters/codex_cli.mjs';
import { track_windows_codex_tree } from '../runner/adapters/common.mjs';
import { browse_sessions, wipe_histories } from '../runner/discussion_launch.mjs';
import { capture_base, file_diffs } from '../runner/file_diff.mjs';
import { destroy_draft_space, destroy_room_sessions } from '../runner/room_destruction.mjs';

function windows_tree_fixture() {
  const root = Object.assign(new EventEmitter(), { pid: 10, exitCode: null, signalCode: null });
  const entry = (pid, parent_pid, name, created = String(pid * 100)) =>
    ({ pid, parent_pid, name, created, image: 'C:\\fixture\\codex\\' + name });
  let records = [entry(10, 1, 'node.exe'), entry(20, 10, 'codex.exe'), entry(30, 20, 'codex-windows-sandbox-setup.exe'),
    entry(40, 20, 'codiscuss.exe'), entry(50, 40, 'node.exe'),
    { ...entry(60, 20, 'codex-command-runner.exe'), image: 'C:\\independent\\codex-command-runner.exe' }];
  let sampled;
  const ready = new Promise(resolve => { sampled = resolve; });
  const stopped = [], logs = [];
  const sample = async (_, targets) => {
    const results = targets.map(target => {
      const row = records.find(item => item.pid === target.pid && item.created === target.created);
      if (!row) return { ...target, status: 'gone' };
      stopped.push(target.pid);
      records = records.filter(item => item !== row);
      return { ...target, status: 'terminated' };
    });
    sampled();
    return { records: [...records], results };
  };
  const tree = track_windows_codex_tree(root, { id: 1, log: event => logs.push(event), sample });
  tree.app_server(20);
  const exit = ({ code = 0, leave_server = false, reused = false } = {}) => {
    root.exitCode = code;
    const remove = leave_server ? [10] : [10, 20, 30];
    records = records.filter(row => !remove.includes(row.pid));
    if (reused) records = [...records.filter(row => row.pid !== 30), entry(30, 1, 'unrelated.exe', '99999')];
    root.emit('exit', code, null);
    root.emit('close', code, null);
  };
  return { tree, ready, exit, stopped, logs, remaining: () => records.map(row => row.pid) };
}

test('Windows Codex reaps a recorded app-server and setup helper after the bridge exits first', async () => {
  const fixture = windows_tree_fixture();
  await fixture.ready;
  await Promise.resolve();
  fixture.exit({ code: 1, leave_server: true });
  await fixture.tree.cleanup('exit');
  assert.deepEqual(fixture.stopped, [20, 30]);
  assert.deepEqual(fixture.remaining(), [40, 50, 60]);
  assert.equal(fixture.logs.at(-1).verified, true);
  assert.equal(fixture.logs.at(-1).all_descendants_gone, false);
});

test('Windows Codex normal exit verifies without terminating anything and does not target a reused PID', async () => {
  const fixture = windows_tree_fixture();
  await fixture.ready;
  await Promise.resolve();
  fixture.exit({ reused: true });
  await fixture.tree.cleanup('exit');
  assert.deepEqual(fixture.stopped, []);
  assert.deepEqual(fixture.remaining(), [40, 50, 60, 30]);
  assert.equal(fixture.logs.at(-1).verified, true);
});

test('Windows Codex cancellation cleanup handles residual helpers but preserves registered work', async () => {
  for (const protected_work of [false, true]) {
    const fixture = windows_tree_fixture();
    await fixture.ready;
    await Promise.resolve();
    fixture.tree.protect(protected_work);
    fixture.exit({ code: 1, leave_server: true });
    await fixture.tree.cleanup('cancel');
    assert.deepEqual(fixture.stopped, protected_work ? [] : [20, 30]);
    assert.deepEqual(fixture.remaining(), protected_work ? [20, 30, 40, 50, 60] : [40, 50, 60]);
    assert.equal(fixture.logs.at(-1).protected_work, protected_work || undefined);
  }
});

test('Windows Codex snapshots and reaps a real fixture process after its bridge exits', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
  const script = "const { spawn } = require('node:child_process');"
    + "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { detached: true, windowsHide: true, stdio: 'ignore' });"
    + "console.log(child.pid); child.unref(); process.stdin.once('data', () => process.exit(0));";
  const child = spawn(process.execPath, ['-e', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const logs = [];
  const updates = new EventEmitter();
  const tree = track_windows_codex_tree(child, { id: 'native-fixture', log: event => { logs.push(event); updates.emit('sample'); } });
  try {
    const [output] = await once(child.stdout, 'data');
    const pid = Number(output.toString().trim());
    assert.ok(pid > 0);
    tree.app_server(pid);
    const sampled = () => logs.some(event => event.added?.some(([seen]) => seen === pid));
    const until = AbortSignal.timeout(8000);
    while (!sampled()) await once(updates, 'sample', { signal: until });
    child.stdin.end('exit\n');
    await closed;
    await tree.cleanup('exit');
    assert.ok(logs.at(-1)?.results?.some(result => result.pid === pid && result.status === 'terminated'), JSON.stringify(logs));
    assert.equal(logs.at(-1).verified, true);
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await closed;
  }
});

test('Windows Codex bridge cancellation leaves registered background work running until it completes', { skip: process.platform !== 'win32', timeout: 10000 }, async t => {
  const directory = home_fixture(t);
  writeFileSync(join(directory, 'app-server'), `
    const readline = require('node:readline');
    const emit = value => console.log(JSON.stringify(value));
    const agent = { type: 'subAgentActivity', agentThreadId: 'owned-agent' };
    const event = (method, params) => emit({ method, params: { threadId: 'thread', turnId: 'turn', ...params } });
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (!id) return;
      if (method === 'turn/interrupt') process.exit(91);
      emit({ id, result: method === 'thread/start' ? { thread: { id: 'thread' } }
        : method === 'turn/start' ? { turn: { id: 'turn' } } : {} });
      if (method !== 'turn/start') return;
      event('item/completed', { item: { ...agent, kind: 'started' } });
      event('turn/completed', { turn: { id: 'turn', status: 'completed' } });
      setTimeout(() => event('item/completed', { item: { ...agent, kind: 'completed' } }), 250);
    });
  `);
  const bridge = fileURLToPath(new URL('../runner/adapters/codex_bridge.mjs', import.meta.url));
  const child = spawn(process.execPath, [bridge, process.execPath], { cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const events = [];
  createInterface({ input: child.stdout }).on('line', line => {
    const event = JSON.parse(line);
    events.push(event.type);
    if (event.type === 'background.started') child.stdin.write('{"cancel":true}\n');
  });
  try {
    child.stdin.write(JSON.stringify({ prompt: 'fixture', cwd: directory, background: true }) + '\n');
    assert.equal((await closed)[0], 0);
    assert.ok(events.includes('background.ended'));
    assert.ok(!events.includes('background.followup'));
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await closed;
  }
});

const foreground_server_fixture = `
  const { createInterface } = require('node:readline');
  const send = value => console.log(JSON.stringify(value));
  const registered = process.env.CODISCUSS_FIXTURE_REGISTERED === '1';
  const agent = { type: 'subAgentActivity', agentThreadId: 'fixture-agent' };
  const item = (method, item) => send({ method, params: { threadId: 'thread', turnId: 'turn', item } });
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    if (!id) return;
    const result = method === 'thread/start' ? { thread: { id: 'thread' }, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' }
      : method === 'config/read' ? { config: {} } : method === 'turn/start' ? { turn: { id: 'turn' } } : {};
    send({ id, result });
    if (method !== 'turn/start') return;
    setImmediate(() => {
      if (registered) {
        item('item/completed', { ...agent, kind: 'started' });
        setTimeout(() => item('item/completed', { ...agent, kind: 'completed' }), 7500);
      } else item('item/started', { type: 'commandExecution', id: 'foreground', command: 'fixture foreground command' });
    });
  });
  setTimeout(() => process.exit(0), 14000);
`;

const freeze_bridge_fixture = `
  import { pathToFileURL } from 'node:url';
  const [bridge, ...args] = process.argv.slice(1);
  process.argv = [process.execPath, bridge, ...args];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...args) => {
    const result = write(chunk, ...args);
    if (String(chunk).includes('"type":"background.started"')) process.stdin.pause();
    else if (String(chunk).includes('"type":"item.started"')) setImmediate(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 14000);
    });
    return result;
  };
  await import(pathToFileURL(bridge).href);
`;

for (const registered of [false, true]) {
  const scenario = registered ? 'honors registered work past the deadline and stops once it ends'
    : 'stops a frozen foreground bridge on deadline without stopping the room daemon';
  test('Windows Codex ' + scenario, { skip: process.platform !== 'win32', timeout: 18000 }, async t => {
    const directory = home_fixture(t);
    const access_path = join(directory, 'access.json');
    writeFileSync(access_path, '{}');
    writeFileSync(join(directory, 'app-server'), foreground_server_fixture);
    const daemon = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'],
      { cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const daemon_closed = once(daemon, 'close');
    const ping = async () => {
      const pong = once(daemon.stdout, 'data', { signal: AbortSignal.timeout(2000) });
      daemon.stdin.write('fixture-daemon-alive\n');
      assert.equal(String((await pong)[0]), 'fixture-daemon-alive\n');
    };
    let child, closed, force_kill;
    const events = new EventEmitter(), logs = [];
    const wait_for = (event, ms) => once(events, event, { signal: AbortSignal.timeout(ms) });
    const task = { id: 'frozen-bridge', directory, draft_directory: directory, access_path, prompt: 'fixture',
      on_process() {}, on_binding() {}, on_failure() {}, on_followup() {},
      on_trace: type => events.emit(type),
      on_output: (_, chunk) => {
        for (const line of String(chunk).split('\n')) {
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type === 'codiscuss.process_cleanup') { logs.push(event); events.emit(event.stage); }
        }
      } };
    try {
      await ping();
      const active = wait_for(registered ? 'background.started' : 'item.started:command_execution', 3000);
      const cleanup = wait_for('cleanup', 14000);
      // Install the waiters before starting delivery, even if the real bridge emits its first item immediately.
      active.catch(() => {});
      cleanup.catch(() => {});
      await codex_cli.deliver({ executable: process.execPath, project_access: 'full' }, {}, task, (command, args, options) => {
        child = spawn(command, ['--input-type=module', '-e', freeze_bridge_fixture, ...args],
          { ...options, env: { ...options.env, CODISCUSS_FIXTURE_REGISTERED: registered ? '1' : '0' } });
        force_kill = child.kill.bind(child);
        closed = once(child, 'close');
        return child;
      }, directory);
      await active;
      const began = performance.now();
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(10000) });
      assert.equal(child.kill(), true);
      await exited;
      assert.ok(performance.now() - began < 10000);
      await cleanup;
      assert.deepEqual(logs.filter(event => event.stage === 'stop').map(event => event.reason),
        registered ? ['protected-work', 'bridge-unresponsive'] : ['bridge-unresponsive']);
      assert.equal(logs.at(-1).verified, true, JSON.stringify(logs));
      assert.equal(logs.at(-1).all_descendants_gone, true, JSON.stringify(logs));
      await ping();
    } finally {
      if (child && child.exitCode == null && child.signalCode == null) force_kill();
      await closed;
      daemon.stdin.end();
      await daemon_closed;
    }
  });
}

test('Grok makes a pending native fork at the latest turn and starts fresh for historical branches', async t => {
  const home = mkdtempSync(join(tmpdir(), 'grok-sessions-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const original = randomUUID();
  const profile = { adapter: 'grok_cli' };
  const options = { always: true, env: { GROK_HOME: home } };
  const branch = await branch_session(profile, original, [], options);
  assert.notEqual(branch.session_id, original);
  assert.deepEqual(branch.fork, { from: original });
  assert.equal(session_exists(profile.adapter, branch.session_id, options), false);
  // Observed on authenticated Grok Build 2.0.9. Only file existence is part of the adapter contract.
  const native = join(home, 'agent-host', 'sessions', branch.session_id);
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, 'session.sqlite'), '');
  assert.equal(session_exists(profile.adapter, branch.session_id, options), true);
  assert.deepEqual(await branch_session(profile, original, [22], options), { session_id: '' });
  assert.equal(await branch_session(profile, original, [22], { ...options, always: false }), null);
});

test('TRAE CLI retains the existing session on rewind and rejects history branching', async () => {
  const profile = { adapter: 'trae_cli' };
  const session_id = randomUUID();
  assert.equal(adapter_capabilities(profile.adapter).rewind, 'kept');
  await assert.rejects(branch_session(profile, session_id, [22], { spawn_process: assert.fail }), /trae_cli/);
});

test('TRAE CN exposes no existing-session or history operations', async () => {
  const profile = { adapter: 'trae_app' };
  const id = randomUUID();
  assert.equal(session_exists(profile.adapter, id), false);
  assert.deepEqual(software_sessions(profile.adapter), { available: false, sessions: [], next_offset: null });
  await assert.rejects(branch_session(profile, id, [22], { spawn_process: assert.fail }), /trae_app/);
});

test('Grok history lists only sessions with one verified workspace in the allowed scope', t => {
  const home = mkdtempSync(join(tmpdir(), 'grok-history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const workspaces = ['first', 'second'].map(name => join(home, name));
  workspaces.forEach(path => mkdirSync(path));
  const make_session = workspacePaths => {
    const id = randomUUID(), folder = join(home, '.grok', 'agent-host', 'sessions', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'session.sqlite'), '');
    writeFileSync(join(folder, 'meta.json'), JSON.stringify({ schemaVersion: 1, sessionId: id,
      isArchived: false, workspacePaths, updatedAtMs: 1796321489132, title: 'Test' }));
    return id;
  };
  const id = make_session([workspaces[0]]);
  make_session([workspaces[1]]);
  make_session(workspaces);
  make_session(['relative']);
  assert.deepEqual(software_sessions('grok_cli', { home, env: {}, cwd: workspaces[0] }).sessions.map(item => item.id), [id]);
  assert.equal(software_sessions('grok_cli', { home, env: {}, accept: () => false }).sessions.length, 0);
});

test('Claude processes split UTF-8 progress and a final denial without a trailing newline', async t => {
  const directory = home_fixture(t), access_path = join(directory, 'access.json');
  writeFileSync(access_path, '{}');
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const notes = [], denials = [], errors = [];
  let exits = 0;
  const task = { id: 'stream', directory, access_path, draft_directory: directory, prompt: 'test',
    on_process() {}, on_binding() {}, on_output() {}, on_note: note => notes.push(note),
    on_denials: items => denials.push(...items), on_failure: error => errors.push(error), on_exit: () => exits++ };
  try {
    await claude.deliver({ executable: 'fixture', project_access: 'full' }, {}, task, () => {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }, directory);
    const first = Buffer.from(lines([{ type: 'assistant', message: { content: [{ type: 'text', text: '中文进度' }] } }]) + '\n');
    const split = first.indexOf(Buffer.from('中')) + 1;
    child.stdout.write(first.subarray(0, split));
    child.stdout.write(first.subarray(split));
    const ended = new Promise(resolve => child.stdout.once('end', resolve));
    child.stdout.end(JSON.stringify({ type: 'result', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'denied' } }] }));
    await ended;
  } finally { child.emit('close', 0); }
  assert.deepEqual(notes, ['中文进度']);
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(denials[0]?.detail, 'denied');
  assert.deepEqual(errors, []);
  assert.equal(exits, 1);
});

test('Codex usage attributes old and recent turns and finds a moved rollout', t => {
  const home = home_fixture(t), env = { CODEX_HOME: home };
  const folder = join(home, 'sessions', 'old');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `rollout-${SESSION}.jsonl`);
  const entry = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
  const count = (inputs, cached, outputs) => entry('token_count', { info: {
    total_token_usage: { input_tokens: inputs, cached_input_tokens: cached, output_tokens: outputs },
    last_token_usage: { input_tokens: inputs }, model_context_window: 1000,
  } });
  const turn = (turn_id, token_count) => [entry('task_started', { turn_id }), token_count, entry('task_complete', { turn_id })];
  writeFileSync(file, lines([
    count(10, 2, 1), ...turn('old', count(16, 4, 4)),
    { type: 'response_item', payload: '汉'.repeat(100_000) },
    count(20, 5, 6), ...turn('recent', count(30, 8, 10)),
  ]));
  const log_path = join(home, 'execution.log');
  for (const [turn_id, input, cache_read, output] of [['old', 4, 2, 3], ['recent', 7, 3, 4]]) {
    writeFileSync(log_path, lines([{ type: 'codiscuss.turn', thread_id: SESSION, turn_id }]));
    assert.deepEqual(codex_usage(SESSION, { env, log_path }), {
      context: { used: 30, window: 1000 }, account: null, turn: { input, cache_read, cache_write: 0, output },
    });
  }
  const moved = join(home, 'sessions', `moved-${SESSION}.jsonl`);
  renameSync(file, moved);
  assert.equal(session_path(SESSION, env), moved);
  assert.equal(session_path(SESSION, { CODEX_HOME: folder }), '');
});

test('file diffs batch Git bases, retain dirty starts and bound large rewrites', t => {
  const home = home_fixture(t);
  const git = (...args) => execFileSync('git', ['-C', home, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const path of ['text path.txt', 'dirty.txt', 'deleted.txt']) writeFileSync(join(home, path), 'one\ntwo\n');
  writeFileSync(join(home, 'binary'), Buffer.from([0, 1]));
  writeFileSync(join(home, 'huge'), 'x'.repeat(1024 * 1024 + 1));
  git('-c', 'core.autocrlf=false', 'add', '--', 'text path.txt', 'dirty.txt', 'deleted.txt', 'binary', 'huge');
  const tree = git('write-tree');
  git('update-ref', 'HEAD', git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit-tree', tree, '-m', 'fixture'));
  writeFileSync(join(home, 'dirty.txt'), 'preexisting\n');
  const base = capture_base(home, new Map([['dirty.txt', null]]));
  writeFileSync(join(home, 'dirty.txt'), 'preexisting\nnew\n');
  writeFileSync(join(home, 'text path.txt'), 'zero\none\nthree\n');
  writeFileSync(join(home, 'rewrite'), 'new\n'.repeat(1500));
  writeFileSync(join(home, 'huge'), 'small now\n');
  rmSync(join(home, 'deleted.txt'));
  const diffs = file_diffs(home, ['text path.txt', 'dirty.txt', 'binary', 'huge', 'deleted.txt', 'rewrite'], base);
  assert.deepEqual(diffs.map(diff => [diff.path, diff.skipped ?? diff.added, diff.removed]), [
    ['text path.txt', 2, 1], ['dirty.txt', 1, 0], ['binary', 'binary', undefined],
    ['huge', 'large', undefined], ['deleted.txt', 0, 2], ['rewrite', 1500, 0],
  ]);
  assert.match(diffs[0].patch, /\+zero\n one\n-two\n\+three/);
  assert.equal(diffs[4].deleted, true);
  assert.deepEqual(diffs[5], { path: 'rewrite', added: 1500, removed: 0, patch: '', truncated: true, created: true });
});

const SESSION = '11111111-2222-3333-4444-555555555555';
const prompt = id => `请先读取任务文件：D:/runs/${execution_marker(id)}，完成后提交。`;

function home_fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-cut-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const lines = entries => `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`;

test('Claude forks on its next turn at the last answer before the first taken-back prompt', async t => {
  const home = home_fixture(t), directory = join(home, '.claude', 'projects', 'D--p');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${SESSION}.jsonl`), lines([
    { type: 'user', uuid: 'u1', message: { content: prompt(1) } },
    { type: 'assistant', uuid: 'a1' },
    { type: 'user', uuid: 't1', message: { content: [{ type: 'tool_result', content: execution_marker(2) }] } },
    { type: 'assistant', uuid: 'a2' },
    { type: 'user', uuid: 'u2', message: { content: [{ type: 'text', text: prompt(2) }] } },
    { type: 'assistant', uuid: 'a3' },
  ]));
  const profile = { adapter: 'claude' }, options = { home, env: {} };
  const cut = await branch_session(profile, SESSION, [2, 3], options);
  assert.deepEqual(cut.fork, { from: SESSION, at: 'a2' });
  assert.match(cut.session_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await branch_session(profile, SESSION, [1], options), { session_id: '' });
  assert.equal(await branch_session(profile, SESSION, [9], options), null);
  assert.equal((await branch_session(profile, SESSION, [9], { ...options, always: true })).fork.at, '');
  assert.ok(session_exists('claude', SESSION, options));
  assert.equal(session_exists('claude', cut.session_id, options), false);
  await assert.rejects(branch_session(profile, 'missing', [1], options), /找不到 Claude 会话/);
});

/** A Codex app server that answers initialize and thread/fork, recording what it was asked. */
function codex_server(calls, { stale_profile = '' } = {}) {
  return (executable, args) => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => {} });
    calls.push({ executable, args });
    child.stdin.on('data', chunk => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        calls.push(message);
        if (message.method === 'initialize') child.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
        if (message.method !== 'thread/fork') continue;
        // Codex 0.174.0 reports a saved permission profile name that is no longer defined.
        const refused = stale_profile && !message.params.sandbox;
        child.stdout.write(`${JSON.stringify(refused ? { id: message.id, error: { message: `failed to load configuration: Could not load saved permission profile \`${stale_profile}\`` } }
          : { id: message.id, result: { thread: { id: 'forked-thread' } } })}\n`);
      }
    });
    return child;
  };
}

test('Codex forks through the turn before the first taken-back prompt with its app server', async t => {
  const home = home_fixture(t), directory = join(home, '.codex', 'sessions', '2026', '10', '28');
  mkdirSync(directory, { recursive: true });
  const user = id => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt(id) }] } });
  writeFileSync(join(directory, `rollout-2026-10-28T20-10-07-${SESSION}.jsonl`), lines([
    { type: 'session_meta', payload: { id: SESSION } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }, user(1),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } }, user(2),
  ]));
  const calls = [], profile = { adapter: 'codex_cli', executable: 'codex.exe' };
  const options = { home, env: {}, spawn_process: codex_server(calls) };
  assert.deepEqual(await branch_session(profile, SESSION, [2], options), { session_id: 'forked-thread' });
  assert.deepEqual(calls[0], { executable: 'codex.exe', args: ['app-server'] });
  assert.deepEqual(calls.find(call => call.method === 'thread/fork').params, { threadId: SESSION, excludeTurns: true, lastTurnId: 'turn-1' });
  assert.deepEqual(await branch_session(profile, SESSION, [1], options), { session_id: '' });
  assert.equal(await branch_session(profile, SESSION, [7], options), null);
  calls.length = 0;
  assert.deepEqual(await branch_session(profile, SESSION, [7], { ...options, always: true }), { session_id: 'forked-thread' });
  assert.equal(calls.find(call => call.method === 'thread/fork').params.lastTurnId, undefined);
  // A room thread's saved profile name was defined only for the run that wrote it: the fork is asked again read-only.
  calls.length = 0;
  assert.deepEqual(await branch_session(profile, SESSION, [2], { ...options, spawn_process: codex_server(calls, { stale_profile: `codiscuss-${randomUUID()}` }) }), { session_id: 'forked-thread' });
  assert.deepEqual(calls.filter(call => call.method === 'thread/fork').map(call => call.params.sandbox), [undefined, 'read-only']);
  assert.equal(calls.at(-1).params.approvalPolicy, 'never');
  for (const stale_profile of [`custom-${randomUUID()}`, 'codiscuss-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']) {
    calls.length = 0;
    await assert.rejects(branch_session(profile, SESSION, [2], { ...options, spawn_process: codex_server(calls, { stale_profile }) }), /Could not load saved permission profile/);
    assert.deepEqual(calls.filter(call => call.method === 'thread/fork').map(call => call.params.sandbox), [undefined]);
  }
});

test('agy copies its conversation database without the steps from the first taken-back prompt on', async t => {
  const home = home_fixture(t), directory = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${SESSION}.db`);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)');
  db.prepare('INSERT INTO trajectory_meta VALUES (?,?)').run('trajectory', SESSION);
  const payload = text => Buffer.concat([Buffer.from([0x0a, 0x10]), Buffer.from(text, 'utf8')]);
  [prompt(1), 'answer', prompt(2), 'answer'].forEach((text, idx) => db.prepare('INSERT INTO steps VALUES (?,?)').run(idx, payload(text)));
  db.close();
  const profile = { adapter: 'antigravity_cli' }, options = { home, env: {} };
  const cut = await branch_session(profile, SESSION, [2], options);
  const copy = new DatabaseSync(join(directory, `${cut.session_id}.db`), { readOnly: true });
  assert.deepEqual(copy.prepare('SELECT idx FROM steps ORDER BY idx').all().map(row => row.idx), [0, 1]);
  assert.equal(copy.prepare('SELECT cascade_id FROM trajectory_meta').get().cascade_id, cut.session_id);
  copy.close();
  const original = new DatabaseSync(file, { readOnly: true });
  assert.equal(original.prepare('SELECT COUNT(*) AS count FROM steps').get().count, 4);
  original.close();
  assert.deepEqual(await branch_session(profile, SESSION, [1], options), { session_id: '' });
  assert.equal(await branch_session(profile, SESSION, [5], options), null);
  const whole = await branch_session(profile, SESSION, [5], { ...options, always: true });
  const kept = new DatabaseSync(join(directory, `${whole.session_id}.db`), { readOnly: true });
  assert.equal(kept.prepare('SELECT COUNT(*) AS count FROM steps').get().count, 4);
  kept.close();
  assert.ok(readFileSync(file).length);
});

test('a model API member copies its Pi session up to the first taken-back prompt into a new session', async t => {
  const home = home_fixture(t), directory = join(home, '.codiscuss', 'pi', 'sessions');
  mkdirSync(directory, { recursive: true });
  const user = (id, parent, execution) => ({ type: 'message', id, parentId: parent,
    message: { role: 'user', content: [{ type: 'text', text: `{"room":{}}\n\n（执行标记 ${execution_marker(execution)}，无需处理）` }] } });
  const assistant = (id, parent) => ({ type: 'message', id, parentId: parent, message: { role: 'assistant', content: [] } });
  const original = lines([{ type: 'session', version: 3, id: SESSION, cwd: home },
    { type: 'model_change', id: 'm0', parentId: null, provider: 'codiscuss', modelId: 'deepseek-flash' },
    user('u1', 'm0', 1), assistant('a1', 'u1'), user('u2', 'a1', 2), assistant('a2', 'u2')]);
  const file = join(directory, `2026-11-11T00-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(file, original);
  const profile = { adapter: 'api' };
  const copy_of = id => readFileSync(join(directory, readdirSync(directory).find(name => name.endsWith(`_${id}.jsonl`))), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));

  assert.equal(await branch_session(profile, SESSION, [3], { home }), null, 'nothing taken back is in the session');
  const cut = await branch_session(profile, SESSION, [2], { home });
  assert.ok(session_exists('api', cut.session_id, { home }));
  const copy = copy_of(cut.session_id);
  assert.deepEqual(copy.map(entry => entry.id), [cut.session_id, 'm0', 'u1', 'a1']);
  assert.equal(copy[0].parentSession, file);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(await branch_session(profile, SESSION, [1], { home }), { session_id: '' }, 'a cut before every prompt starts anew');
  // A forked room copies the whole session; one bound before Pi ran API members has no session here and starts anew.
  assert.deepEqual(copy_of((await branch_session(profile, SESSION, [], { home, always: true })).session_id).length, 6);
  assert.deepEqual(await branch_session(profile, 'api-0000', [], { home, always: true }), { session_id: '' });
});

test('stored conversations are listed newest first with their titles and previewed without injected context', t => {
  const home = home_fixture(t), options = { home, env: {} };
  const project = join(home, 'project'), elsewhere = join(home, 'elsewhere');
  const claude = join(home, '.claude', 'projects', 'D--p');
  mkdirSync(claude, { recursive: true });
  const titled = '22222222-2222-3333-4444-555555555555';
  writeFileSync(join(claude, `${SESSION}.jsonl`), lines([
    { type: 'user', cwd: elsewhere, message: { content: '<system-reminder>injected</system-reminder>compare the two layouts' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'The second one.' }] } },
  ]));
  writeFileSync(join(claude, `${titled}.jsonl`), lines([
    { type: 'user', cwd: project, timestamp: '2026-11-15T00:00:00.000Z', message: { content: 'first prompt' } },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'output' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }, { type: 'text', text: 'done' }] } },
    { type: 'ai-title', aiTitle: 'machine title' }, { type: 'custom-title', customTitle: 'owner title' },
  ]));
  utimesSync(join(claude, `${SESSION}.jsonl`), new Date(1000), new Date(1000));
  const listed = software_sessions('claude', options);
  assert.equal(listed.available, true);
  assert.deepEqual(listed.sessions.map(session => [session.id, session.title, session.cwd]),
    [[titled, 'owner title', project], [SESSION, 'compare the two layouts', elsewhere]]);
  assert.equal(listed.next_offset, null);
  assert.deepEqual(software_sessions('claude', { ...options, query: 'LAYOUTS' }).sessions.map(session => session.id), [SESSION]);
  assert.deepEqual(software_sessions('claude', { ...options, cwd: project }).sessions.map(session => session.id), [titled]);
  assert.deepEqual(software_sessions('claude', { ...options, limit: 1 }).next_offset, 1);
  const preview = session_preview('claude', titled, options);
  assert.deepEqual(preview.messages.map(message => [message.role, message.text]), [['user', 'first prompt'], ['assistant', 'done']]);
  assert.equal(preview.cwd, project);
  assert.throws(() => session_preview('claude', '33333333-2222-3333-4444-555555555555', options), /找不到 Claude 会话/);

  const threads = join(home, '.codex', 'sessions', '2026', '11', '15');
  mkdirSync(threads, { recursive: true });
  const thread = '01a1de46-e39a-73f2-874e-b38731e8465c', review = '01a1de46-e39a-73f2-874e-b38731e84000';
  const message = (role, text) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  writeFileSync(join(threads, `rollout-2026-11-15T00-00-00-${thread}.jsonl`), lines([
    { type: 'session_meta', payload: { id: thread, cwd: project, thread_source: 'user' } },
    message('user', '# AGENTS.md instructions for the project'), message('user', '<environment_context>shell</environment_context>'),
    message('user', 'say hello'), message('assistant', 'Hello.'),
  ]));
  writeFileSync(join(threads, `rollout-2026-11-15T00-00-01-${review}.jsonl`), lines([{ type: 'session_meta', payload: { id: review, cwd: project, thread_source: 'guardian_review' } }]));
  writeFileSync(join(home, '.codex', 'session_index.jsonl'), lines([{ id: thread, thread_name: 'old name' }, { id: thread, thread_name: 'Respond to greeting' }]));
  for (const adapter of ['codex_cli', 'codex']) {
    assert.deepEqual(software_sessions(adapter, options).sessions.map(session => [session.id, session.title]), [[thread, 'Respond to greeting']], adapter);
  }
  assert.deepEqual(session_preview('codex_cli', thread, options).messages.map(item => item.text), ['say hello', 'Hello.']);

  // agy: titles and folders from its own index, prompts and replies from the conversation's protobuf steps.
  const agy = join(home, '.gemini', 'antigravity-cli'), conversation = '7acccfdf-7685-4e43-81a0-ff89f4caab17', room_made = 'a0713e60-0f23-4746-aeb9-ca591552a8cf';
  mkdirSync(join(agy, 'conversations'), { recursive: true });
  const varint = value => { const bytes = []; do { bytes.push((value & 127) | (value > 127 ? 128 : 0)); value = Math.floor(value / 128); } while (value); return bytes; };
  const field = (number, value) => typeof value === 'number' ? Buffer.from([...varint(number * 8), ...varint(value)])
    : (body => Buffer.concat([Buffer.from([...varint(number * 8 + 2), ...varint(body.length)]), body]))(Buffer.isBuffer(value) ? value : Buffer.from(value));
  const index = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  index.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text, preview text, workspace_uris text, app_data_dir text,
    project_id text, agent_name text DEFAULT '', parent_conversation_id text DEFAULT '', nesting_depth integer DEFAULT 0)`);
  const summary = index.prepare('INSERT INTO conversation_summaries (conversation_id,title,preview,workspace_uris,app_data_dir,project_id) VALUES (?,?,?,?,?,?)');
  summary.run(conversation, '', 'compare the agy layouts', JSON.stringify([pathToFileURL(project).href]), 'antigravity-cli', 'default-cli-project');
  summary.run(room_made, '', 'room task', JSON.stringify([pathToFileURL(project).href]), 'antigravity-cli', 'outside-of-project');
  index.close();
  for (const id of [conversation, room_made]) {
    const db = new DatabaseSync(join(agy, 'conversations', `${id}.db`));
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, step_payload blob)');
    const step = db.prepare('INSERT INTO steps VALUES (?,?,?)');
    step.run(0, 14, Buffer.concat([field(5, field(1, field(1, 1794787200))), field(19, field(2, 'say hello'))]));
    step.run(1, 17, Buffer.alloc(0));
    step.run(2, 15, field(20, field(1, 'Hello.')));
    db.close();
  }
  assert.deepEqual(software_sessions('antigravity_cli', options).sessions.map(session => [session.id, session.title, session.cwd]),
    [[conversation, 'compare the agy layouts', project]]);
  assert.deepEqual(session_preview('antigravity_cli', conversation, options).messages.map(item => [item.role, item.text, item.at]),
    [['user', 'say hello', '2026-11-16T00:00:00.000Z'], ['assistant', 'Hello.', '']]);
  assert.throws(() => session_preview('antigravity_cli', room_made, options), /找不到可续接的 agy 会话/);

  // A request without the computer owner's standing sees only conversations made in folders it may use.
  const list = (adapter, extra) => software_sessions(adapter, { ...options, ...extra });
  const preview_of = (adapter, id) => session_preview(adapter, id, options);
  const accept = cwd => cwd === project;
  assert.deepEqual(browse_sessions({ adapter: 'claude' }, { accept, list }).sessions.map(session => session.id), [titled]);
  assert.equal(browse_sessions({ adapter: 'claude', action: 'preview', session_id: titled }, { accept, preview: preview_of }).title, 'owner title');
  assert.throws(() => browse_sessions({ adapter: 'claude', action: 'preview', session_id: SESSION }, { accept, preview: preview_of }),
    error => error.message.includes(join(home, 'elsewhere')));
  assert.throws(() => browse_sessions({ adapter: 'unknown' }), /适配器/);
  assert.throws(() => browse_sessions({ adapter: 'claude', offset: -1 }), /分页/);
});

test('a destroyed room removes the sessions it created with their copies and keeps borrowed or shared ones', t => {
  const home = home_fixture(t), env = {}, room = join(home, 'room'), projects = join(home, '.claude', 'projects', 'D--p');
  const own = SESSION, borrowed = '22222222-2222-3333-4444-555555555555', shared = '33333333-2222-3333-4444-555555555555';
  mkdirSync(projects, { recursive: true });
  mkdirSync(join(projects, own, 'subagents'), { recursive: true });
  for (const id of [own, borrowed, shared]) writeFileSync(join(projects, `${id}.jsonl`), lines([{ type: 'user', sessionId: id }]));
  writeFileSync(join(home, '.claude', 'history.jsonl'), lines([{ display: '秘密', sessionId: own }, { display: '别的', sessionId: borrowed }]));
  const codex = join(home, '.codex', 'sessions', '2026', '11', '22'), thread = '44444444-2222-3333-4444-555555555555';
  mkdirSync(codex, { recursive: true });
  writeFileSync(join(codex, `rollout-2026-11-22T00-00-00-${thread}.jsonl`), lines([{ type: 'session_meta', payload: { id: thread } }]));
  writeFileSync(join(home, '.codex', 'session_index.jsonl'), lines([{ id: thread, thread_name: '机密' }]));
  mkdirSync(room, { recursive: true });
  const db = new DatabaseSync(join(room, 'runtime.sqlite3'));
  db.exec('CREATE TABLE bindings(participant TEXT PRIMARY KEY,session_id TEXT NOT NULL)');
  for (const [name, id] of [['Claude', own], ['Borrowed', borrowed], ['Shared', shared], ['Codex', thread]]) db.prepare('INSERT INTO bindings VALUES (?,?)').run(name, id);
  db.close();
  const config = { directory: room, participants: { Claude: { adapter: 'claude' }, Borrowed: { adapter: 'claude', session_id: borrowed },
    Shared: { adapter: 'claude' }, Codex: { adapter: 'codex_cli' } } };
  const rewound = '55555555-2222-3333-4444-555555555555';
  writeFileSync(join(projects, `${rewound}.jsonl`), lines([{ type: 'user', sessionId: rewound }]));
  // A member removed from the room still had its session cleaned; one that joined with the user's session keeps it.
  const gone = '66666666-2222-3333-4444-555555555555', lent = '77777777-2222-3333-4444-555555555555';
  for (const id of [gone, lent]) writeFileSync(join(projects, `${id}.jsonl`), lines([{ type: 'user', sessionId: id }]));
  // The removed lender shares its name with a present member: entries are per member, so its session still stays.
  const items = destroy_room_sessions(config, new Set([shared]), { env, home }, [{ name: 'Claude', ids: [rewound, 'never-ran-here'], borrowed: false, removed: false },
    { name: 'Removed', ids: [gone], borrowed: false, removed: true }, { name: 'Claude', ids: [lent], borrowed: true, removed: true }]);
  assert.deepEqual(items.filter(item => item.kind === 'sessions'), [{ kind: 'sessions', adapter: 'claude', state: 'deleted', count: 3 },
    { kind: 'sessions', adapter: 'codex_cli', state: 'deleted', count: 1 }]);
  assert.deepEqual(items.find(item => item.kind === 'kept_sessions'), { kind: 'kept_sessions', state: 'kept', count: 3 });
  assert.equal(session_exists('claude', own, { env, home }), false);
  assert.deepEqual(readdirSync(projects).sort(), [`${borrowed}.jsonl`, `${shared}.jsonl`, `${lent}.jsonl`].sort());
  // The software's shared prompt history and thread index are reported as kept, never rewritten.
  assert.match(readFileSync(join(home, '.claude', 'history.jsonl'), 'utf8'), /秘密/);
  assert.deepEqual(items.filter(item => item.kind === 'software_stores').map(item => item.adapter), ['claude', 'codex_cli']);
  assert.equal(session_exists('codex_cli', thread, { env, home }), false);
});

test('destroying all rooms clears every conversation the software keeps and leaves login and settings', t => {
  const home = home_fixture(t), env = {};
  const claude = join(home, '.claude'), codex = join(home, '.codex'), agy = join(home, '.gemini', 'antigravity-cli');
  for (const folder of [join(claude, 'projects', 'D--p'), join(codex, 'sessions', '2026'), join(agy, 'conversations')]) mkdirSync(folder, { recursive: true });
  for (const file of [join(claude, 'projects', 'D--p', `${SESSION}.jsonl`), join(claude, 'history.jsonl'), join(claude, '.credentials.json'),
    join(codex, 'session_index.jsonl'), join(codex, 'state_5.sqlite'), join(codex, 'auth.json'), join(agy, 'conversations', 'a.db'), join(agy, 'settings.json')]) writeFileSync(file, 'x');
  const result = wipe_software_histories({ env, home });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(readdirSync(claude).sort(), ['.credentials.json']);
  assert.deepEqual(readdirSync(codex).sort(), ['auth.json']);
  assert.deepEqual(readdirSync(agy).sort(), ['settings.json']);
});

test('clearing the software conversations is refused outside an account running as its own Windows user', t => {
  const home = home_fixture(t);
  assert.throws(() => wipe_histories(home, { DISCUSS_ENTRY_KEY_FILE: join(home, 'key') }), /独立 Windows 用户/);
});

test('a destroyed room removes its draft unless shared, leaving legacy recycled files alone', t => {
  const home = join(home_fixture(t), 'service'), workspace = `${home}-workspace`, trash = `${home}-workspace-trash`;
  const own = join(workspace, '测试-0ec270'), shared = join(workspace, '共用-123456'), project = join(home, 'project');
  for (const folder of [own, shared, project, join(trash, 'a-11111111', 'item')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(own, 'test.txt'), 'x');
  writeFileSync(join(trash, 'a-11111111', 'meta.json'), JSON.stringify({ root: own, path: 'old.txt', name: 'old.txt', kind: 'file' }));
  const old = join(trash, 'a-11111111', 'item', 'old.txt');
  writeFileSync(old, 'keep');
  assert.deepEqual(destroy_draft_space(home, { cwd: own }, new Set()), [{ kind: 'draft_space', state: 'deleted' }]);
  assert.equal(existsSync(own), false);
  assert.equal(readFileSync(old, 'utf8'), 'keep');
  assert.deepEqual(destroy_draft_space(home, { cwd: shared }, new Set([shared])), [{ kind: 'draft_space', state: 'kept', detail: 'shared' }]);
  // A project the user chose is theirs: destroying the room leaves it alone.
  assert.deepEqual(destroy_draft_space(home, { cwd: project }, new Set()), []);
  assert.ok(existsSync(shared) && existsSync(project));
});
