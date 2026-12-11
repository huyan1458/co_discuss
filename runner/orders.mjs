/**
 * Order core, first step (B1 §9): the owner runs one job on this computer from a JSON definition and a JSON input.
 *
 * The panel accepts an order (check, then submit with the revision the check returned) into a private SQLite ledger
 * that holds a single run slot. The resident discussion service advances the active order: it copies the pinned
 * workflow into the order's own workspace, creates a new room from the owner's saved template through the ordinary
 * launch, posts the one task message, accepts the host's first `result.json` answered inside that message's task chain,
 * archives the room and only then frees the slot. Every step is keyed by deterministic submission IDs, so a restart
 * picks up where it stopped without a second room or a second task message.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ADAPTER_PROFILES, adapter_capabilities } from './adapters/profiles.mjs';
import { launch_discussion, launch_settings, participant_profile } from './discussion_launch.mjs';
import { site_fetch } from './entry_client.mjs';
import { t, with_channel_locale } from './i18n.mjs';
import { canonical_json, check_definition, field_failure, ORDER_BYTES, read_fields } from './order_fields.mjs';
import { read_room_templates } from './room_templates.mjs';
import { assert_workflow_enabled, folder_revision, get_workflow, transfer_workflow, workflow_cards, workflow_directory } from './workflows.mjs';

export const RUN_LIMIT_MS = 30 * 60_000;
// A room with nothing queued or running for this long, and no accepted result, has stopped working on the order.
export const IDLE_GRACE_MS = 90_000;
const RESULT_FILE = 'result.json';
const REQUEST_ID = /^[A-Za-z0-9._-]{1,80}$/;
const ORDER_ID = /^ord_[a-f0-9]{16}$/;
const ACTIVE_STATES = ['starting', 'running', 'archiving'];
const FINISHED_REQUESTS = new Set(['completed', 'failed', 'cancelled']);
const RUNNING_EXECUTIONS = new Set(['dispatched', 'started']);
const SITE_TIMEOUT_MS = 15_000;

/** A refusal the panel passes on with a stable code, an HTTP status and optional details. */
function order_error(code, status, template, params = {}, details) {
  return Object.assign(new Error(t(template, params)), { status, order_code: code, error_text: { template, params }, ...(details ? { details } : {}) });
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

/** The private ledger, created on first use in the owner's service directory. */
function open_ledger(home) {
  const directory = join(home, 'orders');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'ledger.sqlite3'));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
      definition_hash TEXT NOT NULL, input_hash TEXT NOT NULL, definition TEXT NOT NULL, input TEXT NOT NULL,
      revision TEXT NOT NULL, snapshot TEXT NOT NULL, site TEXT NOT NULL, owner_token TEXT NOT NULL,
      state TEXT NOT NULL, outcome TEXT, error_code TEXT, error_detail TEXT,
      active INTEGER UNIQUE, room_id TEXT, room_deleted INTEGER, first_message_id INTEGER, idle_since INTEGER,
      result TEXT, result_sha256 TEXT, result_message_id INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER)`);
  return db;
}

function with_ledger(home, work) {
  const db = open_ledger(home);
  try { return work(db); } finally { db.close(); }
}

async function with_ledger_async(home, work) {
  const db = open_ledger(home);
  try { return await work(db); } finally { db.close(); }
}

/** Run `work` in one write transaction, so a check and the write it guards cannot interleave with another process. */
function write_transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function update_order(db, order_id, fields) {
  const entries = Object.entries({ ...fields, updated_at: Date.now() });
  db.prepare(`UPDATE orders SET ${entries.map(([key]) => `${key}=?`).join(',')} WHERE order_id=?`)
    .run(...entries.map(([, value]) => value), order_id);
}

/** Decode the CLI's input bytes and check them against the definition's input table. */
function read_input(definition, input_base64) {
  if (typeof input_base64 !== 'string' || input_base64.length > Math.ceil(ORDER_BYTES / 3) * 4 + 4)
    throw order_error('invalid_input', 400, '订单输入超过 {limit} 字节或格式无效', { limit: ORDER_BYTES });
  try { return read_fields(Buffer.from(input_base64, 'base64'), definition.input_fields, 'invalid_input'); }
  catch (error) { throw order_error('invalid_input', 400, '订单输入不符合 input_fields：{errors}', { errors: describe(error.errors) }, { errors: error.errors }); }
}

const describe = (errors = []) => errors.map(item => `${item.path} ${item.rule}`).join('; ');

function checked_definition(definition) {
  try { return check_definition(definition); }
  catch (error) { throw order_error('invalid_definition', 400, '活的定义无效：{errors}', { errors: describe(error.errors) }, { errors: error.errors }); }
}

/**
 * Resolve the definition against this computer: the saved template, its members as runner-started subscription CLIs
 * that can read the order's files in a new session, and the workflow with every main card bound. Lists every gap.
 */
function resolve_order(home, definition) {
  const missing = [];
  const template = read_room_templates(home).templates.find(item => item.id === definition.template_id);
  if (!template) throw order_error('missing_configuration', 409, '找不到房间模板：{id}', { id: definition.template_id }, { missing: [{ path: '$.template_id', rule: 'not_found' }] });
  const defaults = Object.fromEntries(Object.entries(launch_settings(home).participants || {})
    .map(([name, profile]) => { const { session_id: _session, source_thread_id: _thread, ...rest } = profile || {}; return [name, rest]; }));
  const participants = {}, summary = {};
  for (const member of template.members) {
    const { name, mode, preset_key, ...choice } = member;
    const path = `template.members.${name}`;
    if (mode !== 'cli') { missing.push({ path, rule: 'runner_member' }); continue; }
    if (preset_key) { missing.push({ path, rule: 'preset_unsupported' }); continue; }
    let profile;
    try { profile = participant_profile(name, defaults, { entry: 'web', participants: { [name]: choice } }, false); }
    catch (error) { missing.push({ path, rule: 'unavailable', message: error.message }); continue; }
    if (ADAPTER_PROFILES[profile.adapter]?.kind !== 'cli' || profile.api_key_ref || profile.base_url) missing.push({ path, rule: 'subscription_cli' });
    else if (!adapter_capabilities(profile.adapter).project) missing.push({ path, rule: 'project_files' });
    participants[name] = choice;
    summary[name] = Object.fromEntries(['adapter', 'model', 'effort', 'service_tier', 'project_access'].filter(key => profile[key] !== undefined).map(key => [key, profile[key]]));
  }
  if (!template.host || !Object.hasOwn(participants, template.host)) missing.push({ path: 'template.host', rule: 'required' });
  let workflow;
  try {
    assert_workflow_enabled(home, definition.workflow.id);
    workflow = get_workflow(home, definition.workflow.id);
  } catch (error) { missing.push({ path: '$.workflow.id', rule: 'not_found', message: error.message }); }
  if (workflow) {
    const known = new Set(workflow_cards(workflow).map(agent => agent.card));
    for (const agent of workflow.agents) if (!Object.hasOwn(definition.workflow.members, agent.card)) missing.push({ path: `$.workflow.members.${agent.card}`, rule: 'required' });
    for (const [card, name] of Object.entries(definition.workflow.members)) {
      if (!known.has(card)) missing.push({ path: `$.workflow.members.${card}`, rule: 'unknown_card' });
      else if (!Object.hasOwn(participants, name)) missing.push({ path: `$.workflow.members.${card}`, rule: 'not_in_template', member: name });
    }
  }
  if (missing.length) throw order_error('missing_configuration', 409, '本机配置不满足这份定义：{errors}', { errors: describe(missing) }, { missing });
  const revision = sha256(canonical_json({ definition, template, workflow: workflow.revision, members: summary })).slice(0, 16);
  return { revision, snapshot: { template_id: template.id, host: template.host, participants, workflow: { id: workflow.id, revision: workflow.revision, members: definition.workflow.members } } };
}

/** What the CLI and the panel show for one order; the result itself only once the order succeeded. */
function receipt(row) {
  const errors = row.error_detail ? JSON.parse(row.error_detail) : undefined;
  return { order_id: row.order_id, request_id: row.request_id, state: row.state, room_id: row.room_id || null,
    archived: ['succeeded', 'failed'].includes(row.state) && Boolean(row.room_id) && !row.room_deleted,
    ...(row.error_code ? { error_code: row.error_code } : {}), ...(errors ? { errors } : {}),
    ...(row.state === 'succeeded' ? { result_file: RESULT_FILE, result_sha256: row.result_sha256, result: row.result } : {}) };
}

/** The receipt of an order already holding this request ID, or a conflict when its definition or input differ. */
function existing(db, request_id, definition_hash, input_hash) {
  const row = db.prepare('SELECT * FROM orders WHERE request_id=?').get(request_id);
  if (!row) return null;
  if (row.definition_hash !== definition_hash || row.input_hash !== input_hash)
    throw order_error('request_conflict', 409, '请求编号 {id} 已用于另一份定义或输入；新的活请换新编号', { id: request_id });
  return receipt(row);
}

function accepted_fields(body) {
  if (!REQUEST_ID.test(body?.request_id || '')) throw order_error('invalid_request', 400, '请求编号须为 1–80 位字母、数字、点、下划线或连字符');
  const definition = checked_definition(body.definition);
  const input = read_input(definition, body.input_base64);
  return { definition, input, definition_hash: sha256(canonical_json(definition)), input_hash: sha256(canonical_json(input)) };
}

/** Read step: an existing order for this request ID, or the revision a new one must be submitted with. */
export function order_check(home, body) {
  const fields = accepted_fields(body);
  const found = with_ledger(home, db => existing(db, body.request_id, fields.definition_hash, fields.input_hash));
  if (found) return { order: found };
  return { revision: resolve_order(home, fields.definition).revision };
}

/** Write step: accept a new order into the single run slot, under the revision the check returned. */
export function order_submit(home, body, { site = local_site(home) } = {}) {
  const fields = accepted_fields(body);
  if (typeof body.revision !== 'string' || !body.revision) throw order_error('missing_revision', 400, '提交须带预检查返回的 revision');
  return with_ledger(home, db => write_transaction(db, () => {
    const found = existing(db, body.request_id, fields.definition_hash, fields.input_hash);
    if (found) return { order: found };
    const { revision, snapshot } = resolve_order(home, fields.definition);
    if (revision !== body.revision) throw order_error('definition_changed', 409, '模板、工作流或成员配置在预检查后已变化，请重新预检查');
    const active = db.prepare('SELECT order_id FROM orders WHERE active=1').get();
    if (active) throw order_error('order_busy', 409, '本机正在运行订单 {id}，一次只运行一单', { id: active.order_id }, { active_order_id: active.order_id });
    const order_id = `ord_${randomUUID().replaceAll('-', '').slice(0, 16)}`, now = Date.now();
    db.prepare(`INSERT INTO orders (order_id, request_id, definition_hash, input_hash, definition, input, revision, snapshot, site, owner_token,
      state, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?, 'starting', 1, ?, ?)`)
      .run(order_id, body.request_id, fields.definition_hash, fields.input_hash, canonical_json(fields.definition), canonical_json(fields.input),
        revision, JSON.stringify(snapshot), site, `${randomUUID()}${randomUUID()}`, now, now);
    return { order: receipt(db.prepare('SELECT * FROM orders WHERE order_id=?').get(order_id)) };
  }));
}

export function order_status(home, body) {
  if (!ORDER_ID.test(body?.order_id || '')) throw order_error('invalid_request', 400, '订单编号无效');
  const row = with_ledger(home, db => db.prepare('SELECT * FROM orders WHERE order_id=?').get(body.order_id));
  if (!row) throw order_error('not_found', 404, '找不到订单 {id}', { id: body.order_id });
  return { order: receipt(row) };
}

/** The panel's entry: `check`, `submit` and `status`, all for the owner on this computer only. */
export function order_request(home, action, body) {
  if (action === 'check') return order_check(home, body);
  if (action === 'submit') return order_submit(home, body);
  if (action === 'status') return order_status(home, body);
  throw order_error('invalid_request', 404, '接口不存在');
}

function local_site(home) {
  try { return `http://127.0.0.1:${JSON.parse(readFileSync(join(home, 'local-settings.json'), 'utf8')).port || 8765}`; }
  catch { return 'http://127.0.0.1:8765'; }
}

