// Private order links (B2): a link takes orders for one job on metered API members only, a few a day, and answers the
// person with the link only plain states and the result. Runs the entry Worker, the relay Durable Object and this
// computer's handler in one process; no website, room or AI software is started.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import entry from '../backend/entry_worker.mjs';
import { MachineRelay } from '../backend/updates.mjs';
import { save_api_key } from '../runner/discussion_api.mjs';
import { save_launch_settings } from '../runner/discussion_launch.mjs';
import { answer_order_link, create_link, link_call, LINKS_DAILY_TOTAL, list_links, revoke_link } from '../runner/order_links.mjs';
import { order_check, order_submit, strip_room_refs, with_ledger } from '../runner/orders.mjs';
import { room_templates_command } from '../runner/room_templates.mjs';
import { SCHEDULER_PROVIDERS } from '../runner/scheduler.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MACHINE = 'a'.repeat(32);
const DAY_MS = 86_400_000;

/** A service directory with an API-member template and a subscription one, both for the decision workflow. */
function fixture(t) {
  mkdirSync(join(ROOT, '.test-tmp'), { recursive: true });
  const directory = mkdtempSync(join(ROOT, '.test-tmp', 'order-links-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'service');
  const base_url = 'https://api.deepseek.com/v1';
  const api = { adapter: 'api', base_url, api_protocol: 'chat', model: 'deepseek-flash', ...save_api_key(home, { base_url, api_key: 'test' }) };
  save_launch_settings(home, { participants: { DeepSeek: api, Claude: { adapter: 'claude', executable: process.execPath } },
    create_preferences: { scheduler: { enabled: true, provider: 'jev', model: 'test', mode: 'guided' } } });
  // A link is made only with smart scheduling and its key set up (B2 §2).
  save_api_key(home, { base_url: SCHEDULER_PROVIDERS.jev.base_url, api_key: 'test' });
  cpSync(join(ROOT, 'bundled', 'workflows', 'decision-council'), join(home, 'workflows', 'decision-council'), { recursive: true });
  const template = (name, members, host) => room_templates_command(home, { action: 'save', name, template: { members, host } }).template.id;
  const cards = name => ({ contrarian: name, outsider: name, alternatives: name, executor: name });
  const definition = (template_id, member) => ({ id: 'decision', template_id, workflow: { id: 'decision-council', members: cards(member) },
    input_fields: { question: 'string' }, result_fields: { recommendation: 'string', dissent: 'string[]' } });
  const api_template = template('API', [{ name: 'DeepSeek', mode: 'cli', adapter: 'api' }, { name: 'DeepSeek-2', mode: 'cli', adapter: 'api' }], 'DeepSeek');
  const cli_template = template('订阅', [{ name: 'Claude', mode: 'cli', adapter: 'claude' }], 'Claude');
  return { home, api: definition(api_template, 'DeepSeek-2'), subscription: definition(cli_template, 'Claude') };
}

// The intake judgment, without a model: decline keeps orders out of the run slot, accept takes it.
const judged = action => ({ request: async () => ({ action }), output: async () => ({ action: 'deliver' }) });
const ask = (home, token, payload, judge = judged('decline'), now) => link_call(home, token, payload, { judge, ...(now ? { now } : {}) });

test('a link is made only for API members, counts its own orders and every link\'s, and shows outsiders no room detail', async t => {
  const f = fixture(t);
  assert.throws(() => create_link(f.home, { definition: f.subscription }), error => error.order_code === 'subscription_member');
  const { link, token } = create_link(f.home, { definition: f.api, title: '决策会审', intro: '问一个要拍板的问题', note: '给张三', daily_limit: 2 });
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(JSON.stringify(list_links(f.home)).includes(token), false);
  assert.deepEqual([link.state, link.daily_limit, link.used_today, link.job], ['active', 2, 0, 'decision']);

  const info = await ask(f.home, token, { action: 'info' });
  assert.equal(info.status, 200);
  assert.deepEqual(info.body, { title: '决策会审', intro: '问一个要拍板的问题', input_fields: { question: 'string' }, remaining: 2, daily_limit: 2 });

  // Declined orders count; the same request number is answered once and counted once.
  const first = await ask(f.home, token, { action: 'submit', request_id: 'req-00000001', input: { question: '买断还是订阅？' } });
  assert.deepEqual(first, { status: 200, body: { state: 'declined', remaining: 1 } });
  assert.deepEqual(await ask(f.home, token, { action: 'submit', request_id: 'req-00000001', input: { question: '买断还是订阅？' } }), first);
  assert.deepEqual((await ask(f.home, token, { action: 'status', request_id: 'req-00000001' })).body, { state: 'declined', remaining: 1 });
  // Refused before it became an order: bad input, nothing counted.
  assert.equal((await ask(f.home, token, { action: 'submit', request_id: 'req-00000002', input: { question: 3 } })).status, 400);
  assert.equal((await ask(f.home, token, { action: 'submit', request_id: 'req-00000003', input: { question: '第二单' } })).body.remaining, 0);
  assert.deepEqual(await ask(f.home, token, { action: 'submit', request_id: 'req-00000004', input: { question: '第三单' } }), { status: 429, body: { error: 'limit' } });

  // Accepted takes the single run slot: the next one is told to come back, and is not counted.
  const busy_link = create_link(f.home, { definition: f.api, daily_limit: 20 }).token;
  assert.equal((await ask(f.home, busy_link, { action: 'submit', request_id: 'take-slot', input: { question: '占位' } }, judged('accept'))).body.state, 'working');
  assert.deepEqual(await ask(f.home, busy_link, { action: 'submit', request_id: 'after-slot', input: { question: '再来' } }, judged('accept')), { status: 409, body: { error: 'busy' } });
  with_ledger(f.home, db => db.prepare("UPDATE orders SET active=NULL, state='succeeded', result=? WHERE request_id LIKE '%.take-slot'")
    .run(JSON.stringify({ recommendation: '先买断', dissent: [] })));
  const done = await ask(f.home, busy_link, { action: 'status', request_id: 'take-slot' });
  assert.deepEqual(done.body.result, { recommendation: '先买断', dissent: [] });
  assert.deepEqual(Object.keys(done.body).sort(), ['remaining', 'result', 'state']);

  // The day's total over every link: what is left of it caps each link, and past it every link is refused.
  for (let index = 0; index < LINKS_DAILY_TOTAL - 3; index += 1)
    assert.equal((await ask(f.home, busy_link, { action: 'submit', request_id: `fill-${String(index).padStart(4, '0')}`, input: { question: `${index}` } })).status, 200);
  const fresh = create_link(f.home, { definition: f.api }).token;
  assert.equal((await ask(f.home, fresh, { action: 'info' })).body.remaining, 0);
  assert.deepEqual(await ask(f.home, fresh, { action: 'submit', request_id: 'over-total', input: { question: '超了' } }), { status: 429, body: { error: 'limit' } });

  // Another person's request numbers are out of reach: status is scoped to the link.
  assert.equal((await ask(f.home, fresh, { action: 'status', request_id: 'req-00000001' })).status, 404);
  // Revoked, expired and wrong tokens read the same.
  revoke_link(f.home, { link_id: link.link_id });
  for (const answer of [await ask(f.home, token, { action: 'info' }), await ask(f.home, fresh, { action: 'info' }, undefined, Date.now() + 31 * DAY_MS),
    await ask(f.home, 'x'.repeat(43), { action: 'info' })]) assert.deepEqual(answer, { status: 404, body: { error: 'link_invalid' } });
  assert.equal(list_links(f.home).links.find(item => item.link_id === link.link_id).state, 'revoked');
});

test('a link is refused once its template takes a subscription member', async t => {
  const f = fixture(t);
  const { token } = create_link(f.home, { definition: f.api });
  const template_id = f.api.template_id;
  room_templates_command(f.home, { action: 'save', id: template_id, name: 'API', template: {
    members: [{ name: 'DeepSeek', mode: 'cli', adapter: 'api' }, { name: 'DeepSeek-2', mode: 'cli', adapter: 'api' }, { name: 'Claude', mode: 'cli', adapter: 'claude' }], host: 'DeepSeek' } });
  assert.deepEqual(await ask(f.home, token, { action: 'submit', request_id: 'later-0001', input: { question: '还能接吗' } }), { status: 503, body: { error: 'unavailable' } });
});

test('a result for someone outside the room loses cited message numbers and member names, and nothing else', () => {
  const text = JSON.stringify({ recommendation: 'DeepSeek-2 认为（#19、#24）可行，见消息 #22；DeepSeek 的定价比 Claude 低',
    dissent: ['配色用 #000000 和 #112233；方案 #1 优于 #2；见 issue #482', '（消息 #25）'], count: 2 });
  const { text: clean, removed, emptied } = strip_room_refs(text, ['DeepSeek', 'DeepSeek-2', 'Claude']);
  // Only numbers in brackets or after "消息"; a member name that is also a product's name stays.
  assert.deepEqual(JSON.parse(clean), { recommendation: '成员认为可行，见；DeepSeek 的定价比 Claude 低',
    dissent: ['配色用 #000000 和 #112233；方案 #1 优于 #2；见 issue #482', ''], count: 2 });
  assert.equal(removed, 4);
  assert.deepEqual(emptied, ['$.dissent[1]']);
  assert.equal(strip_room_refs('{"a":"nothing here"}').text, '{"a":"nothing here"}');
});

test('one submission per link reaches screening at a time: the same number shares its answer, another is busy', async t => {
  const f = fixture(t);
  const { token } = create_link(f.home, { definition: f.api, daily_limit: 20 });
  let calls = 0;
  const slow = { request: async () => { calls += 1; await new Promise(done => setTimeout(done, 200)); return { action: 'decline' }; },
    output: async () => ({ action: 'deliver' }) };
  const submit = (request_id, question = '买断还是订阅？') => ask(f.home, token, { action: 'submit', request_id, input: { question } }, slow);
  const answers = await Promise.all([submit('same-0001'), submit('same-0001'), submit('same-0001', '换了输入'),
    ...Array.from({ length: 5 }, (_, index) => submit(`other-000${index}`))]);
  assert.equal(calls, 1);
  assert.deepEqual(answers[0], { status: 200, body: { state: 'declined', remaining: 19 } });
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[2], { status: 409, body: { error: 'request_conflict' } });
  assert.ok(answers.slice(3).every(answer => answer.status === 409 && answer.body.error === 'busy'));
  assert.equal(list_links(f.home).links[0].used_today, 1);
  // Once it is answered, the next submission goes in.
  assert.equal((await submit('after-0001')).body.state, 'declined');
});

test('the page and its requests go through the entry Worker and the relay; offline and cross-site writes are refused', async t => {
  const f = fixture(t);
  const { token } = create_link(f.home, { definition: f.api, title: '决策会审' });
  let online = true;
  const socket = { get readyState() { return online ? 1 : 3; }, deserializeAttachment: () => ({ role: 'machine', connection: 'current' }),
    send: value => { const frame = JSON.parse(value); if (frame.type === 'order_link')
      answer_order_link(f.home, frame, { judge: judged('decline') }).then(answer => relay.webSocketMessage(socket, JSON.stringify(answer))); } };
  const relay = new MachineRelay({ storage: { kv: { get: () => 'current' } }, getWebSockets: role => role === 'machine' ? [socket] : [] });
  const env = { RELAY: { idFromName: id => id, get: () => ({ fetch: (url, init) => relay.fetch(new Request(url, init)) }) } };
  const address = `https://entry.test/o/${MACHINE}/${token}`;
  const post = (payload, headers = {}) => entry.fetch(new Request(`${address}/api`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://entry.test', ...headers }, body: JSON.stringify(payload) }), env);

  const page = await entry.fetch(new Request(address), env);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.equal(page.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(await page.text(), /\/o\/app\.js/);
  assert.equal((await entry.fetch(new Request('https://entry.test/o/app.js'), env)).status, 200);
  assert.equal((await entry.fetch(new Request(`https://entry.test/o/${MACHINE}/short`), env)).status, 404);

  const info = await post({ action: 'info' });
  assert.equal(info.status, 200);
  assert.equal((await info.json()).title, '决策会审');
  const submitted = await post({ action: 'submit', request_id: 'page-0001', input: { question: '先订阅还是买断？' } });
  assert.deepEqual(await submitted.json(), { state: 'declined', remaining: 2 });
  assert.equal((await post({ action: 'info' }, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await post({ action: 'info' }, { 'Content-Type': 'text/plain' })).status, 415);

  // The computer goes offline: the page still opens, its requests say so, and nothing reaches the ledger.
  online = false;
  assert.equal((await entry.fetch(new Request(address), env)).status, 200);
  const offline = await post({ action: 'submit', request_id: 'page-0002', input: { question: '离线时' } });
  assert.deepEqual([offline.status, await offline.json()], [503, { error: 'computer_offline' }]);
  assert.equal(with_ledger(f.home, db => db.prepare("SELECT COUNT(*) AS n FROM orders WHERE request_id LIKE '%.page-0002'").get().n), 0);
});

test('a link order is the ordinary order with the link\'s limits, checked as a link order', async t => {
  const f = fixture(t);
  const body = { definition: f.api, input_base64: Buffer.from(JSON.stringify({ question: 'q' })).toString('base64'), request_id: 'direct-1', requester: 'link:lnk_0000000000000000' };
  const { revision } = order_check(f.home, body, { link: true });
  const limits = { requester: 1, links_total: LINKS_DAILY_TOTAL };
  await order_submit(f.home, { ...body, revision }, { link: true, limits, judge: judged('decline') });
  await assert.rejects(order_submit(f.home, { ...body, request_id: 'direct-2', revision }, { link: true, limits, judge: judged('decline') }),
    error => error.order_code === 'order_limit');
});
