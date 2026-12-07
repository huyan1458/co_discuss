import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPublicKey, publicEncrypt, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { draw_design, expert_presets, host_control, launch_discussion, presets_command, room_models, room_settings, save_launch_settings } from '../runner/discussion_launch.mjs';
import { api, load_config } from '../runner/discussion_runner.mjs';
import { save_api_key } from '../runner/discussion_api.mjs';
import { with_child_environment } from '../runner/adapters/index.mjs';
import { allowed_command } from '../runner/adapters/claude_lockdown_hook.mjs';
import { model_environment } from '../runner/model_service.mjs';
import { design_check, design_environment } from '../runner/design_service.mjs';
import { LEGACY_SENIOR_DESIGNER, SENIOR_DESIGNER_PRESET, SENIOR_DESIGNER_ROLE } from '../runner/expert_prompts.mjs';
import { change_project_expert } from '../runner/experts.mjs';
import { free_task_files } from '../runner/free_runner.mjs';
import { save_image_settings } from '../runner/image_service.mjs';
import { admin_cli } from '../runner/admin_cli.mjs';
import { open_relay_request, relayed_command, run_launch_command } from '../runner/remote_launch.mjs';
import { guard_remote_request } from '../runner/remote_policy.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOCAL = { 'X-CoDiscuss-Local': '1' };

function assert_media_denied(response) {
  assert.equal(response.status, 403, JSON.stringify(response.body));
  assert.equal(response.body.code, 'media_owner_required', JSON.stringify(response.body));
}

async function media_room(t, media = {}, fail_upload = '', implicit_owner = true) {
  const tmp = join(ROOT, '.test-tmp');
  mkdirSync(tmp, { recursive: true });
  const home = mkdtempSync(join(tmp, 'media-routes-'));
  const script = `import sys
from backend.server import DiscussionHandler, DiscussionServer, init_database
receive = DiscussionHandler.receive_room_attachment
def receive_fixture(self, connection, room_id, metadata, length, oversized):
    if metadata["file_name"] == sys.argv[2]:
        self.rfile.read(length)
        return self.respond({"error": "fixture upload failure"}, 503)
    return receive(self, connection, room_id, metadata, length, oversized)
DiscussionHandler.receive_room_attachment = receive_fixture
init_database(sys.argv[1], seed=False)
server = DiscussionServer(('127.0.0.1', 0), sys.argv[1], local_launch=True)
while server.server_port <= 10080:
    server.server_close()
    server = DiscussionServer(('127.0.0.1', 0), sys.argv[1], local_launch=True)
server.local_site = sys.argv[3] == "local"
print(server.server_port, flush=True)
server.serve_forever()`;
  const env = { ...process.env, DISCUSS_SERVICE_HOME: home, PYTHONDONTWRITEBYTECODE: '1' };
  delete env.DISCUSS_ACCESS_FILE;
  delete env.DISCUSS_ENTRY_KEY_FILE;
  const child = spawn(process.platform === 'win32' ? 'python' : 'python3',
    ['-u', '-c', script, join(home, 'site.sqlite3'), fail_upload, implicit_owner ? 'local' : 'session'],
    { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => { child.kill(); await closed; rmSync(home, { recursive: true, force: true }); });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(Number(String(data).trim())));
    child.once('error', reject);
    child.once('exit', () => reject(new Error(stderr)));
  });
  const site = `http://127.0.0.1:${port}`;
  return { home, site, ...await add_media_room(home, site, media) };
}

async function add_media_room(home, site, media = {}) {
  const participants = { Codex: { adapter: 'codex_cli', executable: process.execPath } };
  save_launch_settings(home, { participants });
  const { config_path } = await launch_discussion(home, { site, entry: 'web', participants, ...media,
    room: { title: 'Media route fixture', mode: 'free', host: 'Codex', members: [{ name: 'Codex', access: 'runner' }], limits: { max_rounds: 3, max_minutes: 15 },
      submission_id: randomUUID() } }, { start_service: async () => ({ running: true }) });
  const config = load_config(config_path), room = `/api/rooms/${config.room}`;
  return { config, config_path, room, proof: { site, room_id: config.room, token: config.token } };
}

async function json(site, path, body, headers = {}) {
  const response = await fetch(site + path, { headers: { 'Content-Type': 'application/json', ...headers },
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() };
}

test('owner media messages keep attachments and do not start a host request', async t => {
  const f = await media_room(t, { image_generation: true, image_mode: 'both' });
  const mock = createServer((req, res) => {
    assert.equal(req.url, '/v1/images/generations');
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('mock image').toString('base64') }] }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'fixture-key' });
  save_image_settings(f.home, { base_url, api_key_ref, model: 'gpt-image-1' });
  const route = '/api/local/image-generate', member = { 'X-Discussion-Token': f.config.members.Codex.token };
  const owner = { 'X-Discussion-Token': f.config.token };
  const draw = { ...f.proof, action: 'generate', prompt: 'isolated image fixture' };
  assert_media_denied(await json(f.site, route, draw));
  const denied = await json(f.site, route, { ...draw, token: f.config.members.Codex.token }, LOCAL);
  assert_media_denied(denied);
  const host = `localhost:${new URL(f.site).port}`;
  const generated = await json(`http://${host}`, route, { ...draw, site: 'https://invalid.test', token: '' }, LOCAL);
  assert.equal(generated.status, 200, JSON.stringify(generated.body));
  const id = generated.body.images[0].attachment_id;
  const post = { author: '用户', text: '@Codex [图片 #1]', attachment_ids: [id], no_wake: true, submission_id: randomUUID() };
  assert_media_denied(await json(f.site, f.room + '/messages', { ...post, author: 'Codex' }, member));
  assert.equal((await json(f.site, f.room + '/messages', { ...post, no_wake: 'true' }, owner)).status, 400);
  const sent = await json(f.site, f.room + '/messages', post);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.attachments[0].id, id);
  assert.equal((await json(f.site, f.room + '/messages', post, owner)).status, 200);
  assert.equal((await json(f.site, f.room + '/messages', { ...post, no_wake: false }, owner)).status, 409);
  assert.equal((await json(f.site, f.room + '/messages', { ...post, no_wake: undefined }, owner)).status, 409);
  const room = () => json(f.site, f.room, undefined, owner);
  assert.deepEqual((await room()).body.free.requests, []);
  const events = await json(f.site, f.room + '/events', undefined, owner);
  const write = events.body.events.find(event => event.kind === 'api.write' && event.data.path === '/messages' && event.data.status === 201);
  assert.equal(JSON.parse(write.data.payload).no_wake, true);
  const ordinary = { author: '用户', text: 'regular message', submission_id: randomUUID() };
  assert.equal((await json(f.site, f.room + '/messages', ordinary, owner)).status, 201);
  assert.equal((await json(f.site, f.room + '/messages', { ...ordinary, no_wake: false }, owner)).status, 200);
  assert.equal((await json(f.site, f.room + '/messages', { ...ordinary, no_wake: true }, owner)).status, 409);
  assert.equal((await room()).body.free.requests.length, 1);
  const queued = { ...ordinary, submission_id: randomUUID(), queue: true };
  assert.ok((await json(f.site, f.room + '/messages', queued, owner)).body.queued);
  assert.equal((await json(f.site, f.room + '/messages', { ...queued, no_wake: true }, owner)).status, 409);
});