async function room_call(order, path, body, { raw = false } = {}) {
  const response = await site_fetch(`${order.site}/api/rooms/${order.room_id}${path}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Discussion-Token': order.owner_token },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(SITE_TIMEOUT_MS) });
  if (raw && response.ok) return Buffer.from(await response.arrayBuffer());
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}: ${result.error || 'request failed'}`), { status: response.status });
  return result;
}

const workspace_of = (home, order) => join(home, 'orders', order.order_id, 'workspace');
const project_id_of = path => sha256(resolve(path).toLowerCase()).slice(0, 16);

/**
 * Copy the pinned workflow into the order's own project library, refusing a library that changed since acceptance.
 * Nothing else writes this copy before the room exists, so a copy that does not match (an interrupted earlier attempt)
 * is made again; only a fresh copy that still does not match means the library changed.
 */
function place_workflow(home, order, snapshot) {
  const workspace = workspace_of(home, order);
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const store = { service_home: home, project_dir: workspace, project_id: project_id_of(workspace) };
  const directory = workflow_directory(store, snapshot.workflow.id);
  const matches = () => existsSync(directory) && folder_revision(directory) === snapshot.workflow.revision;
  if (!matches()) {
    rmSync(directory, { recursive: true, force: true });
    transfer_workflow(home, store, snapshot.workflow.id, { move: false, overwrite: false });
    if (!matches()) throw Object.assign(new Error('workflow changed after acceptance'), { order_code: 'definition_changed' });
  }
  return { workspace, project_id: store.project_id };
}

