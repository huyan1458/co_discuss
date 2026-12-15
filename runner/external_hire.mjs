/** Borrow one external member without registering the relay as a paired site. */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { create_invite, local_room } from './external_gateway.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';
import { connect_external_only } from './relay_channel.mjs';
import { command_keys, relay_cipher, seal } from './remote_launch.mjs';

const RESERVE_MS = 120000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const REQUEST_MS = 15000;
const leases = new Map();

function refused(status = 403, code) {
  if (code === 'daily_limit') return Object.assign(new Error(t('今日额度已用完')), { status, code });
  return Object.assign(new Error(status === 429 ? t('外部专家暂时满员') : t('外部租约验证失败')), { status });
}

function service_url(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || !/^\/o\/[a-f0-9]{32}\/[\w-]{43}\/?$/.test(url.pathname)) throw refused();
  return url;
}

async function send(fetcher, url, body) {
  for (let attempt = 0; ; attempt++) {
    let response, result;
    try {
      response = await fetcher(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      result = await response.json();
    } catch {
      if (!attempt) continue;
      throw refused(503);
    }
    if (!attempt && response.status >= 500) continue;
    if (!response.ok) throw Object.assign(refused(response.status, result.error), { code: result.error, retry_after_sec: result.retry_after_sec });
    return result;
  }
}

function new_lease(ticket, room_id, expected_pubkey) {
  const { lease_id: id, relay_token: token } = ticket;
  const until = Number(/^(\d{10})\.[a-f0-9]{64}$/.exec(token)?.[1]);
  if (!(until * 1000 >= ticket.deadline) || leases.has(id)) throw refused();
  const controller = new AbortController();
  const lease = { site: ticket.relay_url, link: { id, ...command_keys() }, token, until, room_id, expected_pubkey,
    signal: controller.signal, registry: { invites: {}, externals: {}, seen: new Map() }, deadline: ticket.deadline };
  let timer;
  lease.live = () => leases.get(id) === lease && Date.now() < lease.deadline;
  lease.close = () => {
    if (leases.get(id) !== lease) return;
    leases.delete(id);
    clearTimeout(timer);
    lease.registry = null;
    lease.token = null;
    lease.link.private_key = null;
    lease.link.sign_private_key = null;
    controller.abort();
    lease.release?.().catch(() => {});
    const seat = lease.seat;
    lease.seat = null;
    return seat?.('POST', { action: 'revoke', invite_version: lease.version }).catch(() => {});
  };
  const schedule = () => {
    clearTimeout(timer);
    if (!lease.live()) return lease.close();
    timer = setTimeout(schedule, Math.min(MAX_TIMER_MS, lease.deadline - Date.now()));
  };
  lease.activate = seconds => {
    if (!lease.live()) throw refused();
    lease.deadline = Math.min(seconds, until) * 1000;
    schedule();
  };
  lease.check = async () => {
    if (!lease.live()) return;
    const seat = await lease.seat('GET').catch(() => null);
    if (!lease.live()) return;
    if (seat?.status !== 200 || seat.body?.status !== 'active' || seat.body.invite_version !== lease.version) lease.close();
    else if (lease.ready && seat.body.expires_at * 1000 < lease.deadline) lease.activate(seat.body.expires_at);
  };
  leases.set(id, lease);
  schedule();
  return lease;
}

async function dispatch(lease, ticket, invite, call) {
  const lease_id = ticket.lease_id;
  const { private_key, public_key, sign_public_key } = lease.link;
  const key = await relay_cipher(private_key, ticket.enc_pubkey);
  const payload = { invite_code: invite.code, fp: invite.machine.fingerprint, room_id: invite.room_id, lease_id };
  const envelope = await seal(key, payload, 'external-hire:' + lease_id);
  if (!lease.live()) throw refused();
  const result = await call('lease-activate', { lease_id, public_key, sign_public_key, envelope });
  if (!lease.live() || result.lease_id !== lease_id || result.state !== 'active' || !lease.binding
      || result.expires_at !== lease.binding.expires_at * 1000) throw refused();
  const activated = await lease.seat('POST', { ...lease.binding, action: 'activate' });
  if (activated.status !== 200) throw refused();
  lease.activate(lease.binding.expires_at);
  lease.ready = true;
}

/** Reserve on the trusted service origin and keep the external-only socket in this process. */
export async function hire_external(home, { service, code, room_id, token, level = 'discuss', folders }, deps = {}) {
  const url = service_url(service), client_nonce = randomBytes(32).toString('base64url');
  const call = (action, fields = {}) => send(deps.fetcher ?? fetch, url.href.replace(/\/$/, '') + '/api',
    { action, code, client_nonce, ...fields });
  deps.on_stage?.('reserve');
  const ticket = await call('lease-reserve');
  if (ticket.client_nonce !== client_nonce || ticket.relay_url !== url.origin || !ticket.expected_pubkey
      || !/^[a-f0-9]{32}_[a-f0-9]{32}$/.test(ticket.lease_id) || !ticket.lease_id.startsWith(url.pathname.split('/')[2] + '_')
      || !Number.isSafeInteger(ticket.deadline) || ticket.deadline <= Date.now() || ticket.deadline > Date.now() + RESERVE_MS) throw refused();
  const lease = new_lease(ticket, room_id, ticket.expected_pubkey);
  lease.release = () => call('lease-release', { lease_id: ticket.lease_id });
  try {
    deps.on_stage?.('connect');
    const invite = await create_invite(home, { room_id, token, level, folders }, { lease, fetcher: deps.local_fetch });
    if (!lease.live()) throw refused();
    await connect_external_only(home, lease, { Socket: deps.Socket, fetcher: deps.local_fetch });
    deps.on_stage?.('checkin');
    await dispatch(lease, ticket, invite, call);
    if (!lease.live()) throw refused();
    return { lease_id: ticket.lease_id, member_id: invite.member_id, expert: ticket.expert, expires_at: lease.deadline, revoke: lease.close };
  } catch (error) {
    lease.close();
    throw error;
  }
}

const QUEUE_MS = 90000;
const directory = home => join(home, 'external', 'hire-requests');
// The page names its request so it can read the stage while waiting (`room-invite` with `progress`); stages in order.
const HIRE_ID = /^[a-f0-9]{32}$/;
export const HIRE_STAGES = ['queued', 'reserve', 'connect', 'checkin'];

/**
 * What a personal code would borrow, before any place is held (`lease-preview` on the lender): `{ expert: { name, model,
 * minutes }, full?, retry_after_sec? }`. A refusal carries its HTTP status and code for the page, as `queue_hire` does.
 */
export async function preview_hire({ service, code }, deps = {}) {
  const url = service_url(service);
  let result;
  try { result = await send(deps.fetcher ?? fetch, url.href.replace(/\/$/, '') + '/api', { action: 'lease-preview', code }); }
  catch (error) {
    const retry = Number.isSafeInteger(error.retry_after_sec) && error.retry_after_sec > 0 ? { retry_after_sec: error.retry_after_sec } : {};
    throw Object.assign(error, { code: error.code || 'hire_failed', http_status: error.status || 503, details: retry });
  }
  const expert = result?.expert || {};
  const retry = Number.isSafeInteger(result?.retry_after_sec) && result.retry_after_sec > 0 ? { retry_after_sec: result.retry_after_sec } : {};
  return { expert: { name: String(expert.name || ''), model: String(expert.model || ''), minutes: Number(expert.minutes) || 0 },
    ...(result?.full ? { full: true, ...retry } : {}) };
}

/** The stage a named borrowing request has reached: `{ stage }`, one of HIRE_STAGES, or null once it is over or unknown. */
export function hire_progress(home, hire_id, room_id) {
  if (typeof hire_id !== 'string' || !HIRE_ID.test(hire_id) || !room_id) return { stage: null };
  const path = join(directory(home), hire_id + '.progress');
  try {
    if (!lstatSync(join(home, 'external')).isDirectory() || !lstatSync(directory(home)).isDirectory()
        || !lstatSync(path).isFile()) return { stage: null };
    const entry = JSON.parse(readFileSync(path, 'utf8'));
    if (entry.room_id === room_id && HIRE_STAGES.includes(entry.stage)) return { stage: entry.stage };
  } catch { /* Not started yet, or over. */ }
  return { stage: null };
}

/** Hand a local owner request to the long-lived runner, never persist the room credential. */
export async function queue_hire(home, input) {
  service_url(input.service);
  const dir = directory(home);
  const named = typeof input.hire_id === 'string' && HIRE_ID.test(input.hire_id) && !['request', 'running', 'reply', 'progress'].some(kind => existsSync(join(dir, `${input.hire_id}.${kind}`)));
  const id = named ? input.hire_id : randomBytes(16).toString('hex');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const request = join(dir, id + '.request'), reply = join(dir, id + '.reply');
  const until = Date.now() + QUEUE_MS;
  try {
    atomic_json(join(dir, id + '.progress'), { room_id: input.room_id, stage: 'queued', at: Date.now() });
    atomic_json(request, { input, until });
    while (Date.now() < until) {
      if (!existsSync(reply)) { await delay(150); continue; }
      const result = JSON.parse(readFileSync(reply, 'utf8'));
      if (result.error) {
        const retry = Number.isSafeInteger(result.retry_after_sec) && result.retry_after_sec > 0
          ? { retry_after_sec: result.retry_after_sec } : {};
        throw Object.assign(refused(result.status, result.error), { code: result.error, http_status: result.status, details: retry, ...retry });
      }
      return result;
    }
    throw refused(504);
  } finally {
    rmSync(request, { force: true });
    rmSync(reply, { force: true });
    rmSync(join(dir, id + '.progress'), { force: true });
  }
}

async function serve_request(home, path, signal) {
  const pending = path + '.request', running = path + '.running';
  try { renameSync(pending, running); } catch { return; }
  try {
    const { input, until } = JSON.parse(readFileSync(running, 'utf8'));
    rmSync(running);
    if (Date.now() >= until || signal?.aborted) return;
    const room = local_room(home, input.room_id);
    if (!room) throw refused();
    const { revoke, ...result } = await hire_external(home, { ...input, token: room.token },
      { on_stage: stage => atomic_json(path + '.progress', { room_id: room.id, stage, at: Date.now() }) });
    if (Date.now() >= until || signal?.aborted) return revoke();
    atomic_json(path + '.reply', result);
  } catch (error) {
    atomic_json(path + '.reply', { error: error.code || 'hire_failed', status: error.status || 503, retry_after_sec: error.retry_after_sec });
  } finally { rmSync(running, { force: true }); }
}

/** Accept short-lived CLI and page requests in the service process. */
export function serve_hires(home, signal) {
  const dir = directory(home);
  const timer = setInterval(() => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!/^[a-f0-9]{32}\.(request|running|reply|progress)$/.test(file)) continue;
      const path = join(dir, file);
      if (file.endsWith('.request')) serve_request(home, path.slice(0, -8), signal).catch(() => {});
      else if (Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > QUEUE_MS) rmSync(path, { force: true });
    }
  }, 300);
  timer.unref();
  signal?.addEventListener('abort', () => {
    clearInterval(timer);
    for (const lease of leases.values()) lease.close();
  }, { once: true });
}
