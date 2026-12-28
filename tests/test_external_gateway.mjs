/** External members (子Task2): invites, redemption, the gateway's four actions, and the website letting their keys through. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';

import worker from '../backend/worker.mjs';
import { DEVICE_ACTIONS, device_command, machine_fingerprint, totp_passkey_challenge, totp_pairing_proof, signed_device_list, regenerate_totp } from '../runner/device_auth.mjs';
import { create_invite, external_entries, invite_command, invite_proof, list_invites, revoke_invite } from '../runner/external_gateway.mjs';
import { answer_request } from '../runner/relay_channel.mjs';
import { guard_remote_request } from '../runner/remote_policy.mjs';
import { relay_send } from '../runner/external_client.mjs';
import { hire_external, hire_progress, queue_hire } from '../runner/external_hire.mjs';
import { command_keys, unseal, keyed_links, machine_link, RELAYED_ACTIONS, relay_cipher, run_launch_command, seal } from '../runner/remote_launch.mjs';
import { software_device, software_passkey } from './passkey_authenticator.mjs';

// Messages are asserted in their Chinese source text, whatever this computer's language.
process.env.CODISCUSS_LANG = 'zh-CN';
const SITE = 'https://discussion.test', LOCAL = 'http://127.0.0.1:9876', ROOM = 'room1', OWNER = 'o'.repeat(48);
let sequence = 0;
const next_id = () => `external-request-${String(++sequence).padStart(6, '0')}`;

/** A computer bound to SITE with one local room whose project folder holds a source file and a secret. */
function computer(t, cleanup = true) {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-external-'));
  if (cleanup) t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = join(home, 'project');
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, 'src', 'app.js'), 'export const answer = 42;\n');
  writeFileSync(join(project, '.env'), 'SECRET=1\n');
  const config = join(home, 'room1.json');
  writeFileSync(config, JSON.stringify({ room: ROOM, site: LOCAL, token: OWNER, cwd: project, extra_directories: [] }));
  writeFileSync(join(home, 'rooms.json'), JSON.stringify({ configs: [config] }));
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port: 9876 }));
  machine_link(home, SITE);
  const link = keyed_links(home).sites[SITE];
  return { home, project, config, link };
}

/**
 * The local website as far as the gateway sees it: the owner's external-member routes and the member-scope routes, with
 * every call recorded. `state` lets a test end the membership or make the audit refuse.
 */
function local_website(project) {
  const calls = [], state = { member_token: '', ended: false, scope: 'read', audit: { status: 200, allowed: true, recorded: true }, directories: [project] };
  const fetcher = async (url, options = {}) => {
    const { pathname, search } = new URL(url), headers = options.headers || {}, body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path: pathname + search, method: options.method, headers, body });
    const owner = headers['X-Discussion-Token'] === OWNER;
    if (pathname === `/api/rooms/${ROOM}` && owner) return Response.json({ title: '代码求助', free: { members: [{ name: 'Codex' }, { name: 'Claude-ext' }] } });
    if (pathname === `/api/rooms/${ROOM}/external-members` && owner && options.method === 'GET') return Response.json({ revision: 'rev-1', members: [] });
    if (pathname === `/api/rooms/${ROOM}/external-members` && owner) {
      state.name = body.name;
      return Response.json({ member: { member_id: 7, name: body.name, expires_at: body.expires_at }, revision: 'rev-2' }, { status: 201 });
    }
    if (pathname === `/api/rooms/${ROOM}/external-members/7` && owner) {
      if (body?.token) state.member_token = body.token;
      return Response.json({ member_id: 7, name: state.name, invite_version: 1, duration: '1h', expires_at: body?.expires_at, status: state.ended ? 'removed' : 'active', end_reason: state.ended ? 'revoked' : '', scope: state.scope, directories: state.directories });
    }
    if (pathname === `/api/rooms/${ROOM}/external-members/7/reads` && owner) {
      return Response.json({ allowed: state.audit.allowed, recorded: state.audit.recorded, code: state.audit.allowed ? 'ok' : 'quota_hour_bytes' }, { status: state.audit.status });
    }
    if (pathname.startsWith(`/api/external/rooms/${ROOM}/`) && headers['X-CoDiscuss-External'] === '1' && headers['X-Discussion-Token'] === state.member_token) {
      if (state.ended) return Response.json({ error: '已结束', code: 'external_ended', reason: 'revoked' }, { status: 403 });
      if (pathname.endsWith('/leave')) { state.ended = true; return Response.json({ left: true }); }
      return Response.json({ ok: true, path: pathname });
    }
    return Response.json({ error: 'forbidden' }, { status: 403 });
  };
  return { calls, state, fetcher };
}

/** A's side: one key per invited record, sealing requests the way A's runner does. */
async function invitee(link) {
  const key = await software_device(link.id);
  const encrypt = async (id, plain) => {
    const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const shared = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), link.public_key);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
    return { shared, frame: { id, envelope: { ...await seal(shared, plain, id), key: { kty, crv, x, y } } } };
  };
  return {
    key,
    /** A request signed by this key as a registered external member. */
    async signed(id, request) {
      const { device_id, ...sealed } = await key.seal(id, { room: ROOM, ...request });
      return encrypt(id, { ...sealed, external_id: device_id });
    },
    /** Redeeming an invite: unsigned at the device level, but proving the code and holding the key. */
    async redeem(id, code, extra = {}) {
      const { device_id, ...sealed } = await key.seal(id, { action: 'external-redeem', payload: { public_key: key.public_key, proof: invite_proof(code, link.id, key.public_key),
        label: 'A 的笔记本', platform: 'Claude', adapter: 'claude', ...extra } });
      return encrypt(id, sealed);
    },
  };
}

/** Deliver one sealed frame to B's relay connection and open the answer. */
async function deliver(env, { shared, frame }, options = {}) {
  const answer = await answer_request(env.home, SITE, env.link, frame, { fetcher: env.website.fetcher, ...options });
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(answer.envelope.iv, 'base64'), additionalData: new TextEncoder().encode(`${frame.id}:response`) },
    shared, Buffer.from(answer.envelope.data, 'base64'));
  return JSON.parse(gunzipSync(Buffer.from(plain)).toString());
}

