// Orders, B1 first step: the owner's job runs in a new room from a saved template and a pinned workflow, and only the
// host's result.json from the order's own task chain is accepted. Runs the real website; no AI software is invoked.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { admin_cli } from '../runner/admin_cli.mjs';
import { save_launch_settings } from '../runner/discussion_launch.mjs';
import { DiscussionService } from '../runner/discussion_service.mjs';
import { FreeRoomRunner } from '../runner/free_runner.mjs';
import { resolve_locale, t as translate } from '../runner/i18n.mjs';
import { advance_orders, IDLE_GRACE_MS, order_check, order_request, order_status, order_submit } from '../runner/orders.mjs';
import { room_templates_command } from '../runner/room_templates.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CARDS = { contrarian: 'Codex', outsider: 'Codex', alternatives: 'Claude', executor: 'Codex' };

async function fixture(t) {
  mkdirSync(join(ROOT, '.test-tmp'), { recursive: true });
  const directory = mkdtempSync(join(ROOT, '.test-tmp', 'orders-'));
  const services = [];
  const home = join(directory, 'service');
  const script = 'import sys; from backend.server import DiscussionServer,init_database; init_database(sys.argv[1],seed=False); '
    + "server=DiscussionServer(('127.0.0.1',0),sys.argv[1],local_launch=True); print(server.server_port,flush=True); server.serve_forever()";
  const child = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-u', '-c', script, join(directory, 'site.sqlite3')],
    { cwd: ROOT, windowsHide: true, env: { ...process.env, DISCUSS_SERVICE_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => {
    for (const service of services) await service.close();
    child.kill();
    await closed;
    rmSync(directory, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(Number(String(data).trim())));
    child.once('exit', () => reject(new Error(errors)));
  });
  const participants = { Codex: { adapter: 'codex_cli', executable: process.execPath }, Claude: { adapter: 'claude', executable: process.execPath } };
  save_launch_settings(home, { participants });
  cpSync(join(ROOT, 'bundled', 'workflows', 'decision-council'), join(home, 'workflows', 'decision-council'), { recursive: true });
  const { template } = room_templates_command(home, { action: 'save', name: '订单', template: {
    members: [{ name: 'Claude', mode: 'cli', adapter: 'claude' }, { name: 'Codex', mode: 'cli', adapter: 'codex_cli' }], host: 'Claude' } });
  const definition = { id: 'decision', template_id: template.id, workflow: { id: 'decision-council', members: CARDS },
    input_fields: { question: 'string' }, result_fields: { recommendation: 'string', next_steps: 'string[]' } };
  return { directory, home, site: `http://127.0.0.1:${port}`, definition, services };
}

const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');

async function call(site, path, token, { body, raw, query = '' } = {}) {
  const response = await fetch(`${site}${path}${query}`, { method: body === undefined && raw === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', ...(token ? { 'X-Discussion-Token': token } : {}) },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const result = await response.json();
  assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(result)}`);
  return result;
}

/**
 * A stand-in for the AI software: `act` runs for each delivery with the member, its delivery count and helpers that
 * answer through that execution, upload a file or post as the member; returning without answering leaves it running.
 */
function stand_in(site, act) {
  const delivered = [], counts = {};
  const service = (home) => new DiscussionService(home, (current, store) => new FreeRoomRunner(current, store, async (profile, binding, task) => {
    delivered.push(task);
    const { execution_id, room } = JSON.parse(readFileSync(task.task_path, 'utf8'));
    const { member, token } = JSON.parse(readFileSync(task.access_path, 'utf8'));
    counts[member] = (counts[member] || 0) + 1;
    const upload = async (text) => {
      const file = await call(site, `/api/rooms/${room}/attachments`, token,
        { raw: Buffer.from(text), query: `?actor=${member}&file_name=result.json&submission_id=${randomUUID()}` });
      return file.id ?? file.attachment?.id;
    };
    const answer = fields => call(site, `/api/rooms/${room}/messages`, token, { body: { author: member, submitted_by: member, source: 'cli', kind: 'chat',
      text: '完成', execution_id, submission_id: randomUUID(), ...fields } });
    await act({ member, count: counts[member], upload, answer });
    return { status: 'accepted', session_id: `session-${delivered.length}` };
  }));
  return { delivered, service };
}

/** The host answers its first task with this result file; nobody else does anything. */
const host_answers = text => async ({ member, count, upload, answer }) => {
  if (member === 'Claude' && count === 1) await answer({ attachment_ids: [await upload(text)] });
};

async function drive(service, until, rounds = 40) {
  for (let round = 0; round < rounds; round += 1) {
    // The resident service both delivers the room's work and advances the order.
    await service.tick();
    if (await until()) return;
  }
  assert.fail('order did not reach the expected state');
}

const ledger = home => new DatabaseSync(join(home, 'orders', 'ledger.sqlite3'));

test('an order runs once in its own room, accepts only the host result and frees the slot after archiving', async t => {
  const f = await fixture(t);
  const body = { definition: f.definition, input_base64: encode({ question: '要不要把试点改成一周两单？' }), request_id: 'decision-001' };

  // Input that does not match its table is refused before anything is recorded.
  assert.throws(() => order_check(f.home, { ...body, input_base64: encode({ question: 3 }) }), error => error.order_code === 'invalid_input'
    && error.details.errors[0].path === '$.question');
  assert.throws(() => order_check(f.home, { ...body, input_base64: encode('{"question":"a","question":"b"}') }), error => error.order_code === 'invalid_input');

  // The revision binds the workflow: a change after the check is refused.
  const { revision } = order_check(f.home, body);
  const skill = join(f.home, 'workflows', 'decision-council', 'SKILL.md');
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\n`);
  assert.throws(() => order_submit(f.home, { ...body, revision }, { site: f.site }), error => error.order_code === 'definition_changed');
  assert.throws(() => order_submit(f.home, body, { site: f.site }), error => error.order_code === 'missing_revision' && error.status === 400);
  const { order } = order_submit(f.home, { ...body, revision: order_check(f.home, body).revision }, { site: f.site });
  assert.equal(order.state, 'starting');

  // Same request ID and content finds the order; different content conflicts; another request is told the slot is busy.
  assert.equal(order_check(f.home, body).order.order_id, order.order_id);
  assert.throws(() => order_check(f.home, { ...body, input_base64: encode({ question: '别的' }) }), error => error.order_code === 'request_conflict');
  const other = { ...body, request_id: 'decision-002' };
  assert.throws(() => order_submit(f.home, { ...other, revision: order_check(f.home, other).revision }, { site: f.site }),
    error => error.order_code === 'order_busy' && error.details.active_order_id === order.order_id);

  const result = { recommendation: '先维持一周一单，两周后复盘', next_steps: ['统计两周耗时'] };
  const { service: make, delivered } = stand_in(f.site, host_answers(JSON.stringify(result)));
  const service = make(f.home);
  f.services.push(service);
  await drive(service, () => order_status(f.home, order).order.state !== 'starting');

  // A restart right after the room was made (its ID and the task receipt lost) launches and posts again under the same
  // submission IDs: still one room, one task.
  const db = ledger(f.home);
  const row = db.prepare('SELECT * FROM orders').get();
  db.prepare("UPDATE orders SET state='starting', room_id=NULL, first_message_id=NULL").run();
  db.close();
  await drive(service, () => order_status(f.home, order).order.state === 'archiving');
  // Accepted but not yet archived: not reported as a success and the slot stays taken. A stop after the archive call
  // but before its receipt is recorded only confirms the archive on the next step.
  assert.equal(order_status(f.home, order).order.result, undefined);
  assert.throws(() => order_submit(f.home, { ...other, revision: order_check(f.home, other).revision }, { site: f.site }),
    error => error.order_code === 'order_busy');
  await call(f.site, `/api/rooms/${row.room_id}/archive`, row.owner_token, { body: { actor: '用户' } });
  await drive(service, () => order_status(f.home, order).order.state === 'succeeded');
  const done = order_status(f.home, order).order;
  assert.equal(done.room_id, row.room_id);
  // An order timed out before recording its room finds the room in the launch journal, under this key, to archive it.
  const journal = join(f.home, 'launches', createHash('sha256').update(`${f.site}/order-${order.order_id}`).digest('hex'), 'launch.json');
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).room_id, row.room_id);
  assert.equal(done.archived, true);
  assert.deepEqual(JSON.parse(done.result), result);
  const room = await call(f.site, `/api/rooms/${row.room_id}`, row.owner_token);
  assert.equal(room.archived, true);
  assert.equal(room.host, 'Claude');
  const { messages } = await call(f.site, `/api/rooms/${row.room_id}/messages`, row.owner_token);
  assert.equal(messages.filter(item => item.author === '用户').length, 1);
  assert.equal(delivered.filter(task => JSON.parse(readFileSync(task.access_path, 'utf8')).member === 'Claude').length, 1);
  // The room worked from its own copy of the workflow, inside the order's workspace.
  assert.ok(existsSync(join(f.home, 'orders', order.order_id, 'workspace', '.codiscuss', 'workflows', 'decision-council', 'SKILL.md')));

  // The owner's command with the same request ID finds the finished order and writes its result; again is a no-op,
  // and a different file already at --out is left alone.
  const files = { definition: join(f.directory, 'job.json'), input: join(f.directory, 'input.json'), out: join(f.directory, 'result.json') };
  writeFileSync(files.definition, JSON.stringify(f.definition, null, 2));
  // Windows editors save with a byte order mark; the same input with one is the same order.
  writeFileSync(files.input, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body.input_base64, 'base64')]));
  const panel = async () => (path, input) => order_request(f.home, path.split('/')[1], input);
  const run = async out => {
    // This suite may itself run inside a room task; the owner's command refuses room credentials.
    const task_access = process.env.DISCUSS_ACCESS_FILE;
    delete process.env.DISCUSS_ACCESS_FILE;
    try {
      return await admin_cli(['orders', 'run', '--definition-file', files.definition, '--input-file', files.input, '--request-id', 'decision-001', '--out', out],
        { client: panel, print: () => {} });
    } finally { if (task_access !== undefined) process.env.DISCUSS_ACCESS_FILE = task_access; }
  };
  assert.equal((await run(files.out)).data.export, 'written');
  assert.deepEqual(JSON.parse(readFileSync(files.out, 'utf8')), result);
  assert.equal((await run(files.out)).data.export, 'unchanged');
  const taken = join(f.directory, 'taken.json');
  writeFileSync(taken, '{}');
  await assert.rejects(run(taken), /已存在且内容不同|already exists/);

  // The slot is free again.
  assert.equal(order_submit(f.home, { ...other, revision: order_check(f.home, other).revision }, { site: f.site }).order.state, 'starting');
});

