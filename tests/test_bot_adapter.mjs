import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { bot_task_text, clean_webhook_token, grok_routine_prompt, grok_turn_payload, post_grok_webhook } from '../runner/adapters/grok_bot.mjs';
import { begin_moss_bot_probe, change_moss_bot, list_moss_bots, moss_bot_delivery, poll_moss_bot_schedules, prepare_moss_bot, record_moss_bot_health, test_moss_bot } from '../runner/moss_bots.mjs';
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

test('remote Bot sends a traceable turn and never follows a redirect', async t => {
  const sent_at = '2026-12-08T01:32:39.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(sent_at) });
  const adapter = adapter_of('grok_bot');
  assert.equal(adapter.kind, 'remote_bot');
  assert.equal(adapter.capabilities.delivery.stoppable, false);
  assert.equal(clean_webhook_token(webhook.webhook_token), 'test-webhook-key');
  for (const value of ['crsr_test', 'Bearer crsr_test', 'Authorization: Bearer crsr_test'])
    assert.equal(clean_webhook_token(value), 'crsr_test');
  const payload = grok_turn_payload({ ticket: 'ticket', execution_id: 42, message_id: 23, task: '仅新任务', reply_to_id: 10, history: ['private'] });
  const result = await post_grok_webhook(webhook, payload, { fetcher: async (url, init) => {
    assert.equal(url, webhook.webhook_url);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.authorization, 'Bearer test-webhook-key');
    assert.deepEqual(JSON.parse(init.body), { ticket: 'ticket', execution_id: 42, sent_at, message_id: 23, task: '仅新任务',
      reply_to_id: 10, read_context_hint: true });
    return new Response(null, { status: 302 });
  } });
  assert.deepEqual(result, { accepted: false, status: 302 });
});

test('dedicated Bot follow-up carries the receipt identifier without history', () => {
  const payload = grok_turn_payload({ ticket: 'ticket', execution_id: 42, message_id: 23, task: 'question',
    receipt_id: 12, history: ['private'] });
  assert.equal(payload.receipt_id, 12);
  assert.equal(payload.history, undefined);
  const scheduled = { text: '定时汇报：Meow', texts: { template: 'steward_scheduled', text: { params: { events: 'Meow' } } } };
  assert.equal(bot_task_text(scheduled), 'Meow');
  assert.equal(bot_task_text({ text: 'question', texts: {} }), 'question');
  const prompt = grok_routine_prompt('test');
  assert.match(prompt, /codiscuss_guide/);
  assert.match(prompt, /codiscuss_room_reply/);
});