test('the invited computer chooses when its membership ends; one that sends no end gets an hour', async t => {
  for (const chosen of [Math.floor(Date.now() / 1000) + 2 * 86400, undefined]) {
    const env = computer(t);
    env.website = local_website(env.project);
    const { code } = await create_invite(env.home, { room_id: ROOM, token: OWNER, level: 'read' }, { fetcher: env.website.fetcher });
    const member = await invitee(env.link);
    const answer = await deliver(env, await member.redeem(next_id(), code, chosen ? { expires_at: chosen } : {}));
    assert.equal(answer.status, 200, answer.body.error);
    if (chosen) assert.equal(answer.body.expires_at, chosen);
    else assert.ok(Math.abs(answer.body.expires_at * 1000 - Date.now() - 3600000) < 60000, 'an hour without a chosen end');
  }
});

/** A computer with one external member already joined through an invite. */
async function joined(t) {
  const env = computer(t);
  env.website = local_website(env.project);
  const { code } = await create_invite(env.home, { room_id: ROOM, token: OWNER, level: 'read' }, { fetcher: env.website.fetcher });
  env.member = await invitee(env.link);
  const answer = await deliver(env, await env.member.redeem(next_id(), code));
  assert.equal(answer.status, 200, answer.body.error);
  env.token = answer.body.token;
  env.send = async (action, payload, extra = {}) => deliver(env, await env.member.signed(next_id(), { action, payload, ...extra }));
  return { env, joined: answer.body };
}

test('invites are issued only with the room owner credential, kept as a hash, listed without the code and revocable', async t => {
  const { home, link, project } = computer(t);
  const website_mock = local_website(project);
  await assert.rejects(create_invite(home, { room_id: ROOM, token: 'x'.repeat(48) }),
    error => error.code === 'owner_required' && error.error_text.template === '需要本房间的控制凭据，且房间须在这台电脑上');
  await assert.rejects(create_invite(home, { room_id: ROOM, token: OWNER, folders: [3] }), /项目目录的序号/);
  const invite = await create_invite(home, { room_id: ROOM, token: OWNER, level: 'read' }, { fetcher: website_mock.fetcher });
  assert.match(invite.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.ok(invite.expires_at - Date.now() <= 10 * 60000 && invite.expires_at - Date.now() > 9 * 60000, 'ten minutes to redeem');
  const [base, fragment] = invite.url.split('#');
  assert.equal(base, `${SITE}/join`);
  const payload = JSON.parse(Buffer.from(fragment, 'base64url').toString());
  assert.deepEqual({ machine: payload.machine, fp: payload.fp, code: payload.code, level: payload.level },
    { machine: link.id, fp: machine_fingerprint(link), code: invite.code.replaceAll('-', ''), level: 'read' });
  assert.ok(!JSON.stringify(payload).includes('project'), 'the link carries no local path');
  const stored = readFileSync(join(home, 'external.json'), 'utf8');
  assert.ok(!stored.includes(invite.code.replaceAll('-', '')), 'only the code hash is kept');
  const listed = (await list_invites(home, { room_id: ROOM, token: OWNER })).invites;
  assert.deepEqual(listed.map(item => item.invite_id), [invite.invite_id]);
  assert.ok(!JSON.stringify(listed).includes(invite.code.replaceAll('-', '')));
  assert.deepEqual(await revoke_invite(home, { room_id: ROOM, token: OWNER, invite_id: invite.invite_id }), { ok: true, revoked: true });
  assert.equal((await list_invites(home, { room_id: ROOM, token: OWNER })).invites.length, 0);
});

test('redeeming proves the code and the key once; B adds the member with the owner credential and publishes the key', async t => {
  const env = computer(t);
  env.website = local_website(env.project);
  const { code } = await create_invite(env.home, { room_id: ROOM, token: OWNER }, { fetcher: env.website.fetcher });
  const member = await invitee(env.link), thief = await invitee(env.link);
  // A request signed with another key than the one it registers proves nothing.
  const forged = await member.redeem(next_id(), code, { public_key: thief.key.public_key });
  assert.match((await deliver(env, forged)).body.error, /签名无效/);
  const answer = await deliver(env, await member.redeem(next_id(), code));
  assert.equal(answer.status, 200, answer.body.error);
  assert.equal(answer.body.external_id, member.key.id);
  assert.deepEqual(answer.body.member, { id: 7, name: 'Custom-ext' }, 'the first free <platform>-ext name');
  assert.equal(answer.body.machine.fingerprint, machine_fingerprint(env.link));
  assert.deepEqual(answer.body.directories, [{ root: 0, name: 'project' }], 'folder names only, no paths');
  const created = env.website.calls.find(call => call.method === 'POST' && call.path === `/api/rooms/${ROOM}/external-members`);
  assert.equal(created.headers['X-Discussion-Token'], OWNER);
  assert.equal(created.body.pending, true);
  assert.equal(created.body.revision, 'rev-1');
  assert.ok(!readFileSync(join(env.home, 'external.json'), 'utf8').includes(answer.body.token), 'only the member credential hash is kept');
  // The invite is used up, and the key is published with the signed list.
  assert.equal((await deliver(env, await thief.redeem(next_id(), code))).status, 409);
  const retry = await deliver(env, await member.redeem(next_id(), code));
  assert.equal(retry.body.token, answer.body.token);
  const list = JSON.parse((await signed_device_list(env.home, env.link, Date.now(), external_entries(env.home))).body).devices;
  assert.deepEqual(list.map(({ id, kind, room }) => ({ id, kind, room })), [{ id: member.key.id, kind: 'external', room: ROOM }]);
});

test('interrupted activation resumes with the same key while another key cannot claim the seat', async t => {
  const env = computer(t);
  env.website = local_website(env.project);
  const invite = await create_invite(env.home, { room_id: ROOM, token: OWNER }, { fetcher: env.website.fetcher });
  const member = await invitee(env.link), other = await invitee(env.link);
  const fetcher = env.website.fetcher;
  let interrupted = false;
  env.website.fetcher = async (url, options) => {
    if (!interrupted && options.body && JSON.parse(options.body).action === 'activate') {
      interrupted = true;
      return Response.json({ error: 'interrupted' }, { status: 503 });
    }
    return fetcher(url, options);
  };
  const results = await Promise.all([
    deliver(env, await member.redeem(next_id(), invite.code)),
    deliver(env, await other.redeem(next_id(), invite.code)),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [409, 503]);
  const winner = results[0].status === 503 ? member : other;
  const retried = await deliver(env, await winner.redeem(next_id(), invite.code));
  assert.equal(retried.status, 200);
  const again = await deliver(env, await winner.redeem(next_id(), invite.code));
  assert.equal(again.body.token, retried.body.token);
  assert.deepEqual(again.body.member, retried.body.member);
});

test('five wrong proofs cool down only the attempting key', async t => {
  const env = computer(t);
  env.website = local_website(env.project);
  const { code } = await create_invite(env.home, { room_id: ROOM, token: OWNER }, { fetcher: env.website.fetcher });
  const member = await invitee(env.link);
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await deliver(env, await member.redeem(next_id(), 'AAAAAAAAAAAA'))).status, 400);
  assert.equal((await deliver(env, await member.redeem(next_id(), code))).status, 429);
  const other = await invitee(env.link);
  assert.equal((await deliver(env, await other.redeem(next_id(), code))).status, 200);
});