test('a result that breaks its field table fails the order, which still archives and never exposes the result', async t => {
  const f = await fixture(t);
  const body = { definition: f.definition, input_base64: encode({ question: '换不换供应商？' }), request_id: 'bad-result' };
  const { order } = order_submit(f.home, { ...body, revision: order_check(f.home, body).revision }, { site: f.site });
  const { service: make } = stand_in(f.site, host_answers(JSON.stringify({ recommendation: '换', extra: 1 })));
  const service = make(f.home);
  f.services.push(service);
  await drive(service, () => ['succeeded', 'failed'].includes(order_status(f.home, order).order.state));
  const failed = order_status(f.home, order).order;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error_code, 'invalid_result');
  assert.deepEqual(failed.errors.map(item => [item.path, item.rule]), [['$.next_steps', 'required'], ['$.extra', 'additional']]);
  assert.equal(failed.result, undefined);
  assert.equal(failed.archived, true);
});

test('room task credentials cannot run the owner order command', async () => {
  const previous = process.env.DISCUSS_ACCESS_FILE;
  process.env.DISCUSS_ACCESS_FILE = 'task-access.json';
  try {
    await assert.rejects(admin_cli(['orders', 'run', '--definition-file', 'd.json', '--input-file', 'i.json', '--request-id', 'x', '--out', 'r.json'],
      { client: () => assert.fail('the panel must not be reached'), print: () => {} }), /房间任务里不能运行订单命令|cannot run order commands/);
  } finally {
    if (previous === undefined) delete process.env.DISCUSS_ACCESS_FILE; else process.env.DISCUSS_ACCESS_FILE = previous;
  }
});