test('draft callback must match its own ticket, and room creation never receives private keys', async t => {
  const home = temp_home(t), draft = prepare(home);
  assert.equal(draft.mcp_url, `https://relay.example.test/api/bot-mcp/${machine}/${draft.bot_id}`);
  assert.deepEqual(list_moss_bots(home), []);
  const result = await test_moss_bot(home, { ...webhook, bot_id: draft.bot_id }, {
    begin_probe: id => begin_moss_bot_probe(home, id),
    fetcher: async (_, init) => {
      const { ticket, task, sent_at, execution_id } = JSON.parse(init.body);
      assert.equal(task, 'ping');
      assert.equal(execution_id, undefined);
      assert.equal(new Date(sent_at).toISOString(), sent_at);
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

test('webhook task truncates only after 6000 Unicode characters', () => {
  const turn = { ticket: 'ticket', execution_id: 1, message_id: 2, task: '😀'.repeat(6000) };
  assert.equal(grok_turn_payload(turn).task, turn.task);
  assert.equal(grok_turn_payload(turn).task_truncated, undefined);
  const shortened = grok_turn_payload({ ...turn, task: turn.task + 'X' });
  assert.equal(shortened.task_truncated, true);
  assert.equal(shortened.task, turn.task);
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
  assert.equal(list_moss_bots(home)[0].prompt_outdated, false);
  assert.equal(list_moss_bots(home)[0].prompt_version, 2);
  assert.equal(list_moss_bots(home)[0].custom_prompt, '');
  const preference = '😀'.repeat(4000);
  await change_moss_bot(home, 'update', { bot_id, custom_prompt: preference }, rooms);
  for (const invalid of [preference + 'X', null, 5]) {
    await assert.rejects(change_moss_bot(home, 'update', { bot_id, custom_prompt: invalid }, rooms), /invalid_custom_prompt/);
  }
  const health = join(home, 'notify', 'moss-bot-health');
  mkdirSync(health, { recursive: true });
  const version = join(health, bot_id + '.version.json');
  writeFileSync(version, '1');
  record_moss_bot_health(home, bot_id);
  assert.equal(list_moss_bots(home)[0].prompt_outdated, true);
  writeFileSync(version, '3');
  assert.equal(list_moss_bots(home)[0].prompt_outdated, false);
  const renamed = await change_moss_bot(home, 'update', { bot_id, display_name: 'Renamed' }, rooms);
  const create_prefix = '创建一个由 Webhook 触发的 Routine。';
  const update_prefix = '将本 Routine 的指令整体替换为以下内容（保留原 Webhook 不变）：\n';
  const listed = list_moss_bots(home)[0];
  assert.equal(listed.routine_update_prompt, renamed.bot.routine_update_prompt);
  assert.ok(listed.routine_prompt.startsWith(create_prefix));
  assert.ok(listed.routine_update_prompt.startsWith(update_prefix));
  const rules = listed.routine_prompt.slice(create_prefix.length);
  assert.equal(rules.split('\n').length, 7);
  assert.equal(listed.routine_update_prompt, update_prefix + rules);
  assert.ok(!listed.routine_update_prompt.includes(create_prefix));
  assert.equal(renamed.bot.avatar, avatar);
  assert.equal(renamed.bot.custom_prompt, preference);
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
  assert.equal(result.error, 'mcp_callback_timeout');
  assert.equal(result.ok, false);
});

test('connection check by Bot ID reuses both credentials and refreshes the last result', async t => {
  const home = temp_home(t), { bot_id, routine_prompt } = prepare(home);
  assert.match(routine_prompt, /没有 execution_id 且 task 为 ping 时，直接调用 codiscuss_submit_answer 提交 pong/);
  assert.equal(routine_prompt.split('\n').length, 7);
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

test('connection checks and delivery report the same webhook failure cause', async t => {
  const home = temp_home(t), { bot_id } = prepare(home), adapter = adapter_of('grok_bot');
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, { create: async () => 'room-id' });
  const remote_bot = { settings: webhook, turn: { ticket: 'turn', execution_id: 1, message_id: 1, task: 'test' },
    report_failure: code => record_moss_bot_health(home, bot_id, code) };
  let status;
  const fetcher = t.mock.method(globalThis, 'fetch', async () => {
    if (status === 0) throw new TypeError('connection reset');
    return new Response(null, { status });
  });
  for (const [response_status, code, message] of [
    [0, 'webhook_unreachable', /无法连接 Webhook，请检查网络或代理后重试。|Cannot connect to the webhook/],
    [429, 'webhook_rate_limited', /Webhook 触发频率达到上限，请稍后重试。|Webhook rate limit reached/],
    [401, 'webhook_not_accepted', /^grok_webhook_rejected \(401\)$/],
  ]) {
    status = response_status;
    const check = await test_moss_bot(home, { bot_id }, { fetcher, begin_probe: () => ({ ticket: 'test-ticket' }) });
    assert.equal(check.webhook_status, status);
    assert.equal(check.error, code);
    assert.equal(list_moss_bots(home)[0].last_error, code);
    record_moss_bot_health(home, bot_id);
    await assert.rejects(adapter.deliver({}, {}, { remote_bot }), { message });
    assert.equal(list_moss_bots(home)[0].last_error, code);
  }
});

test('real delivery records rejection or turn timeout without an extra Webhook', async t => {
  const home = temp_home(t), { bot_id } = prepare(home), adapter = adapter_of('grok_bot');
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, { create: async () => 'room-id' });
  let status = 503, calls = 0, failures = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(null, { status }); });
  const task = { remote_bot: { settings: webhook, turn: { ticket: 'turn', execution_id: 1, message_id: 1, task: 'test' },
    status: async () => ({ status: 'started' }),
    report_failure: error => record_moss_bot_health(home, bot_id, error) },
    on_failure: () => { failures++; } };
  await assert.rejects(adapter.deliver({}, {}, task), /grok_webhook_rejected/);
  assert.equal(list_moss_bots(home)[0].last_error, 'webhook_not_accepted');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  status = 202;
  await adapter.deliver({}, {}, task);
  assert.equal(list_moss_bots(home)[0].last_test_ok, false);
  t.mock.timers.tick(59 * 60_000);
  await Promise.resolve();
  assert.equal(failures, 0);
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(list_moss_bots(home)[0].last_error, 'remote_execution_timeout');
  assert.equal(failures, 1);
  assert.equal(calls, 2);
});

test('ordinary progress and approval each move the timeout to 60 minutes after that report', async t => {
  const minute = 60_000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-08T00:00:00Z') });
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 202 }));
  let progress, failure;
  await adapter_of('grok_bot').deliver({}, {}, {
    remote_bot: { settings: webhook, turn: { ticket: 'turn', execution_id: 1, message_id: 1, task: 'test' },
      status: async () => ({ status: 'started', external_bot_progress: progress }) },
    on_failure: (_, options) => { failure = options; },
  });
  t.mock.timers.tick(59 * minute);
  progress = { updated_at: Date.now() / 1000, waiting_approval: false };
  t.mock.timers.tick(minute);
  await Promise.resolve();
  assert.equal(failure, undefined);
  t.mock.timers.tick(57 * minute);
  progress = { updated_at: Date.now() / 1000, waiting_approval: true };
  t.mock.timers.tick(2 * minute);
  await Promise.resolve();
  assert.equal(failure, undefined);
  t.mock.timers.tick(58 * minute);
  await Promise.resolve();
  assert.deepEqual(failure, { retryable: false });
});

