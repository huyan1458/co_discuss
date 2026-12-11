// Order links with usage codes (B2 §10): a room opens one link from a snapshot of its setup; codes carry opportunities,
// only a delivery charges one, followups are screened and limited, and the person with the link sees only plain states.
// Runs the entry Worker, the relay Durable Object and this computer's handler in one process; no website, room or AI
// software is started (the run itself is covered in tests/test_orders.mjs).
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import entry from '../backend/entry_worker.mjs';
import { MachineRelay } from '../backend/updates.mjs';
import { save_entry_settings } from '../gateway/gateway.mjs';
import { save_api_key } from '../runner/discussion_api.mjs';
import { save_launch_settings } from '../runner/discussion_launch.mjs';
import { answer_order_link, key_create, key_list, key_revoke, link_call, link_check, link_create, link_list, link_set, order_settle, owner_action } from '../runner/order_links.mjs';
import { link_store, strip_room_refs, with_ledger } from '../runner/orders.mjs';
import { save_machine_links } from '../runner/remote_launch.mjs';
import { SCHEDULER_PROVIDERS } from '../runner/scheduler.mjs';
import { folder_revision, workflow_directory } from '../runner/workflows.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MACHINE = 'a'.repeat(32);
const CARDS = { contrarian: 'Claude-2', outsider: 'Claude-2', alternatives: 'Claude', executor: 'Claude-2' };