test('an external signer reaches only the external actions, never the device actions, the local entrypoint or the owner credential', async t => {
  const { env } = await joined(t);
  const ran = [];
  const options = { run: command => { ran.push(command); return { status: 200, body: {} }; } };
  const allowed = new Set(['external-api', 'external-repo', 'external-leave']);
  const every = [...new Set([...DEVICE_ACTIONS, ...RELAYED_ACTIONS, 'computer-site', 'room-api', 'room-upload', 'external-redeem', 'external-other', ...allowed])];
  for (const action of every) {
    if (action === 'external-leave') continue;
    const payload = { room_id: ROOM, token: env.token, path: `/api/external/rooms/${ROOM}/view`, op: 'ls', method: 'GET' };
    const answer = await deliver(env, await env.member.signed(next_id(), { action, payload, target: 'computer' }), options);
    if (allowed.has(action)) assert.equal(answer.status, 200, `${action}: ${answer.body.error}`);
    else assert.deepEqual([answer.status, answer.body.error], [403, '该操作不对外部成员开放'], action);
  }
  assert.equal(ran.length, 0, 'nothing reached the local entrypoint');
  const external_calls = env.website.calls.filter(call => !call.path.startsWith(`/api/rooms/${ROOM}/external-members`) && call.path !== `/api/rooms/${ROOM}`);
  assert.ok(external_calls.length > 0);
  for (const call of env.website.calls) assert.equal(call.headers['X-CoDiscuss-Bridge'], undefined, 'never the bridge');
  for (const call of external_calls) {
    assert.ok(call.path.startsWith(`/api/external/rooms/${ROOM}/`), call.path);
    assert.equal(call.headers['X-Discussion-Token'], env.token, 'only the member\'s own credential');
    assert.deepEqual([call.headers['X-CoDiscuss-External'], call.headers.Origin, call.headers['Sec-Fetch-Site']], ['1', 'null', 'cross-site']);
  }
  // A paired device cannot use the external actions either, and gets the owner credential only for its own room actions.
  const device = await software_device(env.link.id);
  const { code } = regenerate_totp(env.home, { site: SITE });
  assert.equal((await device_command(env.home, { site: SITE, machine_id: env.link.id, device_id: null }, 'device-pair', { public_key: device.public_key, label: 'x',
    proof: totp_pairing_proof(code, env.link.id, device.public_key), passkey: software_passkey('discussion.test').create(totp_passkey_challenge(code, device.public_key), SITE) })).status, 200);
  const as_device = async (action, payload) => {
    const id = next_id(), ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const shared = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), env.link.public_key);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
    return deliver(env, { shared, frame: { id, envelope: { ...await seal(shared, await device.seal(id, { action, payload, target: 'computer' }), id), key: { kty, crv, x, y } } } }, options);
  };
  assert.equal((await as_device('external-api', { token: env.token, path: `/api/external/rooms/${ROOM}/view` })).status, 400);
  await as_device('room-invite', { room_id: ROOM, level: 'discuss' });
  assert.deepEqual([ran[0].command, ran[0].input.token, ran[0].input.site_url, ran[0].device], ['room-invite', OWNER, SITE, device.id], 'a paired device issues invites as the owner');
});

test('external-api forwards only the member\'s own room routes with its own credential; an ended membership drops the key', async t => {
  const { env } = await joined(t);
  for (const prefix of ['/api/rooms', '/api/external/rooms']) {
    for (const route of ['view', 'messages', 'events']) {
      const path = `${prefix}/other/${route}`;
      assert.equal((await env.send('external-api', { path, token: env.token })).status, 403, path);
    }
  }
  for (const path of [`/api/rooms/${ROOM}/messages`, `/api/external/rooms/${ROOM}/../../local/settings`, '/api/local/settings',
    `http://evil.test/api/external/rooms/${ROOM}/view`, `/api/external/rooms/${ROOM}/view?x=<script>`]) {
    assert.equal((await env.send('external-api', { path, token: env.token })).status, 400, path);
  }
  assert.equal((await env.send('external-api', { path: `/api/external/rooms/${ROOM}/view`, token: 'z'.repeat(64) })).status, 403, 'a credential not given to this key');
  const posted = await env.send('external-api', { method: 'POST', path: `/api/external/rooms/${ROOM}/answer`, token: env.token, body: { text: '方案', execution_id: 1, submission_id: 's1' } });
  assert.deepEqual(posted, { status: 200, body: { ok: true, path: `/api/external/rooms/${ROOM}/answer` } });
  assert.deepEqual(env.website.calls.at(-1).body, { text: '方案', execution_id: 1, submission_id: 's1' });
  // Another room or another computer named in the signed body is refused before anything is forwarded.
  assert.equal((await env.send('external-api', { path: `/api/external/rooms/${ROOM}/view`, token: env.token }, { room: 'room2' })).status, 403);
  assert.equal((await env.send('external-api', { path: `/api/external/rooms/${ROOM}/view`, token: env.token }, { machine: 'f'.repeat(32) })).status, 403);
  env.website.state.ended = true;
  assert.equal((await env.send('external-api', { path: `/api/external/rooms/${ROOM}/view`, token: env.token })).body.code, 'external_ended');
  assert.deepEqual(external_entries(env.home), [], 'the key leaves the signed list');
  const gone = (await env.send('external-api', { path: `/api/external/rooms/${ROOM}/view`, token: env.token })).body;
  assert.deepEqual([gone.code, gone.error_text], ['external_ended', { template: '这位外部成员未登记或已移除', params: {} }], 'A can tell the membership ended, and a page can translate it');
});