/** The room an unconfirmed launch already made, from its journal (keyed like `launch_discussion` does), without launching. */
function journal_room(home, order) {
  const key = sha256(`${order.site}/order-${order.order_id}`);
  try { return JSON.parse(readFileSync(join(home, 'launches', key, 'launch.json'), 'utf8')).room_id || null; }
  catch { return null; }
}

/** The one task message: the checked input as a data block and the delivery contract. */
function task_text(order, definition) {
  const fields = Object.entries(definition.result_fields).map(([name, type]) => `- ${name}: ${type}`).join('\n');
  return t('这是一单自动运行的活「{id}」（订单 {order}），房主不在场。请按本房间的工作流完成：不要提问或等待回答，缺少的信息写明假设后继续。\n\n输入（已校验）：\n```json\n{input}\n```\n\n交付：主持人在最终回答里附上唯一的附件 `result.json`：UTF-8 编码的一个 JSON 对象，不超过 {limit} 字节，下列字段全部必填、不得有其他字段。只有第一份 `result.json` 生效，正文照常写给房主看。\n{fields}',
    { id: definition.id, order: order.order_id, input: JSON.stringify(JSON.parse(order.input), null, 2), limit: ORDER_BYTES, fields });
}

/** Start in the language of this computer's message channels, the same one the members' deliveries use. */
function start_order(home, db, order, options) {
  return with_channel_locale(home, () => start_order_now(home, db, order, options));
}