test('deadline status query resumes after transient errors without sending a second webhook', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  let posts = 0, checks = 0, failures = 0;
  t.mock.method(globalThis, 'fetch', async () => { posts++; return new Response(null, { status: 202 }); });
  await adapter_of('grok_bot').deliver({}, {}, {
    remote_bot: { settings: webhook, turn: { ticket: 'turn', execution_id: 1, message_id: 1, task: 'test' },
      status: async () => { if (++checks === 2) throw Error('temporary'); return { status: 'started' }; } },
    on_failure: () => { failures++; },
  });
  t.mock.timers.tick(60 * 60_000);
  await Promise.resolve();
  assert.equal(failures, 0);
  t.mock.timers.tick(15_000);
  await Promise.resolve();
  assert.deepEqual([posts, checks, failures], [1, 3, 1]);
});

test('Bot schedules validate edits and claim a local minute before posting it', async t => {
  const home = temp_home(t), { bot_id } = prepare(home), now = new Date(2026, 11, 8, 9, 0, 1);
  const rooms = { create: async () => 'room-id', update: async (_, metadata) => assert.equal('schedules' in metadata, false) };
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, rooms);
  const item = { id: 'daily', title: '', prompt: 'Daily report', enabled: true,
    schedule: { at: '09:00', weekdays: [now.getDay()] } };
  const update = schedules => change_moss_bot(home, 'update', { bot_id, schedules }, rooms);
  await assert.rejects(update([{ ...item, schedule: { at: '29:00' } }]), /触发时间格式无效|Invalid trigger time/);
  await assert.rejects(update([{ ...item, prompt: 'a'.repeat(32001) }]), /32000/);
  await update([{ ...item, prompt: 'a'.repeat(12000) }]);
  await update([item, { ...item, id: 'off', enabled: false }, { ...item, id: 'other-day',
    schedule: { at: '09:00', weekdays: [(now.getDay() + 1) % 7] } }]);
  const calls = [];
  const dispatch = async (room_id, payload) => { calls.push({ room_id, payload }); };
  await Promise.all([poll_moss_bot_schedules(home, { now, dispatch }),
    poll_moss_bot_schedules(home, { now: new Date(now.getTime() + 2000), dispatch })]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].room_id, 'room-id');
  assert.equal(calls[0].payload.author, '用户');
  // The run is MOSS's program trigger carrying only the prompt, so the window shows a dashed scheduled event.
  assert.deepEqual({ ...calls[0].payload, submission_id: undefined }, { author: '用户', text: 'Daily report',
    steward_scheduled: true, duty_id: 'daily', deliver: 'window', submission_id: undefined });
  const view = list_moss_bots(home)[0];
  assert.equal(view.mcp_name, `codiscuss_${bot_id}`);
  assert.match(view.routine_prompt, /codiscuss_guide/);
  const [last] = view.schedules;
  assert.equal(last.last_status, 'queued');
  assert.equal(last.last_run_at, now.toISOString());
  await update([{ ...item, title: 'Updated', last_run_at: 'ignored', last_status: 'ignored' }]);
  const [edited] = list_moss_bots(home)[0].schedules;
  assert.equal(edited.last_run_at, now.toISOString());
  assert.equal(edited.title, 'Updated');
  // Restore the durable state left when dispatch succeeded but the process lost its receipt.
  const persisted = moss_bot_delivery(home, bot_id, 'room-id', 'grok_bot');
  persisted.schedules[0].last_status = 'dispatching';
  writeFileSync(join(home, 'notify', 'moss-bots.json'), JSON.stringify({ [bot_id]: persisted }));
  await poll_moss_bot_schedules(home, { now: new Date(now.getTime() + 90_000), dispatch });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.submission_id, calls[1].payload.submission_id);
  const next = new Date(2026, 11, 15, 9, 0, 0);
  await poll_moss_bot_schedules(home, { now: next, dispatch: async () => { throw new Error('offline'); } });
  assert.equal(list_moss_bots(home)[0].schedules[0].last_status, 'failed');
  await update([]);
  assert.deepEqual(list_moss_bots(home)[0].schedules, []);
});