test('a replayed request is not run twice', async t => {
  const { env } = await joined(t);
  const sealed = await env.member.signed(next_id(), { action: 'external-api', payload: { path: `/api/external/rooms/${ROOM}/view`, token: env.token } });
  assert.equal((await deliver(env, sealed)).status, 200);
  assert.match((await deliver(env, sealed)).body.error, /已执行过/);
});

test('external-api POST accepts only explicit action routes and refuses unlisted sub-paths before forwarding', async t => {
  const { env } = await joined(t);
  const allowed = ['expiry', 'claim', 'decline', 'executions/12', 'answer', 'ai', 'leave'];
  for (const sub of allowed) {
    if (sub === 'leave') continue;
    const answer = await env.send('external-api', { method: 'POST', path: `/api/external/rooms/${ROOM}/${sub}`, token: env.token, body: {} });
    assert.equal(answer.status, 200, `POST ${sub}: ${answer.body.error}`);
  }
  const before = env.website.calls.length;
  for (const sub of ['view', 'messages', 'inbox', 'guest/messages', 'executions/abc', 'executions/12/extra', 'executions/12/proposal', 'expiry/extra', 'unknown']) {
    const answer = await env.send('external-api', { method: 'POST', path: `/api/external/rooms/${ROOM}/${sub}`, token: env.token, body: {} });
    assert.deepEqual([answer.status, answer.body.code], [403, 'action_forbidden'], `POST ${sub}`);
  }
  assert.equal(env.website.calls.length, before, 'unlisted POST routes are never forwarded');
  const leave = await env.send('external-api', { method: 'POST', path: `/api/external/rooms/${ROOM}/leave`, token: env.token, body: {} });
  assert.equal(leave.status, 200);
});

test('answer_external sanitizes unexpected non-GatewayError exceptions and keeps details local', async t => {
  const { env } = await joined(t);
  const secret = 'SECRET_INTERNAL_PATH C:\\users\\alice\\private.json';
  const original = env.website.fetcher;
  const logged = [];
  const orig_error = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = orig_error; });
  env.website.fetcher = async () => { throw new Error(secret); };
  const answer = await env.send('external-api', { method: 'GET', path: `/api/external/rooms/${ROOM}/view`, token: env.token });
  env.website.fetcher = original;
  assert.deepEqual([answer.status, answer.body.code, answer.body.error], [500, 'internal_error', '外部请求处理失败']);
  assert.ok(!JSON.stringify(answer.body).includes(secret), 'raw error message is not returned to remote');
  assert.ok(logged.length >= 1 && String(logged[0][1]?.message).includes(secret), 'raw error is logged locally');
});

test('answer_external handles malformed non-object payloads and guest_forbidden without throwing or leaking', async t => {
  const { env } = await joined(t);
  const { answer_external } = await import('../runner/external_gateway.mjs');
  const logged = [];
  const orig_error = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = orig_error; });
  const null_payload = await answer_external(env.home, { machine_id: env.link.id, link: env.link, fetcher: env.website.fetcher }, next_id(), { body: 'null' });
  assert.deepEqual([null_payload.response.status, null_payload.response.body.code], [500, 'internal_error']);
  assert.deepEqual(null_payload.request, {});
  const bad_json = await answer_external(env.home, { machine_id: env.link.id, link: env.link, fetcher: env.website.fetcher }, next_id(), { body: '{bad' });
  assert.deepEqual([bad_json.response.status, bad_json.response.body.code], [500, 'internal_error']);
});

test('external-repo returns content only after the read is recorded and charged; refusals are recorded too', async t => {
  const { env } = await joined(t);
  // An isolated Git root keeps the outer repository's .test-tmp exclusion out of the fixture.
  execFileSync('git', ['init', '-q'], { cwd: env.project, windowsHide: true });
  assert.deepEqual((await env.send('external-repo', { op: 'ls', token: env.token })).body, { directories: [{ root: 0, name: 'project' }] });
  const read = await env.send('external-repo', { op: 'read', root: 0, path: 'src/app.js', token: env.token });
  assert.equal(read.status, 200, read.body.error);
  assert.equal(read.body.text, 'export const answer = 42;\n');
  const audit = env.website.calls.filter(call => call.path.endsWith('/reads'));
  assert.deepEqual(audit.at(-1).body, { op: 'read', root: 0, path: 'src/app.js', bytes: 26, outcome: 'ok', reason: '' });
  assert.equal(audit.at(-1).headers['X-Discussion-Token'], OWNER, 'the gateway records with the owner credential on its own fixed route');
  const secret = await env.send('external-repo', { op: 'read', root: 0, path: '.env', token: env.token });
  assert.deepEqual([secret.status, secret.body.reason, secret.body.text], [403, 'excluded', undefined]);
  assert.equal(env.website.calls.filter(call => call.path.endsWith('/reads')).at(-1).body.outcome, 'denied');
  env.website.state.audit = { status: 200, allowed: false, recorded: true };
  const over = await env.send('external-repo', { op: 'read', root: 0, path: 'src/app.js', token: env.token });
  assert.deepEqual([over.status, over.body.text], [403, undefined], 'over quota: no content');
  env.website.state.audit = { status: 500, allowed: true, recorded: false };
  const unrecorded = await env.send('external-repo', { op: 'grep', root: 0, query: 'answer', token: env.token });
  assert.deepEqual([unrecorded.status, unrecorded.body.matches], [503, undefined], 'a read that cannot be recorded is not returned');
  env.website.state.audit = { status: 200, allowed: true, recorded: true };
  // A folder the room no longer has, or a discuss-only member, reads nothing.
  writeFileSync(env.config, JSON.stringify({ room: ROOM, site: LOCAL, token: OWNER, cwd: join(env.home, 'elsewhere'), extra_directories: [] }));
  assert.equal((await env.send('external-repo', { op: 'read', root: 0, path: 'src/app.js', token: env.token })).body.reason, 'bad_root');
  env.website.state.scope = 'discuss';
  assert.equal((await env.send('external-repo', { op: 'ls', token: env.token })).body.reason, 'not_readable');
});