/** Create the room once (the launch journal makes a retry reuse it), then post the task message once. */
async function start_order_now(home, db, order, options) {
  const snapshot = JSON.parse(order.snapshot), definition = JSON.parse(order.definition);
  if (!order.room_id) {
    const { workspace, project_id } = place_workflow(home, order, snapshot);
    const names = Object.keys(snapshot.participants);
    let launched;
    try {
      launched = await (options.launch || launch_discussion)(home, { site: order.site, entry: 'web', cwd: workspace, token: order.owner_token,
        participants: snapshot.participants, workflow: { id: snapshot.workflow.id, scope: 'project', project_id, members: snapshot.workflow.members },
        room: { title: t('接单 {id} · {order}', { id: definition.id, order: order.order_id }), goal: '', user_request: '', mode: 'free',
          host: snapshot.host, experts: Object.fromEntries(names.map(name => [name, 'cli'])), members: names, submission_id: `order-${order.order_id}` } },
      options.launch_options || {});
    } catch (error) {
      if (error.launch?.stage === 'not_started') return conclude(db, order, 'failed', 'launch_failed', [{ path: 'launch', rule: 'failed', message: error.message }]);
      throw error;
    }
    update_order(db, order.order_id, { room_id: launched.room?.id || launched.room_id });
    order = db.prepare('SELECT * FROM orders WHERE order_id=?').get(order.order_id);
  }
  const posted = await room_call(order, '/messages', { author: '用户', submitted_by: '用户', kind: 'chat',
    text: task_text(order, definition), submission_id: `order-${order.order_id}-task` });
  const message_id = posted.id ?? posted.message?.id;
  if (!Number.isSafeInteger(message_id)) throw new Error('task message receipt has no message ID');
  update_order(db, order.order_id, { first_message_id: message_id, state: 'running' });
}

