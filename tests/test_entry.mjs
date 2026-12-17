/** Optional Linux Docker check. Set CODISCUSS_ENTRY_IMAGE and, for upgrades, CODISCUSS_PREVIOUS_ENTRY_IMAGE. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { parse_access_code } from '../runner/discussion_local.mjs';
import { software_device } from './passkey_authenticator.mjs';

const IMAGE = process.env.CODISCUSS_ENTRY_IMAGE;
const PREVIOUS = process.env.CODISCUSS_PREVIOUS_ENTRY_IMAGE || IMAGE;
const PUBLIC = 'https://relay.example.com';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(6000) });

async function boot(image, volume) {
  const id = docker('run', '--rm', '-d', '-p', '127.0.0.1::8080', '-v', volume + ':/data', '-e', 'PUBLIC_URL=' + PUBLIC, image);
  try {
    const url = 'http://' + docker('port', id, '8080/tcp');
    for (let attempt = 0; attempt < 100; attempt++) {
      const ready = await fetch(url + '/api/admin', { signal: AbortSignal.timeout(800) }).catch(() => null);
      if (ready?.ok) {
        const logs = docker('logs', id);
        if (logs.includes('codiscuss-entry link')) return { url, id, code: logs.match(/"([^"]+#codiscuss-bind=[a-f0-9]+)"/)?.[1] };
      }
      await sleep(150);
    }
    throw new Error('Relay did not start');
  } catch (error) { docker('stop', id); throw error; }
}

function make_volume(t) {
  const name = docker('volume', 'create', 'codiscuss-test-' + randomUUID());
  t.after(() => docker('volume', 'rm', name));
  return name;
}

async function socket(url, credential) {
  const ws = new WebSocket(url.replace(/^http/, 'ws'), ['codiscuss-relay', credential]);
  ws.addEventListener('message', ({ data }) => {
    const { type, id, envelope } = JSON.parse(data);
    if (type === 'request') ws.send(JSON.stringify({ type: 'response', id, envelope }));
    if (type === 'order_link') ws.send(JSON.stringify({ type: 'order_link_result', id, envelope: { status: 200, body: '{}' } }));
  });
  await Promise.race([once(ws, 'open'), once(ws, 'error').then(() => { throw new Error('WS failed'); })]);
  return ws;
}

async function sync(url, fixture, devices) {
  const { machine, signer, token } = fixture;
  const body = JSON.stringify({ machine, devices, issued_at: Date.now() });
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.privateKey, Buffer.from(body));
  const sign_key = await crypto.subtle.exportKey('jwk', signer.publicKey);
  const result = await post(url + '/api/machines/' + machine + '/sync', {
    projects: [], clients: {}, public_key: fixture.envelope.key, sign_key,
    devices: { body, signature: Buffer.from(signature).toString('base64url') },
  }, { 'X-Machine-Token': token });
  assert.equal(result.status, 200);
}

async function prepare(url, code) {
  const machine = randomBytes(16).toString('hex'), token = randomBytes(32).toString('hex');
  const device = await software_device(machine);
  const signer = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const binding = { id: machine, token, setup_key: parse_access_code(code).setup_key, name: 'fixture' };
  const attempts = await Promise.all([post(url + '/api/machines', binding), post(url + '/api/machines', binding)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 403]);
  const envelope = { data: 'AQID', iv: 'a'.repeat(16), key: device.public_key };
  const fixture = { machine, token, binding, signer, device, envelope };
  await sync(url, fixture, [{ id: device.id, ...device.public_key, expires_at: Date.now() + 600000 }]);
  return fixture;
}

async function hire(url, { machine, token, envelope }) {
  const lease = machine + '_' + randomBytes(16).toString('hex');
  const endpoint = url + '/api/external_only/' + lease;
  const expires = Math.floor(Date.now() / 1000) + 60;
  const secret = createHash('sha256').update(token).digest('hex');
  const ticket = role => expires + '.' + createHmac('sha256', secret)
    .update(['external_only', role, lease, expires].join('\n')).digest('hex');
  const ws = await socket(endpoint, 'external_only.' + ticket('machine'));
  try {
    const send = role => post(endpoint, { id: randomUUID(), envelope }, { 'X-CoDiscuss-External-Relay': ticket(role) });
    assert.equal((await send('machine')).status, 403);
    assert.equal((await (await send('request')).json()).status, 'done');
  } finally { ws.close(); }
}

async function verify(url, fixture) {
  const { machine, token, device, binding, envelope } = fixture;
  assert.equal((await post(url + '/api/machines', binding)).status, 403);
  const path = '/api/machines/' + machine + '/relay';
  const send = async () => post(url + path, { id: randomUUID(), envelope },
    { 'X-CoDiscuss-Device': await device.credential('POST', path) });
  const computer = () => socket(url + path, 'm.' + token);
  const order = url + '/o/' + machine + '/' + 'A'.repeat(43);
  const offline = await post(order + '/api', {}, { Origin: PUBLIC });
  assert.equal(offline.status, 503);
  assert.equal((await offline.json()).error, 'computer_offline');
  const first = await computer();
  const phone = await socket(url + path, 'd.' + await device.credential('GET', path));
  const second = await computer();
  try {
    assert.deepEqual((await (await send()).json()).response, envelope);
    assert.equal((await fetch(order)).status, 200);
    assert.equal((await post(order + '/api', {}, { Origin: PUBLIC })).status, 200);
    assert.equal((await post(order + '/api', {}, { Origin: 'https://other.invalid' })).status, 403);
    await hire(url, fixture);
    await sync(url, fixture, []);
    assert.equal((await send()).status, 401);
    for (let i = 0; i < 40 && phone.readyState === WebSocket.OPEN; i++) await sleep(50);
    assert.ok(phone.readyState >= WebSocket.CLOSING);
    for (let i = 0; i < 11; i++) {
      const result = await post(url + '/api/machines/' + machine + '/pair', {}, { 'CF-Connecting-IP': '192.0.2.' + i });
      assert.equal(result.status, i === 10 ? 429 : 400);
    }
  } finally { first.close(); second.close(); phone.close(); }
}

test('Docker relay restores a copied volume without re-pairing, reconnects and revokes', { skip: !IMAGE, timeout: 120000 }, async t => {
  const original = make_volume(t), copy = make_volume(t);
  const before = await boot(PREVIOUS, original);
  let fixture;
  try { fixture = await prepare(before.url, before.code); }
  finally { docker('stop', before.id); }
  docker('run', '--rm', '-v', original + ':/source:ro', '-v', copy + ':/data', '--entrypoint', 'python', IMAGE,
    '-c', 'import shutil; shutil.copytree("/source", "/data", dirs_exist_ok=True)');
  const after = await boot(IMAGE, copy);
  try {
    assert.equal(after.code, undefined);
    await verify(after.url, fixture);
  } finally { docker('stop', after.id); }
});