function silent_media_message(metadata) {
  return { author: '用户', text: 'generated media fixture', no_wake: true, submission_id: randomUUID(), media_request: metadata };
}

test('media request display metadata survives details and lists without retaining arbitrary request data', async t => {
  const f = await media_room(t);
  const owner = { 'X-Discussion-Token': f.config.token };
  const path = f.room + '/messages';
  const display = { mode: 'image', action: 'edit', model: 'custom/image-v2', size: '1536x1024',
    quality: 'high', output_format: 'gif', n: 2, seconds: 4, background: 'opaque', complexity: 'medium',
    moderation: 'low', frame_count: 8, frame_duration_ms: 120, input_fidelity: 'high' };
  const secret = 'fixture-secret-not-for-storage';
  const post = silent_media_message({ ...display, token: secret, api_key: secret,
    images: [{ data: secret.repeat(200) }], unknown: secret });
  assert_media_denied(await json(f.site, path, { ...post, author: 'Codex' }, { 'X-Discussion-Token': f.config.members.Codex.token }));
  const written = await json(f.site, path, post, owner);
  assert.equal(written.status, 201, JSON.stringify(written.body));
  const { id } = written.body.message;
  assert.deepEqual(written.body.message.media_request, display);
  assert.equal(written.body.message.media_meta, undefined);
  assert.deepEqual((await json(f.site, path + '/' + id)).body.media_request, display);
  for (const suffix of ['', '?before=0&limit=10']) {
    const list = await json(f.site, path + suffix);
    assert.deepEqual(list.body.messages.find(message => message.id === id)?.media_request, display);
  }
  assert.equal((await json(f.site, path, { ...post, media_request: display }, owner)).status, 200);
  assert.equal((await json(f.site, path, { ...post, media_request: { ...display, n: 3 } }, owner)).status, 409);
  const dirty = silent_media_message({ mode: 'video', model: 'z'.repeat(129), size: '999999x1024', action: {},
    quality: 'wrong', output_format: ['mp4'], n: true, seconds: '12', background: 'data:image/png;base64,x',
    complexity: false, moderation: ' '.repeat(200), frame_count: 17, frame_duration_ms: 2000.5, input_fidelity: null });
  const sanitized = await json(f.site, path, dirty, owner);
  assert.equal(sanitized.status, 201);
  assert.deepEqual(sanitized.body.message.media_request, { mode: 'video' });
  const masked = await json(f.site, path, silent_media_message({ model: 'sk-provider-secret', action: 1 }), owner);
  assert.equal(masked.status, 201);
  assert.equal(masked.body.message.media_request, undefined);
  const opaque = await json(f.site, path, silent_media_message({ mode: 'image', model: f.config.token }), owner);
  assert.deepEqual(opaque.body.message.media_request, { mode: 'image' });
  const ordinary = await json(f.site, path, { ...silent_media_message(display), no_wake: false }, owner);
  assert.equal(ordinary.status, 201);
  assert.equal(ordinary.body.message.media_request, undefined);
  const audit = await json(f.site, f.room + '/events', undefined, owner);
  assert.equal(JSON.stringify(audit.body).includes(secret), false);
});

test('startup migrates the old no-wake table without changing historical messages', async t => {
  const f = await media_room(t);
  const path = f.room + '/messages';
  const post = silent_media_message(undefined);
  const old = await json(f.site, path, post);
  assert.equal(old.status, 201);
  const database = join(f.home, 'site.sqlite3');
  const db = new DatabaseSync(database);
  db.exec('ALTER TABLE message_no_wake DROP COLUMN media_meta');
  db.close();
  const script = 'import sys; from backend.server import init_database; init_database(sys.argv[1], seed=False); init_database(sys.argv[1], seed=False)';
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', script, database],
    { cwd: ROOT, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, windowsHide: true });
  const historical = await json(f.site, path + '/' + old.body.message.id);
  assert.equal(historical.status, 200);
  assert.equal(historical.body.media_request, undefined);
  assert.equal((await json(f.site, path, post)).status, 200);
  assert.equal((await json(f.site, path, { ...post, no_wake: false })).status, 409);
  const newer = await json(f.site, path, silent_media_message({ mode: 'video', output_format: 'mp4', seconds: 4 }));
  assert.deepEqual(newer.body.message.media_request, { mode: 'video', output_format: 'mp4', seconds: 4 });
});

