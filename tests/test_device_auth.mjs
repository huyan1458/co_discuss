import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { device_totp, totp_computer_proof, update_pairing_origins, device_command, machine_fingerprint, open_signed_request, totp_passkey_challenge, totp_pairing_proof, raw_point, revoke_device, signed_device_list, regenerate_totp } from '../runner/device_auth.mjs';
import { bind_machine, save_site_connection } from '../runner/discussion_local.mjs';
import { phone_link } from '../runner/discussion_service.mjs';
import { invite_site_state } from '../runner/external_gateway.mjs';
import { start_relay_channels } from '../runner/relay_channel.mjs';
import { keyed_links, machine_link, machine_links, relay_cipher, relay_commands, seal, unseal } from '../runner/remote_launch.mjs';
import { guard_remote_request } from '../runner/remote_policy.mjs';
import { verify_assertion, verify_registration } from '../runner/webauthn.mjs';
import { site_json, start_python_site, temp_home } from './external_harness.mjs';
import { software_device, software_passkey } from './passkey_authenticator.mjs';

const SITE = 'https://codiscuss.pages.dev', MACHINE = 'machine-1';

function home_dir(t) {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-devices-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

/** What a phone sends after scanning: proof of the code for its key, and the passkey it created for the same pairing. */
function pairing_request(code, device, passkey, machine = MACHINE) {
  return { public_key: device.public_key, label: 'iPhone · Safari', proof: totp_pairing_proof(code, machine, device.public_key),
    passkey: passkey.create(totp_passkey_challenge(code, device.public_key), SITE) };
}

/** Pair a fresh software device at the computer, with its passkey, as a phone does after scanning the code. */
async function paired_device(home) {
  const device = await software_device(MACHINE), passkey = software_passkey('codiscuss.pages.dev');
  const { code } = regenerate_totp(home, { site: SITE });
  const answer = await device_command(home, { site: SITE, machine_id: MACHINE, device_id: null }, 'device-pair', pairing_request(code, device, passkey));
  assert.equal(answer.status, 200, answer.body.error);
  return Object.assign(device, { passkey });
}

test('an alternate HTTPS origin scopes registration, assertions and revocation', async t => {
  const home = home_dir(t), origin = 'https://proxy.example:8443';
  const device = await software_device(MACHINE), key = software_passkey('proxy.example');
  const command = (action, payload) => device_command(home, { site: SITE, machine_id: MACHINE, device_id: device.id }, action, payload);
  for (const invalid of ['http://proxy.example', origin + '/path', origin + '?x', origin + '#x', 'https://u@proxy.example']) {
    assert.throws(() => update_pairing_origins(home, SITE, 'add', invalid));
  }
  assert.throws(() => device_totp(home, { site: SITE }, { action: "regenerate", origin }));
  const register = async (chosen, claimed) => {
    const { code, url } = device_totp(home, { site: SITE }, { action: "regenerate", origin: chosen });
    assert.ok(url.startsWith(chosen + '/#pair='));
    return command('device-pair', { ...pairing_request(code, device, key),
      passkey: key.create(totp_passkey_challenge(code, device.public_key), claimed) });
  };
  assert.equal((await register(SITE, origin)).status, 400);
  assert.deepEqual(update_pairing_origins(home, SITE, 'add', 'https://PROXY.example:8443/').origins, [SITE, origin]);
  const pair = await register(origin, origin);
  assert.equal(pair.status, 200, pair.body.error);
  const challenge = async () => (await command('passkey-challenge', { purpose: 'unlock' })).body;
  const answer = (item, claimed) => command('device-unlock', { challenge_id: item.challenge_id, assertion: key.get(item.challenge, claimed) });
  assert.equal((await answer(await challenge(), 'https://proxy.example')).status, 400);
  const item = await challenge();
  assert.equal(item.rp_id, 'proxy.example');
  assert.equal((await answer(item, origin)).status, 200);
  const pending = await challenge();
  update_pairing_origins(home, SITE, 'remove', origin);
  assert.equal((await answer(pending, origin)).status, 400);
  assert.equal((await command('passkey-challenge', { purpose: 'unlock' })).status, 400);
});

test('suffix pairing uses the actual RP, respects ports and revokes only uncovered origins', async t => {
  const home = home_dir(t), base = 'https://example.com', child = 'https://a.example.com', other = 'https://b.a.example.com:9443';
  const rule = (action, origin, suffix = false) => update_pairing_origins(home, SITE, action, origin, suffix);
  const invite = origin => device_totp(home, { site: SITE }, { action: "regenerate", origin });
  async function register(origin, existing = invite(origin)) {
    const device = await software_device(MACHINE), key = software_passkey(new URL(origin).hostname);
    const cmd = (action, payload) => device_command(home, { site: SITE, machine_id: MACHINE, device_id: device.id }, action, payload);
    const pair = await cmd('device-pair', { ...pairing_request(existing.code, device, key),
      passkey: key.create(totp_passkey_challenge(existing.code, device.public_key), origin) });
    return { pair, unlock: async () => {
      const opts = await cmd('passkey-challenge', { purpose: 'unlock' });
      if (opts.status !== 200) return opts.status;
      assert.equal(opts.body.rp_id, new URL(origin).hostname);
      return (await cmd('device-unlock', { challenge_id: opts.body.challenge_id, assertion: key.get(opts.body.challenge, origin) })).status;
    } };
  }
  rule('add', base);
  assert.throws(() => invite(child));
  rule('add', base, true);
  for (const denied of ['https://badexample.com', 'http://a.example.com']) assert.throws(() => invite(denied));
  const root = await register(base), retained = await register(child), nested = await register(other);
  for (const phone of [root, retained, nested]) {
    assert.equal(phone.pair.status, 200);
    assert.equal(await phone.unlock(), 200);
  }
  rule('add', child);
  rule('remove', child);
  assert.equal(await retained.unlock(), 200);
  rule('add', child);
  const retained_code = invite(child);
  rule('remove', base);
  assert.equal(await root.unlock(), 400);
  assert.equal(await nested.unlock(), 400);
  assert.equal(await retained.unlock(), 200);
  assert.equal((await register(child, retained_code)).pair.status, 200);
  rule('add', base + ':443', true);
  invite(child);
  assert.throws(() => invite(other));
  rule('add', base + ':9443', true);
  assert.equal((await register(other, retained_code)).pair.status, 400);
  invite(other);
  assert.throws(() => invite('https://b.example.com:9444'));
});

test('passkey checks accept a verified user and refuse wrong sites, challenges, missing verification and copied counters', async () => {
  const rp = { origin: SITE, rp_id: 'codiscuss.pages.dev' };
  const passkey = software_passkey(rp.rp_id);
  const kept = verify_registration(passkey.create('challenge-1', SITE), { challenge: 'challenge-1', ...rp });
  assert.equal(kept.id, passkey.id);
  assert.throws(() => verify_registration(passkey.create('challenge-1', 'https://evil.pages.dev'), { challenge: 'challenge-1', ...rp }), /其他网站/);
  assert.throws(() => verify_registration(passkey.create('old', SITE), { challenge: 'challenge-1', ...rp }), /挑战/);
  assert.throws(() => verify_registration(passkey.create('challenge-1', SITE, { flags: 0x41 }), { challenge: 'challenge-1', ...rp }), /验证身份/);
  kept.sign_count = await verify_assertion(passkey.get('challenge-2', SITE), kept, { challenge: 'challenge-2', ...rp });
  assert.equal(kept.sign_count, 1);
  const replay = passkey.get('challenge-3', SITE);
  kept.sign_count = await verify_assertion(replay, kept, { challenge: 'challenge-3', ...rp });
  await assert.rejects(verify_assertion(replay, kept, { challenge: 'challenge-3', ...rp }), /计数异常/, 'a counter that did not grow is refused');
  const forged = { ...passkey.get('challenge-4', SITE), signature: passkey.get('other', SITE).signature };
  await assert.rejects(verify_assertion(forged, kept, { challenge: 'challenge-4', ...rp }), /签名无效/);
});

test('a browser pairs only with a live code shown at the computer, with a passkey made for that pairing', async t => {
  const home = home_dir(t);
  const device = await software_device(), stranger = await software_device(), passkey = software_passkey('codiscuss.pages.dev');
  const { code, url } = device_totp(home, { site: SITE, fingerprint: 'f'.repeat(32) });
  assert.match(url, /#pair=\d{6}&fp=f{32}$/, 'the QR link carries the computer key fingerprint');
  const context = { site: SITE, machine_id: MACHINE, device_id: null };
  for (let attempt = 0; attempt < 5; attempt++) {
    const wrong = await device_command(home, context, 'device-pair', pairing_request('AAAAAAAAAAAA', stranger, passkey));
    assert.equal(wrong.status, 400);
  }
  const late = await device_command(home, context, 'device-pair', pairing_request(code, device, passkey));
  assert.match(late.body.error, /已锁定|Too many 2FA attempts/, 'five wrong proofs lock pairing');
  const lock = device_totp(home, { site: SITE }).locked_until - Date.now();
  assert.ok(lock > 295000 && lock <= 300000);
  // A proof made for another computer, or a passkey made for another pairing, does not pair.
  const fresh = regenerate_totp(home, { site: SITE }).code;
  assert.equal((await device_command(home, context, 'device-pair', pairing_request(fresh, device, passkey, 'other-machine'))).status, 400);
  const elsewhere = { ...pairing_request(fresh, device, passkey), passkey: passkey.create(totp_passkey_challenge('BBBBBBBBBBBB', device.public_key), SITE) };
  assert.match((await device_command(home, context, 'device-pair', elsewhere)).body.error, /挑战/);
});

test('pairing without a passkey needs the computer to allow it for that code; such a device is never asked to unlock', async t => {
  const home = home_dir(t);
  const device = await software_device(MACHINE), passkey = software_passkey('codiscuss.pages.dev');
  const context = { site: SITE, machine_id: MACHINE, device_id: null };
  // The page alone cannot decide to go without a passkey: an ordinary code refuses it and stays usable.
  const { passkey: skipped, ...plain } = pairing_request(regenerate_totp(home, { site: SITE }).code, device, passkey);
  assert.equal((await device_command(home, context, 'device-pair', plain)).body.need, 'passkey');
  const { passkey: missing, ...without } = pairing_request(regenerate_totp(home, { site: SITE, without_passkey: true }).code, device, passkey);
  assert.equal((await device_command(home, context, 'device-pair', { ...without, proof: totp_pairing_proof('AAAAAAAAAAAA', MACHINE, device.public_key) })).status, 400, 'the code is still required');
  const answer = await device_command(home, context, 'device-pair', without);
  assert.equal(answer.status, 200, answer.body.error);
  const file = join(home, 'devices.json'), registry = JSON.parse(readFileSync(file, 'utf8'));
  registry.devices[device.id].unlocked_until = Date.now() - 1;
  writeFileSync(file, JSON.stringify(registry));
  assert.equal((await open_signed_request(home, 'nopk-1', await device.seal('nopk-1', { action: 'settings' }), MACHINE)).device_id, device.id);
  registry.devices[device.id].expires_at = Date.now() - 1;
  writeFileSync(file, JSON.stringify(registry));
  await assert.rejects(open_signed_request(home, 'nopk-2', await device.seal('nopk-2', { action: 'settings' }), MACHINE), error => error.need === 'pairing');
});

test('no relayed action can start a pairing: new devices are added only at the computer', async t => {
  const home = home_dir(t);
  const device = await paired_device(home);
  for (const action of ['device-totp', 'passkey-options', 'passkey-register']) {
    assert.equal((await device_command(home, { site: SITE, machine_id: MACHINE, device_id: device.id }, action, {})).status, 404, action);
  }
});

test('the website gets a device list signed by the computer, and a change is sent at once', async t => {
  const { generateKeyPairSync } = await import('node:crypto');
  const home = home_dir(t);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const link = { id: MACHINE, sign_private_key: privateKey.export({ format: 'jwk' }) };
  let synced = 0;
  const device = await software_device(MACHINE), passkey = software_passkey('codiscuss.pages.dev');
  const { code } = regenerate_totp(home, { site: SITE });
  await device_command(home, { site: SITE, machine_id: MACHINE, device_id: null, on_change: () => { synced += 1; } }, 'device-pair', pairing_request(code, device, passkey));
  assert.equal(synced, 1);
  const { body, signature } = await signed_device_list(home, link);
  const key = await crypto.subtle.importKey('jwk', publicKey.export({ format: 'jwk' }), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(signature, 'base64url'), new TextEncoder().encode(body)));
  const list = JSON.parse(body);
  assert.deepEqual(list.devices.map(item => [item.id, item.x]), [[device.id, device.public_key.x]]);
  assert.ok(!body.includes('passkey') && !body.includes('label'), 'only keys and expiry leave the computer');
  // External members' keys join the same signed list, marked so the website lets them through for relayed requests only.
  const external = { id: 'e'.repeat(32), x: 'X'.repeat(43), y: 'Y'.repeat(43), room: 'room1', expires_at: Date.now() + 1000 };
  const merged = JSON.parse((await signed_device_list(home, link, Date.now(), [external])).body).devices;
  assert.deepEqual(merged.at(-1), { ...external, kind: 'external' });
  assert.equal(merged.filter(item => item.kind === 'external').length, 1, 'devices stay unmarked');
});

test('a request carrying an external member\'s key is never opened as a device request, even beside a device signature', async t => {
  const home = home_dir(t);
  const device = await paired_device(home);
  const sealed = await device.seal('ext-1', { action: 'settings' });
  await assert.rejects(open_signed_request(home, 'ext-1', { ...sealed, external_id: device.id }), /外部成员/);
  const { device_id, ...unsigned } = sealed;
  await assert.rejects(open_signed_request(home, 'ext-2', { ...unsigned, external_id: device.id }), /外部成员/);
});

test('only a paired device\'s signed request is opened; an unpaired browser may only pair', async t => {
  const home = home_dir(t);
  const device = await paired_device(home), stranger = await software_device();
  const open = (id, sealed) => open_signed_request(home, id, sealed, MACHINE);
  const opened = await open('id-1', await device.seal('id-1', { action: 'settings' }));
  assert.equal(opened.device_id, device.id);
  await assert.rejects(open('id-2', await device.seal('id-other', { action: 'settings' })), /签名无效/, 'a signature for another id');
  const tampered = await device.seal('id-3', { action: 'settings' });
  await assert.rejects(open('id-3', { ...tampered, body: tampered.body.replace('settings', 'launch') }), /签名无效/);
  await assert.rejects(open('id-4', await stranger.seal('id-4', { action: 'settings' })), /未配对/);
  await assert.rejects(open('id-5', { body: JSON.stringify({ action: 'settings' }) }), /还没有与电脑配对/);
  assert.equal((await open('id-6', { body: JSON.stringify({ action: 'device-pair' }) })).device_id, null);
  await assert.rejects(open('id-7', { action: 'settings', payload: {} }), /请更新网页/, 'an old unsigned page is refused');
  // A request signed for one paired computer is refused by another.
  await assert.rejects(open_signed_request(home, 'id-9', await device.seal('id-9', { action: 'settings' }), 'other-machine'), /另一台电脑/);
  // A revoked device is refused at once.
  await device_command(home, { site: SITE, device_id: device.id }, 'device-revoke', { device_id: device.id });
  await assert.rejects(open('id-8', await device.seal('id-8', { action: 'settings' })), /未配对或已被撤销/);
});

test('a paired device works for a day after its passkey confirms, then asks again before anything but unlocking', async t => {
  const home = home_dir(t);
  const device = await paired_device(home);
  const context = { site: SITE, machine_id: MACHINE, device_id: device.id };
  const signed = async (id, action) => open_signed_request(home, id, await device.seal(id, { action }), MACHINE);
  // Pairing was confirmed with the passkey, so the device starts unlocked.
  await signed('unlock-01', 'settings');
  // A day later it is locked: only the passkey steps get through.
  const file = join(home, 'devices.json'), registry = JSON.parse(readFileSync(file, 'utf8'));
  registry.devices[device.id].unlocked_until = Date.now() - 1;
  writeFileSync(file, JSON.stringify(registry));
  await assert.rejects(signed('unlock-02', 'settings'), error => error.need === 'unlock');
  await assert.rejects(signed('unlock-03', 'device-revoke'), error => error.need === 'unlock');
  await signed('unlock-04', 'passkey-challenge');
  const challenge = (await device_command(home, context, 'passkey-challenge', { purpose: 'unlock' })).body;
  const unlocked = await device_command(home, context, 'device-unlock', { challenge_id: challenge.challenge_id, assertion: device.passkey.get(challenge.challenge, SITE) });
  assert.equal(unlocked.status, 200, unlocked.body.error);
  assert.ok(unlocked.body.unlocked_until - Date.now() <= 24 * 3600000 + 1000);
  await signed('unlock-05', 'settings');
});

test('an expired device with a passkey may only renew itself, and the website is told until when', async t => {
  const { generateKeyPairSync } = await import('node:crypto');
  const home = home_dir(t);
  const device = await paired_device(home);
  const context = { site: SITE, machine_id: MACHINE, device_id: device.id };
  const signed = async (id, action, payload) => open_signed_request(home, id, await device.seal(id, { action, payload }), MACHINE);
  const file = join(home, 'devices.json'), registry = JSON.parse(readFileSync(file, 'utf8'));
  registry.devices[device.id].expires_at = Date.now() - 1000;
  writeFileSync(file, JSON.stringify(registry));
  // The signed list lets the website pass renewal requests for thirty more days.
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const listed = JSON.parse((await signed_device_list(home, { id: MACHINE, sign_private_key: privateKey.export({ format: 'jwk' }) })).body).devices[0];
  assert.ok(listed.renew_until - listed.expires_at === 30 * 86400000);
  await assert.rejects(signed('renew-01', 'settings'), error => error.need === 'renew');
  await assert.rejects(signed('renew-02', 'passkey-challenge', { purpose: 'unlock' }), error => error.need === 'renew', 'only a renewal challenge');
  await signed('renew-03', 'passkey-challenge', { purpose: 'renew' });
  const challenge = (await device_command(home, context, 'passkey-challenge', { purpose: 'renew' })).body;
  const renewed = await device_command(home, context, 'device-renew', { challenge_id: challenge.challenge_id, assertion: device.passkey.get(challenge.challenge, SITE) });
  assert.equal(renewed.status, 200, renewed.body.error);
  await signed('renew-04', 'settings');
  // A temporary device cannot renew: it is not offered the grace and pairs again.
  const temporary = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(temporary.devices[device.id], { temporary: true, expires_at: Date.now() - 1000 });
  writeFileSync(file, JSON.stringify(temporary));
  await assert.rejects(signed('renew-05', 'passkey-challenge', { purpose: 'renew' }), error => error.need === 'pairing');
  const list = JSON.parse((await signed_device_list(home, { id: MACHINE, sign_private_key: privateKey.export({ format: 'jwk' }) })).body);
  assert.equal(list.devices[0].renew_until, undefined);
});

test('a remote request may give a room any level, but cannot claim a session\'s own access or save 全放开 as a default', async t => {
  const home = home_dir(t);
  const options = { projects: [], participants: {}, home };
  guard_remote_request('start', { room: { submission_id: 's' }, participants: { Claude: { project_access: 'full' }, Codex: { project_access: 'write' } } }, options);
  guard_remote_request('room-member', { room_id: 'r', name: 'Claude', action: 'add', allowed_tools: ['Bash'] }, options);
  assert.throws(() => guard_remote_request('start', { participants: { Codex: { project_access: 'own' } } }, options), /own/);
  assert.throws(() => guard_remote_request('settings', { participants: { Claude: { project_access: 'full' } } }, options), /全放开/);
  guard_remote_request('templates', { action: 'save', template: { participants: { Claude: { project_access: 'full' } } } }, options);
});

test('remote rooms take no tool approvals saved on this computer', async t => {
  const { writeFileSync } = await import('node:fs');
  const { participant_profile } = await import('../runner/discussion_launch.mjs');
  const home = home_dir(t);
  // Every member's profile is built in one place, so the rule holds however the members were named.
  const executable = join(home, 'codex.exe');
  writeFileSync(executable, '');
  const defaults = { Codex: { adapter: 'codex_cli', executable, allowed_tools: ['Bash'] } };
  for (const name of ['Codex', 'Codex-2']) {
    assert.equal(participant_profile(name, defaults, { without_saved_tools: true }, false).allowed_tools, undefined, `${name} takes no saved approvals`);
    assert.deepEqual(participant_profile(name, defaults, {}, false).allowed_tools, ['Bash'], 'a launch from this computer keeps them');
  }
});



test('the computer records trust changes and remote writes for the device list, never content', async t => {
  const { recent_audit } = await import('../runner/device_auth.mjs');
  const home = home_dir(t);
  const device = await paired_device(home);
  await device_command(home, { site: SITE, device_id: device.id }, 'device-revoke', { device_id: device.id });
  const events = recent_audit(home).map(entry => [entry.event, entry.device ?? null]);
  assert.deepEqual(events.slice(0, 3), [['device.revoked', device.id], ['device.paired', device.id], ['totp.regenerated', null]]);
  assert.ok(!JSON.stringify(recent_audit(home)).includes('proof'), 'no secrets or content are kept');
});

/** What the website holds for one queued command: its envelope for this computer, and the key that opens the answer. */
async function queued_envelope(machine_key, id, sealed) {
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const ephemeral = await crypto.subtle.generateKey(curve, true, ['deriveBits']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
  const key = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), machine_key);
  return { key, envelope: { key: { kty, crv, x, y }, ...await seal(key, sealed, id) } };
}