/** Decide the outcome (with an accepted result, in the same write); the room is archived next and the slot freed after. */
function conclude(db, order, outcome, error_code = null, errors = null, extra = {}) {
  update_order(db, order.order_id, { ...extra, outcome, state: order.room_id ? 'archiving' : outcome, error_code,
    error_detail: errors ? JSON.stringify(errors) : null, ...(order.room_id ? {} : { active: null, finished_at: Date.now() }) });
}

/** The host's answers bound to an execution of the task chain, oldest first, that carry a `result.json`. */
async function result_candidates(order, view, host) {
  const chain_executions = new Set((view.free?.requests || []).filter(item => item.chain_id === order.first_message_id && item.execution_id)
    .map(item => item.execution_id));
  const found = [];
  let after = order.first_message_id;
  for (let page = 0; page < 50; page += 1) {
    const { messages = [] } = await room_call(order, `/messages?after=${after}`);
    if (!messages.length) break;
    for (const message of messages) {
      if (message.author !== host || !message.execution_id || message.proactive || message.withdrawn || !chain_executions.has(message.execution_id)) continue;
      const files = (message.attachments || []).filter(item => item.file_name === RESULT_FILE);
      if (files.length) found.push({ message, files });
    }
    after = messages.at(-1).id;
  }
  return found;
}