test('leaving ends the membership with the member\'s own credential and removes the key', async t => {
  const { env } = await joined(t);
  assert.deepEqual(await env.send('external-leave', { token: env.token }), { status: 200, body: { ok: true } });
  assert.equal(env.website.calls.at(-1).path, `/api/external/rooms/${ROOM}/leave`);
  assert.deepEqual(external_entries(env.home), []);
  assert.equal((await env.send('external-repo', { op: 'ls', token: env.token })).status, 403);
});

/** The Worker against an in-memory D1, with the computer bound and syncing through it. */
async function website(t, home) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../backend/schema.sql', import.meta.url), 'utf8'));
  t.after(() => sql.close());
  function prepare(query, values = []) {
    const statement = sql.prepare(query);
    const execute = () => ({ results: statement.all(...values), meta: sql.prepare('SELECT changes() AS changes').get() });
    return { bind: (...args) => prepare(query, args), execute, all: async () => execute(), run: async () => execute(),
      first: async column => { const row = statement.get(...values); return column ? row?.[column] ?? null : row ?? null; } };
  }
  const relayed = [];
  const env = { DB: { prepare, batch: async statements => statements.map(statement => statement.execute()) }, ADMIN_SETUP_KEY: 'setup-key-for-tests',
    RELAY: { idFromName: name => name, get: () => ({ fetch: async (input, init) => {
      const request = new Request(input, init);
      relayed.push(request.headers.get('X-Relay-Role'));
      return request.method === 'POST' ? Response.json({ status: 'unknown' }) : new Response(null, { status: 204 });
    } }) } };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = (url, options) => worker.fetch(new Request(url, options), env);
  const call = async (path, payload, headers = {}) => {
    const response = await worker.fetch(new Request(`${SITE}${path}`, { method: payload === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: payload === undefined ? undefined : JSON.stringify(payload) }), env);
    return { status: response.status, body: response.status === 101 || response.status === 204 ? null : await response.json() };
  };
  const link = machine_link(home, SITE);
  assert.equal((await call('/api/machines', { ...link, setup_key: 'setup-key-for-tests' })).status, 200);
  return { call, relayed, env };
}

test('the website lets a listed external key through for relayed requests only', async t => {
  const { env } = await joined(t);
  const site = await website(t, env.home);
  await (await import('../runner/remote_launch.mjs')).sync_remote_launches(env.home);
  const key = env.member.key, machine = env.link.id;
  const relay = `/api/machines/${machine}/relay`, request = { id: 'relay-request-000001', envelope: { key: { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'B'.repeat(43) }, iv: 'C'.repeat(16), data: 'ZGF0YQ==' } };
  const signed = async (path, payload, method = payload === undefined ? 'GET' : 'POST') => ({ 'X-CoDiscuss-Device': await key.credential(method, path) });
  assert.equal((await site.call(relay, request, await signed(relay, request))).status, 200, 'a relayed request goes through');
  assert.equal(site.relayed.at(-1), 'request');
  const socket = await worker.fetch(new Request(`${SITE}${relay}`, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `codiscuss-relay, d.${await key.credential('GET', relay)}` } }), site.env);
  assert.equal(socket.status, 401, 'no relay socket');
  const commands = `/api/machines/${machine}/commands`;
  assert.equal((await site.call(commands, request, await signed(commands, request))).status, 401, 'no command queue');
  assert.equal((await site.call('/api/admin/profile', { username: 'x' }, await signed('/api/admin/profile', {}))).status, 401, 'no profile change');
  assert.equal((await site.call('/api/admin', undefined, await signed('/api/admin'))).body.profile, null, 'not shown the owner');
  // Once the computer drops the key, the website refuses it too.
  writeFileSync(join(env.home, 'external.json'), JSON.stringify({ invites: {}, externals: {} }));
  await (await import('../runner/remote_launch.mjs')).sync_remote_launches(env.home);
  assert.equal((await site.call(relay, { ...request, id: 'relay-request-000002' }, await signed(relay, request))).status, 401);
});

test('a paired device manages this computer\'s invited rooms as the computer does, joining only public HTTPS sites', async t => {
  const env = computer(t);
  env.website = local_website(env.project);
  const device = await software_device(env.link.id);
  const { code } = regenerate_totp(env.home, { site: SITE });
  assert.equal((await device_command(env.home, { site: SITE, machine_id: env.link.id, device_id: null }, 'device-pair', { public_key: device.public_key, label: 'x',
    proof: totp_pairing_proof(code, env.link.id, device.public_key), passkey: software_passkey('discussion.test').create(totp_passkey_challenge(code, device.public_key), SITE) })).status, 200);
  const ran = [];
  const options = { run: command => { ran.push(command); return { status: 200, body: { records: [] } }; } };
  const actions = ['invited-list', 'invited-join', 'invited-trust', 'invited-ai', 'invited-pause', 'invited-approve', 'invited-refuse', 'invited-leave', 'invited-remove', 'invited-room'];
  for (const action of actions) {
    const id = next_id(), ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const shared = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), env.link.public_key);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
    const payload = { id: 'record-1', invite: 'https://b.pages.dev/join#x', wake: 'auto' };
    const answer = await deliver(env, { shared, frame: { id, envelope: { ...await seal(shared, await device.seal(id, { action, payload, target: 'computer' }), id), key: { kty, crv, x, y } } } }, options);
    assert.equal(answer.status, 200, `${action}: ${answer.body.error}`);
  }
  assert.deepEqual(ran.map(command => [command.command, command.device, command.input.id]), actions.map(action => [action, device.id, 'record-1']),
    'each reaches the local entrypoint as that device, with what it sent');
  // The entrypoint runs a relayed request under the remote policy: an invite may only send this computer to a public HTTPS site.
  const policy = input => guard_remote_request('invited-join', input, { projects: [], participants: {}, home: env.home });
  assert.doesNotThrow(() => policy({ invite: 'https://b.pages.dev/join#payload' }));
  assert.doesNotThrow(() => policy({ invite: 'ABCD-EFGH-JKMN', site: 'https://b.pages.dev' }));
  for (const input of [{ invite: 'http://b.pages.dev/join#payload' }, { invite: 'ABCD-EFGH-JKMN', site: 'https://localhost:8765' }, { invite: 'https://127.0.0.1/join#x' },
    { invite: 'ABCD-EFGH-JKMN', site: 'https://192.168.1.20' }, { invite: 'ABCD-EFGH-JKMN', site: 'https://[::1]' }, { invite: 'ABCD-EFGH-JKMN' }]) {
    assert.throws(() => policy(input), /公网 HTTPS/, JSON.stringify(input));
  }
});