const ledger_row = home => { const db = ledger(home); try { return db.prepare('SELECT * FROM orders').get(); } finally { db.close(); } };

test('a result file from another member or from a message without an execution is not the order result', async t => {
  const f = await fixture(t);
  const body = { definition: f.definition, input_base64: encode({ question: '要不要搬办公室？' }), request_id: 'not-host' };
  const { order } = order_submit(f.home, { ...body, revision: order_check(f.home, body).revision }, { site: f.site });
  const valid = JSON.stringify({ recommendation: '可以搬', next_steps: [] });
  const { service: make } = stand_in(f.site, async ({ member, count, upload, answer }) => {
    if (member === 'Codex') await answer({ attachment_ids: [await upload(valid)] });
    else if (count === 1) await answer({ text: '请反方给出结论', to: ['Codex'] });
    else await answer({});
  });
  const service = make(f.home);
  f.services.push(service);
  await drive(service, () => order_status(f.home, order).order.state === 'running');
  const row = ledger_row(f.home);
  // The owner's own message carries a valid result file too, without any execution.
  const file = await call(f.site, `/api/rooms/${row.room_id}/attachments`, row.owner_token,
    { raw: Buffer.from(valid), query: `?actor=${encodeURIComponent('用户')}&file_name=result.json&submission_id=${randomUUID()}` });
  await call(f.site, `/api/rooms/${row.room_id}/messages`, row.owner_token, { body: { author: '用户', submitted_by: '用户', kind: 'chat',
    text: '附上一份', submission_id: randomUUID(), attachment_ids: [file.id ?? file.attachment?.id] } });
  await drive(service, async () => {
    const room = await call(f.site, `/api/rooms/${row.room_id}`, row.owner_token);
    const requests = room.free.requests;
    return requests.some(item => item.member === 'Codex' && item.status === 'completed') && !room.free.queued_messages.busy
      && requests.every(item => ['completed', 'failed', 'cancelled'].includes(item.status));
  });
  // The room has gone quiet: once the grace period has passed the order ends without a result.
  const later = Date.now() + IDLE_GRACE_MS + 60_000;
  await advance_orders(f.home, { now: () => later });
  await advance_orders(f.home, { now: () => later + IDLE_GRACE_MS + 1000 });
  await drive(service, () => order_status(f.home, order).order.state === 'failed');
  const failed = order_status(f.home, order).order;
  assert.equal(failed.error_code, 'invalid_result');
  assert.deepEqual(failed.errors, [{ path: '$', rule: 'no_result' }]);
  assert.equal(failed.archived, true);
});