test('the owner sets, edits and clears a schedule hand-off without losing its last failure', async t => {
  const home = temp_home(t), { bot_id } = prepare(home);
  const rooms = { create: async () => 'room-id', update: async () => {} };
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, rooms);
  const item = { id: 'daily', title: '', prompt: 'Daily report', enabled: true, schedule: { at: '09:00' } };
  const update = schedules => change_moss_bot(home, 'update', { bot_id, schedules }, rooms);
  await assert.rejects(update([{ ...item, handoff: { room_id: '../x', instruction: 'go' } }]), /转交|hand/i);
  await assert.rejects(update([{ ...item, handoff: { room_id: 'abc', instruction: 'x'.repeat(501) } }]), /500/);
  await update([{ ...item, handoff: { room_id: ' target-room ', instruction: ' turn into topics ' } }]);
  assert.deepEqual(list_moss_bots(home)[0].schedules[0].handoff, { room_id: 'target-room', instruction: 'turn into topics' });
  // The platform's failure note on the schedule survives the owner's next edit and shows beside the hand-off.
  const path = join(home, 'notify', 'moss-bots.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(saved[bot_id].schedules[0], { last_run_at: new Date().toISOString(), last_status: 'failed', last_error: 'target archived' });
  writeFileSync(path, JSON.stringify(saved));
  await update([{ ...item, title: 'Renamed', handoff: { room_id: 'target-room', instruction: '' } }]);
  const [edited] = list_moss_bots(home)[0].schedules;
  assert.deepEqual([edited.last_error, edited.handoff], ['target archived', { room_id: 'target-room', instruction: '' }]);
  await update([{ ...item }]);
  assert.equal('handoff' in list_moss_bots(home)[0].schedules[0], false);
});

