// The visitor page's browser storage (B2 §0.6): nothing of the person's beyond the service goes to localStorage unless
// they choose to keep the code, and the key is the token's SHA-256, never the token itself. Messages are never stored.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { create_order_session, take_code_fragment } from '../frontend/order/order-session.js';

const address = { machine: 'a'.repeat(32), token: 'T0k3n_' + 'x'.repeat(37) };
const CODE = 'Q8RT-2MXC-L5KD-W9PB';
const MESSAGE = '写一份周报，带上下周计划';
const room = (id, title) => ({ id, title, created_at: 1, last_activity_at: 2, archived: false, state: 'idle' });
const quota = { mode: 'count', state: 'active', remaining: 20, started_at: null, ends_at: null, server_time: Date.now() };

/** A browser with an empty localStorage and a computer that answers the visitor actions of §0.6. */
function browser(t) {
  const store = new Map();
  const rooms = [room('r_old', '旧房间')];
  const messages = { r_old: [{ id: 1, author_label: '主持人', author_kind: 'member', text: '旧回复正文', created_at: 1, withdrawn: false, can_withdraw: false, origin: null }] };
  const saved_storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), saved_fetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => store.has(key) ? store.get(key) : null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key) } });
  globalThis.fetch = async (url, init) => {
    assert.equal(url, `/o/${address.machine}/${address.token}/api`);
    const body = JSON.parse(init.body);
    const answer = {
      info: () => ({ title: '产品周报', intro: '说明', delivery: { mode: 'count' }, paused: false, online: true }),
      redeem: () => ({ rooms, quota, paused: false }),
      rooms: () => ({ rooms, quota, paused: false }),
      room: () => body.resource === 'messages' ? { messages: { items: messages[body.room_id] || [], has_more: false }, quota, paused: false }
        : body.resource === 'executions' ? { executions: { items: [], has_more: false }, quota, paused: false }
        : { room: { ...rooms.find(item => item.id === body.room_id), members: [{ id: 'Claude', label: '主持人', role: 'host', status: 'active' }] }, quota, paused: false },
      message: () => {
        const list = messages[body.room_id] ||= [];
        const message = { id: list.length + 1, author_label: '访客', author_kind: 'guest', text: body.text, created_at: 3, withdrawn: false, can_withdraw: true, origin: { guest_id: 'g1' } };
        list.push(message);
        return { message, room: rooms.find(item => item.id === body.room_id), quota: { ...quota, remaining: 19 }, paused: false };
      },
    }[body.action];
    return answer ? Response.json(answer()) : Response.json({ error: 'unknown' }, { status: 400 });
  };
  t.after(() => {
    if (saved_storage) Object.defineProperty(globalThis, 'localStorage', saved_storage); else delete globalThis.localStorage;
    globalThis.fetch = saved_fetch;
  });
  return store;
}
const token_key = `codiscuss-order-link:${address.machine}:${createHash('sha256').update(address.token).digest('hex')}`;

/** The one entry the page may write, read back; nothing else is stored and the token appears nowhere. */
function only_entry(store) {
  assert.deepEqual([...store.keys()], [token_key]);
  const text = store.get(token_key);
  assert(!text.includes(address.token));
  return JSON.parse(text);
}

test('visitor page keeps only the service in the browser unless the code is kept', async t => {
  const store = browser(t);
  const session = create_order_session(address);
  await session.start();
  assert(await session.redeem(CODE));
  await session.read_room('r_old');
  session.set_draft('r_old', '还没写完的草稿');
  assert(await session.post('r_old', MESSAGE));
  assert.equal(session.quota.value.remaining, 19, 'the message was taken');
  const kept = only_entry(store);
  assert.deepEqual(Object.keys(kept), ['job']);
  for (const secret of [CODE, MESSAGE, '还没写完的草稿', '旧房间', '旧回复正文']) assert(!store.get(token_key).includes(secret), secret);
  session.forget();
});

test('visitor page keeps the code and room list under the token hash when asked, never messages, and drops them on another code', async t => {
  const store = browser(t);
  const first = create_order_session(address);
  await first.start();
  first.set_remember(true);
  assert(await first.redeem(CODE));
  await first.read_room('r_old');
  assert(await first.post('r_old', MESSAGE));
  const kept = only_entry(store);
  assert.equal(kept.code, CODE);
  assert.deepEqual(kept.rooms.map(item => item.id), ['r_old']);
  for (const secret of [MESSAGE, '旧回复正文']) assert(!store.get(token_key).includes(secret), secret);
  first.forget();

  // Opened again in the same browser after keeping it: the kept code is read back with its rooms.
  first.set_remember(true);
  assert(await first.redeem(CODE));
  const again = create_order_session(address);
  await again.start();
  assert.equal(again.code.value, CODE);
  assert.deepEqual(again.rooms.value.map(item => item.id), ['r_old']);

  // “换一个码”: the code and rooms leave the browser, the service stays.
  again.forget();
  first.forget();
  assert.deepEqual(Object.keys(only_entry(store)), ['job']);
});

