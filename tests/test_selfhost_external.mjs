/**
 * External members and guests of a room on a self-hosted site, which itself holds their sealed requests for the computer
 * (backend/external_relay.py): a real Python site answering as one others reach, and the computer's own runner code.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';

import { create_room, register_room_config, sample_project, seal_for_machine, site_json, site_sql, start_python_site,
  temp_home } from './external_harness.mjs';
import { software_device } from './passkey_authenticator.mjs';
import { bind_machine } from '../runner/discussion_local.mjs';
import { invite_proof, key_id_of, machine_keys, parse_invite, relay_send } from '../runner/external_client.mjs';
import { invite_command, machine_headers } from '../runner/external_gateway.mjs';
import { FreeRoomRunner } from '../runner/free_runner.mjs';
import { machine_links, relay_commands } from '../runner/remote_launch.mjs';

process.env.CODISCUSS_LANG = 'zh-CN';

/** A site others reach, a computer bound to it, and the computer's command loop, which `pause` and `resume` control. */
async function selfhost(t) {
  const site_home = temp_home(t, 'selfhost-site', { cleanup: false }), home = temp_home(t, 'selfhost-computer', { cleanup: false });
  const site = await start_python_site(t, site_home, { DISCUSS_ADMIN_SETUP_KEY: 'install-token' }, { exposed: true, cleanup_home: true });
  const registered = await fetch(`${site.url}/api/admin/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: '老板', password: 'password-123', setup_key: 'install-token' }) });
  const cookie = registered.headers.get('set-cookie').split(';')[0];
  const setup = await site_json(site.url, '/api/machines/setup', { body: {}, headers: { Cookie: cookie } });
  const machine_id = await bind_machine(home, site.url, setup.body.setup_key, { queue_only: true });
  let stopped = true, loop = null;
  const running = new Set();
  const resume = () => {
    stopped = false;
    loop = (async () => { while (!stopped) await relay_commands(home, { wait: 1, running }); })();
  };
  const pause = async () => { stopped = true; await loop; await Promise.all(running); };
  resume();
  t.after(pause);
  return { site, site_home, home, machine_id, resume, pause };
}

async function hosted_room(s, directories) {
  const room = await create_room(s.site.url);
  register_room_config(s.home, { site: s.site.url, room: room.room.id, token: room.owner, cwd: directories[0], extra_directories: directories.slice(1) });
  return room;
}

/** The guest page's transport: a browser POST of a sealed request to the site's guest path. */
function guest_browser(s, machine) {
  const signer = software_device(machine.id);
  const state = { signer, key: null };
  state.send = async (action, payload, room) => {
    state.key ??= await signer;
    const kind = action === 'guest-redeem' ? 'pair' : 'relay', id = randomUUID(), path = `/api/guest/${machine.id}/${kind}`;
    const { key, envelope } = await seal_for_machine(machine, id, { action, payload, ...(room ? { room } : {}) }, state.key,
      kind === 'pair' ? 'proof' : 'external');
    const headers = { Origin: s.site.url };
    if (kind === 'relay') headers['X-CoDiscuss-Device'] = await state.key.credential('POST', path);
    const answer = await site_json(s.site.url, path, { body: { id, envelope, wait: 8000 }, headers });
    assert.equal(answer.body.status, 'done', JSON.stringify(answer));
    const sealed = answer.body.response;
    const opened = Buffer.from(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(sealed.iv, 'base64'),
      additionalData: new TextEncoder().encode(`${id}:response`) }, key, Buffer.from(sealed.data, 'base64')));
    return JSON.parse((sealed.encoding === 'gzip' ? gunzipSync(opened) : opened).toString('utf8'));
  };
  return state;
}

/** Issue a guest invite, redeem it from a browser and let the room's runner admit the guest. */
async function admitted_guest(s, room, scope) {
  const current = await site_json(s.site.url, `${room.path}/guest`, { token: room.owner });
  const issued = await invite_command(s.home, 'guest-invite', { room_id: room.room.id, token: room.owner, revision: current.body.data.revision, scope });
  const invite = JSON.parse(Buffer.from(issued.url.split('#')[1], 'base64url').toString('utf8'));
  assert.ok(issued.url.startsWith(`${s.site.url}/guest/#`));
  const published = await site_json(s.site.url, `/api/guest/${invite.machine}/key`);
  assert.equal(published.body.transport, 'direct');
  const browser = guest_browser(s, { id: invite.machine, public_key: published.body.public_key });
  browser.key = await browser.signer;
  const token = randomBytes(32).toString('base64url');
  const redeemed = await browser.send('guest-redeem', { invite_id: invite.invite_id, room: invite.room, code: invite.code,
    guest_token: token, label: '访客', public_key: browser.key.public_key });
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed));
  await FreeRoomRunner.prototype.admit_guest.call({ config: { site: s.site.url, room: room.room.id, token: room.owner, api_home: s.home },
    guest_state: { phase: 'waiting', guest: { id: redeemed.body.data.guest_id } }, members: new Map(),
    store: { db: { prepare: () => ({ all: () => [] }) } }, read_guest_state: FreeRoomRunner.prototype.read_guest_state,
    log: message => assert.fail(message) });
  const call = (method, suffix, extra = {}) => browser.send('guest-api', { method, token, path: `/api/external/rooms/${room.room.id}/guest/${suffix}`, ...extra }, room.room.id);
  return { call, token };
}