test('local video settings, verification and generation share the same owner route', async t => {
  const f = await media_room(t, { video_generation: true });
  const calls = [];
  const mock = createServer((req, res) => {
    calls.push(req.url);
    req.resume();
    if (req.url === '/v1/videos/fixture/content') {
      res.end(Buffer.from('0000ftypisom'));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'fixture-video' }] }
      : { id: 'fixture', status: 'completed' }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'fixture-key' });
  const settings = await json(f.site, '/api/local/video-settings', { base_url, api_key_ref, model: 'fixture-video' }, LOCAL);
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  assert.equal(settings.body.configured, true);
  assert.equal((await json(f.site, '/api/local/video-check', {}, LOCAL)).status, 200);
  const input = { ...f.proof, prompt: 'video fixture', seconds: 4, size: '720x1280' };
  const invalid = await json(f.site, '/api/local/video-generate', { ...input, seconds: 100 }, LOCAL);
  assert.equal(invalid.status, 400);
  const video = await json(f.site, '/api/local/video-generate', input, LOCAL);
  assert.equal(video.status, 200, JSON.stringify(video.body));
  assert.match(video.body.video.attachment_id, /^[a-f0-9]{32}$/);
  assert.equal(video.body.video.resolution, input.size);
  assert.deepEqual(calls, ['/v1/models', '/v1/videos', '/v1/videos/fixture/content']);
});

async function async_video_fixture(t, f) {
  let release, arrived;
  const hold = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { arrived = resolve; });
  const calls = [];
  const mock = createServer(async (req, res) => {
    calls.push(req.url);
    req.resume();
    if (req.url === '/v1/videos/async-fixture/content') {
      res.end(Buffer.from('0000ftypisom'));
      return;
    }
    arrived();
    await hold;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: 'async-fixture', status: 'completed' }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => { release(); mock.close(); });
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'async-fixture-key' });
  const settings = await json(f.site, '/api/local/video-settings', { base_url, api_key_ref, model: 'fixture-video' }, LOCAL);
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  return { calls, release, started };
}

/** Keep the mock provider pending until short HTTP and relay processes have already returned. */
test('async media deduplicates concurrent local and paired submissions and keeps polling owner-only', { timeout: 30000 }, async t => {
  const f = await media_room(t, { video_generation: true });
  const other = await add_media_room(f.home, f.site, { video_generation: true });
  const provider = await async_video_fixture(t, f);
  const submit = extra => json(f.site, '/api/local/video-generate', { ...input, ...extra }, LOCAL);
  const poll = request => json(f.site, '/api/local/media-job', request, LOCAL);
  const input = { ...f.proof, async: true, submission_id: randomUUID(), prompt: 'async route fixture', seconds: 4, size: '720x1280' };
  assert.equal((await submit({ seconds: 100 })).status, 400);
  assert.equal((await submit({ submission_id: undefined })).status, 400);
  assert.equal(provider.calls.length, 0);
  const saved_home = process.env.DISCUSS_SERVICE_HOME;
  process.env.DISCUSS_SERVICE_HOME = f.home;
  const paired_site = 'https://paired.test';
  const bridge = 'b'.repeat(64);
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  writeFileSync(join(f.home, 'site-connections.json'), JSON.stringify({ sites: { [paired_site]: {
    bridge_hash: createHash('sha256').update(bridge).digest('hex') } } }));
  const relay = (action, body, paired = true) => run_launch_command({
    ...relayed_command(paired ? paired_site : f.site, action, body), ...(paired ? { device: 'authenticated-fixture' } : {}) });
  t.after(() => {
    if (saved_home === undefined) delete process.env.DISCUSS_SERVICE_HOME;
    else process.env.DISCUSS_SERVICE_HOME = saved_home;
  });
  assert_media_denied(await relay('video-generate', { ...input, token: '' }, false));
  assert_media_denied(await relay('video-generate', { ...input, token: '', access_file: 'untrusted' }));
  assert_media_denied(await relay('video-generate', { ...input, token: f.config.members.Codex.token }, false));
  assert_media_denied(await relay('video-generate', { ...input, token: f.config.members.Codex.token }));
  const [local, remote] = await Promise.all([submit({ token: undefined }), relay('video-generate', { ...input, token: '' })]);
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.deepEqual(remote, local);
  assert.equal(local.body.status, 'running');
  await provider.started;
  const { job_id } = local.body;
  const query = { ...f.proof, job_id };
  assert.deepEqual(await relay('media-job', { ...query, token: undefined }), local);
  assert.equal((await poll({ ...other.proof, job_id })).status, 404);
  assert.equal((await relay('media-job', { ...other.proof, job_id, token: '' })).status, 404);
  assert_media_denied(await poll({ ...query, token: f.config.members.Codex.token }));
  assert.equal((await submit({ prompt: 'changed' })).status, 409);
  assert.deepEqual(provider.calls, ['/v1/videos']);
  provider.release();
  let done;
  for (let attempt = 0; attempt < 15; attempt++) {
    done = await poll({ ...query, token: '' });
    if (done.body.status !== 'running') break;
    await delay(60);
  }
  assert.equal(done.status, 200);
  assert.equal(done.body.status, 'completed', JSON.stringify(done.body));
  assert.match(done.body.result.video.attachment_id, /^[a-f0-9]{32}$/);
  const post = { author: '用户', text: 'paired media', no_wake: true,
    attachment_ids: [done.body.result.video.attachment_id], submission_id: randomUUID() };
  const headers = { 'X-CoDiscuss-Bridge': bridge, 'X-CoDiscuss-Bridge-Site': paired_site };
  const sent = await json(f.site, f.room + '/messages', post, headers);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.attachments.length, 1);
  assert.deepEqual((await json(f.site, f.room)).body.free.requests, []);
  assert.deepEqual(await submit({}), done);
  const file = join(f.home, 'owner-job.json');
  writeFileSync(file, JSON.stringify(query));
  const admin = await admin_cli(['media', 'media-job', '--file', file, '--data', f.home],
    { client: async () => async () => ({}), print: () => {} });
  assert.deepEqual(admin, done.body);
  const db = new DatabaseSync(join(f.home, 'media-jobs.sqlite3'));
  db.prepare('UPDATE jobs SET expires=0 WHERE id=?').run(job_id);
  db.close();
  const expired = await submit({});
  assert.equal(expired.body.job_id, job_id);
  assert.equal(expired.body.status, 'failed');
  assert.equal(expired.body.result, undefined);
  assert.deepEqual(provider.calls, ['/v1/videos', '/v1/videos/async-fixture/content']);
});