test('visitor attachments go in 64 KiB parts, three at a time, resend what the computer lacks, and ride on the message', async t => {
  const saved_fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved_fetch; });
  const size = 64 * 1024 * 4 + 100, total = 5;
  const parts = new Map(), sent = [];
  let in_flight = 0, most = 0, dropped = false, posted = null;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'info') return Response.json({ title: '产品周报', intro: '', delivery: { mode: 'count' }, paused: false, online: true });
    if (body.action === 'redeem') return Response.json({ rooms: [room('r1', '房间')], quota, paused: false });
    if (body.action === 'message') { posted = body; return Response.json({ message: { id: 9 }, room: room('r1', '房间'), quota, paused: false }); }
    assert.equal(body.action, 'upload');
    in_flight += 1; most = Math.max(most, in_flight);
    await new Promise(resolve => setTimeout(resolve, 5));
    in_flight -= 1;
    const bytes = Buffer.from(body.data, 'base64');
    assert(bytes.length <= 64 * 1024);
    assert.equal(body.total, total); assert.equal(body.size, size);
    sent.push(body.index);
    // The first arrival of part 1 is lost on the way: the computer answers that it still lacks it.
    if (body.index === 1 && !dropped) dropped = true; else parts.set(body.index, bytes);
    const missing = [...Array(total).keys()].filter(index => !parts.has(index));
    return Response.json(missing.length ? { received: total - missing.length, missing } : { attachment: { id: 'att_1', file_name: body.file_name, size } });
  };
  const session = create_order_session(address);
  await session.start();
  await session.redeem(CODE);
  assert.equal(session.add_files('r1', [new File([new Uint8Array(size)], '资料.pdf')]), '');
  assert.match(session.add_files('r1', [new File([new Uint8Array(21 * 1024 * 1024)], '大.zip')]), /20 MiB/);
  while (session.uploads.r1[0].state === 'uploading') await new Promise(resolve => setTimeout(resolve, 5));
  const [file] = session.uploads.r1;
  assert.equal(file.state, 'done'); assert.equal(file.id, 'att_1');
  assert(most <= 3, `at most three parts at once, saw ${most}`);
  assert.equal(sent.filter(index => index === 1).length, 2);
  assert.equal(await session.post('r1', ''), true);
  assert.deepEqual(posted.attachment_ids, ['att_1']);
  assert.equal(posted.text, '');
  assert.equal(session.uploads.r1, undefined);
  session.forget();
});

test('choosing the language already shown carries no code over a reload, and another code drops a carried one', async t => {
  browser(t);
  const tab = new Map();
  const saved_session = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => tab.has(key) ? tab.get(key) : null, setItem: (key, value) => tab.set(key, String(value)), removeItem: key => tab.delete(key) } });
  t.after(() => { if (saved_session) Object.defineProperty(globalThis, 'sessionStorage', saved_session); else delete globalThis.sessionStorage; });
  const session = create_order_session(address);
  await session.start();
  assert(await session.redeem(CODE));
  const carried = `${token_key}:reload`;
  // The page shows Chinese here (no language runtime under Node): choosing it again reloads nothing and keeps nothing.
  session.switch_locale('zh-CN');
  assert(!tab.has(carried));
  // Choosing English carries the code over the reload; "换一个码" before the reload takes it out again.
  session.switch_locale('en');
  assert(tab.get(carried)?.includes(CODE));
  session.forget();
  assert(!tab.has(carried));
});

test('a link with #code= fills the code in and clears it from the address, keeping the rest', () => {
  let address_now = null;
  const history = { state: { kept: 1 }, replaceState: (state, _title, url) => { assert.deepEqual(state, { kept: 1 }); address_now = url; } };
  const path = `/o/${address.machine}/${address.token}`;
  assert.equal(take_code_fragment({ pathname: path, search: '?from=mail', hash: '#code=q8rt2mxcl5kdw9pb&view=1' }, history), CODE);
  assert.equal(address_now, `${path}?from=mail#view=1`);
  address_now = null;
  assert.equal(take_code_fragment({ pathname: path, search: '', hash: '#code=Q8RT-2MXC-L5KD-W9PB' }, history), CODE);
  assert.equal(address_now, path);
  // A plain link, or a fragment without a code, is left as it is.
  address_now = null;
  assert.equal(take_code_fragment({ pathname: path, search: '', hash: '' }, history), '');
  assert.equal(take_code_fragment({ pathname: path, search: '', hash: '#view=1' }, history), '');
  assert.equal(address_now, null);
});

test('a code from the link waits for "开始": a code kept or carried before neither opens rooms nor is overwritten meanwhile, drafts stay', async t => {
  const store = browser(t);
  const OTHER = 'A1B2-C3D4-E5F6-G7H8';
  const first = create_order_session(address);
  await first.start();
  first.set_remember(true);
  assert(await first.redeem(OTHER));
  const sent = [];
  const fetch_before = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body).action); return fetch_before(url, init); };
  // Another link pasted into the open tab reloads it (`reopen`): the unsent drafts ride over, a carried code does not.
  const tab = new Map([[`${token_key}:reload`, JSON.stringify({ code: OTHER, drafts: { r_old: '未发送的话' } })]]);
  const saved_session = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => tab.has(key) ? tab.get(key) : null, setItem: (key, value) => tab.set(key, String(value)), removeItem: key => tab.delete(key) } });
  t.after(() => { if (saved_session) Object.defineProperty(globalThis, 'sessionStorage', saved_session); else delete globalThis.sessionStorage; });
  const linked = create_order_session(address, { prefill: CODE });
  await linked.start();
  assert.equal(linked.prefill, CODE);
  assert.equal(linked.drafts.r_old, '未发送的话', 'unsent drafts are not dropped');
  assert.equal(linked.code.value, '', 'nothing entered before "开始"');
  assert.deepEqual(sent, ['info'], 'no code sent before "开始"');
  assert.equal(only_entry(store).code, OTHER, 'the code kept before stays until the new one is taken');
  // "开始": the code from the link is the one used.
  assert(await linked.redeem(CODE));
  assert.equal(linked.code.value, CODE);
  linked.forget();
  first.forget();
});