test('owner edits keep the Bot as creator of its schedules and cannot claim one for it', async t => {
  const home = temp_home(t), { bot_id } = prepare(home), now = new Date(2026, 11, 8, 9, 0, 1);
  const rooms = { create: async () => 'room-id', update: async () => {} };
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, rooms);
  const path = join(home, 'notify', 'moss-bots.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  const item = { id: 'bot-made', title: '', prompt: 'Daily report', enabled: true, schedule: { at: '09:00' } };
  saved[bot_id].schedules = [{ ...item, created_by: 'bot', source_message_id: 42 }];
  writeFileSync(path, JSON.stringify(saved));
  const update = schedules => change_moss_bot(home, 'update', { bot_id, schedules }, rooms);
  await update([{ ...item, title: 'Edited', created_by: 'user' }, { ...item, id: 'owner-made', created_by: 'bot', source_message_id: 7 }]);
  const [bot_made, owner_made] = list_moss_bots(home)[0].schedules;
  assert.deepEqual([bot_made.title, bot_made.created_by, bot_made.source_message_id], ['Edited', 'bot', 42]);
  assert.equal('created_by' in owner_made || 'source_message_id' in owner_made, false);
  // backend/bot_schedules.py refuses schedule changes in runs whose message carries this prefix.
  const calls = [];
  await poll_moss_bot_schedules(home, { now, dispatch: async (_, payload) => { calls.push(payload); } });
  assert.ok(calls.length && calls.every(payload => payload.submission_id.startsWith('moss-bot-schedule-')));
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

test('public MCP relays a full 3 MiB base64 upload and bounds the JSON envelope', async t => {
  const { env, request, connect } = relay_server(t);
  connect(async () => Response.json({ ok: true }));
  const send = size => worker.fetch(new Request(request(`/api/bot-mcp/${machine}/bot_1`), {
    body: JSON.stringify({ data: 'a'.repeat(size) }),
  }), env);
  assert.equal((await send(4 * 1024 * 1024)).status, 200);
  assert.equal((await send(4 * 1024 * 1024 + 16 * 1024)).status, 413);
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
  const patch = { display_name: 'Moss', schedules: [{ id: 'daily', title: '', prompt: 'News', enabled: true, schedule: { at: '09:00' } }] };
  writeFileSync(file, JSON.stringify(patch));
  const { api } = create_panel({ data: home, key: 'test-panel', port: 0 });
  const options = { client: async () => (route, body) => api('POST', `/api/${route}`, body), print: () => {} };
  const run = (...args) => admin_cli(['moss-bots', ...args, '--data', home], options);
  assert.deepEqual(await run('update', 'bot_1', '--file', file), { ok: true });
  assert.deepEqual(await run('delete', 'bot_1'), { ok: true });
  assert.deepEqual(requests, [
    { url: '/api/local/moss-bots', verb: 'POST', local: '1',
      body: { method: 'PATCH', path: '/launch/moss/bots/bot_1', body: patch } },
    { url: '/api/local/moss-bots', verb: 'POST', local: '1',
      body: { method: 'DELETE', path: '/launch/moss/bots/bot_1' } },
  ]);
});

test('a schedule missed while the service was stopped runs once on restart within the grace window', async t => {
  const { save_launch_settings } = await import('../runner/discussion_launch.mjs');
  const home = temp_home(t), { bot_id } = prepare(home);
  save_launch_settings(home, { schedule_timezone: 'Asia/Shanghai' });
  const rooms = { create: async () => 'room-id', update: async () => {} };
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot',
    schedules: [{ id: 'meow', title: '', prompt: 'Meow', enabled: true, schedule: { at: '11:30' } }] }, rooms);
  const calls = [], logs = [];
  const poll = now => poll_moss_bot_schedules(home, { now: new Date(now), dispatch: async (_, payload) => calls.push(payload),
    log: message => logs.push(message) });
  // The 0.6.36 update stopped the service from 03:28:32 to 03:41:40 UTC, across 11:30 in Shanghai.
  await poll('2026-12-09T03:28:30Z');
  await poll('2026-12-09T03:41:40Z');
  await poll('2026-12-09T03:42:00Z');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, 'Meow');
  assert.equal(list_moss_bots(home)[0].schedules[0].claim_slot, '2026-12-9T11:30');
  assert.match(logs.join('\n'), /catching up the missed 2026-12-9T11:30 run/);
  // A longer outage skips the run instead of sending it hours late.
  await poll('2026-12-10T03:20:00Z');
  await poll('2026-12-10T04:05:00Z');
  assert.equal(calls.length, 1);
  // A schedule added after its time while the service keeps polling waits for the next day.
  await change_moss_bot(home, 'update', { bot_id, schedules: [{ id: 'later', title: '', prompt: 'Later', enabled: true,
    schedule: { at: '12:00' } }] }, rooms);
  await poll('2026-12-10T04:06:00Z');
  await poll('2026-12-10T04:07:00Z');
  assert.equal(calls.length, 1);
  await poll('2026-12-11T04:00:05Z');
  assert.deepEqual(calls.map(payload => payload.text), ['Meow', 'Later']);
});