test('the local website\'s own page issues and lists invites without a credential, through the owner stand-in it adds', async t => {
  const { start_python_site, create_room, site_json } = await import('./external_harness.mjs');
  const env = computer(t, false);
  const site = await start_python_site(t, env.home, {}, { local_launch: true, cleanup_home: true });
  const room = await create_room(site.url);
  writeFileSync(env.config, JSON.stringify({ room: room.room.id, site: site.url, token: room.owner, cwd: env.project, extra_directories: [] }));
  // What the page sends: same-origin, marked local, no room credential; the website stands in for the owner.
  const local = (command, body) => site_json(site.url, `/api/local/${command}`, { body, headers: { 'X-CoDiscuss-Local': '1' } });
  const issued = await local('room-invite', { room_id: room.room.id, level: 'read' });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.match(issued.body.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  const listed = await local('room-invites', { room_id: room.room.id });
  assert.deepEqual(listed.body.invites.map(item => item.invite_id), [issued.body.invite_id]);
  assert.deepEqual((await local('room-invite-revoke', { room_id: room.room.id, invite_id: issued.body.invite_id })).body, { ok: true, revoked: true });
  // A credential the website does not accept for the owner is still refused, with a code and a translatable template.
  const forged = await local('room-invites', { room_id: room.room.id, token: 'f'.repeat(64) });
  assert.deepEqual([forged.status, forged.body.code, forged.body.error_text?.template], [400, 'owner_required', '需要本房间的控制凭据，且房间须在这台电脑上']);
});

test('a paired device may set every invited-room setting, unrestricted included, as this computer can', () => {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-trust-'));
  try {
    const policy = (command, input) => guard_remote_request(command, input, { projects: [], participants: {}, home });
    for (const input of [{ id: 'record-1', wake: 'ask', confined: false }, { id: 'record-1', wake: 'auto', confined: true }, { id: 'record-1', trust: 'trusted' }]) {
      assert.doesNotThrow(() => policy('invited-trust', input));
    }
    assert.doesNotThrow(() => policy('invited-join', { invite: 'https://b.pages.dev/join#x', adapter: 'claude' }));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const seconds = () => Math.floor(Date.now() / 1000);
const machine = 'b'.repeat(32);
const service = SITE + '/o/' + machine + '/' + 'c'.repeat(43);

function authority() {
  const node = command_keys();
  const reserve = (lease_id, client_nonce, expected_pubkey) => ({ lease_id, client_nonce, expected_pubkey,
    deadline: Date.now() + 100000, enc_pubkey: node.public_key, relay_url: SITE, relay_token: (seconds() + 3600) + '.' + 'a'.repeat(64) });
  return { node, reserve };
}

test('full hire retains HTTP 429 and retry seconds through the local website and panel', async t => {
  const { start_python_site, create_room, site_json, until } = await import('./external_harness.mjs');
  const { error_body } = await import('../runner/admin_panel.mjs');
  const env = computer(t, false);
  const site = await start_python_site(t, env.home, {}, { local_launch: true, cleanup_home: true });
  const room = await create_room(site.url);
  writeFileSync(env.config, JSON.stringify({ room: room.room.id, site: site.url, token: room.owner, cwd: env.project, extra_directories: [] }));
  const body = { room_id: room.room.id, service: SITE + '/o/' + 'a'.repeat(32) + '/' + 'b'.repeat(43), code: 'test' };
  const response = site_json(site.url, '/api/local/room-invite', { body, headers: { 'X-CoDiscuss-Local': '1' } });
  const dir = join(env.home, 'external', 'hire-requests');
  await until(() => existsSync(dir) && readdirSync(dir).some(file => file.endsWith('.request')));
  const request = readdirSync(dir).find(file => file.endsWith('.request'));
  const full = { status: 429, error: 'full', retry_after_sec: 73 };
  writeFileSync(join(dir, request.replace('.request', '.reply')), JSON.stringify(full));
  const result = await response;
  assert.deepEqual([result.status, result.body.code, result.body.retry_after_sec], [429, 'full', 73]);
  assert.equal(error_body(Object.assign(new Error('full'), full)).retry_after_sec, 73);
});

test('capacity, wrong origin, expired reservation and old nonce fail before seat creation', async t => {
  const { reserve } = authority(), { home } = computer(t);
  for (const scenario of ['capacity', 'origin', 'expired', 'nonce']) {
    const fetcher = async (_, options) => {
      if (scenario === 'capacity') return Response.json({}, { status: 429 });
      const ticket = reserve(machine + '_' + 'a'.repeat(32), JSON.parse(options.body).client_nonce, command_keys().public_key);
      if (scenario === 'origin') ticket.relay_url = 'https://other.test';
      if (scenario === 'expired') ticket.deadline = Date.now() - 1;
      if (scenario === 'nonce') ticket.client_nonce = 'old';
      return Response.json(ticket);
    };
    await assert.rejects(hire_external(home, { service, code: 'trial', token: OWNER, room_id: ROOM },
      { fetcher, local_fetch: () => assert.fail('unexpected seat') }), { status: scenario === 'capacity' ? 429 : 403 });
  }
});

async function leased(t, authority, label, extra = {}) {
  const id = machine + '_' + Buffer.from(label).toString('hex').padEnd(32, '0');
  const { home, project } = computer(t), website = local_website(project);
  const before = readFileSync(join(home, 'machine-links.json'));
  const link = { id }, member = await invitee(link);
  let socket, code;
  class Socket extends EventTarget {
    readyState = WebSocket.OPEN;
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    close() { this.readyState = WebSocket.CLOSED; }
    input(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })); }
    send(data) { this.dispatchEvent(new MessageEvent('sent', { data })); }
  }
  const fetcher = async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(url, service + '/api');
    if (body.action === 'lease-release') return Response.json({});
    if (body.action === 'lease-reserve') return Response.json(authority.reserve(id, body.client_nonce, member.key.public_key));
    assert.equal(body.action, 'lease-activate');
    link.public_key = body.public_key;
    const key = await relay_cipher(authority.node.private_key, body.public_key);
    const opened = await unseal(key, body.envelope, 'external-hire:' + id);
    assert.equal(opened.room_id, ROOM);
    assert.equal(opened.lease_id, id);
    code = opened.invite_code;
    assert.ok(code && !options.body.includes(code));
    const wrong = await invitee(link);
    assert.equal((await deliver(await wrong.redeem(next_id(), code))).status, 403);
    const first = await deliver(await member.redeem(next_id(), code));
    assert.equal(first.status, 200);
    return Response.json({ lease_id: id, state: 'active', expires_at: first.body.expires_at * 1000 });
  };
  let changes;
  const local_fetch = (url, options) => {
    if (!url.endsWith('/api/updates')) return website.fetcher(url, options);
    return new Response(new ReadableStream({ start(controller) {
      changes = () => controller.enqueue(Buffer.from('event: change\ndata: {}\n\n'));
      options.signal.addEventListener('abort', () => controller.close(), { once: true });
    } }));
  };
  const handle = await hire_external(home, { service, code: 'trial', room_id: ROOM, token: OWNER },
    { Socket, fetcher, local_fetch, ...extra });
  t.after(handle.revoke);
  assert.deepEqual(readFileSync(join(home, 'machine-links.json')), before);
  assert.equal(existsSync(join(home, 'external.json')), false);
  async function deliver({ shared, frame }) {
    const sent = once(socket, 'sent', { signal: AbortSignal.timeout(2000) });
    socket.input({ ...frame, type: 'request' });
    const answer = JSON.parse((await sent)[0].data);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(answer.envelope.iv, 'base64'),
      additionalData: Buffer.from(frame.id + ':response') }, shared, Buffer.from(answer.envelope.data, 'base64'));
    return JSON.parse(gunzipSync(Buffer.from(plain)).toString());
  };
  return { member, link, code, deliver, socket, handle, website, changes };
}

