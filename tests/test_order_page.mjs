// The visitor page's browser storage (B2 §0.6): nothing of the person's beyond the service goes to localStorage unless
// they choose to keep the code, and the key is the token's SHA-256, never the token itself. Messages are never stored.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { create_order_session } from '../frontend/order/order-session.js';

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
