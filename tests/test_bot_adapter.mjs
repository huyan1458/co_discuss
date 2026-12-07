import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';

import worker from '../backend/worker.mjs';
import { MachineRelay } from '../backend/updates.mjs';
import { admin_cli } from '../runner/admin_cli.mjs';
import { create_panel } from '../runner/admin_panel.mjs';
import { adapter_of } from '../runner/adapters/index.mjs';
import { clean_webhook_token, grok_turn_payload, post_grok_webhook } from '../runner/adapters/grok_bot.mjs';
import { begin_moss_bot_probe, change_moss_bot, list_moss_bots, moss_bot_delivery, prepare_moss_bot, record_moss_bot_health, test_moss_bot } from '../runner/moss_bots.mjs';
import { device_id_of } from '../runner/device_auth.mjs';
import { answer_bot_mcp, answer_request } from '../runner/relay_channel.mjs';
import { relay_cipher, seal } from '../runner/remote_launch.mjs';

const root = '.test-tmp';
const machine = 'a'.repeat(32);
const webhook = { webhook_url: 'https://example.test/routine', webhook_token: ' Bearer test-webhook-key ' };
const probe_request = { jsonrpc: '2.0', id: 1, method: 'ping' };

function temp_home(t) {
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, 'bot-adapter-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function prepare(home) {
  return prepare_moss_bot(home, { adapter: 'grok_bot' }, { site: 'https://relay.example.test', machine_id: machine, ready: true });
}

test('remote Bot sends only the turn and never follows a redirect', async () => {
  const adapter = adapter_of('grok_bot');
  assert.equal(adapter.kind, 'remote_bot');
  assert.equal(adapter.capabilities.delivery.stoppable, false);
  assert.equal(clean_webhook_token(webhook.webhook_token), 'test-webhook-key');
  for (const value of ['crsr_test', 'Bearer crsr_test', 'Authorization: Bearer crsr_test'])
    assert.equal(clean_webhook_token(value), 'crsr_test');
  const payload = grok_turn_payload({ ticket: 'ticket', message_id: 23, task: '仅新任务', reply_to_id: 10, history: ['private'] });
  const result = await post_grok_webhook(webhook, payload, { fetcher: async (url, init) => {
    assert.equal(url, webhook.webhook_url);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.authorization, 'Bearer test-webhook-key');
    assert.deepEqual(JSON.parse(init.body), { ticket: 'ticket', message_id: 23, task: '仅新任务',
      reply_to_id: 10, read_context_hint: true });
    return new Response(null, { status: 302 });
  } });
  assert.deepEqual(result, { accepted: false, status: 302 });
});