test('guest, member headers, cross-site callers and task access files cannot borrow local ownership', async t => {
  const f = await media_room(t);
  const guest = 'g'.repeat(64), now = Date.now();
  const db = new DatabaseSync(join(f.home, 'site.sqlite3'));
  db.prepare(`INSERT INTO room_guest_visits
    (invite_id,room_id,guest_id,token_hash,label,scope,private_chat,requested_mode,duration_seconds,created_at,invite_expires_at,joined_at,expires_at)
    VALUES (?,?,?,?, 'Guest','public',0,'read',300,?,?,?,?)`)
    .run(randomUUID(), f.config.room, randomUUID(), createHash('sha256').update(guest).digest('hex'),
      now, now + 300000, now, now + 300000);
  db.close();
  const guest_headers = { 'X-Discussion-Token': guest };
  const member_headers = { 'X-Discussion-Token': f.config.members.Codex.token };
  const model_route = '/api/local/model-settings';
  for (const headers of [{ 'X-Discussion-Read-Only': '1' }, { 'X-Acting-Member-Token': f.config.members.Codex.token }, member_headers]) {
    const denied = await json(f.site, model_route, { region: 'cn' }, { ...LOCAL, ...headers });
    assert.equal(denied.status, 403, Object.keys(headers).join(', '));
  }
  assert.equal((await json(f.site, model_route, {}, LOCAL)).body.region, 'global');
  const base = { room_id: f.config.room };
  for (const command of ['image-generate', 'video-generate', 'media-job']) {
    const route = '/api/local/' + command;
    assert_media_denied(await json(f.site, route, base, { ...LOCAL, ...guest_headers }));
    assert_media_denied(await json(f.site, route, { ...base, token: guest }, LOCAL));
    assert_media_denied(await json(f.site, route, base, { ...LOCAL, ...member_headers }));
    assert_media_denied(await json(f.site, route, { ...base, access_file: 'untrusted' }, LOCAL));
    assert_media_denied(await json(f.site, route, base, { ...LOCAL, Origin: 'https://unpaired.test' }));
  }
  const post = { author: '用户', text: 'no owner', no_wake: true, submission_id: randomUUID() };
  assert_media_denied(await json(f.site, f.room + '/messages', post, guest_headers));
  assert_media_denied(await json(f.site, f.room + '/messages', post, member_headers));
  assert_media_denied(await json(f.site, f.room + '/messages', { ...post, access_file: 'untrusted' }));
  assert_media_denied(await json(f.site, f.room + '/messages', post, { Origin: 'https://unpaired.test' }));
  assert_media_denied(await json(f.site, `/api/external/rooms/${f.config.room}/guest/messages`, post, guest_headers));
});

test('a signed-in administrator browser needs no room token when implicit loopback ownership is off', async t => {
  const f = await media_room(t, { model_generation: true }, '', false);
  const token = 'c'.repeat(64), now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(join(f.home, 'site.sqlite3'));
  db.prepare('INSERT INTO admin_logins (token_hash, created_at, last_seen) VALUES (?,?,?)')
    .run(createHash('sha256').update(token).digest('hex'), now, now);
  db.close();
  const admin = { ...LOCAL, Cookie: `codiscuss_admin=${token}` };
  for (const model_specialist of ['Codex', '']) {
    const update = await json(f.site, '/api/local/room-settings', { room_id: f.config.room, token: '', model_specialist }, admin);
    assert.equal(update.status, 200, JSON.stringify(update.body));
    assert.equal(load_config(f.config_path).model_specialist, model_specialist);
  }
  const lookup = { room_id: f.config.room, job_id: randomUUID() };
  assert_media_denied(await json(f.site, '/api/local/media-job', lookup, LOCAL));
  const absent = await json(f.site, '/api/local/media-job', lookup, admin);
  assert.equal(absent.status, 404, JSON.stringify(absent.body));
  assert.equal(absent.body.code, 'media_job_not_found');
  const post = { author: '用户', text: 'admin media', no_wake: true, submission_id: randomUUID() };
  assert_media_denied(await json(f.site, f.room + '/messages', post));
  const sent = await json(f.site, f.room + '/messages', post, admin);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
});

test('unauthenticated media relay and silent publication return the owner refusal before execution', async () => {
  const requests = [
    { action: 'image-generate', payload: {} },
    { action: 'media-job', payload: {} },
    { action: 'room-api', payload: { method: 'POST', path: '/api/rooms/example/messages', body: { no_wake: true } } },
  ];
  for (const request of requests) {
    await assert.rejects(open_relay_request('unused', randomUUID(), { body: JSON.stringify(request) }, 'fixture-machine'), error => {
      assert_media_denied(error.media_refusal);
      assert.equal(error.media_refusal.body.need, 'pairing');
      return true;
    });
  }
});