/** Watch the room: accept the first result, or end on timeout, a stopped room, or a room left idle without one. */
async function watch_order(home, db, order, now) {
  const snapshot = JSON.parse(order.snapshot), definition = JSON.parse(order.definition);
  if (now - order.created_at > RUN_LIMIT_MS) return conclude(db, order, 'failed', 'execution_timeout');
  const view = await room_call(order, '');
  if (view.archived) return conclude(db, order, 'failed', 'room_stopped');
  const [first] = await result_candidates(order, view, snapshot.host);
  if (first) {
    if (first.files.length !== 1) return conclude(db, order, 'failed', 'invalid_result', [{ path: '$', rule: 'single_result_file' }]);
    const bytes = await room_call(order, `/attachments/${first.files[0].id}/content`, undefined, { raw: true });
    const digest = sha256(bytes);
    if (bytes.length !== first.files[0].size || digest !== first.files[0].sha256)
      return conclude(db, order, 'failed', 'invalid_result', [{ path: '$', rule: 'attachment_mismatch' }]);
    try { read_fields(bytes, definition.result_fields, 'invalid_result'); }
    catch (error) { return conclude(db, order, 'failed', 'invalid_result', error.errors); }
    // The host's own text is kept (and later written out) as accepted; its hash is of exactly those UTF-8 bytes.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return conclude(db, order, 'succeeded', null, null, { result: text, result_sha256: sha256(Buffer.from(text, 'utf8')), result_message_id: first.message.id });
  }
  const requests = view.free?.requests || [];
  const busy = view.free?.queued_messages?.busy || view.free?.queued_messages?.items?.length || requests.some(item => !FINISHED_REQUESTS.has(item.status));
  if (busy) { if (order.idle_since) update_order(db, order.order_id, { idle_since: null }); return; }
  if (!order.idle_since) return update_order(db, order.order_id, { idle_since: now });
  if (now - order.idle_since < IDLE_GRACE_MS) return;
  const failed = requests.some(item => item.status === 'failed');
  return conclude(db, order, 'failed', failed ? 'execution_failed' : 'invalid_result', failed ? null : [{ path: '$', rule: 'no_result' }]);
}

/** Archive (which stops dispatch), confirm it stopped working, then record the final state and free the slot. */
async function archive_order(db, order) {
  let view = await room_call(order, '');
  if (!view.archived) {
    await room_call(order, '/archive', { actor: '用户' });
    view = await room_call(order, '');
    if (!view.archived) return;
  }
  if ((view.free?.executions || []).some(item => RUNNING_EXECUTIONS.has(item.status))) return;
  update_order(db, order.order_id, { state: order.outcome, active: null, finished_at: Date.now() });
}

/** Whether the order's room itself no longer exists (a 404 from one of its attachments does not mean that). */
async function room_gone(order) {
  try { await room_call(order, ''); return false; }
  catch (error) { return error.status === 404; }
}

/**
 * Advance the active order by one step; called by the resident service on its polling loop. A step that fails for an
 * unclear reason (site unreachable, a receipt that did not arrive) is left for the next call, which repeats it under
 * the same submission IDs.
 */
export async function advance_orders(home, options = {}) {
  if (!existsSync(join(home, 'orders', 'ledger.sqlite3'))) return null;
  const now = (options.now || Date.now)();
  return with_ledger_async(home, async db => {
    const order = db.prepare(`SELECT * FROM orders WHERE active=1 AND state IN (${ACTIVE_STATES.map(() => '?').join(',')})`).get(...ACTIVE_STATES);
    if (!order) return null;
    try {
      if (order.state === 'starting') {
        if (now - order.created_at <= RUN_LIMIT_MS) await start_order(home, db, order, options);
        else {
          // A room the launch made without our knowing its ID is still archived, not left behind.
          const room_id = order.room_id || journal_room(home, order);
          if (room_id && !order.room_id) update_order(db, order.order_id, { room_id });
          conclude(db, { ...order, room_id }, 'failed', room_id ? 'execution_timeout' : 'launch_failed');
        }
      } else if (order.state === 'running') await watch_order(home, db, order, now);
      else await archive_order(db, order);
    } catch (error) {
      if (error.order_code) conclude(db, order, 'failed', error.order_code);
      // The room is gone (destroyed by the owner): nothing is left to archive or watch, so end the order and free the slot.
      else if (error.status === 404 && order.room_id && await room_gone(order)) update_order(db, order.order_id, { room_deleted: 1, active: null, finished_at: Date.now(),
        ...(order.state === 'archiving' ? { state: order.outcome } : { state: 'failed', outcome: 'failed', error_code: 'room_deleted' }) });
      else options.log?.(`order ${order.order_id}: ${error.message}`);
    }
    return order.order_id;
  });
}