test('draft callback must match its own ticket, and room creation never receives private keys', async t => {
  const home = temp_home(t), draft = prepare(home);
  assert.equal(draft.mcp_url, `https://relay.example.test/api/bot-mcp/${machine}/${draft.bot_id}`);
  assert.deepEqual(list_moss_bots(home), []);
  const result = await test_moss_bot(home, { ...webhook, bot_id: draft.bot_id }, {
    begin_probe: id => begin_moss_bot_probe(home, id),
    fetcher: async (_, init) => {
      const { ticket, task } = JSON.parse(init.body);
      assert.equal(task, 'ping');
      const digest = createHash('sha256').update(ticket).digest('hex');
      // Stand in for the authenticated Python handler, not an alternate real callback endpoint.
      writeFileSync(join(home, 'notify', 'moss-bot-probes', `${digest}.received`), '');
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(result.mcp_received, true);
  assert.equal(result.webhook_accepted, true);
  const { bot, room_id } = await change_moss_bot(home, 'create', { ...webhook, bot_id: draft.bot_id, adapter: 'grok_bot' }, {
    create: async metadata => {
      assert.deepEqual(Object.keys(metadata).sort(), ['adapter', 'avatar', 'bot_id', 'display_name', 'external_url']);
      return 'room-id';
    },
  });
  assert.equal(room_id, 'room-id');
  assert.equal(bot.last_test_ok, true);
  assert.equal(bot.has_webhook, true);
  assert.doesNotMatch(JSON.stringify(list_moss_bots(home)), /test-webhook-key|\/routine/);
  await change_moss_bot(home, 'delete', { bot_id: draft.bot_id }, { archive: async id => assert.equal(id, room_id) });
  assert.deepEqual(list_moss_bots(home), []);
});

test('metadata-only edits preserve credentials and partial Webhook tests reuse the other value', async t => {
  const home = temp_home(t), { bot_id } = prepare(home), adapter = 'grok_bot';
  const avatar = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const rooms = { create: async metadata => { assert.equal(metadata.avatar, avatar); return 'room-id'; },
    update: async (room_id, metadata) => {
      assert.equal(room_id, 'room-id');
      assert.equal(Object.hasOwn(metadata, 'webhook_token'), false);
      assert.equal(Object.hasOwn(metadata, 'webhook_url'), false);
    } };
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter, avatar }, rooms);
  const renamed = await change_moss_bot(home, 'update', { bot_id, display_name: 'Renamed' }, rooms);
  assert.equal(renamed.bot.avatar, avatar);
  const reset = await change_moss_bot(home, 'update', { bot_id, avatar: '', webhook_url: '', webhook_token: '' }, rooms);
  assert.equal(reset.bot.avatar, '');
  assert.equal(list_moss_bots(home)[0].display_name, 'Renamed');
  const saved = moss_bot_delivery(home, bot_id, 'room-id', adapter);
  assert.equal(saved.webhook_url, webhook.webhook_url);
  assert.equal(saved.webhook_token, 'test-webhook-key');
  const tested = await test_moss_bot(home, { bot_id, webhook_url: '', webhook_token: 'Authorization: Bearer crsr_next' }, {
    begin_probe: () => ({ ticket: 'ticket', wait: async () => true }),
    fetcher: async (url, init) => {
      assert.equal(url, webhook.webhook_url);
      assert.equal(init.headers.authorization, 'Bearer crsr_next');
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(tested.ok, true);
  assert.equal(moss_bot_delivery(home, bot_id, 'room-id', adapter).webhook_token, 'test-webhook-key');
});

test('Webhook acceptance alone does not pass the two-step test', async t => {
  const home = temp_home(t), draft = prepare(home);
  const result = await test_moss_bot(home, { ...webhook, bot_id: draft.bot_id }, {
    begin_probe: () => ({ ticket: 'correct', wait: async () => false }),
    fetcher: async () => new Response(null, { status: 200 }),
  });
  assert.equal(result.webhook_accepted, true);
  assert.equal(result.mcp_received, false);
  assert.equal(result.ok, false);
});

test('connection check by Bot ID reuses both credentials and refreshes the last result', async t => {
  const home = temp_home(t), { bot_id, routine_prompt } = prepare(home);
  assert.match(routine_prompt, /切换阶段时，先调用 codiscuss_report_progress/);
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, { create: async () => 'room-id' });
  assert.equal(list_moss_bots(home)[0].last_test_at, null);
  let status = 403;
  const probe = {
    begin_probe: () => ({ ticket: 'test-ticket', wait: async () => true }),
    fetcher: async (url, init) => {
      assert.equal(url, webhook.webhook_url);
      assert.equal(init.headers.authorization, 'Bearer test-webhook-key');
      assert.equal(JSON.parse(init.body).task, 'ping');
      return new Response(null, { status });
    },
  };
  assert.equal((await test_moss_bot(home, { bot_id }, probe)).error, 'webhook_not_accepted');
  const failure = list_moss_bots(home)[0];
  assert.equal(failure.last_test_ok, false);
  assert.equal(failure.last_error, 'webhook_not_accepted');
  assert.ok(Date.parse(failure.last_test_at));
  status = 202;
  assert.equal((await test_moss_bot(home, { bot_id }, probe)).ok, true);
  const success = list_moss_bots(home)[0];
  assert.equal(success.last_test_ok, true);
  assert.equal(success.last_error, '');
});

test('real delivery records rejection or turn timeout without an extra Webhook', async t => {
  const home = temp_home(t), { bot_id } = prepare(home), adapter = adapter_of('grok_bot');
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, { create: async () => 'room-id' });
  let status = 503, calls = 0, failures = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(null, { status }); });
  const task = { remote_bot: { settings: webhook, turn: { ticket: 'turn', message_id: 1, task: 'test' },
    status: async () => ({ status: 'started' }),
    report_failure: error => record_moss_bot_health(home, bot_id, error) },
    on_failure: () => { failures++; } };
  await assert.rejects(adapter.deliver({}, {}, task), /grok_webhook_rejected/);
  assert.equal(list_moss_bots(home)[0].last_error, 'webhook_not_accepted');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  status = 202;
  await adapter.deliver({}, {}, task);
  assert.equal(list_moss_bots(home)[0].last_test_ok, false);
  t.mock.timers.tick(20 * 60_000);
  await Promise.resolve();
  assert.equal(list_moss_bots(home)[0].last_error, 'mcp_callback_timeout');
  assert.equal(failures, 1);
  assert.equal(calls, 2);
});