test('a failed async image job does not expose a provider error body or charge on retry', { timeout: 15000 }, async t => {
  const f = await media_room(t, { image_generation: true });
  const key = 'mock-private-provider-key';
  let calls = 0;
  const mock = createServer((req, res) => {
    calls += 1;
    req.resume();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: key }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: key });
  save_image_settings(f.home, { base_url, api_key_ref, model: 'gpt-image-1' });
  const input = { ...f.proof, async: true, submission_id: randomUUID(), action: 'generate', prompt: 'failed image fixture' };
  const submit = () => json(f.site, '/api/local/image-generate', input, LOCAL);
  const start = await submit();
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.status, 'running');
  let result;
  for (let attempt = 0; attempt < 15; attempt++) {
    result = await json(f.site, '/api/local/media-job', { ...f.proof, job_id: start.body.job_id }, LOCAL);
    if (result.body.status !== 'running') break;
    await delay(60);
  }
  assert.equal(result.body.status, 'failed', JSON.stringify(result.body));
  assert.match(result.body.error, /503/);
  assert.equal(result.body.error.includes(key), false);
  assert.deepEqual(await submit(), result);
  assert.equal(calls, 1);
});

test('a second image upload failure keeps the first attachment in sync and async results', { timeout: 20000 }, async t => {
  const f = await media_room(t, { image_generation: true }, 'partial-fixture-2.png');
  let calls = 0;
  const images = ['mock first image', 'mock second image'].map(bytes => ({ b64_json: Buffer.from(bytes).toString('base64') }));
  const mock = createServer((req, res) => {
    calls += 1;
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: images }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const base_url = `http://127.0.0.1:${mock.address().port}/v1`;
  const { api_key_ref } = save_api_key(f.home, { base_url, api_key: 'partial-fixture-key' });
  save_image_settings(f.home, { base_url, api_key_ref, model: 'gpt-image-1' });
  const input = { ...f.proof, action: 'generate', prompt: 'partial image fixture', file_name: 'partial-fixture', n: 2 };
  const draw = extra => json(f.site, '/api/local/image-generate', { ...input, ...extra }, LOCAL);
  const sync = await draw({});
  assert.equal(sync.body.status, 'failed', JSON.stringify(sync.body));
  assert.match(sync.body.error, /503/);
  assert.equal(sync.body.result.images.length, 1);

  const async_options = { async: true, submission_id: randomUUID() };
  const pending = await draw(async_options);
  assert.equal(pending.body.status, 'running');
  let partial;
  for (let attempt = 0; attempt < 15; attempt++) {
    partial = await json(f.site, '/api/local/media-job', { ...f.proof, job_id: pending.body.job_id }, LOCAL);
    if (partial.body.status !== 'running') break;
    await delay(60);
  }
  assert.equal(partial.status, 200);
  assert.equal(partial.body.status, 'failed', JSON.stringify(partial.body));
  assert.equal(partial.body.error, sync.body.error);
  assert.equal(partial.body.result.images.length, 1);
  assert.deepEqual(await draw(async_options), partial);
  const attachment_ids = [partial.body.result.images[0].attachment_id];
  const post = await json(f.site, f.room + '/messages',
    { author: '用户', text: 'partial results', no_wake: true, attachment_ids, submission_id: randomUUID() },
    { 'X-Discussion-Token': f.config.token });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.equal(post.body.message.attachments[0].id, attachment_ids[0]);
  assert.equal(calls, 2, 'one provider request per distinct generation, none for polling or retry');
});

test('room media settings preserve the legacy image switch and validate new fields', async t => {
  const f = await media_room(t, { image_generation: true });
  const read = () => room_models(f.home, { ...f.proof, quick: true });
  assert.equal((await read()).image_mode, 'api');
  await assert.rejects(room_settings(f.home, { ...f.proof, video_generation: 'true' }), /video_generation/);
  await assert.rejects(room_settings(f.home, { ...f.proof, image_mode: 'wrong' }), /image_mode/);
  await room_settings(f.home, { ...f.proof, image_mode: 'codex', video_generation: true });
  const view = await read();
  assert.equal(view.image_generation, true);
  assert.equal(view.image_mode, 'codex');
  assert.equal(view.video_generation, true);
  assert.equal(view.video_configured, false);
  assert.equal((await json(f.site, '/api/local/video-settings', {}, LOCAL)).body.configured, false);
  assert.equal((await json(f.site, '/api/local/video-check', {}, LOCAL)).status, 400);
  const disabled = await json(f.site, '/api/local/image-generate', { ...f.proof, action: 'generate', prompt: 'not billed' }, LOCAL);
  assert.equal(disabled.status, 400);
  assert.match(disabled.body.error, /API/);
});

test('preset invites preserve the profile and obey the existing host project cap', async t => {
  const f = await media_room(t);
  const host = join(f.home, 'host-access.json');
  writeFileSync(host, JSON.stringify({ site: f.site, room: f.config.room, token: f.config.members.Codex.token }));
  const invite = options => host_control(f.home, 'invite', { preset: 'Codex-image', access_file: host, ...options });
  await assert.rejects(invite({}), /权限|permission/i);
  const control = await json(f.site, '/api/local/room-workflow', { room_id: f.config.room, action: 'host', allowed: true }, LOCAL);
  assert.equal(control.status, 200, JSON.stringify(control.body));
  await assert.rejects(invite({ access: 'full' }), /上限|access up to/);
  save_launch_settings(f.home, { participants: { Codex: { adapter: 'codex', executable: process.execPath } } });
  await assert.rejects(invite({}), /订阅生图|subscription image generation/);
  assert.equal(Object.keys(load_config(f.config_path).participants).length, 1);
  save_launch_settings(f.home, { participants: { Codex: { adapter: 'codex_cli', executable: process.execPath } } });
  const result = await invite({});
  assert.equal(result.label, 'Codex-生图');
  const profile = load_config(f.config_path).participants[result.member];
  assert.equal(profile.project_access, 'read');
  assert.match(profile.system_prompt, /image_gen/);
});

test('admin media requires the panel session and reads the same service configuration', async t => {
  const f = await media_room(t);
  const command = ['media', 'video-settings', '--data', f.home];
  await assert.rejects(admin_cli(command, { client: async () => { throw new Error('panel rejected fixture'); } }), /panel rejected/);
  const calls = [];
  const result = await admin_cli(command, { client: async () => async path => { calls.push(path); return {}; }, print: () => {} });
  assert.deepEqual(calls, ['state']);
  assert.equal(result.configured, false);
});

test('paired generation is pinned to the authenticated site and cannot load an access file', () => {
  const site = 'https://paired.test';
  for (const action of ['image-generate', 'video-generate', 'media-job']) {
    const relayed = relayed_command(site, action, { site: 'https://ignored.test', room_id: 'fixture',
      token: 'owner-token', access_file: 'elsewhere', _moss_owner: true });
    assert.deepEqual(relayed.input, { site, room_id: 'fixture', token: 'owner-token', entry: 'web' });
    assert.throws(() => guard_remote_request(action, { access_file: 'elsewhere' }, {}), /凭据|credential/);
  }
});

test('paired room settings assign and clear the specialist without a saved room token', async t => {
  const f = await media_room(t, { model_generation: true });
  const previous = process.env.DISCUSS_SERVICE_HOME;
  process.env.DISCUSS_SERVICE_HOME = f.home;
  t.after(() => {
    if (previous === undefined) delete process.env.DISCUSS_SERVICE_HOME;
    else process.env.DISCUSS_SERVICE_HOME = previous;
  });
  writeFileSync(join(f.home, 'local-settings.json'), JSON.stringify({ port: Number(new URL(f.site).port) }));
  for (const model_specialist of ['Codex', '']) {
    const command = relayed_command('https://paired.test', 'room-settings', { room_id: f.config.room, token: '', model_specialist });
    const update = await run_launch_command({ ...command, device: 'authenticated-fixture' });
    assert.equal(update.status, 200, JSON.stringify(update.body));
    assert.equal(load_config(f.config_path).model_specialist, model_specialist);
  }
});

test('launch rejects member credentials when assigning a model specialist', async t => {
  const f = await media_room(t);
  const input = { site: f.site, entry: 'web', model_specialist: 'Codex',
    room: { members: ['Codex'], title: 'Member launch', submission_id: randomUUID() } };
  const denied = await json(f.site, '/api/local/launch', input, { ...LOCAL, 'X-Acting-Member-Token': f.config.members.Codex.token });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  await assert.rejects(launch_discussion(f.home, { ...input, access_file: 'member.access.json' }), /仅房主|owner/i);
  const previous = process.env.DISCUSS_ACCESS_FILE;
  try {
    process.env.DISCUSS_ACCESS_FILE = 'member.access.json';
    await assert.rejects(launch_discussion(f.home, input), /仅房主|owner/i);
  } finally {
    if (previous === undefined) delete process.env.DISCUSS_ACCESS_FILE;
    else process.env.DISCUSS_ACCESS_FILE = previous;
  }
});

test('Juice settings and checks do not expose the key or provider bodies', async t => {
  const f = await media_room(t);
  const [settings, check] = ['/api/local/design-settings', '/api/local/design-check'];
  const initial = await json(f.site, settings, {}, LOCAL);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  assert.equal(initial.body.configured, false);
  assert.equal((await json(f.site, check, {}, LOCAL)).body.ok, false);
  for (const path of [settings, check]) {
    assert.equal((await json(f.site, path, {}, { ...LOCAL, 'X-Acting-Member-Token': f.config.members.Codex.token })).status, 403);
  }
  const api_key = randomUUID();
  const key = createPublicKey({ key: initial.body.public_key, format: 'jwk' });
  const input = { sealed_key: publicEncrypt({ key, oaepHash: 'sha256' }, Buffer.from(api_key)).toString('base64') };
  const relay = relayed_command(f.site, 'design-settings', input);
  assert.equal(relayed_command(f.site, 'design-check', {}).command, 'design-check');
  const saved = await json(f.site, settings, relay.input, LOCAL);
  assert.deepEqual(saved.body, { ...initial.body, configured: true });
  const received = await design_check(f.home, async (url, options) => {
    assert.equal(url, 'https://api.tryjuice.ai/v1/me');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer ' + api_key);
    assert.ok(options.headers['User-Agent']);
    return new Response(api_key);
  });
  assert.deepEqual(received, { ok: true });
  const rejected = await design_check(f.home, async () => new Response(api_key, { status: 401 }));
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /401/);
  assert.ok(!JSON.stringify(rejected).includes(api_key));
  assert.equal((await json(f.site, settings, { clear: true }, LOCAL)).body.configured, false);
});

