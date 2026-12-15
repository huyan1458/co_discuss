/** Borrow one external member without registering the relay as a paired site. */
import { randomBytes } from 'node:crypto';

import pkg from '../package.json' with { type: 'json' };
import { create_invite, verify_signature } from './external_gateway.mjs';
import { t } from './i18n.mjs';
import { connect_external_only } from './relay_channel.mjs';
import { command_keys, relay_cipher, seal } from './remote_launch.mjs';

const RESERVE_SECONDS = 120;
const MAX_TIMER_MS = 2 ** 31 - 1;
const REQUEST_MS = 15000;
const leases = new Map();

function refused(status = 403) {
  return Object.assign(new Error(status === 429 ? t('外部专家暂时满员') : t('外部租约验证失败')), { status });
}

function origin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw refused();
  return url.origin;
}

async function post(fetcher, url, body) {
  const result = await fetcher(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!result.ok) throw refused(result.status);
  return result;
}

// Signed JSON uses fixed field order, including the coordinate order inside every public JWK.
async function point(value) {
  if (value?.kty !== 'EC' || value.crv !== 'P-256' || value.d !== undefined) throw refused();
  const { kty, crv, x, y } = value;
  if (![x, y].every(part => typeof part === 'string' && /^[\w-]{43}$/.test(part))) throw refused();
  const key = { kty, crv, x, y };
  await crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return key;
}

async function verify_ticket(ticket, nonce, root) {
  const { lease_id, expires_at, node_cert, lease_attestation: att } = ticket;
  const { node_id, not_before, not_after } = node_cert;
  const now = Math.floor(Date.now() / 1000);
  if (![expires_at, not_before, not_after].every(Number.isSafeInteger) || not_before > now || not_after < expires_at
      || expires_at <= now || expires_at > now + RESERVE_SECONDS || typeof node_id !== 'string' || !node_id
      || typeof lease_id !== 'string' || !/^[\w-]{1,80}$/.test(lease_id) || att.lease_id !== lease_id
      || att.client_nonce !== nonce || att.expires_at !== expires_at) throw refused();
  const node_enc_pubkey = await point(node_cert.node_enc_pubkey);
  const node_sign_pubkey = await point(node_cert.node_sign_pubkey);
  const cert = { node_id, node_enc_pubkey, node_sign_pubkey, not_before, not_after };
  if (!await verify_signature(root, node_cert.sig, JSON.stringify(cert))) throw refused();
  const lease_sign_pubkey = await point(att.lease_sign_pubkey);
  const signed = { lease_id, client_nonce: nonce, lease_sign_pubkey, expires_at };
  if (!await verify_signature(node_sign_pubkey, att.sig, JSON.stringify(signed))) throw refused();
  return { node_enc_pubkey, lease_sign_pubkey };
}

function new_lease(ticket, room_id, expected_pubkey) {
  const { lease_id: id, relay_token: token } = ticket;
  const until = Number(/^(\d{10})\.[a-f0-9]{64}$/.exec(token)?.[1]);
  if (!(until >= ticket.expires_at) || leases.has(id) || !ticket.reserve_token) throw refused();
  const controller = new AbortController();
  const lease = { site: origin(ticket.relay_url), link: { id, ...command_keys() }, token, until, room_id, expected_pubkey,
    signal: controller.signal, registry: { invites: {}, externals: {}, seen: new Map() }, deadline: ticket.expires_at * 1000 };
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
    else if (seat.body.expires_at * 1000 < lease.deadline) lease.activate(seat.body.expires_at);
  };
  leases.set(id, lease);
  schedule();
  return lease;
}

async function dispatch(lease, ticket, invite, node_key, send) {
  const { lease_id, reserve_token } = ticket;
  const { private_key, public_key, sign_public_key } = lease.link;
  const key = await relay_cipher(private_key, node_key);
  const payload = { invite_code: invite.code, fp: invite.machine.fingerprint, room_id: invite.room_id, lease_id };
  const envelope = await seal(key, payload, 'external-hire:' + lease_id);
  if (!lease.live()) throw refused();
  await send({ lease_id, reserve_token, public_key, sign_public_key, envelope });
}

/** Reserve, verify, open a pinned local seat and dispatch only its ciphertext. Returns a revocable handle. */
export async function hire_external(home, { gateway, code, room_id, token, level = 'discuss', folders }, deps = {}) {
  const site = origin(gateway), fetcher = deps.fetcher ?? fetch;
  let root;
  try { root = await point(JSON.parse(process.env.CODISCUSS_OFFICIAL_ROOT_PUBKEY)); }
  catch { throw refused(); }
  const client_nonce = randomBytes(32).toString('base64url');
  const result = await post(fetcher, site + '/api/reserve', { code, client_nonce, client_version: pkg.version });
  const ticket = await result.json();
  let keys;
  try { keys = await verify_ticket(ticket, client_nonce, root); } catch { throw refused(); }
  const lease = new_lease(ticket, room_id, keys.lease_sign_pubkey);
  try {
    const invite = await create_invite(home, { room_id, token, level, folders }, { lease, fetcher: deps.local_fetch });
    if (!lease.live()) throw refused();
    await connect_external_only(home, lease, { Socket: deps.Socket, fetcher: deps.local_fetch });
    await dispatch(lease, ticket, invite, keys.node_enc_pubkey, body => post(fetcher, site + '/api/dispatch', body));
    if (!lease.live()) throw refused();
    return { lease_id: ticket.lease_id, member_id: invite.member_id, revoke: lease.close };
  } catch (error) {
    lease.close();
    throw error;
  }
}