test('an order whose room is destroyed ends without archiving and frees the slot', async t => {
  const f = await fixture(t);
  const body = { definition: f.definition, input_base64: encode({ question: '要不要续租？' }), request_id: 'destroyed' };
  const { order } = order_submit(f.home, { ...body, revision: order_check(f.home, body).revision }, { site: f.site });
  const { service: make } = stand_in(f.site, async () => {});
  const service = make(f.home);
  f.services.push(service);
  await drive(service, () => order_status(f.home, order).order.state === 'running');
  const row = ledger_row(f.home);
  await call(f.site, `/api/rooms/${row.room_id}/delete`, row.owner_token, { body: { actor: '用户' } });
  await drive(service, () => order_status(f.home, order).order.state === 'failed');
  const failed = order_status(f.home, order).order;
  assert.equal(failed.error_code, 'room_deleted');
  assert.equal(failed.archived, false);
  const other = { ...body, request_id: 'after-destroyed' };
  assert.equal(order_submit(f.home, { ...other, revision: order_check(f.home, other).revision }, { site: f.site }).order.state, 'starting');
});

test('the room title and task message use the message-channel language, not the terminal language', async t => {
  const f = await fixture(t);
  const chosen = resolve_locale() === 'en' ? 'zh-CN' : 'en';
  save_launch_settings(f.home, { channel_locale: chosen });
  const body = { definition: f.definition, input_base64: encode({ question: '要不要换数据库？' }), request_id: 'language' };
  const { order } = order_submit(f.home, { ...body, revision: order_check(f.home, body).revision }, { site: f.site });
  const { service: make } = stand_in(f.site, async () => {});
  const service = make(f.home);
  f.services.push(service);
  await drive(service, () => order_status(f.home, order).order.state === 'running');
  const row = ledger_row(f.home);
  const room = await call(f.site, `/api/rooms/${row.room_id}`, row.owner_token);
  assert.equal(room.title, translate('接单 {id} · {order}', { id: f.definition.id, order: order.order_id }, chosen));
  const listed = await call(f.site, `/api/rooms/${row.room_id}/messages`, row.owner_token, { query: '?limit=5' });
  const task = (Array.isArray(listed) ? listed : listed.messages).find(message => message.id === row.first_message_id);
  assert.ok(task.text.startsWith(chosen === 'en' ? 'This is an automatically run job' : '这是一单自动运行的活'), task.text.slice(0, 80));
});