test('Juice key reaches only the preset seat in a room task, not an unrelated or replaced seat', async t => {
  const f = await media_room(t);
  const { name, system_prompt } = SENIOR_DESIGNER_PRESET;
  save_launch_settings(f.home, { participants: { Codex: { adapter: 'codex_cli', executable: process.execPath },
    Claude: { adapter: 'claude', executable: process.execPath } } });
  const preset = expert_presets(f.home).presets.find(item => item.builtin_role === SENIOR_DESIGNER_ROLE);
  assert.deepEqual([preset.name, preset.model], ['Claude-senior_designer', 'claude-opus-5-5']);
  const designer_origin = { preset_scope: 'global', preset_origin: SENIOR_DESIGNER_ROLE };
  const invite = async (seat, profile) => {
    const response = await json(f.site, '/api/local/room-member', { ...f.proof, action: 'add', name: seat,
      participants: { [seat]: { executable: process.execPath, ...profile } } }, LOCAL);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.free.members.find(item => item.name === seat);
  };
  const member = await invite(name, { adapter: 'claude', ...designer_origin, system_prompt: 'Customized designer prompt' });
  const ordinary = await invite('Codex-senior_designer', { adapter: 'codex_cli', preset_scope: 'global', system_prompt });
  const config = () => load_config(f.config_path);
  const execution = { id: 1, requests: [{ id: 1, message_id: 1, purpose: 'ask' }] };
  const unconfigured = free_task_files(config(), member, execution, {});
  assert.match(readFileSync(unconfigured.task_path, 'utf8'), /juice-design/);
  assert.match(JSON.parse(readFileSync(unconfigured.task_path, 'utf8')).instructions, /本机未配置 Juice|Juice is not configured/);
  const api_key = randomUUID();
  const file = join(f.home, 'private-design-input.json');
  writeFileSync(file, JSON.stringify({ api_key }), { mode: 0o600 });
  const response = await admin_cli(['media', 'design-settings', '--data', f.home, '--file', file],
    { client: async () => async () => ({}), print: () => {} });
  assert.equal(response.configured, true);
  assert.ok(!JSON.stringify(response).includes(api_key));
  const digest = seat => with_child_environment(execFileSync, () => design_environment(config(), seat))(
    process.execPath, ['-e', "process.stdout.write(require('node:crypto').createHash('sha256').update(process.env.JUICE_API_KEY || '').digest('hex'))"],
    { encoding: 'utf8', env: { ...process.env, JUICE_API_KEY: 'ambient-fixture' } });
  const expected = value => createHash('sha256').update(value).digest('hex');
  assert.equal(digest({ ...member, label: 'Renamed' }), expected(api_key));
  assert.equal(digest(ordinary), expected(''));
  assert.equal(digest({ ...member, id: member.id + 1 }), expected(''));
  assert.equal(digest(null), expected(''));
  const next = { name: 'Codex-senior_designer', model: 'different-model' };
  const switched = presets_command(f.home, { action: 'design-platform', source: name, preset: next }).presets;
  assert.equal(switched.some(item => item.name === name), false);
  assert.deepEqual(switched.filter(item => item.builtin_role === SENIOR_DESIGNER_ROLE).map(item => [item.name, item.model]),
    [[next.name, next.model]]);
  const switched_seat = await invite('Codex-senior_designer2', { adapter: 'codex_cli', ...designer_origin,
    model: next.model, system_prompt: 'Another edited prompt' });
  assert.equal(digest(switched_seat), expected(api_key));
  assert.equal(digest(member), expected(api_key));
  const task = free_task_files(config(), member, execution, {});
  assert.equal(task.juice_process, true);
  assert.ok(!readFileSync(task.task_path, 'utf8').includes(api_key));
});