function relay_server(t) {
  const home = temp_home(t);
  const storage = new Map();
  const sockets = [];
  const relay = new MachineRelay({ storage: { kv: storage }, getWebSockets: role => sockets.filter(socket => socket.role === role) });
  const env = { RELAY: { idFromName: id => id, get: id => {
    assert.equal(id, `${machine}:apac`);
    return { fetch: (url, init) => relay.fetch(new Request(url, init)) };
  } } };
  const request = (path, authorization = 'Bearer test-mcp-key') => new Request(`https://relay.example.test${path}`, {
    method: 'POST', body: JSON.stringify(probe_request), headers: { authorization, cookie: 'owner=ignored', 'x-discussion-token': 'ignored' },
  });
  function connect(fetcher) {
    const attachment = { role: 'machine', connection: 'connection' };
    const socket = { role: 'machine', readyState: 1, deserializeAttachment: () => attachment,
      send: async data => {
        const frame = JSON.parse(data);
        const response = await answer_bot_mcp(home, frame, fetcher);
        relay.webSocketMessage(socket, JSON.stringify({ ...response, type: 'response' }));
        assert.equal(relay.pending.has(frame.id), true);
        relay.webSocketMessage(socket, JSON.stringify(response));
      },
    };
    sockets.push(socket);
    relay.current_connection = attachment.connection;
  }
  return { env, request, connect, relay };
}

test('public Bot route reaches only the fixed local MCP endpoint using the Bot bearer', async t => {
  const { env, request, connect, relay } = relay_server(t);
  connect(async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:8765/api/bot-mcp/bot_1');
    assert.deepEqual(Object.keys(init.headers).sort(), ['accept', 'authorization', 'content-type']);
    assert.equal(init.headers.authorization, 'Bearer test-mcp-key');
    assert.deepEqual(JSON.parse(init.body), probe_request);
    return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
  });
  const response = await worker.fetch(request(`/api/bot-mcp/${machine}/bot_1`), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(relay.pending.size, 0);
});

test('offline and malformed Bot requests never queue work or use a device credential', async t => {
  const { env, request, relay } = relay_server(t);
  const path = `/api/bot-mcp/${machine}/bot_1`;
  const offline = await worker.fetch(request(path), env);
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), { error: 'computer_offline' });
  assert.equal((await worker.fetch(request(path, 'ignored-device-credential'), env)).status, 401);
  assert.equal((await worker.fetch(request(`${path}/extra`), env)).status, 404);
  assert.equal(relay.pending.size, 0);
});

