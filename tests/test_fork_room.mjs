/** A forked room registers its local members on branches of the source room's sessions; the source stays as it was. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { listen_local } from './local_port.mjs';
import { fork_room } from '../runner/discussion_launch.mjs';
import { DiscussionStore } from '../runner/discussion_runner.mjs';
import { read_registry, register_room } from '../runner/discussion_service.mjs';
import { adapter_of, execution_marker } from '../runner/adapters/index.mjs';
import { prepare_agy_project } from '../runner/adapters/antigravity_cli.mjs';

test('forking registers members on branches of their sessions without the executions left out', async t => {
  const home = mkdtempSync(join(tmpdir(), 'discussion-fork-'));
  const saved = process.env.CLAUDE_CONFIG_DIR;
  const source_token = 'source-owner'.repeat(4), token = 'forked-owner'.repeat(4);
  const tokens = { source: source_token, forked: token };
  const server = createServer((request, response) => {
    const room = request.url.split('/')[3];
    const ok = request.headers['x-discussion-token'] === tokens[room];
    response.writeHead(ok ? 200 : 403, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(!ok ? { error: '凭据无效' } : request.url.endsWith('/inbox') ? { members: [] }
      : { mode: 'free', free: { members: ['Claude', 'Codex'].map(name => ({ name, access: 'runner', status: 'away' })) } }));
  });
  await listen_local(server);
  t.after(async () => {
    saved === undefined ? delete process.env.CLAUDE_CONFIG_DIR : process.env.CLAUDE_CONFIG_DIR = saved;
    await new Promise(resolve_close => server.close(resolve_close));
    rmSync(home, { recursive: true, force: true });
  });
  process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  const sessions = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'work');
  mkdirSync(sessions, { recursive: true });
  const claude_log = join(sessions, 'claude-session-1.jsonl');
  const log = [
    { type: 'user', uuid: 'u1', cwd: home, message: { content: `读取 ${execution_marker(7)}` } }, { type: 'assistant', uuid: 'a1', cwd: home },
    { type: 'user', uuid: 'u2', cwd: home, message: { content: `读取 ${execution_marker(9)}` } }, { type: 'assistant', uuid: 'a2', cwd: home }];
  writeFileSync(claude_log, `${log.map(entry => JSON.stringify(entry)).join('\n')}\n`);
  const site = `http://127.0.0.1:${server.address().port}`;
  const path = join(home, 'source.json');
  writeFileSync(path, JSON.stringify({ site, room: 'source', token: source_token, mode: 'free', data_directory: join(home, 'runtime'),
    members: { Claude: { token: 'claude-member'.repeat(3) }, Codex: { token: 'codex-member'.repeat(3) } }, participants: {
      Claude: { adapter: 'claude', executable: process.execPath },
      Codex: { adapter: 'codex_cli', executable: process.execPath } },
    workflow: { id: 'story-serial', enabled: true, members: { critic: 'Codex' } } }));
  register_room(home, path);
  const source_store = new DiscussionStore(join(home, 'runtime'));
  source_store.bind('Claude', 'claude-session-1');
  source_store.close();

  const input = { site, room_id: 'forked', token, source_room_id: 'source', source_token, executions: { Claude: [9], Codex: [3] } };
  await assert.rejects(() => fork_room(home, { ...input, source_token: 'wrong-owner'.repeat(4) }), /HTTP 403/);
  const result = await fork_room(home, input);
  assert.deepEqual(result, { room_id: 'forked', registered: true, members: [{ name: 'Claude', status: 'forked' }, { name: 'Codex', status: 'fresh' }] });
  const forked_path = read_registry(home).find(item => item !== resolve(path));
  const forked = JSON.parse(readFileSync(forked_path, 'utf8'));
  assert.equal(forked.room, 'forked');
  assert.deepEqual(forked.keep_manual, []);
  assert.deepEqual(forked.workflow, { id: 'story-serial', enabled: true, members: { critic: 'Codex' } }, 'the fork keeps the workflow binding');
  assert.equal(forked.participants.Claude.cwd, home, 'Claude works where its session was recorded');
  assert.equal('session_id' in forked.participants.Claude, false);
  const store = new DiscussionStore(forked.data_directory);
  const binding = store.binding('Claude').session_id;
  const pending = JSON.parse(store.db.prepare("SELECT value FROM metadata WHERE key='session-fork:Claude'").get().value);
  store.close();
  assert.match(binding, /^[0-9a-f-]{36}$/);
  assert.deepEqual(pending, { from: 'claude-session-1', at: 'a1' });
  assert.equal(readFileSync(claude_log, 'utf8').split('\n').filter(Boolean).length, 4, 'the source session is untouched');
  await assert.rejects(() => fork_room(home, input), /已在本机登记/);
});

test('agy room fork preserves adopted permissions and isolates a failed project record', async t => {
  const home = mkdtempSync(join(tmpdir(), 'discussion-fork-agy-'));
  const variable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[variable];
  process.env[variable] = home;
  const names = ['Antigravity-broken', 'Antigravity', 'Antigravity-adopted'];
  const server = createServer((request, response) => {
    response.end(JSON.stringify({ free: { members: names.map(name => ({ name, access: 'runner', status: 'away' })) } }));
  });
  t.after(async () => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
    await new Promise(close => server.close(close));
    rmSync(home, { recursive: true, force: true });
  });
  await listen_local(server);
  const site = `http://127.0.0.1:${server.address().port}`;
  const path = create_agy_source(home, site, names);
  const session = adapter_of('antigravity_cli').session;
  const register = session.on_branch;
  t.mock.method(session, 'on_branch', (directory, name, ...args) => {
    if (name === names[0]) throw new Error('project write failed');
    return register(directory, name, ...args);
  });
  const result = await fork_room(home, { site, room_id: 'forked', token: 'f'.repeat(32),
    source_room_id: 'source', source_token: 's'.repeat(32) });
  assert.deepEqual(result.members.map(member => member.status), ['failed', 'forked', 'forked'], JSON.stringify(result.members));
  const forked = JSON.parse(readFileSync(read_registry(home).find(item => item !== resolve(path)), 'utf8'));
  assert.ok(!forked.members[names[0]] && !forked.participants[names[0]]);
  const directory = forked.data_directory;
  const store = new DiscussionStore(directory);
  const binding = store.binding(names[1]), adopted = store.binding(names[2]);
  store.close();
  assert.equal(forked.participants[names[2]].session_id, adopted.session_id);
  assert.notEqual(adopted.session_id, '11111111-2222-3333-4444-555555555552');
  assert.ok(!forked.participants[names[1]].session_id);
  assert.equal(readdirSync(directory).filter(file => file.startsWith('agy-project-')).length, 1);
  const prepared = prepare_agy_project(forked.participants[names[1]], binding,
    { participant: names[1], directory, draft_directory: home, extra_directories: [], skill_directories: [] }, home);
  assert.equal(prepared.project_id, 'outside-of-project');
});

function create_agy_source(home, site, names) {
  const conversations = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(conversations, { recursive: true });
  const path = join(home, 'source.json'), data_directory = join(home, 'runtime');
  const store = new DiscussionStore(data_directory);
  const participants = {}, members = {};
  for (const [index, name] of names.entries()) {
    const session_id = `11111111-2222-3333-4444-55555555555${index}`;
    const db = new DatabaseSync(join(conversations, `${session_id}.db`));
    db.exec('CREATE TABLE trajectory_meta (cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)');
    db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(session_id);
    db.prepare('INSERT INTO steps VALUES (0,?)').run(Buffer.from('first'));
    db.close();
    members[name] = { token: name.repeat(4) };
    participants[name] = { adapter: 'antigravity_cli', executable: process.execPath, project_access: 'full', cwd: home };
    if (index === 2) participants[name].session_id = session_id;
    store.bind(name, session_id);
  }
  store.close();
  writeFileSync(path, JSON.stringify({ site, room: 'source', token: 's'.repeat(32), mode: 'free', data_directory, members, participants }));
  register_room(home, path);
  return path;
}