test('Juice migrates the installed Codex preset without discarding its custom prompt or label', async t => {
  const f = await media_room(t);
  writeFileSync(join(f.home, 'experts-migrated-v1'), '1\n');
  writeFileSync(join(f.home, 'expert-senior-designer-installed'), '1\n');
  change_project_expert(f.home, null, { action: 'save',
    preset: { name: LEGACY_SENIOR_DESIGNER, label: 'Customized', system_prompt: 'Keep this prompt' } });
  const presets = expert_presets(f.home).presets;
  assert.equal(presets.some(item => item.name === LEGACY_SENIOR_DESIGNER), false);
  const designer = presets.find(item => item.builtin_role === SENIOR_DESIGNER_ROLE);
  assert.deepEqual([designer.name, designer.model, designer.label, designer.system_prompt],
    ['Claude-senior_designer', 'claude-opus-5-5', 'Customized', 'Keep this prompt']);
});

test('Juice launch design refuses other seats and writes only inside the writable task project', async t => {
  const cwd = mkdtempSync(join(ROOT, '.test-tmp', 'juice-project-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const f = await media_room(t, { cwd });
  const name = expert_presets(f.home).presets.find(item => item.builtin_role === SENIOR_DESIGNER_ROLE).name;
  const result = await json(f.site, '/api/local/room-member', {
    ...f.proof, action: 'add', name, cwd,
    participants: { [name]: { executable: process.execPath, adapter: 'claude', project_access: 'write',
      preset_scope: 'global', preset_origin: SENIOR_DESIGNER_ROLE } },
  }, LOCAL);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const config = load_config(f.config_path);
  const member = result.body.free.members.find(item => item.name === name);
  const ordinary = result.body.free.members.find(item => item.name === 'Codex');
  const unrelated_task = free_task_files(config, ordinary, { id: 91, requests: [] }, {});
  const previous = process.env.JUICE_API_KEY;
  process.env.JUICE_API_KEY = 'fixture-juice-key';
  t.after(() => previous === undefined ? delete process.env.JUICE_API_KEY : process.env.JUICE_API_KEY = previous);
  const file = join(cwd, 'request.json');
  const cmd = access_file => draw_design(f.home, { file, access_file });
  await assert.rejects(cmd(unrelated_task.access_path), /本席位不能使用 Juice|This seat cannot use Juice/);
  assert.equal(allowed_command('codiscuss launch design --file request.json', unrelated_task.extra_commands), false);
  await api(config, '/messages', { author: '用户', text: 'Design this page', to: [name], submission_id: randomUUID() });
  const execution = await api(config, '/executions', { member_id: member.id, client_id: randomUUID() });
  const read_only = { ...config, participants: { ...config.participants, [name]: { ...config.participants[name], project_access: 'read' } } };
  const readonly_task = free_task_files(read_only, member, execution, {});
  await assert.rejects(cmd(readonly_task.access_path), /当前项目只读|project is read-only/);
  const task = free_task_files(config, member, execution, {});
  assert.equal(allowed_command('codiscuss launch design --file request.json', task.extra_commands), true);
  const real_fetch = globalThis.fetch, requests = [], image = 'https://cdn.example.test/asset.png';
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith(f.site)) return real_fetch(url, options);
    requests.push({ url: String(url), options });
    if (String(url) === image) {
      assert.equal(options.headers.Authorization, undefined);
      return new Response('image bytes');
    }
    assert.equal(new URL(url).origin, 'https://api.tryjuice.ai');
    assert.equal(options.headers.Authorization, 'Bearer fixture-juice-key');
    if (options.method === 'POST') return Response.json({ id: 'gen_fixture' });
    return Response.json({ status: 'completed', artifacts: {
      html: `<img src="${image}">`, assets: [{ url: image, content_type: 'image/png' }],
    } });
  };
  t.after(() => { globalThis.fetch = real_fetch; });
  writeFileSync(file, JSON.stringify({ prompt: 'Example', out: '../outside' }));
  await assert.rejects(cmd(task.access_path), /outside the project/);
  assert.equal(requests.length, 0);
  writeFileSync(file, JSON.stringify({ prompt: 'Example', out: 'designs' }));
  assert.equal((await cmd(task.access_path)).ok, true);
  assert.equal((await cmd(task.access_path)).ok, true);
  const submits = requests.filter(item => item.options.method === 'POST');
  assert.equal(submits.length, 2);
  assert.equal(submits[0].options.headers['Idempotency-Key'], submits[1].options.headers['Idempotency-Key']);
  assert.equal(readFileSync(join(cwd, 'designs/gen_fixture/index.html'), 'utf8'), '<img src="assets/0.png">');
});