test('a Bot RPC timeout does not degrade the shared device connection', async () => {
  const state = { role: 'machine', connection: 'connection', timeouts: 1 };
  const machine_socket = { readyState: 1, deserializeAttachment: () => state,
    send: () => {}, serializeAttachment: () => assert.fail('Bot timeout touched device health') };
  const relay = new MachineRelay({ storage: { kv: new Map() }, getWebSockets: () => [machine_socket] });
  relay.current_connection = state.connection;
  const pending = relay.relay({ id: 'bot-rpc', bot_mcp: { bot_id: 'bot_1' } });
  relay.request_timeout(machine_socket, 'bot-rpc');
  assert.equal((await pending).status, 'unknown');
  assert.equal(relay.machine(), machine_socket);
});

test('the Bot management action reaches the local entrypoint only for an authorized paired device', async t => {
  const home = temp_home(t), subtle = crypto.subtle;
  const site = 'https://relay.example.test';
  const [computer, sender, signing] = await Promise.all(['ECDH', 'ECDH', 'ECDSA'].map(name =>
    subtle.generateKey({ name, namedCurve: 'P-256' }, true, name === 'ECDH' ? ['deriveBits'] : ['sign', 'verify'])));
  const [private_key, public_key, transport_key] = await Promise.all([computer.privateKey, signing.publicKey, sender.publicKey]
    .map(key => subtle.exportKey('jwk', key)));
  const device = device_id_of(public_key);
  const registry = expires_at => writeFileSync(join(home, 'devices.json'),
    JSON.stringify({ devices: { [device]: { public_key, expires_at, passkeys: [] } } }));
  registry(Date.now() + 60_000);
  const key = await relay_cipher(private_key, transport_key), calls = [];
  const input = { method: 'POST', path: '/launch/moss/bots/test', body: { bot_id: 'bot_1' } };
  async function send(signed) {
    const id = randomUUID();
    const body = JSON.stringify({ action: 'moss-bots', machine, target: 'computer', sent_at: Date.now(), payload: input });
    const signature = signed ? Buffer.from(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
      signing.privateKey, Buffer.from(`${id}\n${body}`))).toString('base64url') : '';
    const envelope = await seal(key, { body, ...(signed ? { signature, device_id: device } : {}) }, id);
    const answer = await answer_request(home, site, { id: machine, private_key },
      { id, envelope: { ...envelope, key: transport_key } },
      { run: async command => { calls.push(command); return { status: 200, body: { ok: true } }; } });
    const { iv, data } = answer.envelope;
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64'),
      additionalData: Buffer.from(`${id}:response`) }, key, Buffer.from(data, 'base64'));
    return JSON.parse(gunzipSync(Buffer.from(plain)));
  }
  assert.equal((await send(false)).body.need, 'pairing');
  assert.deepEqual(await send(true), { status: 200, body: { ok: true } });
  registry(Date.now() - 1);
  assert.notEqual((await send(true)).status, 200);
  assert.deepEqual(calls, [{ command: 'moss-bots', input, browser: true, device }]);
});

test('admin CLI and panel forward the original method, resource and body to the fixed local action', async t => {
  const home = temp_home(t), requests = [];
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ url: request.url, verb: request.method, local: request.headers['x-codiscuss-local'],
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise(done => upstream.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => upstream.close(done)));
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port: upstream.address().port }));
  const file = join(home, 'update.json');
  writeFileSync(file, JSON.stringify({ display_name: 'Moss' }));
  const { api } = create_panel({ data: home, key: 'test-panel', port: 0 });
  const options = { client: async () => (route, body) => api('POST', `/api/${route}`, body), print: () => {} };
  const run = (...args) => admin_cli(['moss-bots', ...args, '--data', home], options);
  assert.deepEqual(await run('update', 'bot_1', '--file', file), { ok: true });
  assert.deepEqual(await run('delete', 'bot_1'), { ok: true });
  assert.deepEqual(requests, [
    { url: '/api/local/moss-bots', verb: 'POST', local: '1',
      body: { method: 'PATCH', path: '/launch/moss/bots/bot_1', body: { display_name: 'Moss' } } },
    { url: '/api/local/moss-bots', verb: 'POST', local: '1',
      body: { method: 'DELETE', path: '/launch/moss/bots/bot_1' } },
  ]);
});