test('Shanghai schedules follow the configured weekday and civil time', async t => {
  const { save_launch_settings } = await import('../runner/discussion_launch.mjs');
  const { scheduled_duties } = await import('../runner/steward_proactive.mjs');
  const home = temp_home(t), { bot_id } = prepare(home);
  assert.throws(() => save_launch_settings(home, { schedule_timezone: 'Mars/Olympus' }), /invalid_schedule_timezone/);
  save_launch_settings(home, { schedule_timezone: 'Asia/Shanghai' });
  const schedule = { at: '10:00', weekdays: [2] };
  const rooms = { create: async () => 'room-id' };
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot',
    schedules: [{ id: 'daily', prompt: 'Daily report', schedule, enabled: true }] }, rooms);
  const calls = [];
  const dispatch = async (_, payload) => calls.push(payload);
  const due = '2026-12-08T02:00:00.000Z';
  const duties = [{ id: 'daily', schedule }];
  assert.equal(scheduled_duties(home, { duties }, new Date(Date.parse(due) - 1000)).duties[0].next_run, due);
  await poll_moss_bot_schedules(home, { now: new Date('2026-12-01T18:00:00Z'), dispatch });
  assert.equal(calls.length, 0);
  await poll_moss_bot_schedules(home, { now: new Date(due), dispatch });
  assert.equal(calls.length, 1);
  const path = join(home, 'launch-settings.json');
  for (const fallback of ['', 'Unknown/Legacy']) {
    writeFileSync(path, JSON.stringify({ schedule_timezone: fallback }));
    const local = new Date(2026, 11, 15, 10, 0);
    const legacy = [{ id: 'daily', schedule: { ...schedule, timezone: 'Pacific/Auckland' } }];
    assert.equal(scheduled_duties(home, { duties: legacy }, new Date(+local - 1000)).duties[0].next_run, local.toISOString());
  }
});