test('Tripo settings keep keys private across local and paired updates and modeling child launches', async t => {
  const f = await media_room(t, { model_generation: true, model_specialist: 'Codex' });
  assert.equal((await room_models(f.home, f.proof)).model_specialist, 'Codex');
  const route = '/api/local/model-settings';
  const read = () => json(f.site, route, {}, LOCAL);
  const initial = await read();
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  if (process.platform !== 'win32') {
    const path = join(f.home, 'model-service', 'settings.sqlite3');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    chmodSync(path, 0o644);
    await read();
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  const key = createPublicKey({ key: initial.body.public_key, format: 'jwk' });
  const secret = randomUUID();
  const input = { region: 'cn', sealed_key: publicEncrypt({ key, oaepHash: 'sha256' }, Buffer.from(secret)).toString('base64') };
  const paired = relayed_command(f.site, 'model-settings', input);
  const update = await json(f.site, route, paired.input, LOCAL);
  assert.equal(update.body.configured, true, JSON.stringify(update.body));
  assert.deepEqual(Object.keys((await read()).body).sort(), ['configured', 'public_key', 'region']);
  assert.ok(!JSON.stringify(update.body).includes(secret));
  const binding = (await json(f.site, f.room, undefined, { 'X-Discussion-Token': f.proof.token })).body.members.find(item => item.name === 'Codex');
  await room_settings(f.home, { ...f.proof, model_specialist: binding.name });
  const config = { ...load_config(f.config_path), api_home: f.home };
  const child_digest = (room_config, role) => {
    const run = with_child_environment(execFileSync, () => model_environment(room_config, role));
    return run(process.execPath, ['-e',
      "const key = process.env.TRIPO_API_KEY; process.stdout.write(key ? process.env.TRIPO_REGION + require('crypto').createHash('sha256').update(key).digest('hex') : '')"],
      { env: { ...process.env, TRIPO_API_KEY: 'ambient-fixture' }, encoding: 'utf8' });
  };
  assert.equal(child_digest(config, binding), 'cn' + createHash('sha256').update(secret).digest('hex'));
  assert.equal(child_digest(config, { id: binding.id + 1, name: 'Other' }), '');
  assert.equal(child_digest(config, null), '');
  assert.equal(child_digest({ ...config, model_specialist: '' }, binding), '');
  for (const headers of [{ 'X-Acting-Member-Token': f.config.members.Codex.token },
    { 'X-Discussion-Token': f.config.members.Codex.token }, { 'X-Discussion-Read-Only': '1' }]) {
    const refused = await json(f.site, '/api/local/room-settings', { ...f.proof, model_specialist: '' }, { ...LOCAL, ...headers });
    assert.equal(refused.status, 403);
  }
  await assert.rejects(room_settings(f.home, { ...f.proof, token: f.config.members.Codex.token, model_specialist: '' }));
  assert.equal((await room_models(f.home, f.proof)).model_specialist, binding.name);
  assert.equal(child_digest({ ...config, model_generation: false }, binding), '');
  await assert.rejects(host_control(f.home, 'model-specialist', { model_specialist: 'Codex' }));
  await room_settings(f.home, { ...f.proof, model_generation: false });
  await room_settings(f.home, { ...f.proof, model_generation: true });
  assert.equal(child_digest({ ...load_config(f.config_path), api_home: f.home }, binding), '');
  const replacement = randomUUID();
  const file = join(f.home, 'private-admin-input.json');
  writeFileSync(file, JSON.stringify({ api_key: replacement }), { mode: 0o600 });
  const response = await admin_cli(['media', 'model-settings', '--data', f.home, '--file', file],
    { client: async () => async () => ({}), print: () => {} });
  assert.equal(response.configured, true);
  assert.ok(!JSON.stringify(response).includes(replacement));
  assert.equal((await json(f.site, route, { region: 'global' }, LOCAL)).body.configured, true);
  assert.equal(child_digest(config, binding), 'global' + createHash('sha256').update(replacement).digest('hex'));
  const owner = { 'X-Discussion-Token': f.proof.token };
  const invite = async () => {
    const reply = await json(f.site, f.room + '/members', { name: 'Claude', token: randomUUID() }, owner);
    assert.ok([200, 201].includes(reply.status), JSON.stringify(reply.body));
    return reply.body.members.find(member => member.name === 'Claude' && member.status === 'active');
  };
  const original = await invite();
  await room_settings(f.home, { ...f.proof, model_specialist: original.name });
  const saved = () => ({ ...load_config(f.config_path), api_home: f.home });
  assert.equal(child_digest(saved(), original), 'global' + createHash('sha256').update(replacement).digest('hex'));
  const removed = await json(f.site, f.room + '/members/' + original.id, { action: 'remove' }, owner);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  const successor = await invite();
  assert.notEqual(successor.id, original.id);
  assert.equal(child_digest(saved(), successor), '');
  assert.equal((await json(f.site, route, { clear: true }, LOCAL)).body.configured, false);
  assert.equal(child_digest(config, binding), '');
});
