// The order page's browser storage (B2 §0): nothing of the person's beyond the service goes to localStorage unless they
// choose to keep the code, and the key is the token's SHA-256, never the token itself.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { create_order_session } from '../frontend/order/order-session.js';

const address = { machine: 'a'.repeat(32), token: 'T0k3n_' + 'x'.repeat(37) };
const CODE = 'Q8RT-2MXC-L5KD-W9PB';
const REQUEST = '写一份周报，带上下周计划';
const done_order = (id, request) => ({ order_id: id, followups_left: 3, can_followup: true, can_continue: true,
  turns: [{ seq: 0, kind: 'request', state: 'done', created_at: 1, finished_at: 2, input: { request }, result: { document: '周报正文' } }] });

/** A browser with an empty localStorage and a computer that answers the order link's actions. */
function browser(t) {
  const store = new Map();
  const answers = { info: { title: '产品周报', intro: '说明', delivery: { mode: 'count', followups: 3 }, followups: 3, paused: false },
    redeem: { mode: 'count', remaining: 3, expires_at: Date.now() + 86400000, orders: [done_order('ord_old', '旧需求')] } };
  const saved_storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), saved_fetch = globalThis.fetch;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => store.has(key) ? store.get(key) : null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key) } });
  globalThis.fetch = async (url, init) => {
    assert.equal(url, `/o/${address.machine}/${address.token}/api`);
    const body = JSON.parse(init.body);
    if (body.action === 'submit') {
      const order = done_order('ord_new', body.input.request);
      answers.redeem.orders.push(order);
      return Response.json({ remaining: 2, order });
    }
    return Response.json(answers[body.action]);
  };
  t.after(() => {
    if (saved_storage) Object.defineProperty(globalThis, 'localStorage', saved_storage); else delete globalThis.localStorage;
    globalThis.fetch = saved_fetch;
  });
  return store;
}
const settled = async session => { for (let i = 0; i < 50 && session.pending.value; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const token_key = `codiscuss-order-link:${address.machine}:${createHash('sha256').update(address.token).digest('hex')}`;

/** The one entry the page may write, read back; nothing else is stored and the token appears nowhere. */
function only_entry(store) {
  assert.deepEqual([...store.keys()], [token_key]);
  const text = store.get(token_key);
  assert(!text.includes(address.token));
  return JSON.parse(text);
}

test('order page keeps only the service in the browser unless the code is kept', async t => {
  const store = browser(t);
  const session = create_order_session(address);
  await session.start();
  assert(await session.redeem(CODE));
  session.set_draft('new', '还没写完的草稿');
  assert(session.send('submit', REQUEST));
  await settled(session);
  assert.equal(session.orders.value.length, 2, 'the request was taken');
  const kept = only_entry(store);
  assert.deepEqual(Object.keys(kept), ['job']);
  for (const secret of [CODE, REQUEST, '还没写完的草稿', '旧需求', '周报正文']) assert(!store.get(token_key).includes(secret), secret);
});

test('order page keeps the code and records under the token hash when asked, and drops them on another code', async t => {
  const store = browser(t);
  const first = create_order_session(address);
  await first.start();
  first.set_remember(true);
  assert(await first.redeem(CODE));
  assert(first.send('submit', REQUEST));
  await settled(first);
  const kept = only_entry(store);
  assert.equal(kept.code, CODE);
  assert.deepEqual(kept.records.map(order => order.order_id).sort(), ['ord_new', 'ord_old']);

  // Opened again in the same browser: the kept code is read back and its records show.
  const again = create_order_session(address);
  await again.start();
  assert.equal(again.code.value, CODE);
  assert.equal(again.orders.value.length, 2);

  // “换一个码”: the code and records leave the browser, the service stays.
  again.forget();
  assert.deepEqual(Object.keys(only_entry(store)), ['job']);
});