test('two leases on one node reject key swaps and replay but allow a fresh same-key retry', async t => {
  const issuer = authority(t);
  const pair = await Promise.all(['lease1', 'lease2'].map(id => leased(t, issuer, id)));
  await Promise.all(pair.map(async ({ member, link, code, deliver }) => {
    const wrong = await invitee(link);
    assert.equal((await deliver(await wrong.redeem(next_id(), code))).status, 403);
    const first = await member.redeem(next_id(), code);
    const joined = await deliver(first);
    assert.equal(joined.status, 200);
    assert.equal((await deliver(first)).status, 403);
    const retry = await deliver(await member.redeem(next_id(), code));
    assert.equal(retry.body.token, joined.body.token);
  }));
});

test('local seat revocation closes an idle temporary socket without a remote request', async t => {
  const { socket, website, changes } = await leased(t, authority(t), 'idle');
  website.state.ended = true;
  changes();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test('the membership deadline closes an idle socket', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { socket } = await leased(t, authority(t), 'deadline');
  t.mock.timers.tick(3601000);
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test('temporary member leaves with its own token and receives the final answer before disconnection', async t => {
  const { socket, member, code, deliver } = await leased(t, authority(t), 'leave');
  const joined = await deliver(await member.redeem(next_id(), code));
  const result = await deliver(await member.signed(next_id(), { action: 'external-leave', payload: { token: joined.body.token } }));
  assert.equal(result.status, 200);
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test('temporary sockets drop bypass frames, reject device actions and disconnect on revocation', async t => {
  const { socket, member, deliver, handle, website } = await leased(t, authority(t), 'lease3');
  const count = website.calls.length;
  for (const type of ['entry', 'entry-start', 'bot_mcp', 'order_link']) socket.input({ type, id: next_id() });
  assert.equal((await deliver(await member.signed(next_id(), { action: 'room-api', payload: {} }))).status, 403);
  assert.equal(website.calls.length, count);
  handle.revoke();
  assert.equal(socket.readyState, WebSocket.CLOSED);
  assert.equal(website.calls.at(-1).body.action, 'revoke');
});

test('the external client and Worker carry only a sealed lease request to the dedicated object', async () => {
  const node = command_keys(), link = command_keys(), until = seconds() + 120;
  const secret = 'request-test', machine = 'isolated';
  const mac = createHmac('sha256', secret).update(`external_only\nrequest\n${machine}\n${until}`).digest('hex');
  const target = { site: SITE, machine, machine_key: link.public_key, relay_token: until + '.' + mac };
  const identity = { private_key: node.sign_private_key };
  const env = { EXTERNAL_RELAY_SECRET: secret, RELAY: { idFromName: name => name, get: name => ({
    async fetch(_, options) {
      assert.equal(name, 'external_only/isolated');
      assert.equal(options.headers['X-Relay-Role'], 'request');
      const { id, envelope } = JSON.parse(options.body);
      const key = await relay_cipher(link.private_key, envelope.key);
      const opened = await unseal(key, envelope, id);
      assert.equal(JSON.parse(opened.body).action, 'external-redeem');
      return Response.json({ status: 'done', response: await seal(key, { status: 200 }, id + ':response') });
    },
  }) } };
  const fetcher = (url, options) => worker.fetch(new Request(url, options), env);
  const result = await relay_send(target, identity, 'external-redeem', {}, { fetcher, retry_delays: [] });
  assert.equal(result.status, 200);
});

test('external_only records relay usage when lease_id carries a bound machine id', async () => {
  const node = command_keys(), link = command_keys(), until = seconds() + 120;
  const bound_machine = 'a'.repeat(32), lease_id = `${bound_machine}_${'b'.repeat(32)}`, token_hash = 'machine-secret';
  const mac = createHmac('sha256', token_hash).update(`external_only\nrequest\n${lease_id}\n${until}`).digest('hex');
  const recorded = [];
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              first: async () => sql.includes('local_machines') && args[0] === bound_machine ? { token_hash } : null,
              run: async () => { recorded.push({ sql, args }); return { meta: { changes: 1 } }; },
            };
          },
        };
      },
    },
    RELAY: {
      idFromName: name => name,
      get: name => ({
        async fetch(_, options) {
          assert.equal(name, `external_only/${lease_id}`);
          assert.equal(options.headers['X-Relay-Role'], 'request');
          const { id, envelope } = JSON.parse(options.body);
          const key = await relay_cipher(link.private_key, envelope.key);
          return Response.json({ status: 'done', response: await seal(key, { status: 200 }, id + ':response') });
        },
      }),
    },
  };
  const fetcher = (url, options) => worker.fetch(new Request(url, options), env);
  const target = { site: SITE, machine: lease_id, machine_key: link.public_key, relay_token: until + '.' + mac };
  const result = await relay_send(target, { private_key: node.sign_private_key }, 'external-redeem', {}, { fetcher, retry_delays: [] });
  assert.equal(result.status, 200);
  assert.equal(recorded.length, 1);
  assert.match(recorded[0].sql, /INSERT INTO machine_relay_usage/);
  assert.equal(recorded[0].args[0], bound_machine);
});