test('list_moss_bots reflects a new relay URL and test_moss_bot persists it once verified', async t => {
  const home = temp_home(t), { bot_id } = prepare(home);
  const rooms = { create: async () => 'room-id', update: async () => {} };
  await change_moss_bot(home, 'create', { ...webhook, bot_id, adapter: 'grok_bot' }, rooms);
  const same = { site: 'https://relay.example.test', machine_id: machine, ready: true };
  assert.equal(list_moss_bots(home, same)[0].mcp_url_changed, false);
  const next_machine = 'b'.repeat(32);
  const next = { site: 'https://docker.example.test', machine_id: next_machine, ready: true };
  const updated = list_moss_bots(home, next)[0];
  assert.equal(updated.mcp_url, `https://docker.example.test/api/bot-mcp/${next_machine}/${bot_id}`);
  assert.equal(updated.mcp_url_changed, true);
  const probe = async () => ({ ticket: 'probe-1', wait: async () => true, close: async () => {} });
  const ok_fetch = async () => new Response('', { status: 202 });
  const checked = await test_moss_bot(home, { bot_id }, { begin_probe: probe, fetcher: ok_fetch, connection: next });
  assert.equal(checked.ok, true);
  assert.equal(list_moss_bots(home, next)[0].mcp_url_changed, false);
  assert.equal(list_moss_bots(home)[0].mcp_url, `https://docker.example.test/api/bot-mcp/${next_machine}/${bot_id}`);
});

test('prepare_moss_bot and change_moss_bot rebind a missing bot to its existing room without creating a new one', async t => {
  const home = temp_home(t);
  const existing_id = 'bot_035134598ab86ae06594578e';
  const conn = { site: 'https://relay.example.test', machine_id: machine, ready: true };
  const prep = prepare_moss_bot(home, { adapter: 'grok_bot', bot_id: existing_id, display_name: 'Musk' }, conn);
  assert.equal(prep.bot_id, existing_id);
  assert.equal(prep.mcp_name, `codiscuss_${existing_id}`);
  assert.equal(prep.mcp_url, `https://relay.example.test/api/bot-mcp/${machine}/${existing_id}`);
  assert.match(prep.mcp_header_value, /^Bearer /);
  assert.deepEqual(list_moss_bots(home), []);

  // Re-preparing the same unbound bot_id keeps its draft token so reopening the dialog doesn't invalidate MCP headers.
  const prep_again = prepare_moss_bot(home, { adapter: 'grok_bot', bot_id: existing_id, display_name: 'Musk' }, conn);
  assert.equal(prep_again.mcp_header_value, prep.mcp_header_value);
  assert.equal(prep_again.mcp_url, prep.mcp_url);

  let created = 0;
  let updated_args = null;
  const rooms = {
    create: async () => { created += 1; return 'new-room'; },
    update: async (room_id, meta) => { updated_args = { room_id, meta }; },
  };
  const res = await change_moss_bot(home, 'create', {
    ...webhook,
    bot_id: existing_id,
    adapter: 'grok_bot',
    display_name: 'Musk',
    rebind_room_id: 'existing-room-1',
  }, rooms);
  assert.equal(created, 0);
  assert.equal(res.room_id, 'existing-room-1');
  assert.equal(updated_args.room_id, 'existing-room-1');
  assert.equal(updated_args.meta.bot_id, existing_id);
  assert.equal(list_moss_bots(home, conn)[0].room_id, 'existing-room-1');
  assert.equal(list_moss_bots(home, conn)[0].has_webhook, true);

  // Re-preparing an already-bound bot returns its current token and live MCP URL without overwriting the stored record.
  const next_machine = 'c'.repeat(32);
  const next_conn = { site: 'https://docker.example.test', machine_id: next_machine, ready: true };
  const view_only = prepare_moss_bot(home, { adapter: 'grok_bot', bot_id: existing_id }, next_conn);
  assert.equal(view_only.mcp_header_value, prep.mcp_header_value);
  assert.equal(view_only.mcp_url, `https://docker.example.test/api/bot-mcp/${next_machine}/${existing_id}`);
  assert.equal(list_moss_bots(home)[0].mcp_url, prep.mcp_url);
});