/** A service directory bound to an online site, with smart scheduling, the decision workflow and a source room. */
function fixture(t) {
  mkdirSync(join(ROOT, '.test-tmp'), { recursive: true });
  const directory = mkdtempSync(join(ROOT, '.test-tmp', 'order-links-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'service');
  const claude = { adapter: 'claude', executable: process.execPath };
  save_launch_settings(home, { participants: { Claude: claude },
    create_preferences: { scheduler: { enabled: true, provider: 'jev', model: 'test', mode: 'guided' } } });
  save_api_key(home, { base_url: SCHEDULER_PROVIDERS.jev.base_url, api_key: 'test' });
  save_machine_links(home, { sites: { 'https://site.test': { id: MACHINE, private_key: 'key' } } });
  save_entry_settings(home, { relay_url: 'https://entry.test' });
  cpSync(join(ROOT, 'bundled', 'workflows', 'decision-council'), join(home, 'workflows', 'decision-council'), { recursive: true });
  // The source room as `order-link-check` reads it: its registered configuration and the site's member list.
  const ctx = (change = {}) => ({ room_id: 'roomsource01', site: 'http://127.0.0.1:1', token: 'owner-token',
    config: { participants: { Claude: claude, 'Claude-2': { ...claude, system_prompt: '你是反方', preset_scope: 'global' } },
      workflow: { id: 'decision-council', enabled: true, scope: 'global', members: CARDS }, ...change.config },
    view: { free: { members: change.members || [{ name: 'Claude', role: 'host', status: 'active' }, { name: 'Claude-2', role: 'member', status: 'active' }] } } });
  return { home, ctx };
}

// The intake judgment, without a model.
const judged = action => ({ request: async () => ({ action }), output: async () => ({ action: 'deliver' }) });

async function open_link(f, followups = 1) {
  const { revision } = await link_check(f.home, f.ctx());
  const { link } = await link_create(f.home, f.ctx(), { revision, followups });
  return { link, token: link.url.split('/').at(-1) };
}

/** What the way out would leave: the turn's result held for the owner (as the service does after the room archives). */
function hold(home, order_id, document) {
  with_ledger(home, db => {
    const row = db.prepare('SELECT * FROM orders WHERE order_id=?').get(order_id);
    const text = JSON.stringify({ document });
    db.prepare("UPDATE orders SET state='held', outcome='held', active=NULL, result=?, room_id=COALESCE(room_id, 'roomorder001') WHERE order_id=?").run(text, order_id);
    db.prepare("UPDATE order_turns SET state='held', result=? WHERE order_id=? AND seq=?").run(text, order_id, row.turn_seq);
  });
}

test('opening a link names every check that fails, and pins the workflow as it is', async t => {
  const f = fixture(t);
  const failing = async change => (await link_check(f.home, f.ctx(change))).checks.filter(item => !item.ok)
    .map(item => [item.item, item.problems.toSorted((a, b) => String(a.card).localeCompare(String(b.card)))]);
  assert.deepEqual(await failing({ config: { workflow: { id: 'decision-council', enabled: false, members: CARDS } } }),
    [['workflow', [{ rule: 'workflow_off' }]], ['cards', []]]);
  assert.deepEqual(await failing({ config: { workflow: { id: 'decision-council', enabled: true, scope: 'global', members: { ...CARDS, executor: undefined } } } }),
    [['cards', [{ card: 'executor', rule: 'unassigned' }]]]);
  // A manual member and a borrowed window cannot be started here for an order; each is named. A project preset can.
  const members = [{ name: 'Claude', role: 'host', status: 'active' }, { name: 'Claude-2', status: 'active' }, { name: 'Gemini', status: 'active' }];
  assert.deepEqual(await failing({ members, config: { participants: { Claude: { adapter: 'claude', executable: process.execPath, session_id: 'own' },
    'Claude-2': { adapter: 'claude', executable: process.execPath, preset_scope: 'project' } } } }),
  [['cards', [{ card: 'alternatives', member: 'Claude', rule: 'member_unfit' }]],
  ['members', [{ member: 'Claude', rule: 'own_window' }, { member: 'Gemini', rule: 'manual' }, { member: 'Claude', rule: 'host_unfit' }]]]);

  // Ready: the link needs the revision just read (red line 1), and a room has one link at a time.
  const checked = await link_check(f.home, f.ctx());
  assert.equal(checked.ready, true);
  await assert.rejects(link_create(f.home, f.ctx(), {}), error => error.order_code === 'missing_revision' && error.status === 400);
  await assert.rejects(link_create(f.home, f.ctx(), { revision: 'stale' }), error => error.order_code === 'room_changed' && error.status === 409);
  const { link } = await link_create(f.home, f.ctx(), { revision: checked.revision });
  assert.match(link.url, new RegExp(`^https://entry\\.test/o/${MACHINE}/[A-Za-z0-9_-]{43}$`));
  assert.deepEqual([link.title, link.followups, link.state], ['决策会审', 3, 'active']);
  // The overview names the source room and its address; the title stays empty when the site cannot be reached.
  const [listed] = (await link_list(f.home, f.ctx())).links;
  assert.deepEqual([listed.url, listed.room_title, listed.room_url], [link.url, null, 'http://127.0.0.1:1/?room=roomsource01']);
  await assert.rejects(link_create(f.home, f.ctx(), { revision: (await link_check(f.home, f.ctx())).revision }), error => error.order_code === 'link_exists');
  // The preset's prompt goes with the member into the snapshot; the room's own sessions do not.
  const pinned = with_ledger(f.home, db => JSON.parse(db.prepare('SELECT snapshot FROM order_links').get().snapshot));
  assert.equal(pinned.participants['Claude-2'].system_prompt, '你是反方');
  // Editing the workflow in the room afterwards leaves the link's copy as it was.
  const copy = workflow_directory(link_store(f.home, link.link_id), 'decision-council');
  writeFileSync(join(f.home, 'workflows', 'decision-council', 'SKILL.md'), '改过了');
  assert.equal(folder_revision(copy), pinned.workflow.revision);
});

test('only a delivery charges a code: declined, returned and failed runs do not, and nothing is overdrawn', async t => {
  const f = fixture(t);
  const { link, token } = await open_link(f);
  const room = { room_id: 'roomsource01' };
  const { codes: [code] } = key_create(f.home, room, { link_id: link.link_id, credits: 2, days: 30, note: '张三' });
  assert.match(code.code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  // The owner reads the whole code again whenever needed, a host only its last four characters (B2 §0 unified management).
  assert.equal(key_list(f.home, room, { link_id: link.link_id }).codes[0].code, code.code);
  const hosted = key_list(f.home, { ...room, by_host: true }, { link_id: link.link_id }).codes[0];
  assert.deepEqual([hosted.code, hosted.tail], [undefined, code.code.slice(-4)]);
  const ask = (payload, action = 'accept') => link_call(f.home, token, { code: code.code.toLowerCase(), ...payload }, { judge: judged(action) });
  const submit = (request_id, action) => ask({ action: 'submit', request_id, input: { request: '要不要换数据库？' } }, action);
  const remaining = async () => (await ask({ action: 'redeem' })).body.remaining;

  assert.equal((await submit('page-declined', 'decline')).body.order.turns[0].state, 'declined');
  assert.equal(await remaining(), 2);
  // Two waiting for the owner hold both opportunities; a third is refused, not overdrawn.
  const x = (await submit('page-xxxx', 'owner')).body.order, y = (await submit('page-yyyy', 'owner')).body.order;
  assert.equal(x.turns[0].state, 'received');
  assert.deepEqual((await submit('page-zzzz', 'owner')).body, { error: 'no_credits' });
  // The same request number shares its answer; another input under it conflicts.
  assert.equal((await submit('page-xxxx', 'owner')).body.order.order_id, x.order_id);
  assert.deepEqual((await ask({ action: 'submit', request_id: 'page-xxxx', input: { request: '别的' } }, 'owner')).body, { error: 'request_conflict' });
  order_settle(f.home, room, { order_id: x.order_id, turn: 0, decision: 'decline' });
  assert.equal(await remaining(), 1);
  // Accepted, then its result returned by the owner: not charged.
  order_settle(f.home, room, { order_id: y.order_id, turn: 0, decision: 'accept' });
  hold(f.home, y.order_id, '第一版');
  assert.throws(() => order_settle(f.home, room, { order_id: y.order_id, turn: 1, decision: 'return' }), error => error.order_code === 'turn_changed');
  order_settle(f.home, room, { order_id: y.order_id, turn: 0, decision: 'return' });
  assert.equal(await remaining(), 2);
  // Released: charged once.
  const w = (await submit('page-wwww')).body.order;
  hold(f.home, w.order_id, '定稿');
  order_settle(f.home, room, { order_id: w.order_id, turn: 0, decision: 'release' });
  assert.equal(await remaining(), 1);
  assert.equal(key_list(f.home, room, { link_id: link.link_id }).codes[0].used, 1);
  const records = (await ask({ action: 'redeem' })).body;
  assert.deepEqual(records.orders.at(-1).turns.map(turn => [turn.state, turn.result?.document]), [['done', '定稿']]);
  // The person sees plain states only: no room, member or model.
  assert.equal(/room|Claude|session/.test(JSON.stringify(records)), false);

  // Without a link the lists cover every link: the owner's overview, or only the caller's room.
  with_ledger(f.home, db => db.prepare(`INSERT INTO order_links (link_id, token_hash, definition, title, intro, note, daily_limit, created_at, expires_at,
    room_id, token, followups, snapshot) SELECT 'lnk_00000000000000aa', 'y', definition, title, intro, note, daily_limit, created_at, expires_at,
    'roomother001', NULL, followups, snapshot FROM order_links WHERE link_id=?`).run(link.link_id));
  key_create(f.home, { room_id: 'roomother001' }, { link_id: 'lnk_00000000000000aa', credits: 1, days: 1 });
  assert.equal(key_list(f.home, {}, {}).codes.length, 2);
  assert.deepEqual(key_list(f.home, room, {}).codes.map(item => item.code_id), [code.code_id]);
  assert.equal((await owner_action(f.home, 'order-list', {}, {})).orders.length, 4);
  assert.equal((await owner_action(f.home, 'order-list', {}, { room_id: 'roomother001' })).orders.length, 0);
  assert.throws(() => key_list(f.home, { room_id: 'roomother001' }, { link_id: link.link_id }), error => error.order_code === 'not_found');

  // The host sees states and counts only; the person's text and the brakes stay with the owner (B2 §0, red line 3).
  const host = { room_id: 'roomsource01', by_host: true };
  for (const [command, body] of [['order-view', { order_id: w.order_id }], ['order-decide', { order_id: x.order_id, turn: 0, decision: 'accept' }]])
    await assert.rejects(owner_action(f.home, command, body, host), error => error.order_code === 'owner_only' && error.status === 403);
  const listed = (await owner_action(f.home, 'order-list', { link_id: link.link_id }, host)).orders;
  assert.equal(/要不要换数据库|定稿|第一版/.test(JSON.stringify(listed)), false);
  assert.deepEqual(listed.find(item => item.order_id === w.order_id).turns.map(turn => turn.state), ['done']);
  assert.equal(listed.some(item => 'room_id' in item), false);
  assert.equal((await owner_action(f.home, 'order-view', { order_id: w.order_id }, room)).order.turns[0].result.document, '定稿');

  // The page names only the code or the order: after the link is revoked, revoking the code and deciding still work by ID.
  const late = (await submit('page-vvvv', 'owner')).body.order;
  await link_set(f.home, room, { link_id: link.link_id }, 'revoke');
  assert.equal((await owner_action(f.home, 'order-key-revoke', { code_id: code.code_id }, {})).code.state, 'revoked');
  assert.equal((await owner_action(f.home, 'order-decide', { order_id: late.order_id, turn: 0, decision: 'decline' }, {})).order.state, 'declined');
  assert.ok(Array.isArray((await owner_action(f.home, 'order-link-list', {}, {})).rooms));
});

test('followups: another job is turned away without spending one, used up they are refused, continuing resets them', async t => {
  const f = fixture(t);
  const { link, token } = await open_link(f, 1);
  const room = { room_id: 'roomsource01' };
  const { codes: [code] } = key_create(f.home, room, { link_id: link.link_id, credits: 2, days: 30 });
  const ask = (payload, action = 'accept') => link_call(f.home, token, { code: code.code, ...payload }, { judge: judged(action) });
  const order = (await ask({ action: 'submit', request_id: 'page-first', input: { request: '写一份方案' } })).body.order;
  // Not delivered yet: no followup.
  assert.deepEqual((await ask({ action: 'followup', request_id: 'page-early', order_id: order.order_id, text: '改短' })).body, { error: 'order_running' });
  hold(f.home, order.order_id, '方案');
  order_settle(f.home, room, { order_id: order.order_id, turn: 0, decision: 'release' });

  const declined = (await ask({ action: 'followup', request_id: 'page-other', order_id: order.order_id, text: '顺便帮我写个爬虫' }, 'decline')).body.order;
  assert.deepEqual([declined.followups_left, declined.turns.at(-1).state, declined.can_followup], [1, 'declined', true]);
  const followed = (await ask({ action: 'followup', request_id: 'page-follow', order_id: order.order_id, text: '改短一点' })).body.order;
  assert.deepEqual([followed.followups_left, followed.turns.at(-1).state], [0, 'working']);
  hold(f.home, order.order_id, '短方案');
  order_settle(f.home, room, { order_id: order.order_id, turn: 2, decision: 'release' });
  assert.equal(key_list(f.home, room, { link_id: link.link_id }).codes[0].used, 1);
  assert.deepEqual((await ask({ action: 'followup', request_id: 'page-again', order_id: order.order_id, text: '再改' })).body, { error: 'no_followups' });

  // Continuing opens a new opportunity in the same room, with its followups back.
  const next = (await ask({ action: 'continue', request_id: 'page-continue', order_id: order.order_id, text: '接着写实施计划' })).body;
  assert.deepEqual([next.order.continues, next.order.followups_left, next.remaining], [order.order_id, 1, 0]);
  const rows = with_ledger(f.home, db => db.prepare('SELECT room_id FROM orders WHERE link_id=?').all(link.link_id));
  assert.equal(new Set(rows.map(row => row.room_id)).size, 1);
});

test('an expired code still opens its records; wrong codes are slowed down, a right one is not; a paused link takes nothing new', async t => {
  const f = fixture(t);
  const { link, token } = await open_link(f);
  const room = { room_id: 'roomsource01' };
  const { codes: [code] } = key_create(f.home, room, { link_id: link.link_id, credits: 3, days: 3 });
  const ask = (payload, value = code.code, now = Date.now()) => link_call(f.home, token, { code: value, ...payload }, { judge: judged('decline'), now });
  await ask({ action: 'submit', request_id: 'page-early', input: { request: '在吗' } });

  // Declined and failed turns charge nothing, so a code takes ten a day and then nothing new until tomorrow (review #30948 item 3).
  for (let index = 1; index < 9; index += 1) await ask({ action: 'submit', request_id: `page-again${index}`, input: { request: '在吗' } });
  with_ledger(f.home, db => db.prepare(`INSERT INTO orders (order_id, request_id, definition_hash, input_hash, definition, input, revision, snapshot, site,
    owner_token, state, outcome, created_at, updated_at, finished_at, link_id, code_id, followups_left, charged, turn_seq)
    SELECT 'ord_00000000000000ff', 'failed-run', definition_hash, input_hash, definition, input, revision, snapshot, site, owner_token, 'failed', 'failed',
    created_at, updated_at, finished_at, link_id, code_id, 0, 0, 0 FROM orders LIMIT 1`).run());
  with_ledger(f.home, db => db.prepare(`INSERT INTO order_turns (turn_id, order_id, seq, request_id, input, input_hash, state, created_at, finished_at)
    VALUES ('trn_00000000000000ff', 'ord_00000000000000ff', 0, 'failed-run', '{}', 'x', 'failed', ?, ?)`).run(Date.now(), Date.now()));
  assert.deepEqual(await ask({ action: 'submit', request_id: 'page-limit', input: { request: '在吗' } }), { status: 429, body: { error: 'daily_limit' } });
  assert.equal((await ask({ action: 'redeem' })).status, 200);
  const tomorrow = new Date(); tomorrow.setHours(24, 0, 0, 0);
  assert.equal((await ask({ action: 'submit', request_id: 'page-tomorrow', input: { request: '在吗' } }, code.code, tomorrow.getTime() + 1)).status, 200);

  await link_set(f.home, room, { link_id: link.link_id }, 'pause');
  assert.equal((await link_call(f.home, token, { action: 'info' })).body.paused, true);
  assert.deepEqual((await ask({ action: 'submit', request_id: 'page-paused', input: { request: '在吗' } })).body, { error: 'paused' });
  await link_set(f.home, room, { link_id: link.link_id }, 'resume');

  // Wrong and revoked codes read the same; after ten in ten minutes wrong ones are refused outright, while the right code
  // still passes: guessing gains nothing and nobody can lock the holders out (review #30948 item 2).
  for (let index = 0; index < 10; index += 1) assert.deepEqual((await ask({ action: 'redeem' }, `WRONG${index}`)).body, { error: 'code_invalid' });
  assert.deepEqual(await ask({ action: 'redeem' }, 'WRONG-AGAIN'), { status: 429, body: { error: 'too_many_attempts' } });
  assert.equal((await ask({ action: 'redeem' })).status, 200);

  with_ledger(f.home, db => db.prepare('UPDATE order_codes SET expires_at=?').run(Date.now() - 1));
  const expired = await ask({ action: 'redeem' });
  assert.deepEqual([expired.status, expired.body.error, expired.body.remaining, expired.body.orders.length], [403, 'code_expired', 0, 11]);
  assert.deepEqual(await link_call(f.home, 'x'.repeat(43), { action: 'info' }), { status: 404, body: { error: 'link_invalid' } });
  await link_set(f.home, room, { link_id: link.link_id }, 'revoke');
  assert.deepEqual(await link_call(f.home, token, { action: 'info' }), { status: 404, body: { error: 'link_invalid' } });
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
  const { link, token } = await open_link(f);
  const { codes: [code] } = key_create(f.home, { room_id: 'roomsource01' }, { link_id: link.link_id, credits: 5, days: 30 });
  let calls = 0;
  const slow = { request: async () => { calls += 1; await new Promise(done => setTimeout(done, 200)); return { action: 'decline' }; },
    output: async () => ({ action: 'deliver' }) };
  const submit = (request_id, request = '买断还是订阅？') => link_call(f.home, token, { action: 'submit', code: code.code, request_id, input: { request } }, { judge: slow });
  const answers = await Promise.all([submit('same-0001'), submit('same-0001'), submit('same-0001', '换了输入'),
    ...Array.from({ length: 5 }, (_, index) => submit(`other-000${index}`))]);
  assert.equal(calls, 1);
  assert.equal(answers[0].body.order.turns[0].state, 'declined');
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[2], { status: 409, body: { error: 'request_conflict' } });
  assert.ok(answers.slice(3).every(answer => answer.status === 409 && answer.body.error === 'busy'));
  assert.equal((await submit('after-0001')).body.order.turns[0].state, 'declined');
});

test('the page and its requests go through the entry Worker and the relay; offline and cross-site writes are refused', async t => {
  const f = fixture(t);
  const { link, token } = await open_link(f);
  const { codes: [code] } = key_create(f.home, { room_id: 'roomsource01' }, { link_id: link.link_id, credits: 2, days: 30 });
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
  assert.equal((await entry.fetch(new Request(`https://entry.test/o/${MACHINE}/short`), env)).status, 404);

  const info = await post({ action: 'info' });
  assert.deepEqual([info.status, (await info.json()).title], [200, '决策会审']);
  const redeemed = await post({ action: 'redeem', code: code.code });
  assert.equal((await redeemed.json()).remaining, 2);
  const submitted = await post({ action: 'submit', code: code.code, request_id: 'page-0001', input: { request: '先订阅还是买断？' } });
  assert.equal((await submitted.json()).order.turns[0].state, 'declined');
  assert.equal((await post({ action: 'info' }, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await post({ action: 'info' }, { 'Content-Type': 'text/plain' })).status, 415);

  // The computer goes offline: the page still opens, its requests say so, and nothing reaches the ledger.
  online = false;
  assert.equal((await entry.fetch(new Request(address), env)).status, 200);
  const offline = await post({ action: 'submit', code: code.code, request_id: 'page-0002', input: { request: '离线时' } });
  assert.deepEqual([offline.status, await offline.json()], [503, { error: 'computer_offline' }]);
  assert.equal(with_ledger(f.home, db => db.prepare("SELECT COUNT(*) AS n FROM orders WHERE request_id LIKE '%.page-0002'").get().n), 0);
});