test('a self-hosted site passes only signed commands of a paired, unlocked device to the bound computer', async t => {
  const site_home = temp_home(t, 'pairing-site', { cleanup: false }), home = temp_home(t, 'pairing-computer', { cleanup: false });
  const site = await start_python_site(t, site_home, { DISCUSS_ADMIN_SETUP_KEY: 'install-token' }, { exposed: true, cleanup_home: true });
  const computer = await start_python_site(t, home, {}, { local_launch: true, cleanup_home: true });
  const registered = await fetch(`${site.url}/api/admin/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: '老板', password: 'password-123', setup_key: 'install-token' }) });
  const cookie = registered.headers.get('set-cookie').split(';')[0];
  const admin = (path, body) => site_json(site.url, path, { body, headers: { Cookie: cookie } });

  // A browser connected before binding: its saved token stops working once the computer is bound.
  const old_token = 'c0'.repeat(32);
  save_site_connection(home, site.url, old_token);
  const old_browser = async () => (await site_json(computer.url, '/api/local/settings',
    { headers: { Origin: site.url, 'X-CoDiscuss-Local': '1', 'X-CoDiscuss-Connection': old_token } })).status;
  assert.notEqual(await old_browser(), 403);

  assert.equal((await admin('/api/admin')).body.pairing, true);
  const machine_id = await bind_machine(home, site.url, (await admin('/api/machines/setup', {})).body.setup_key, { queue_only: true });
  assert.equal(await old_browser(), 403);
  const link = machine_links(home).sites[site.url];
  const keys = (await admin(`/api/guest/${machine_id}/key`)).body;
  assert.equal(machine_fingerprint({ public_key: keys.public_key, sign_public_key: keys.sign_key }), machine_fingerprint(link));

  // No relay connection is opened to such a site, and what needs a relay does not pick it.
  const stop = new AbortController();
  const channels = start_relay_channels(home, { signal: stop.signal });
  assert.equal(await Promise.race([channels.done().then(() => 'idle'), sleep(500).then(() => 'held')]), 'idle');
  stop.abort();
  assert.equal(await phone_link(home, computer.url, 'room-1'), '');
  assert.equal((await invite_site_state(home)).problem, 'site_missing');

  const device = await software_device(machine_id), passkey = software_passkey('127.0.0.1');
  const ran = [];
  const run = async command => { ran.push(command); return { status: 200, body: { ran: command.command } }; };
  const send = async (path, sealed_request) => {
    const id = randomUUID();
    const { key, envelope } = await queued_envelope(keys.public_key, id, await sealed_request(id));
    assert.equal((await admin(`/api/machines/${machine_id}/${path}`, { id, envelope })).body.status, 'pending');
    await Promise.all(await relay_commands(home, { run, wait: 0 }));
    const answer = (await admin(`/api/machines/${machine_id}/commands/${id}`)).body;
    assert.equal(answer.status, 'done');
    return unseal(key, answer.response, `${id}:response`);
  };
  const command = (action, payload) => send('commands', id => device.seal(id, { action, payload }));

  assert.equal((await command('settings')).body.need, 'pairing');
  const { code } = regenerate_totp(home, { site: site.url, machine: machine_id });
  const paired = await send('pair', async () => ({ body: JSON.stringify({ action: 'device-pair', machine: machine_id, sent_at: Date.now(),
    payload: { public_key: device.public_key, label: 'Phone', proof: totp_pairing_proof(code, machine_id, device.public_key),
      passkey: passkey.create(totp_passkey_challenge(code, device.public_key), site.url) } }) }));
  assert.equal(paired.status, 200, paired.body.error);
  assert.equal(paired.body.proof, totp_computer_proof(code, machine_id, machine_fingerprint(link), device.public_key));
  // A queue-only website takes no external members, so an invite redeemed through it is just an unpaired browser's request.
  assert.equal((await send('commands', async () => ({ body: JSON.stringify({ action: 'external-redeem', machine: machine_id, sent_at: Date.now() }) }))).body.need, 'pairing');
  assert.deepEqual(ran, []);
  assert.equal((await command('settings')).body.ran, 'settings');
  assert.equal(ran.at(-1).device, device.id);

  const registry_path = join(home, 'devices.json'), registry = JSON.parse(readFileSync(registry_path, 'utf8'));
  registry.devices[device.id].unlocked_until = 0;
  writeFileSync(registry_path, JSON.stringify(registry));
  assert.equal((await command('settings')).body.need, 'unlock');
  assert.equal(ran.length, 1);
  const options = (await command('passkey-challenge', { purpose: 'unlock' })).body;
  assert.equal((await command('device-unlock', { challenge_id: options.challenge_id, assertion: passkey.get(options.challenge, site.url) })).status, 200);
  assert.equal((await command('settings')).status, 200);

  revoke_device(home, device.id);
  assert.equal((await command('settings')).body.need, 'pairing');
  assert.equal(ran.length, 2);
});

test('the web page records a pairing only when the computer showing the code vouches for the keys it was handed', async t => {
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const functions = ['machine_fingerprint', 'pair_this_device']
    .map(name => source.match(new RegExp(`async function ${name}\\([\\s\\S]*?\\n\\}`))[0]).join('\n');
  const computer = () => {
    const home = home_dir(t);
    machine_link(home, SITE);
    const link = keyed_links(home).sites[SITE];
    return { home, link, keys: { id: link.id, public_key: link.public_key, sign_key: link.sign_public_key } };
  };
  const real = computer(), other = computer();
  // What a website that put another computer in the real one's place hands out under the real one's id.
  const swapped = { ...other.keys, id: real.link.id };
  const device = await software_device(real.link.id);
  const answers = (payload, link) => device_command(real.home, { site: SITE, machine_id: real.link.id, device_id: null, link }, 'device-pair', payload);

  /** Type the code (or scan it, with the real computer's fingerprint) into the page that was handed `keys`. */
  const pair = async (keys, answer, { scanned = false, hostname } = {}) => {
    const { code } = regenerate_totp(real.home, { site: SITE, without_passkey: true });
    const stored = {};
    const context = vm.createContext({ crypto, TextEncoder, navigator: {}, location: { origin: SITE }, t: text => text,
      state: { device: { pairing_machine: '', pairing_fp: scanned ? machine_fingerprint(real.link) : '' }, admin: {} },
      bytes_to_b64url: bytes => Buffer.from(new Uint8Array(bytes)).toString('base64url'),
      device_identity: async () => ({ public_jwk: device.public_key, raw: Buffer.from(raw_point(device.public_key)).toString('base64url') }),
      request_json: async () => keys, pair_exchange: async (_, payload) => answer(payload), passkey_prompt: ({ run }) => run(),
      PASSKEY_UNAVAILABLE: new Set(['NotSupportedError']), PAIRED_KEY: 'paired', device_label: () => 'Phone', server_text: (_, text) => text,
      localStorage: { setItem: (key, value) => { stored[key] = value; } }, pairing_scope: () => '', clear_relay_memory() {}, purge_cached_attachments() {},
      publish_view() {}, notify() {}, load_admin_state: async () => {}, load_launch_settings: async () => {}, computer_rooms_only: () => false });
    if (hostname) {
      context.PASSKEY_TIMEOUT_MS = 60000;
      context.location.hostname = hostname;
      context.navigator.credentials = { create: async () => { throw new DOMException('Invalid RP', 'SecurityError'); } };
      context.passkey_error = error => error;
    }
    vm.runInContext(functions, context);
    const failure = await context.pair_this_device(code, real.link.id).then(() => '', error => error.message);
    return { failure, paired: Boolean(stored.paired) };
  };

  for (const scanned of [false, true]) {
    assert.deepEqual(await pair(real.keys, payload => answers(payload, real.link), { scanned }), { failure: '', paired: true });
  }
  const ip = { hostname: '192.0.2.1' };
  assert.equal((await pair(real.keys, payload => answers(payload, real.link), ip)).paired, true);
  const denied = await pair(real.keys, () => ({ status: 400, body: { need: 'passkey' } }), ip);
  assert.match(denied.failure, /免通行密钥/);
  const domain = await pair(real.keys, () => assert.fail('must not submit'), { hostname: 'example.org' });
  assert.equal(domain.failure, 'Invalid RP');
  // Typed: the impostor either just says yes, or passes the request on to the real computer and returns its answer.
  for (const answer of [async () => ({ status: 200, body: { device_id: device.id } }), payload => answers(payload, real.link)]) {
    const refused = await pair(swapped, answer);
    assert.equal(refused.paired, false);
    assert.match(refused.failure, /没有证明自己的身份|不是显示这个配对码的电脑/);
  }
  // Scanned: the swapped keys are caught before anything is sent.
  const scanned = await pair(swapped, () => assert.fail('nothing is sent'), { scanned: true });
  assert.equal(scanned.paired, false);
  assert.match(scanned.failure, /二维码不符/);
  // A computer from before this check answers without a proof, and the page asks for an update.
  const old = await pair(real.keys, payload => answers(payload));
  assert.equal(old.paired, false);
  assert.match(old.failure, /更新到最新版/);
});

test('device TOTP rejects task credentials before launch or panel access and permits an uncredentialed administrator', async t => {
  const home = home_dir(t), file = join(home, 'task.json');
  machine_link(home, SITE);
  const launch = fileURLToPath(new URL('../runner/discussion_launch.mjs', import.meta.url));
  const run = (args, env, input) => spawnSync(process.execPath, [launch, 'device-totp', '--stdin', ...args], {
    windowsHide: true, encoding: 'utf8', input: JSON.stringify(input),
    env: { ...process.env, DISCUSS_SERVICE_HOME: home, ...env },
  });
  const { admin_cli } = await import('../runner/admin_cli.mjs');
  const calls = [];
  const admin = args => admin_cli(['site', 'pair', ...args, '--data', home], {
    print() {}, client: async () => async (path, body) => { calls.push([path, body]); return {}; },
  });
  const denied = /此窗口执行无权|This window execution cannot use that command/;
  for (const marker of [{}, { moss_source_window: 'group-1' }, { restricted_group_report: true }]) {
    writeFileSync(file, JSON.stringify({ token: 'fixture-token', ...marker }));
    for (const [args, env] of [[[], { DISCUSS_ACCESS_FILE: file }], [['--access-file', file], {}],
      [[], { DISCUSS_ACCESS: 'fixture-token' }]]) {
      const result = run(args, env, { action: 'regenerate' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, denied);
      assert.equal(result.stdout, '');
    }
  }
  await assert.rejects(admin(['--access-file=' + file]), denied);
  for (const key of ['DISCUSS_ACCESS_FILE', 'DISCUSS_ACCESS']) {
    const previous = process.env[key];
    try {
      process.env[key] = key === 'DISCUSS_ACCESS_FILE' ? file : 'fixture-token';
      await assert.rejects(admin(['without-passkey']), denied);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  assert.deepEqual(calls, []);
  await admin([]);
  await admin(['regenerate']);
  assert.deepEqual(calls, [['site/totp', undefined], ['site/totp', { action: 'regenerate' }]]);
  const local = run([], {}, {});
  assert.equal(local.status, 0, local.stderr);
  assert.match(JSON.parse(local.stdout).code, /^\d{6}$/);
});

test('with several websites bound, the chosen pairing address decides which one the new device joins', t => {
  const home = home_dir(t);
  machine_link(home, 'https://one.example');
  const second = machine_link(home, 'https://two.example');
  const launch = fileURLToPath(new URL('../runner/discussion_launch.mjs', import.meta.url));
  const run = (command, input) => {
    const result = spawnSync(process.execPath, [launch, command, '--stdin'], { windowsHide: true, encoding: 'utf8', input: JSON.stringify(input),
      env: { ...process.env, DISCUSS_SERVICE_HOME: home } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(run('devices', {}).origins, ['https://one.example', 'https://two.example']);
  const invite = run('device-totp', { origin: 'https://two.example' });
  assert.equal(invite.machine, second.id);
  assert.ok(invite.url.startsWith('https://two.example/#pair='));
});

test('device pairing ignores persisted legacy 12-character codes and consumes each TOTP step once', async t => {
  const home = home_dir(t), file = join(home, 'devices.json');
  const device = await software_device(), passkey = software_passkey('codiscuss.pages.dev');
  const legacy = '123456789012';
  writeFileSync(file, JSON.stringify({ pairings: { old: { code: legacy, site: SITE, without_passkey: true, expires_at: Date.now() + 120000 } } }));
  const send = code => device_command(home, { site: SITE, machine_id: MACHINE }, 'device-pair', pairing_request(code, device, passkey));
  const proof = createHmac('sha256', legacy).update(`codiscuss-pair-v1\n${MACHINE}\n${raw_point(device.public_key).toString('base64url')}`).digest('base64url');
  const old = await device_command(home, { site: SITE, machine_id: MACHINE }, 'device-pair', { public_key: device.public_key, proof });
  assert.equal(old.status, 400);
  assert.equal('pairings' in JSON.parse(readFileSync(file, 'utf8')), false);
  const { code } = device_totp(home, { site: SITE });
  assert.match(code, /^\d{6}$/);
  assert.equal((await send(legacy)).status, 400);
  assert.equal((await send(code)).status, 200);
  assert.equal((await send(code)).status, 400);
});

test('IP pairing links require explicit no-passkey consent and disabled TOTP emits no link', t => {
  const home = home_dir(t);
  const meta = { site: 'https://192.0.2.1' };
  assert.equal(device_totp(home, meta).url, '');
  assert.match(device_totp(home, meta, { action: 'update', without_passkey: true }).url, /&nopk=1$/);
  assert.equal(device_totp(home, meta, { action: 'update', enabled: false }).url, '');
});