test('Worker binds external_only tokens to the lease, role and expiry in a separate relay namespace', async () => {
  const secret = 'test-secret', url = SITE + '/api/external_only/lease';
  const env = { EXTERNAL_RELAY_SECRET: secret, RELAY: { idFromName: name => name,
    get: name => ({ fetch: request => Response.json({ name, role: request.headers.get('X-Relay-Role') }) }) } };
  const connect = (role, id, until) => {
    const mac = createHmac('sha256', secret).update(`external_only\n${role}\n${id}\n${until}`).digest('hex');
    return worker.fetch(new Request(url, { headers: { Upgrade: 'websocket',
      'Sec-WebSocket-Protocol': `codiscuss-relay, external_only.${until}.${mac}` } }), env);
  };
  const future = seconds() + 100;
  assert.equal((await connect('request', 'lease', future)).status, 403);
  assert.equal((await connect('machine', 'other', future)).status, 403);
  assert.equal((await connect('machine', 'lease', seconds() - 1)).status, 403);
  assert.deepEqual(await (await connect('machine', 'lease', future)).json(), { name: 'external_only/lease', role: 'machine' });
});

// Plan 官方外部专家租借 §3 step 2: the page shows each stage of a loan after the borrower confirms.
test('a loan reports reserve, connect and check-in in that order', async t => {
  const stages = [];
  await leased(t, authority(), 'stages', { on_stage: stage => stages.push(stage) });
  assert.deepEqual(stages, ['reserve', 'connect', 'checkin']);
});

test('only relayed service invites allow the full hire queue to finish', async t => {
  const timer = t.mock.method(globalThis, 'setTimeout');
  for (const [command, input, expected] of [['room-invite', { service }, 95000], ['room-invite', {}, 60000],
    ['room-invites', { service }, 60000]]) {
    // No room credential: the subprocess exits immediately without creating a seat.
    const result = run_launch_command({ command, input });
    assert.equal(timer.mock.calls.at(-1).arguments[1], expected);
    await result;
  }
});

test('preview and progress require the room owner and progress cannot cross rooms or follow a junction', async t => {
  const { home } = computer(t), hire_id = 'a'.repeat(32);
  const input = { room_id: ROOM, service, hire_id };
  for (const mode of ['preview', 'progress']) {
    await assert.rejects(invite_command(home, 'room-invite', { ...input, [mode]: true }), error => error.code === 'owner_required');
  }
  const dir = join(home, 'external', 'hire-requests'), outside = join(home, 'outside');
  mkdirSync(join(home, 'external'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, hire_id + '.progress'), JSON.stringify({ room_id: ROOM, stage: 'checkin' }));
  symlinkSync(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
  const query = () => invite_command(home, 'room-invite', { ...input, token: OWNER, progress: true });
  assert.deepEqual(await query(), { stage: null });
  rmSync(dir);
  mkdirSync(dir);
  const file = join(dir, hire_id + '.progress');
  writeFileSync(file, JSON.stringify({ room_id: 'other', stage: 'connect' }));
  assert.deepEqual(await query(), { stage: null });
  writeFileSync(file, JSON.stringify({ room_id: ROOM, stage: 'connect' }));
  assert.deepEqual(await query(), { stage: 'connect' });
  for (const invalid of [[], [hire_id], '../outside', 'C:\\outside', 'x'.repeat(32)]) {
    assert.deepEqual(hire_progress(home, invalid, ROOM), { stage: null });
  }
});

test('the page reads a named loan stage from the queue until the loan answers', async t => {
  const { home } = computer(t), hire_id = 'd'.repeat(32), dir = join(home, 'external', 'hire-requests');
  const pending = queue_hire(home, { service, code: 'trial', room_id: ROOM, hire_id }).catch(error => error);
  for (let tries = 0; !existsSync(join(dir, hire_id + '.request')) && tries < 50; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(hire_progress(home, hire_id, ROOM).stage, 'queued');
  writeFileSync(join(dir, hire_id + '.progress'), JSON.stringify({ room_id: ROOM, stage: 'connect' }));
  assert.equal(hire_progress(home, hire_id, ROOM).stage, 'connect');
  writeFileSync(join(dir, hire_id + '.reply'), JSON.stringify({ error: 'daily_limit', status: 429 }));
  const failure = await pending;
  assert.deepEqual([failure.code, failure.http_status], ['daily_limit', 429]);
  assert.equal(hire_progress(home, hire_id, ROOM).stage, null);
  assert.equal(hire_progress(home, '../x', ROOM).stage, null);
});