test('a self-hosted site carries an external member and guests to the computer, which keeps its own grant', async t => {
  const s = await selfhost(t);
  const files = sample_project(join(s.home, 'work')), other = join(s.home, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'notes.txt'), '没有开放给外部成员\n');
  const room = await hosted_room(s, [files.project, other]);
  for (const page of ['/join', '/guest/', '/guest.js', '/guest.css']) {
    const response = await fetch(`${s.site.url}${page}`);
    await response.arrayBuffer();
    assert.equal(response.status, 200, page);
  }

  // External member: the invite names this site, and A's own transport reaches the computer through it unchanged.
  const issued = await invite_command(s.home, 'room-invite', { room_id: room.room.id, token: room.owner, level: 'read', folders: [0] });
  assert.equal(issued.site, s.site.url);
  const invite = parse_invite(issued.url);
  const keys = await machine_keys(invite.site, invite.machine);
  assert.equal(keys.fingerprint, invite.fingerprint);
  const target = { site: invite.site, machine: keys.id, machine_key: keys.public_key };
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const public_key = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const identity = { key_id: key_id_of(public_key), private_key: await crypto.subtle.exportKey('jwk', pair.privateKey) };
  const joined = await relay_send(target, identity, 'external-redeem', { public_key, proof: invite_proof(invite.code, keys.id, public_key),
    label: '另一台电脑', platform: 'Claude', adapter: 'claude', expires_at: Math.floor(Date.now() / 1000) + 3600 });
  assert.equal(joined.status, 200, JSON.stringify(joined));
  identity.room = room.room.id;
  const token = joined.body.token, view_path = `/api/external/rooms/${room.room.id}/view`;
  const view = () => relay_send(target, identity, 'external-api', { method: 'GET', path: view_path, token });
  const repo = payload => relay_send(target, identity, 'external-repo', { token, ...payload });
  assert.equal((await view()).status, 200);
  assert.match((await repo({ op: 'read', root: 0, path: 'src/main.js' })).body.text, /ANSWER = 42/);

  // The member's credential alone does nothing here, nor with a bound computer that does not hold this room.
  const bound = await machine_headers(s.home, s.site.url);
  assert.equal((await site_json(s.site.url, view_path, { token })).status, 403);
  assert.equal((await site_json(s.site.url, view_path, { token, headers: bound })).status, 403);
  assert.equal((await site_json(s.site.url, view_path, { token, headers: { ...bound, 'X-CoDiscuss-Room-Key': room.owner } })).status, 200);

  // The website claims a wider grant than the invite gave: the computer keeps to its own record.
  const seat = `${room.path}/external-members/${joined.body.member.id}`;
  const widened = await site_json(s.site.url, seat, { token: room.owner, body: { action: 'update', scope: 'read', directories: [files.project, other] } });
  assert.equal(widened.status, 200, JSON.stringify(widened.body));
  assert.equal((await repo({ op: 'read', root: 1, path: 'notes.txt' })).body.code, 'bad_root');
  assert.deepEqual((await repo({ op: 'ls' })).body.directories.map(item => item.root), [0]);

  // A chat-only guest reads and writes the room, but no files even if the website's record is altered.
  const chat = await admitted_guest(s, room, 'chat');
  const posted = await chat.call('POST', 'messages', { body: { text: '访客留言', submission_id: randomUUID().replaceAll('-', '') } });
  assert.equal(posted.status, 200, JSON.stringify(posted));
  assert.ok((await room.messages()).some(message => message.text === '访客留言'));
  assert.equal((await chat.call('GET', 'files')).status, 403);
  assert.equal(site_sql(s.site_home, "UPDATE room_guest_visits SET scope='project' WHERE room_id=?", [room.room.id]), 1);
  assert.equal((await chat.call('GET', 'files')).status, 403);

  const open_room = await hosted_room(s, [files.project]);
  const reader = await admitted_guest(s, open_room, 'project');
  const content = await reader.call('GET', 'files/content', { query: { root: '0', path: 'src/main.js' } });
  assert.match(content.body.data.content, /ANSWER = 42/);

  const revoked = await site_json(s.site.url, seat, { token: room.owner, body: { action: 'revoke' } });
  assert.equal(revoked.status, 200);
  assert.equal((await view()).body.code, 'external_ended');
  await assert.rejects(view(), error => error.status === 401);

  // Inviting the same member back does not take the website's widened record.
  const again = await invite_command(s.home, 'room-invite', { room_id: room.room.id, token: room.owner, member_id: joined.body.member.id });
  assert.deepEqual([again.level, again.folders], ['read', [0]]);
});

test('a self-hosted site holds little for strangers: only expected senders, and a few at once', async t => {
  const s = await selfhost(t);
  const room = await hosted_room(s, [sample_project(join(s.home, 'work')).project]);
  const envelope = (await seal_for_machine({ id: s.machine_id, public_key: machine_links(s.home).sites[s.site.url].public_key },
    randomUUID(), { action: 'external-redeem' })).envelope;
  const knock = (kind, headers = {}) => site_json(s.site.url, `/api/machines/${s.machine_id}/${kind}`, { body: { id: randomUUID(), envelope, wait: 2000 }, headers });

  assert.equal((await knock('pair')).body.code, 'invite_invalid');
  assert.equal((await knock('relay', { 'X-CoDiscuss-Device': `${s.machine_id}.${'a'.repeat(32)}.0.x` })).status, 401);

  await invite_command(s.home, 'room-invite', { room_id: room.room.id, token: room.owner, level: 'discuss' });
  await s.pause();
  const answers = await Promise.all(Array.from({ length: 8 }, () => knock('pair')));
  assert.equal(answers.filter(answer => answer.status === 503).length, 2);
  assert.equal(answers.filter(answer => answer.body.status === 'timeout').length, 6);

  site_sql(s.site_home, 'UPDATE local_machines SET seen_at=0');
  assert.equal((await knock('pair')).body.status, 'offline');
});
