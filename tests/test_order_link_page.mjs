// The outside order page (backend/order_link_page.mjs): what it leaves in the browser. Run in a vm with a bare DOM.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { ORDER_LINK_JS } from '../backend/order_link_page.mjs';

const CODE = 'ABCD-EFGH-JKMN-PQRS';
const ORDER = { order_id: 'ord1', followups_left: 3, can_followup: true, can_continue: false,
  turns: [{ seq: 1, kind: 'submit', input: { request: '润色第 3 章' }, state: 'done', result: { document: '成品' }, created_at: 1 }] };

function element() {
  const node = { textContent: '', value: '', checked: false, disabled: false, className: '', dataset: {}, style: {}, children: [], listeners: {} };
  node.appendChild = (child) => { node.children.push(child); return child; };
  node.addEventListener = (type, handler) => { (node.listeners[type] ||= []).push(handler); };
  node.setAttribute = () => {};
  node.click = () => {};
  node.fire = (type) => (node.listeners[type] || []).forEach((handler) => handler({ preventDefault() {}, target: node }));
  return node;
}

/** Loads the page against a stub link that accepts CODE, and returns its elements and what the browser kept. */
async function open_page(storage = new Map(), replies = {}) {
  const nodes = new Map();
  const document = {
    title: '', documentElement: {},
    getElementById: (id) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); },
    // Form fields are found again by their id.
    createElement: () => {
      const node = element();
      Object.defineProperty(node, 'id', { set(id) { nodes.set(id, node); }, get() { return ''; } });
      return node;
    },
    createTextNode: (text) => ({ textContent: text }),
  };
  const localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) };
  const answers = {
    info: { title: '论文润色', intro: '', input_fields: { request: 'string' }, followups: 3, paused: false, online: true },
    redeem: { remaining: 2, credits: 3, expires_at: Date.now() + 864e5, expired: false, orders: [ORDER] },
  };
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (replies[body.action]) return { status: replies[body.action][0], json: async () => replies[body.action][1] };
    const status = body.action === 'redeem' && body.code !== CODE ? 403 : 200;
    const answer = status === 200 ? answers[body.action] || { order: ORDER, remaining: 2 } : { error: 'code_invalid' };
    return { status, json: async () => answer };
  };
  const context = { document, localStorage, fetch, crypto: globalThis.crypto, TextEncoder, URL, Blob,
    navigator: { language: 'zh-CN' }, location: { pathname: '/o/pc1/token1' }, setTimeout: () => 0, clearTimeout: () => {} };
  context.window = context;
  vm.runInNewContext(ORDER_LINK_JS, context);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const kept = () => [...storage.values()].map((value) => JSON.parse(value)).reduce((all, item) => ({ ...all, ...item }), {});
  return { $: document.getElementById, storage, kept };
}

async function enter_code(page) {
  page.$('code').value = CODE;
  page.$('code-form').fire('submit');
  await new Promise((resolve) => setTimeout(resolve, 50));
}

test('without "remember" the code and records stay in the page; ticking it keeps them, unticking clears them', async () => {
  const page = await open_page();
  await enter_code(page);
  assert.equal(page.$('forget').disabled, false, 'the code was taken');
  assert.deepEqual(Object.keys(page.kept()), ['job']);
  assert.ok(![...page.storage.values()].join('').includes(CODE));

  page.$('remember').checked = true;
  page.$('remember').fire('change');
  assert.equal(page.kept().code, CODE);
  assert.equal(page.kept().records[0].order_id, 'ord1');

  page.$('remember').checked = false;
  page.$('remember').fire('change');
  assert.deepEqual(Object.keys(page.kept()), ['job']);

  // The next person on this browser sees the job, but no code and no records.
  const next = await open_page(page.storage);
  assert.equal(next.$('code').value, '');
  assert.equal(next.$('forget').disabled, true);
  assert.equal(next.kept().records, undefined);
});

test('a kept code reads the records again when the page is opened later', async () => {
  const page = await open_page();
  page.$('remember').checked = true;
  await enter_code(page);
  assert.equal(page.kept().code, CODE);
  const again = await open_page(page.storage);
  assert.equal(again.$('code').value, CODE);
  assert.equal(again.$('remember').checked, true);
});

test('a code over its daily limit of declined and failed requests is told to come back tomorrow', async () => {
  const page = await open_page(new Map(), { submit: [429, { error: 'daily_limit' }] });
  await enter_code(page);
  page.$('f-request').value = '再润色一次';
  page.$('form').fire('submit');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const shown = page.$('notice').textContent + page.$('reason').textContent;
  assert.match(shown, /明天再试/);
  assert.doesNotMatch(shown, /10 分钟/);
});
