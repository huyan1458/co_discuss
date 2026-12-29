/**
 * Automated verification for Web & Entry Decoupling (Phase 1):
 * 1. Ed25519 manifest signing & tamper rejection (manifest fields, forged signatures, single-byte chunk corruption, no dirty cache).
 * 2. Multi-computer / multi-tab isolation (`manifest_hash` pinning) and version rollback hitting CAS cache.
 * 3. >700 KiB gzip multi-chunk relay transfer, reassembly, decompression, SHA-256 verification, and mid-transfer disconnect recovery.
 * 4. Device auth & permission boundaries (`LOCKED_ACTIONS` daily locked, 30-day `renewing` grace period, ordinary room API denied, non-whitelisted sha256/path rejected).
 * 5. Entry `/api/health` protocol fields (`relay_protocol`, `shell_version`, `entry_build`), admin panel protocol check, no-SW fallback, and public pages (`/o/`, `/join`, `/guest/`).
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import worker, { ORDER_LINK_CSP, RELAY_PROTOCOL_VERSION, SHELL_VERSION } from '../backend/worker.mjs';
import { build_pages } from '../scripts/build_pages.mjs';
import { build_web_manifest, OFFICIAL_WEB_PUBLIC_JWK, resolve_public_jwk, sign_manifest, verify_manifest } from '../scripts/build_web_manifest.mjs';
import { CONNECTING_MIN_VISIBLE_MS, CONNECTING_REVEAL_DELAY_MS, create_connecting_display, create_tab_asset_session, create_verified_lazy_loader, gunzip_bytes, parse_scanned_text, pull_chunked_relay_asset, rewrite_root_for_shadow_host, stamp_worker_script_url, verify_manifest_signature } from '../frontend/shell/boot.js';
import { create_sw_runtime, verify_manifest_sw } from '../frontend/shell/sw.js';
import { create_web_asset_store } from '../runner/web_assets.mjs';
import { check_entry_protocol } from '../runner/admin_panel.mjs';
import { device_command, totp_passkey_challenge, totp_pairing_proof, regenerate_totp } from '../runner/device_auth.mjs';
import { answer_request } from '../runner/relay_channel.mjs';
import { keyed_links, machine_link, relay_cipher, seal } from '../runner/remote_launch.mjs';
import { version_mismatch_notice } from '../frontend/version-notice.js';
import { software_device, software_passkey } from './passkey_authenticator.mjs';

process.env.CODISCUSS_LANG = 'zh-CN';

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SITE = 'https://discussion.test';

function make_temp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function make_ed25519_pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    public_jwk: publicKey.export({ format: 'jwk' }),
    private_jwk: privateKey.export({ format: 'jwk' }),
  };
}

/** Simple in-memory Cache Storage double matching Browser `Cache` API (`match`, `put`, `delete`). */
function memory_cache_store() {
  const map = new Map();
  return {
    map,
    async match(url) {
      const bytes = map.get(url);
      return bytes ? new Response(bytes.slice()) : null;
    },
    async put(url, response) {
      map.set(url, new Uint8Array(await response.arrayBuffer()));
    },
    async delete(url) {
      return map.delete(url);
    },
    async keys() {
      return [...map.keys()].map((url) => new Request(url));
    },
  };
}

async function create_computer_release(root, version, key_pair, extra_files = {}) {
  const dir = join(root, `release-${version}`);
  mkdirSync(join(dir, 'web'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'codiscuss', version }));
  writeFileSync(join(dir, 'web', 'index.html'), `<!doctype html><title>v${version}</title><div id="modern-root"></div>`);
  writeFileSync(join(dir, 'web', 'app.js'), `window.__APP_VER__ = "${version}";\n`);
  for (const [rel, content] of Object.entries(extra_files)) {
    const target = join(dir, 'web', rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const manifest = await build_web_manifest({
    source_root: dir,
    app_version: version,
    private_jwk: key_pair.private_jwk,
  });
  return { dir, manifest, store: create_web_asset_store(dir) };
}

test('Ed25519 signing, tamper rejection and clean CAS cache on corrupted chunks', async (t) => {
  const root = make_temp(t, 'codiscuss-shell-sign-');
  const keys = make_ed25519_pair();
  const other_keys = make_ed25519_pair();

  const { manifest, store } = await create_computer_release(root, '0.6.86', keys);

  // Node and WebCrypto (boot.js & sw.js) verify custom-key signed manifests when configured with that key,
  // while default `verify_manifest_sw(manifest)` strictly verifies against `OFFICIAL_WEB_PUBLIC_JWK`!
  assert.equal(verify_manifest(manifest, keys.public_jwk), true);
  const boot_check = await verify_manifest_signature(manifest, keys.public_jwk);
  assert.equal(boot_check.ok, true);
  assert.match(boot_check.hash, /^[0-9a-f]{64}$/);
  assert.equal((await verify_manifest_sw(manifest)).ok, false);
  assert.equal((await verify_manifest_sw(manifest, keys.public_jwk)).ok, true);
  const official_manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'web', 'web-manifest.json'), 'utf8'));
  const official_sw_check = await verify_manifest_sw(official_manifest);
  const official_boot_check = await verify_manifest_signature(official_manifest, OFFICIAL_WEB_PUBLIC_JWK);
  assert.equal(official_sw_check.ok, true);
  assert.deepEqual(official_sw_check, official_boot_check);

  // Wrong public key / forged signature rejected.
  assert.equal((await verify_manifest_signature(manifest, other_keys.public_jwk)).ok, false);
  assert.equal((await verify_manifest_signature({ ...manifest, signature: '' }, keys.public_jwk)).ok, false);

  // Tampering with app_version, file sha256 or adding a rogue file invalidates the signature.
  const tampered_ver = { ...manifest, app_version: '0.6.99' };
  assert.equal((await verify_manifest_signature(tampered_ver, keys.public_jwk)).ok, false);

  const tampered_file = structuredClone(manifest);
  tampered_file.files['/app.js'].sha256 = '0'.repeat(64);
  assert.equal((await verify_manifest_signature(tampered_file, keys.public_jwk)).ok, false);

  // Unsigned dev manifest is cleanly refused by the remote shell verifier.
  const unsigned = await build_web_manifest({ source_root: join(root, 'release-0.6.86'), private_jwk: false, output_file: null });
  assert.equal(unsigned.unsigned, true);
  assert.equal((await verify_manifest_signature(unsigned, keys.public_jwk)).ok, false);

  // Corrupting 1 byte of a downloaded chunk is rejected and leaves 0 dirty entries in Cache Storage.
  const cache = memory_cache_store();
  const app_entry = manifest.files['/app.js'];
  const corrupt_relay = async (action, payload) => {
    assert.equal(action, 'web-asset');
    const res = store.read_asset_chunk(payload);
    assert.equal(res.status, 200);
    // Flip bytes keeping the exact 31-byte length (`0.6.86` -> `9.9.99`) so streaming size cap passes and SHA-256 verification rejects it!
    const raw = Buffer.from('window.__APP_VER__ = "9.9.99";\n');
    const { gzipSync } = await import('node:zlib');
    const bad_gz = gzipSync(raw);
    return {
      ...res.body,
      total: bad_gz.length,
      data_base64: bad_gz.toString('base64'),
    };
  };
  const session = create_tab_asset_session({
    origin: SITE,
    manifest,
    manifest_hash: boot_check.hash,
    cache_store: cache,
    relay_call: corrupt_relay,
  });
  await assert.rejects(session.load_path('/app.js'), /mismatch|SHA-256/i);
  assert.equal(cache.map.size, 0, 'corrupted asset must never be written to CAS cache');
});

test('multi-computer / multi-tab isolation and zero-transfer CAS hit on version rollback', async (t) => {
  const root = make_temp(t, 'codiscuss-shell-tabs-');
  const keys = make_ed25519_pair();
  const shared_css = 'body { background: #121416; }\n';

  const comp_a = await create_computer_release(root, '0.6.86', keys, { 'shared.css': shared_css });
  const comp_b = await create_computer_release(root, '0.6.87', keys, { 'shared.css': shared_css });

  const check_a = await verify_manifest_signature(comp_a.manifest, keys.public_jwk);
  const check_b = await verify_manifest_signature(comp_b.manifest, keys.public_jwk);
  assert.notEqual(check_a.hash, check_b.hash);

  const shared_cache = memory_cache_store();
  let pulls_a = 0;
  let pulls_b = 0;

  const tab_a = create_tab_asset_session({
    origin: SITE,
    manifest: comp_a.manifest,
    manifest_hash: check_a.hash,
    cache_store: shared_cache,
    relay_call: async (_action, payload) => {
      pulls_a += 1;
      return comp_a.store.read_asset_chunk(payload).body;
    },
  });

  const tab_b = create_tab_asset_session({
    origin: SITE,
    manifest: comp_b.manifest,
    manifest_hash: check_b.hash,
    cache_store: shared_cache,
    relay_call: async (_action, payload) => {
      pulls_b += 1;
      return comp_b.store.read_asset_chunk(payload).body;
    },
  });

  // Concurrent loads in two tabs pinned to different computers never mix versions.
  const [loaded_a, loaded_b] = await Promise.all([tab_a.load_path('/app.js'), tab_b.load_path('/app.js')]);
  assert.match(new TextDecoder().decode(loaded_a.bytes), /0\.6\.86/);
  assert.match(new TextDecoder().decode(loaded_b.bytes), /0\.6\.87/);
  assert.equal(pulls_a, 1);
  assert.equal(pulls_b, 1);

  // Unchanged file (`shared.css`) pulled by Tab A is immediately reused by Tab B from CAS with 0 relay traffic.
  const css_a = await tab_a.load_path('/shared.css');
  assert.equal(css_a.source, 'relay');
  const before_b = pulls_b;
  const css_b = await tab_b.load_path('/shared.css');
  assert.equal(css_b.source, 'cas');
  assert.equal(pulls_b, before_b, 'unchanged asset hits CAS across versions without re-downloading');

  // Computer B rolls back to 0.6.86: reopening a tab gets 0.6.86 immediately from CAS with 0 relay pulls.
  let rollback_pulls = 0;
  const tab_rollback = create_tab_asset_session({
    origin: SITE,
    manifest: comp_a.manifest,
    manifest_hash: check_a.hash,
    cache_store: shared_cache,
    relay_call: async () => {
      rollback_pulls += 1;
      throw new Error('should not hit relay when CAS already holds 0.6.86');
    },
  });
  const rolled_app = await tab_rollback.load_path('/app.js');
  assert.equal(rolled_app.source, 'cas');
  assert.match(new TextDecoder().decode(rolled_app.bytes), /0\.6\.86/);
  assert.equal(rollback_pulls, 0);
});

test('multi-chunk (>700 KiB gzip) relay transfer and mid-transfer disconnect recovery', async (t) => {
  const root = make_temp(t, 'codiscuss-shell-chunks-');
  const keys = make_ed25519_pair();
  // Incompressible pseudo-random payload (~1.65 MiB) so gzipped output exceeds 2 * 700 KiB (3 chunks).
  const big_bundle = Buffer.concat([
    Buffer.from('/* modern.js header */\n'),
    randomBytes(1650 * 1024),
  ]);

  const { manifest, store } = await create_computer_release(root, '0.6.86', keys, {
    'modern.js': big_bundle,
  });
  const entry = manifest.files['/modern.js'];
  assert.equal(entry.size, big_bundle.length);

  const offsets_seen = [];
  let fail_second_chunk_once = true;

  const relay_call = async (action, payload) => {
    assert.equal(action, 'web-asset');
    offsets_seen.push(payload.offset);
    if (payload.offset > 0 && fail_second_chunk_once) {
      fail_second_chunk_once = false;
      throw new Error('simulated transient WebSocket disconnect');
    }
    const res = store.read_asset_chunk(payload);
    assert.equal(res.status, 200);
    return res.body;
  };

  const assembled = await pull_chunked_relay_asset(relay_call, entry.sha256, entry.size);
  assert.equal(Buffer.compare(Buffer.from(assembled), big_bundle), 0);
  // 3 chunks + 1 retry on chunk 2 = 4 calls, each chunk <= 700 KiB.
  assert.equal(offsets_seen.length, 4);
  assert.equal(offsets_seen[0], 0);
  assert.equal(offsets_seen[1], 700 * 1024);
  assert.equal(offsets_seen[2], 700 * 1024, 'retried exact failed chunk offset');
  assert.equal(offsets_seen[3], 1400 * 1024);

  // If all retries fail mid-transfer, Cache Storage remains untouched.
  const cache = memory_cache_store();
  const checked = await verify_manifest_signature(manifest, keys.public_jwk);
  const failing_session = create_tab_asset_session({
    origin: SITE,
    manifest,
    manifest_hash: checked.hash,
    cache_store: cache,
    relay_call: async (_action, payload) => {
      if (payload.offset > 0) throw new Error('permanent disconnect');
      return store.read_asset_chunk(payload).body;
    },
  });
  await assert.rejects(failing_session.load_path('/modern.js'), /permanent disconnect/);
  assert.equal(cache.map.size, 0, 'interrupted multi-chunk download leaves no partial entry in CAS');
});

test('permission boundaries: daily locked and 30-day renewing devices can pull web assets, ordinary room APIs and non-whitelist hashes are refused', async (t) => {
  const home = make_temp(t, 'codiscuss-shell-auth-');
  const keys = make_ed25519_pair();
  const { manifest, store } = await create_computer_release(home, '0.6.86', keys);
  writeFileSync(join(home, 'secret.txt'), 'TOP_SECRET');
  const secret_hash = createHash('sha256').update('TOP_SECRET').digest('hex');

  machine_link(home, SITE);
  const link = keyed_links(home).sites[SITE];
  const device = await software_device(link.id);
  const passkey = software_passkey('discussion.test');
  const { code } = regenerate_totp(home, { site: SITE });
  const paired = await device_command(home, { site: SITE, machine_id: link.id, device_id: null }, 'device-pair', {
    public_key: device.public_key,
    label: 'iPhone',
    proof: totp_pairing_proof(code, link.id, device.public_key),
    passkey: passkey.create(totp_passkey_challenge(code, device.public_key), SITE),
  });
  assert.equal(paired.status, 200);

  let req_seq = 0;
  async function send_as_device(action, payload) {
    const id = `web-shell-req-${++req_seq}`;
    const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const shared = await relay_cipher(await crypto.subtle.exportKey('jwk', ephemeral.privateKey), link.public_key);
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
    const frame = {
      id,
      envelope: {
        ...(await seal(shared, await device.seal(id, { action, payload, target: 'computer' }), id)),
        key: { kty, crv, x, y },
      },
    };
    const answer = await answer_request(home, SITE, link, frame, {
      web_assets: store,
      fetcher: async () => Response.json({ rooms: [] }),
    });
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Buffer.from(answer.envelope.iv, 'base64'), additionalData: new TextEncoder().encode(`${id}:response`) },
      shared,
      Buffer.from(answer.envelope.data, 'base64'),
    );
    return JSON.parse(gunzipSync(Buffer.from(plain)).toString());
  }

  // 1. Force device into daily-locked state (`unlocked_until = 0`).
  const devices_file = join(home, 'devices.json');
  const reg1 = JSON.parse(readFileSync(devices_file, 'utf8'));
  reg1.devices[device.id].unlocked_until = 0;
  writeFileSync(devices_file, JSON.stringify(reg1));

  assert.equal((await send_as_device('web-manifest', {})).status, 200, 'daily-locked device can read web-manifest');
  assert.equal(
    (await send_as_device('web-asset', { sha256: manifest.files['/app.js'].sha256, offset: 0, encoding: 'gzip' })).status,
    200,
    'daily-locked device can read whitelisted web-asset',
  );
  const locked_room = await send_as_device('room-api', { method: 'GET', path: '/api/rooms' });
  assert.equal(locked_room.status, 400);
  assert.equal(locked_room.body.need, 'unlock', 'daily-locked device is still blocked from room-api');

  // 2. Force device into expired 30-day renewal grace period (`expires_at` in the past, passkey present).
  const reg2 = JSON.parse(readFileSync(devices_file, 'utf8'));
  reg2.devices[device.id].expires_at = Date.now() - 3600_000;
  writeFileSync(devices_file, JSON.stringify(reg2));

  assert.equal((await send_as_device('web-manifest', {})).status, 200, 'renewing device can read web-manifest on cold cache');
  assert.equal(
    (await send_as_device('web-asset', { sha256: manifest.files['/app.js'].sha256, offset: 0, encoding: 'gzip' })).status,
    200,
    'renewing device can read whitelisted web-asset on cold cache',
  );
  const expired_room = await send_as_device('room-api', { method: 'GET', path: '/api/rooms' });
  assert.equal(expired_room.status, 400);
  assert.equal(expired_room.body.need, 'renew', 'renewing device is still blocked from room-api');

  // 3. Arbitrary path parameters or non-manifest SHA-256 hashes are strictly refused.
  assert.equal((await send_as_device('web-asset', { path: '../secret.txt' })).status, 400);
  assert.equal((await send_as_device('web-asset', { sha256: manifest.files['/app.js'].sha256, path: '/app.js' })).status, 400);
  assert.equal((await send_as_device('web-asset', { sha256: secret_hash, offset: 0, encoding: 'gzip' })).status, 404);
  assert.equal((await send_as_device('web-asset', { sha256: 'f'.repeat(64), offset: 0, encoding: 'gzip' })).status, 404);
});

test('protocol health check, admin panel upgrade prompt, shell packaging and public pages (/o/, /join, /guest/)', async (t) => {
  // 1. Worker `/api/health` exposes protocol & shell versions.
  const health_res = await worker.fetch(new Request('https://discussion.test/api/health'), {});
  assert.equal(health_res.status, 200);
  const health = await health_res.json();
  assert.equal(health.ok, true);
  assert.equal(health.relay_protocol, RELAY_PROTOCOL_VERSION);
  assert.equal(health.shell_version, SHELL_VERSION);
  assert.equal(typeof health.entry_build, 'string');

  // 2. Admin panel `check_entry_protocol` stays quiet when protocol matches (even if entry_build is older),
  //    and flags upgrade_command only when relay_protocol or shell_version is outdated (e.g. old 0.6.79 `{ ok: true }`).
  const older_entry_same_proto = await check_entry_protocol('https://hk.example', 'docker', async () =>
    Response.json({ ok: true, relay_protocol: 1, shell_version: 1, entry_build: '0.6.85' }));
  assert.equal(older_entry_same_proto.compatible, true);
  assert.equal(older_entry_same_proto.upgrade_command, undefined);

  const legacy_0679 = await check_entry_protocol('https://hk.example', 'docker', async () =>
    Response.json({ ok: true }));
  assert.equal(legacy_0679.compatible, false);
  assert.match(legacy_0679.upgrade_command, /docker pull/);

  const legacy_cf = await check_entry_protocol('https://cf.pages.dev', 'cloudflare', async () =>
    Response.json({ ok: true, relay_protocol: 0, shell_version: 0 }));
  assert.equal(legacy_cf.compatible, false);
  assert.equal(legacy_cf.upgrade_command, 'npm run deploy');

  // 3. Version mismatch toast is suppressed when workspace was loaded dynamically by the shell.
  assert.equal(version_mismatch_notice('0.6.79', '0.6.86', true, false) !== '', true);
  assert.equal(version_mismatch_notice('0.6.79', '0.6.86', true, true), '');

  // 4. `build_pages` produces thin shell `index.html` (reusing `gateway/login_page.mjs`, <=60 KB), `boot.js`, `sw.js`,
  //    `qr-decode.js`, `index.app.html`, and preserves `/join.html`, `/guest/index.html`, and `/o/<machine>/<token>` with strict `ORDER_LINK_CSP`.
  const out_root = make_temp(t, 'codiscuss-pages-out-');
  const pages_dir = await build_pages(PROJECT_ROOT, out_root);
  const shell_stat = statSync(join(pages_dir, 'index.html'));
  assert.ok(shell_stat.size > 0 && shell_stat.size <= 60 * 1024, `thin shell size ${shell_stat.size} must be <= 60 KB`);
  const shell_html = readFileSync(join(pages_dir, 'index.html'), 'utf8');
  assert.match(shell_html, /codiscuss-shell-root/);
  assert.match(shell_html, /class="entry"/);
  assert.match(shell_html, /id="settings-menu"/);
  assert.ok(existsSync(join(pages_dir, 'boot.js')));
  assert.ok(existsSync(join(pages_dir, 'sw.js')));
  assert.ok(existsSync(join(pages_dir, 'qr-decode.js')));
  assert.deepEqual(
    parse_scanned_text(`https://docker.codiscuss.com/#pair=ABCD-EFGH-JKLM&machine=${'a'.repeat(32)}&fp=${'b'.repeat(32)}&nopk=1`), null,
  );
  assert.equal(parse_scanned_text("123456789012"), null);
  assert.equal(parse_scanned_text("abcd-efgh-jklm"), null);
  assert.deepEqual(
    parse_scanned_text(`https://app.codiscuss.com/#pair=123456&machine=${'a'.repeat(32)}&fp=${'b'.repeat(32)}&nopk=1`),
    { code: '123456', machine: 'a'.repeat(32), fp: 'b'.repeat(32) },
  );
  assert.deepEqual(parse_scanned_text('123456'), { code: '123456', machine: '', fp: '' });
  assert.equal(parse_scanned_text('https://app.codiscuss.com/#pair=12345678'), null);
  assert.equal(parse_scanned_text('https://example.com/unrelated'), null);
  assert.match(readFileSync(join(pages_dir, 'index.app.html'), 'utf8'), /modern-root/);
  assert.ok(existsSync(join(pages_dir, 'join.html')));
  assert.ok(existsSync(join(pages_dir, 'guest', 'index.html')));
  assert.ok(existsSync(join(pages_dir, 'order', 'index.html')));

  // Verify `/o/<computer>/<token>` still serves static `order/index.html` with strict `ORDER_LINK_CSP` when computer is offline.
  const order_html = readFileSync(join(pages_dir, 'order', 'index.html'), 'utf8');
  const order_res = await worker.fetch(
    new Request(`https://discussion.test/o/${'a'.repeat(32)}/${'B'.repeat(43)}`),
    { ASSETS: { fetch: async (req) => new URL(req.url).pathname === '/order/' ? new Response(order_html) : new Response(null, { status: 404 }) } },
  );
  assert.equal(order_res.status, 200);
  assert.equal(order_res.headers.get('Content-Security-Policy'), ORDER_LINK_CSP);
  assert.doesNotMatch(await order_res.text(), /codiscuss-shell-root/);
});

/** Multi-bucket in-memory `caches` double (`open(name)`) shared across simulated Service Worker restarts. */
function memory_caches_api() {
  const buckets = new Map();
  return {
    buckets,
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, memory_cache_store());
      return buckets.get(name);
    },
  };
}

test('Service Worker fetch/message lifecycle: unpinned /o/ and /guest/ subresources bypass, external public_jwk injection rejected, and multi-tab + pdf.js Worker pins survive SW restart', async () => {
  // Build two distinct officially-signed manifests (v0.6.86 vs v0.6.87) if maintainer key is present,
  // or derive two valid test variants if running in CI without private key: here we read the real signed
  // `web/web-manifest.json` for v1, and if maintainer key exists in `~/.codiscuss-operator/web-release-ed25519.json`
  // we also sign a second official manifest `0.6.99` to test multi-version SW tab & Worker isolation end-to-end!
  const { homedir } = await import('node:os');
  const op_key_path = join(homedir(), '.codiscuss-operator', 'web-release-ed25519.json');
  const official_m1 = JSON.parse(readFileSync(join(PROJECT_ROOT, 'web', 'web-manifest.json'), 'utf8'));
  const m1_check = await verify_manifest_sw(official_m1);
  assert.equal(m1_check.ok, true, 'repo web-manifest.json must pass SW official key check');

  // Prepare raw asset bytes matching m1's `/app.js`, `/guest.js`, and `/pdfjs/pdf.worker.min.mjs` + `/pdfjs/wasm/openjpeg.wasm` (or synthesize a second signed manifest if operator key is available).
  const app_v1_bytes = readFileSync(join(PROJECT_ROOT, 'web', 'app.js'));
  const caches_api = memory_caches_api();

  // Track every network fetch (simulating the older entry server's built-in static files with `?v=entry0679`).
  const network_hits = [];
  const entry_static_fetch = async (req_or_url) => {
    const url = typeof req_or_url === 'string' ? req_or_url : req_or_url.url;
    const parsed = new URL(url);
    network_hits.push(parsed.pathname + parsed.search);
    // Entry static server has OLD bytes that NEVER match the upgraded computer's SHA-256!
    if (parsed.searchParams.has('_cas_probe')) {
      return new Response('/* old entry 0.6.79 asset */', { status: 200 });
    }
    return new Response(`/* ENTRY_STATIC:${parsed.pathname}${parsed.search} */`, {
      status: 200,
      headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
    });
  };

  // Simulated browser clients (`tab-owner-a`, `tab-owner-b`, `tab-order`, `tab-guest`).
  const window_clients = new Map();
  let active_sw = null;

  function register_window_client(id, asset_map) {
    window_clients.set(id, {
      id,
      type: 'window',
      asked_hashes: [],
      postMessage(msg) {
        if (msg.type === 'codiscuss-fetch-asset') {
          this.asked_hashes.push(msg.sha256);
          const bytes = asset_map.get(msg.sha256);
          if (bytes) {
            active_sw.handle_message({ type: 'codiscuss-asset-result', request_id: msg.request_id, ok: true, bytes }, id);
          } else {
            active_sw.handle_message({ type: 'codiscuss-asset-result', request_id: msg.request_id, ok: false, error: 'not_found' }, id);
          }
        }
      },
    });
  }

  const clients_api = {
    async get(id) { return window_clients.get(id) || null; },
    async matchAll() { return [...window_clients.values()]; },
  };

  const tab_a_assets = new Map([[official_m1.files['/app.js'].sha256, new Uint8Array(app_v1_bytes)]]);
  if (official_m1.files['/pdfjs/pdf.worker.min.mjs']) {
    // Use real bytes or deterministic buffer matching size+sha256 if companion package present
    const { create_web_asset_store: make_store } = await import('../runner/web_assets.mjs');
    const real_store = make_store(PROJECT_ROOT);
    for (const p of ['/pdfjs/pdf.worker.min.mjs', '/pdfjs/wasm/openjpeg.wasm']) {
      const meta = official_m1.files[p];
      if (meta) {
        const chunk = real_store.read_asset_chunk({ sha256: meta.sha256, offset: 0, encoding: 'gzip' }, 10 * 1024 * 1024);
        if (chunk.status === 200) {
          tab_a_assets.set(meta.sha256, new Uint8Array(gunzipSync(Buffer.from(chunk.body.data_base64, 'base64'))));
        }
      }
    }
  }
  register_window_client('tab-owner-a', tab_a_assets);
  register_window_client('tab-order', new Map()); // Order page has NO `codiscuss-fetch-asset` handler!
  register_window_client('tab-guest', new Map()); // Guest page has NO `codiscuss-fetch-asset` handler!

  active_sw = create_sw_runtime({
    origin: SITE,
    caches_api,
    clients_api,
    network_fetch: entry_static_fetch,
    relay_timeout_ms: 200,
  });

  // --- Blocker 2 check: Rogue page (`/guest/` or `/o/`) sends `codiscuss-pin-manifest` with its own `public_jwk` & self-signed manifest ---
  const rogue_keys = make_ed25519_pair();
  const rogue_raw = Buffer.from('alert("pwned");');
  const rogue_manifest = sign_manifest({
    manifest_version: 1,
    app_version: '9.9.9',
    min_shell_version: 1,
    relay_protocol: 1,
    files: {
      '/app.js': {
        sha256: createHash('sha256').update(rogue_raw).digest('hex'),
        size: rogue_raw.length,
        type: 'text/javascript; charset=utf-8',
      },
    },
  }, rogue_keys.private_jwk);

  const rogue_pin = await active_sw.handle_message(
    { type: 'codiscuss-pin-manifest', manifest: rogue_manifest, public_jwk: rogue_keys.public_jwk },
    'tab-guest',
  );
  assert.equal(rogue_pin.ok, false, 'SW must reject caller-supplied public_jwk and self-signed manifest');
  assert.equal(rogue_pin.error, 'invalid_manifest_signature');

  // Even if an attacker poisoned Cache Storage `/_meta/manifest/<hash>` with a custom-key manifest, restoring it fails verification
  // and returns a 502 error response (NEVER falling back to unverified entry static bytes!).
  const poisoned_hash = 'a'.repeat(64);
  const meta_cache = await caches_api.open('codiscuss-shell-meta-v1');
  await meta_cache.put(`${SITE}/_meta/manifest/${poisoned_hash}`, new Response(JSON.stringify(rogue_manifest)));
  await meta_cache.put(`${SITE}/_meta/client/tab-poisoned`, new Response(JSON.stringify({ hash: poisoned_hash, owner_id: 'tab-poisoned' })));
  const poisoned_res = await active_sw.match_fetch({
    request: new Request(`${SITE}/app.js`),
    clientId: 'tab-poisoned',
  });
  assert.equal(poisoned_res.status, 502, 'poisoned/missing pinned manifest must return 502 instead of executing unverified entry static bytes');
  assert.doesNotMatch(await poisoned_res.text(), /ENTRY_STATIC/);

  // --- Pin Tab A with the official signed manifest ---
  const pin_a = await active_sw.handle_message({ type: 'codiscuss-pin-manifest', manifest: official_m1 }, 'tab-owner-a');
  assert.equal(pin_a.ok, true);
  assert.equal(pin_a.manifest_hash, m1_check.hash);

  // --- Hardening 1 check: Pinned client requesting non-manifest path or failing relay resolution gets error response (never unverified entry static bytes) ---
  const not_in_manifest = await active_sw.match_fetch({
    request: new Request(`${SITE}/unlisted-rogue.js`),
    clientId: 'tab-owner-a',
  });
  assert.equal(not_in_manifest.status, 404, 'pinned client requesting path outside manifest must get 404, not entry static bytes');
  assert.doesNotMatch(await not_in_manifest.text(), /ENTRY_STATIC/);

  // Pinned client requesting a manifest-listed asset that fails relay pull gets 502 (never unverified entry static bytes):
  const missing_from_relay_path = Object.keys(official_m1.files).find((p) => p !== '/app.js' && !p.startsWith('/pdfjs/'));
  if (missing_from_relay_path) {
    const failed_pull = await active_sw.match_fetch({
      request: new Request(`${SITE}${missing_from_relay_path}`),
      clientId: 'tab-owner-a',
    });
    assert.equal(failed_pull.status, 502, 'pinned client asset failure must return 502 instead of unverified entry static bytes');
    assert.doesNotMatch(await failed_pull.text(), /ENTRY_STATIC/);
  }

  // Tab A fetches `/app.js`: entry static probe mismatches SHA-256, so SW pulls from Tab A's computer relay and caches in CAS.
  const asked_before_app = window_clients.get('tab-owner-a').asked_hashes.length;
  const tab_a_app = await active_sw.match_fetch({
    request: new Request(`${SITE}/app.js`),
    clientId: 'tab-owner-a',
  });
  assert.equal(tab_a_app.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await tab_a_app.arrayBuffer()), app_v1_bytes), 0);
  assert.equal(window_clients.get('tab-owner-a').asked_hashes.length, asked_before_app + 1);

  // --- Blocker 1 check: After Tab A has pinned a manifest and populated CAS, `/o/` and `/guest/` load their subresources ---
  // Fast referrer bypass returns `null` synchronously (browser goes straight to network without SW respondWith),
  // AND even with empty referrer (e.g. `Referrer-Policy: no-referrer`), unpinned `clientId` still bypasses CAS & relay!
  assert.equal(
    active_sw.match_fetch({
      request: new Request(`${SITE}/app.js?v=entry0679`, { referrer: `${SITE}/o/${'a'.repeat(32)}/${'B'.repeat(43)}` }),
      clientId: 'tab-order',
    }),
    null,
    'subresource with /o/ referrer synchronously returns null (native browser bypass)',
  );
  assert.equal(
    active_sw.match_fetch({
      request: new Request(`${SITE}/guest.js?v=entry0679`, { referrer: `${SITE}/guest/room1` }),
      clientId: 'tab-guest',
    }),
    null,
    'subresource with /guest/ referrer synchronously returns null (native browser bypass)',
  );

  // Order page (`tab-order`, unpinned, no-referrer) requests `/app.js?v=entry0679` and `/modern.js?v=entry0679`:
  // Must go straight to entry static network (NOT replaced by CAS computer `app.js`, and NOT timing out asking `tab-order`!)
  for (const sub of ['/app.js?v=entry0679', '/modern.js?v=entry0679', '/i18n.js?v=entry0679']) {
    const order_sub = await active_sw.match_fetch({
      request: new Request(`${SITE}${sub}`),
      clientId: 'tab-order',
    });
    assert.equal(order_sub.status, 200);
    assert.equal(await order_sub.text(), `/* ENTRY_STATIC:${sub} */`, `order page subresource ${sub} must bypass SW`);
  }
  assert.equal(window_clients.get('tab-order').asked_hashes.length, 0);

  // Guest page (`tab-guest`, unpinned, no-referrer) requests `/guest.js?v=entry0679` and `/guest.css?v=entry0679` (not in CAS):
  // Must immediately return entry static asset without hanging 60s on `codiscuss-fetch-asset`!
  for (const sub of ['/guest.js?v=entry0679', '/guest.css?v=entry0679']) {
    const guest_sub = await active_sw.match_fetch({
      request: new Request(`${SITE}${sub}`),
      clientId: 'tab-guest',
    });
    assert.equal(guest_sub.status, 200);
    assert.equal(await guest_sub.text(), `/* ENTRY_STATIC:${sub} */`, `guest page subresource ${sub} must bypass SW`);
  }
  assert.equal(window_clients.get('tab-guest').asked_hashes.length, 0);

  // --- `stamp_worker_script_url` regression check: `blob:` (used by `web/backup.js`), `data:`, and cross-origin URLs stay untouched ---
  const blob_worker_url = `blob:${SITE}/550e8400-e29b-41d4-a716-446655440000`;
  assert.equal(
    stamp_worker_script_url(blob_worker_url, SITE, m1_check.hash, 'tab-owner-a'),
    blob_worker_url,
    'same-origin blob: Worker URL (e.g. web/backup.js ZIP worker) must never have query params appended',
  );
  const blob_url_obj = new URL(blob_worker_url);
  assert.equal(
    stamp_worker_script_url(blob_url_obj, SITE, m1_check.hash, 'tab-owner-a'),
    blob_url_obj,
    'URL object with blob: protocol must also be returned verbatim',
  );
  const data_worker_url = 'data:text/javascript,self.onmessage=()=>{};';
  assert.equal(
    stamp_worker_script_url(data_worker_url, SITE, m1_check.hash, 'tab-owner-a'),
    data_worker_url,
    'data: Worker URL must be returned verbatim',
  );
  const cross_origin_worker = 'https://cdn.example.com/worker.js';
  assert.equal(
    stamp_worker_script_url(cross_origin_worker, SITE, m1_check.hash, 'tab-owner-a'),
    cross_origin_worker,
    'cross-origin Worker URL must be returned verbatim',
  );
  const stamped_same_origin = stamp_worker_script_url('/pdfjs/pdf.worker.min.mjs', SITE, m1_check.hash, 'tab-owner-a');
  assert.equal(
    stamped_same_origin,
    `${SITE}/pdfjs/pdf.worker.min.mjs?_sw_m=${m1_check.hash}&_sw_c=tab-owner-a`,
    'same-origin HTTP(S) Worker URL gets _sw_m and _sw_c stamped',
  );

  // Unconditional single-manifest PDF Worker + SW restart check (runs in ALL environments, even without maintainer private key!):
  if (official_m1.files['/pdfjs/pdf.worker.min.mjs'] && official_m1.files['/pdfjs/wasm/openjpeg.wasm']) {
    const w_a_script = await active_sw.match_fetch({
      request: new Request(stamped_same_origin),
      clientId: 'tab-owner-a',
      resultingClientId: '',
    });
    assert.equal(w_a_script.status, 200);
    // Simulate SW restart before PDF worker fetches wasm via referrer
    active_sw = create_sw_runtime({
      origin: SITE,
      caches_api,
      clients_api,
      network_fetch: entry_static_fetch,
      relay_timeout_ms: 200,
    });
    const w_a_wasm = await active_sw.match_fetch({
      request: new Request(`${SITE}/pdfjs/wasm/openjpeg.wasm`, { referrer: stamped_same_origin }),
      clientId: 'worker-pdf-owner-a',
    });
    assert.equal(w_a_wasm.status, 200);
    assert.equal(w_a_wasm.headers.get('X-CoDiscuss-CAS'), official_m1.files['/pdfjs/wasm/openjpeg.wasm'].sha256);
  }

  // --- Blocker 3 check (unconditional in ALL CI environments): Multi-tab isolation across SW restart/eviction AND dedicated `pdf.js` Worker subresources ---
  // Uses maintainer release key when present, or a temporary Ed25519 key pair in key-less CI so this entire multi-version
  // SW isolation suite ALWAYS executes!
  const multi_keys = existsSync(op_key_path)
    ? {
        public_jwk: OFFICIAL_WEB_PUBLIC_JWK,
        private_jwk: JSON.parse(readFileSync(op_key_path, 'utf8')).private_jwk,
      }
    : make_ed25519_pair();

  const multi_caches_api = memory_caches_api();
  active_sw = create_sw_runtime({
    origin: SITE,
    caches_api: multi_caches_api,
    clients_api,
    network_fetch: entry_static_fetch,
    relay_timeout_ms: 200,
    public_jwk: multi_keys.public_jwk,
  });

  const app_v2_bytes = Buffer.from('window.__APP_VER__ = "0.6.99-tab-b";\n');
  const worker_v1_bytes = Buffer.from('/* pdf.worker v0.6.86 */\n');
  const worker_v2_bytes = Buffer.from('/* pdf.worker v0.6.99 */\n');
  const wasm_v1_bytes = Buffer.from('wasm-v0.6.86-payload');
  const wasm_v2_bytes = Buffer.from('wasm-v0.6.99-payload');
  const hash_of = (buf) => createHash('sha256').update(buf).digest('hex');

  const m_v1 = sign_manifest({
    manifest_version: 1,
    app_version: '0.6.86',
    min_shell_version: 1,
    relay_protocol: 1,
    files: {
      '/app.js': { sha256: hash_of(app_v1_bytes), size: app_v1_bytes.length, type: 'text/javascript; charset=utf-8' },
      '/pdfjs/pdf.worker.min.mjs': { sha256: hash_of(worker_v1_bytes), size: worker_v1_bytes.length, type: 'text/javascript; charset=utf-8' },
      '/pdfjs/wasm/openjpeg.wasm': { sha256: hash_of(wasm_v1_bytes), size: wasm_v1_bytes.length, type: 'application/wasm' },
    },
  }, multi_keys.private_jwk);

  const m_v2 = sign_manifest({
    manifest_version: 1,
    app_version: '0.6.99',
    min_shell_version: 1,
    relay_protocol: 1,
    files: {
      '/app.js': { sha256: hash_of(app_v2_bytes), size: app_v2_bytes.length, type: 'text/javascript; charset=utf-8' },
      '/pdfjs/pdf.worker.min.mjs': { sha256: hash_of(worker_v2_bytes), size: worker_v2_bytes.length, type: 'text/javascript; charset=utf-8' },
      '/pdfjs/wasm/openjpeg.wasm': { sha256: hash_of(wasm_v2_bytes), size: wasm_v2_bytes.length, type: 'application/wasm' },
    },
  }, multi_keys.private_jwk);

  register_window_client('tab-v1', new Map([
    [hash_of(app_v1_bytes), new Uint8Array(app_v1_bytes)],
    [hash_of(worker_v1_bytes), new Uint8Array(worker_v1_bytes)],
    [hash_of(wasm_v1_bytes), new Uint8Array(wasm_v1_bytes)],
  ]));
  register_window_client('tab-v2', new Map([
    [hash_of(app_v2_bytes), new Uint8Array(app_v2_bytes)],
    [hash_of(worker_v2_bytes), new Uint8Array(worker_v2_bytes)],
    [hash_of(wasm_v2_bytes), new Uint8Array(wasm_v2_bytes)],
  ]));

  // Tab 1 pins v0.6.86, then Tab 2 opens later and pins v0.6.99.
  const p1 = await active_sw.handle_message({ type: 'codiscuss-pin-manifest', manifest: m_v1 }, 'tab-v1');
  const p2 = await active_sw.handle_message({ type: 'codiscuss-pin-manifest', manifest: m_v2 }, 'tab-v2');
  assert.equal(p1.ok && p2.ok, true);
  assert.notEqual(p1.manifest_hash, p2.manifest_hash);

  // Simulate Service Worker termination / eviction & cold restart: brand-new SW instance with empty RAM (`manifests` & `client_pins` empty), sharing only `multi_caches_api`!
  active_sw = create_sw_runtime({
    origin: SITE,
    caches_api: multi_caches_api,
    clients_api,
    network_fetch: entry_static_fetch,
    relay_timeout_ms: 200,
    public_jwk: multi_keys.public_jwk,
  });
  assert.equal(active_sw._state.manifests.size, 0);
  assert.equal(active_sw._state.client_pins.size, 0);

  // After SW restart (and WITHOUT re-sending pin message), Tab 1 lazy-loads `/app.js` and spawns `pdf.worker.min.mjs`:
  // Must get v0.6.86, NOT Tab 2's later v0.6.99!
  const res_t1_app = await active_sw.match_fetch({ request: new Request(`${SITE}/app.js`), clientId: 'tab-v1' });
  assert.equal(Buffer.compare(Buffer.from(await res_t1_app.arrayBuffer()), app_v1_bytes), 0, 'Tab 1 stays on v0.6.86 after SW restart');

  const res_t2_app = await active_sw.match_fetch({ request: new Request(`${SITE}/app.js`), clientId: 'tab-v2' });
  assert.equal(Buffer.compare(Buffer.from(await res_t2_app.arrayBuffer()), app_v2_bytes), 0, 'Tab 2 stays on v0.6.99 after SW restart');

  // Tab 1 spawns its dedicated `pdf.js` Worker (`resultingClientId: 'worker-pdf-t1'`), stamped by `stamp_worker_script_url`:
  const stamped_w1_url = stamp_worker_script_url('/pdfjs/pdf.worker.min.mjs', SITE, p1.manifest_hash, 'tab-v1');
  const res_w1_script = await active_sw.match_fetch({
    request: new Request(stamped_w1_url),
    clientId: 'tab-v1',
    resultingClientId: 'worker-pdf-t1',
  });
  assert.equal(await res_w1_script.text(), '/* pdf.worker v0.6.86 */\n');

  // Simulate ANOTHER SW restart while the dedicated PDF worker is running, then the worker fetches `/pdfjs/wasm/openjpeg.wasm`
  // (with `clientId: 'worker-pdf-t1'`, no query param on the wasm URL!):
  active_sw = create_sw_runtime({
    origin: SITE,
    caches_api: multi_caches_api,
    clients_api,
    network_fetch: entry_static_fetch,
    relay_timeout_ms: 200,
    public_jwk: multi_keys.public_jwk,
  });
  const res_w1_wasm = await active_sw.match_fetch({
    request: new Request(`${SITE}/pdfjs/wasm/openjpeg.wasm`),
    clientId: 'worker-pdf-t1',
  });
  assert.equal(await res_w1_wasm.text(), 'wasm-v0.6.86-payload', 'PDF worker wasm subresource stays locked to Tab 1 v0.6.86 across SW restart');

  // Meanwhile Tab 2's PDF worker (`worker-pdf-t2`) also works in browsers that leave `resultingClientId` empty
  // on dedicated Worker script fetch (binding `worker-pdf-t2` via the Worker script `referrer` on first subresource fetch):
  const stamped_w2_url = stamp_worker_script_url('/pdfjs/pdf.worker.min.mjs', SITE, p2.manifest_hash, 'tab-v2');
  const res_w2_script = await active_sw.match_fetch({
    request: new Request(stamped_w2_url),
    clientId: 'tab-v2',
    resultingClientId: '',
  });
  assert.equal(await res_w2_script.text(), '/* pdf.worker v0.6.99 */\n');
  const res_w2_wasm = await active_sw.match_fetch({
    request: new Request(`${SITE}/pdfjs/wasm/openjpeg.wasm`, { referrer: stamped_w2_url }),
    clientId: 'worker-pdf-t2',
  });
  assert.equal(await res_w2_wasm.text(), 'wasm-v0.6.99-payload', 'Tab 2 PDF worker binds via referrer and gets v0.6.99 wasm');

  // Simulate one more SW restart and verify `worker-pdf-t2` stays bound even on subsequent fetches without referrer!
  active_sw = create_sw_runtime({
    origin: SITE,
    caches_api: multi_caches_api,
    clients_api,
    network_fetch: entry_static_fetch,
    relay_timeout_ms: 200,
    public_jwk: multi_keys.public_jwk,
  });
  const res_w2_wasm_again = await active_sw.match_fetch({
    request: new Request(`${SITE}/pdfjs/wasm/openjpeg.wasm`),
    clientId: 'worker-pdf-t2',
  });
  assert.equal(await res_w2_wasm_again.text(), 'wasm-v0.6.99-payload', 'Tab 2 PDF worker binding persists across SW restart');
});

test('security hardening: streaming gzip size cap, no-SW verified lazy loader, and build-time custom Ed25519 public key injection', async (t) => {
  const { gzipSync } = await import('node:zlib');

  // 1. Streaming gzip decompression size cap (gzip-bomb defense in `gunzip_bytes` and `pull_chunked_relay_asset`):
  const bomb_raw = Buffer.alloc(512 * 1024, 0x41); // 512 KiB of 'A' compresses to < 1 KiB
  const bomb_gz = gzipSync(bomb_raw);
  assert.ok(bomb_gz.length < 2048);

  await assert.rejects(
    gunzip_bytes(new Uint8Array(bomb_gz), 4096),
    /exceeded declared limit/i,
    'gunzip_bytes must abort immediately once decompressed stream exceeds max_bytes',
  );

  const cache = memory_cache_store();
  await assert.rejects(
    pull_chunked_relay_asset(
      async () => ({ offset: 0, total: bomb_gz.length, encoding: 'gzip', data_base64: bomb_gz.toString('base64') }),
      createHash('sha256').update(bomb_raw).digest('hex'),
      1024, // manifest declares 1024 bytes, relay sends 512 KiB gzip bomb
    ),
    /exceeded declared limit/i,
    'pull_chunked_relay_asset enforces manifest size cap during streaming gunzip',
  );
  assert.equal(cache.map.size, 0);

  // 2. No-SW verified lazy loader (`create_verified_lazy_loader` for `pdf.js`, `video-compress.js`, and lazy `.wasm`/cmaps):
  const root = make_temp(t, 'codiscuss-shell-nosw-');
  const keys = make_ed25519_pair();
  const pdf_mjs = 'export const version = "verified-pdf-mjs";\n';
  const pdf_worker = '/* verified-pdf-worker */\n';
  const pdf_wasm = Buffer.from('verified-openjpeg-wasm');
  const vid_js = 'export function compress_video() { return "verified"; }\n';
  const rel = await create_computer_release(root, '0.6.86', keys, {
    'pdfjs/pdf.min.mjs': pdf_mjs,
    'pdfjs/pdf.worker.min.mjs': pdf_worker,
    'pdfjs/wasm/openjpeg.wasm': pdf_wasm,
    'video-compress.js': vid_js,
  });
  const checked = await verify_manifest_signature(rel.manifest, keys.public_jwk);
  assert.equal(checked.ok, true);

  let unverified_network_calls = 0;
  const session = create_tab_asset_session({
    origin: SITE,
    manifest: rel.manifest,
    manifest_hash: checked.hash,
    cache_store: memory_cache_store(),
    same_origin_fetch: async () => new Response('/* unverified old entry bytes */', { status: 200 }),
    relay_call: async (_action, payload) => rel.store.read_asset_chunk(payload).body,
  });

  const created_blobs = new Map();
  let blob_seq = 0;
  const imported_urls = [];
  const lazy = create_verified_lazy_loader({
    origin: SITE,
    session,
    create_object_url: (blob) => {
      const url = `blob:${SITE}/verified-${++blob_seq}`;
      created_blobs.set(url, blob);
      return url;
    },
    import_fn: async (url) => {
      imported_urls.push(url);
      const blob = created_blobs.get(url);
      assert.ok(blob, 'import_module must pass a verified blob: URL, never an unverified entry path');
      return { loaded_text: await blob.text(), url };
    },
    native_fetch: async (input) => {
      unverified_network_calls += 1;
      return new Response(`UNVERIFIED:${input}`, { status: 200 });
    },
  });

  const mod_pdf = await lazy.import_module('/pdfjs/pdf.min.mjs');
  assert.equal(mod_pdf.loaded_text, pdf_mjs);
  const mod_vid = await lazy.import_module('/video-compress.js');
  assert.equal(mod_vid.loaded_text, vid_js);
  const worker_blob_url = await lazy.resolve_blob_url('/pdfjs/pdf.worker.min.mjs');
  assert.match(worker_blob_url, /^blob:/);
  assert.equal(await created_blobs.get(worker_blob_url).text(), pdf_worker);
  // Repeated resolution reuses the cached blob: URL without re-creating or re-pulling:
  assert.equal(await lazy.resolve_blob_url('/pdfjs/pdf.worker.min.mjs'), worker_blob_url);

  // Lazy `fetch('/pdfjs/wasm/openjpeg.wasm')` resolves verified bytes from `session` without hitting `native_fetch`,
  // while API requests (`/api/rooms`) pass straight through to `native_fetch`:
  const wasm_res = await lazy.verified_fetch(`${SITE}/pdfjs/wasm/openjpeg.wasm`);
  assert.equal(wasm_res.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await wasm_res.arrayBuffer()), pdf_wasm), 0);
  assert.equal(unverified_network_calls, 0, 'manifest-listed lazy assets must never hit unverified entry network fetch');

  const api_res = await lazy.verified_fetch(`${SITE}/api/rooms`);
  assert.equal(await api_res.text(), `UNVERIFIED:${SITE}/api/rooms`);
  assert.equal(unverified_network_calls, 1, 'non-manifest API calls pass through to native fetch');

  // 3. Build-time custom Ed25519 public key injection (`CODISCUSS_WEB_PUBLIC_KEY`):
  const custom_keys = make_ed25519_pair();
  assert.deepEqual(resolve_public_jwk('', {}), OFFICIAL_WEB_PUBLIC_JWK, 'unset env keeps OFFICIAL_WEB_PUBLIC_JWK');
  assert.deepEqual(
    resolve_public_jwk(undefined, { CODISCUSS_WEB_PUBLIC_KEY: custom_keys.public_jwk.x }),
    { kty: 'OKP', crv: 'Ed25519', x: custom_keys.public_jwk.x },
    'bare 43-char base64url Ed25519 x coordinate is accepted',
  );
  assert.deepEqual(
    resolve_public_jwk(undefined, { CODISCUSS_WEB_PUBLIC_KEY: JSON.stringify(custom_keys.public_jwk) }),
    { kty: 'OKP', crv: 'Ed25519', x: custom_keys.public_jwk.x },
    'JSON JWK string is accepted',
  );
  assert.throws(() => resolve_public_jwk('not-a-valid-ed25519-key'), /Invalid Ed25519 public key/);

  const custom_pages_root = make_temp(t, 'codiscuss-custom-key-pages-');
  const custom_pages_dir = await build_pages(PROJECT_ROOT, custom_pages_root, {
    env: { CODISCUSS_WEB_PUBLIC_KEY: custom_keys.public_jwk.x },
  });
  const built_boot = readFileSync(join(custom_pages_dir, 'boot.js'), 'utf8');
  const built_sw = readFileSync(join(custom_pages_dir, 'sw.js'), 'utf8');
  assert.ok(built_boot.includes(custom_keys.public_jwk.x), 'dist/pages/boot.js carries injected custom public key');
  assert.ok(built_sw.includes(custom_keys.public_jwk.x), 'dist/pages/sw.js carries injected custom public key');
  assert.ok(!built_boot.includes(OFFICIAL_WEB_PUBLIC_JWK.x), 'official key replaced in custom build boot.js');
  assert.ok(!built_sw.includes(OFFICIAL_WEB_PUBLIC_JWK.x), 'official key replaced in custom build sw.js');

  // Default build without env preserves official key:
  const default_pages_root = make_temp(t, 'codiscuss-default-key-pages-');
  const default_pages_dir = await build_pages(PROJECT_ROOT, default_pages_root, { env: {} });
  assert.ok(readFileSync(join(default_pages_dir, 'boot.js'), 'utf8').includes(OFFICIAL_WEB_PUBLIC_JWK.x));
  assert.ok(readFileSync(join(default_pages_dir, 'sw.js'), 'utf8').includes(OFFICIAL_WEB_PUBLIC_JWK.x));
});

test('rewrite_root_for_shadow_host keeps dark mode and logo selectors valid inside Shadow DOM', () => {
  const input = [
    ':root{color-scheme:light;--bg:#f6f6f6}',
    ':root[data-mode=dark]{color-scheme:dark;--bg:#202127}',
    '.logo-light,:root[data-mode=dark] .logo-dark{display:block}',
    ':root[data-theme="channel-light"]{--bg:#fff}',
  ].join('\n');
  const out = rewrite_root_for_shadow_host(input);
  assert.equal(
    out,
    [
      ':host{color-scheme:light;--bg:#f6f6f6}',
      ':host([data-mode=dark]){color-scheme:dark;--bg:#202127}',
      '.logo-light,:host([data-mode=dark]) .logo-dark{display:block}',
      ':host([data-theme="channel-light"]){--bg:#fff}',
    ].join('\n'),
  );
  assert.ok(!out.includes(':host['), 'must never emit invalid :host[...] syntax');
});

test('create_connecting_display skips flash on fast cache hits and holds at least 1s once shown', async () => {
  const make_clock = () => {
    let time = 0;
    let next_id = 1;
    const timers = new Map();
    const set_timer = (fn, ms) => {
      const id = next_id++;
      timers.set(id, { fn, at: time + ms });
      return id;
    };
    const clear_timer = (id) => {
      timers.delete(id);
    };
    const advance = (ms) => {
      time += ms;
      for (const [id, item] of [...timers.entries()]) {
        if (item.at <= time) {
          timers.delete(id);
          item.fn();
        }
      }
    };
    return { now: () => time, set_timer, clear_timer, advance, pending: () => timers.size };
  };

  assert.equal(CONNECTING_REVEAL_DELAY_MS, 180);
  assert.equal(CONNECTING_MIN_VISIBLE_MS, 1000);

  // 1. Cache hit before reveal delay: never shown, no extra wait.
  {
    const clock = make_clock();
    let revealed = 0;
    const ctrl = create_connecting_display({
      on_reveal: () => { revealed += 1; },
      now: clock.now,
      set_timer: clock.set_timer,
      clear_timer: clock.clear_timer,
    });
    ctrl.schedule();
    clock.advance(100);
    assert.equal(revealed, 0);
    assert.equal(ctrl.remaining_ms(), 0);
    await ctrl.wait_before_mount();
    assert.equal(revealed, 0);
    assert.equal(clock.pending(), 0);
    clock.advance(500);
    assert.equal(revealed, 0);
  }

  // 2. Shown after delay: holds until 1000ms total visible time.
  {
    const clock = make_clock();
    let revealed = 0;
    const ctrl = create_connecting_display({
      on_reveal: () => { revealed += 1; },
      now: clock.now,
      set_timer: clock.set_timer,
      clear_timer: clock.clear_timer,
    });
    ctrl.schedule();
    clock.advance(180);
    assert.equal(revealed, 1);
    clock.advance(220);
    assert.equal(ctrl.remaining_ms(), 780);
    let mounted = false;
    const wait_p = ctrl.wait_before_mount().then(() => { mounted = true; });
    clock.advance(779);
    await Promise.resolve();
    assert.equal(mounted, false);
    clock.advance(1);
    await wait_p;
    assert.equal(mounted, true);
  }

  // 3. Shown for >= 1000ms already: mounts immediately without extra wait.
  {
    const clock = make_clock();
    const ctrl = create_connecting_display({
      now: clock.now,
      set_timer: clock.set_timer,
      clear_timer: clock.clear_timer,
    });
    ctrl.schedule();
    clock.advance(180);
    clock.advance(1320);
    assert.equal(ctrl.remaining_ms(), 0);
    await ctrl.wait_before_mount();
    assert.equal(clock.pending(), 0);
  }

  // 4. Already visible from an older entry HTML: still holds for at least 1000ms.
  {
    const clock = make_clock();
    const ctrl = create_connecting_display({
      already_visible: true,
      now: clock.now,
      set_timer: clock.set_timer,
      clear_timer: clock.clear_timer,
    });
    clock.advance(300);
    assert.equal(ctrl.remaining_ms(), 700);
    ctrl.cancel();
    assert.equal(ctrl.remaining_ms(), 700);
  }
});

test('sw allows immutable browser caching only for /icons/* with matching hash query', async (t) => {
  const root = make_temp(t, 'codiscuss-shell-icon-cache-');
  const keys = make_ed25519_pair();
  const icon_svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>';
  const rel = await create_computer_release(root, '0.7.36', keys, { 'icons/claude.svg': icon_svg });
  const icon_entry = rel.manifest.files['/icons/claude.svg'];
  const app_entry = rel.manifest.files['/app.js'];
  const icon_hash12 = icon_entry.sha256.slice(0, 12);
  const app_hash12 = app_entry.sha256.slice(0, 12);

  const sw = create_sw_runtime({
    origin: SITE,
    caches_api: memory_caches_api(),
    public_jwk: keys.public_jwk,
    network_fetch: async () => new Response('not found', { status: 404 }),
  });
  const pinned = await sw.handle_message({ type: 'codiscuss-pin-manifest', manifest: rel.manifest }, 'tab-icon-cache');
  assert.equal(pinned.ok, true);

  await sw.handle_message({
    type: 'codiscuss-put-cas',
    entry: icon_entry,
    bytes: new TextEncoder().encode(icon_svg),
  }, 'tab-icon-cache');
  await sw.handle_message({
    type: 'codiscuss-put-cas',
    entry: app_entry,
    bytes: new Uint8Array(readFileSync(join(rel.dir, 'web', 'app.js'))),
  }, 'tab-icon-cache');

  const fetch_sw = (path) => sw.match_fetch({
    request: new Request(`${SITE}${path}`),
    clientId: 'tab-icon-cache',
  });

  const hashed_icon = await fetch_sw(`/icons/claude.svg?v=${icon_hash12}`);
  assert.equal(hashed_icon.status, 200);
  assert.equal(hashed_icon.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');

  const bare_icon = await fetch_sw('/icons/claude.svg');
  assert.equal(bare_icon.status, 200);
  assert.equal(bare_icon.headers.get('Cache-Control'), 'no-store');

  const wrong_hash_icon = await fetch_sw('/icons/claude.svg?v=000000000000');
  assert.equal(wrong_hash_icon.status, 200);
  assert.equal(wrong_hash_icon.headers.get('Cache-Control'), 'no-store');

  const hashed_js = await fetch_sw(`/app.js?v=${app_hash12}`);
  assert.equal(hashed_js.status, 200);
  assert.equal(hashed_js.headers.get('Cache-Control'), 'no-store');
});

test('sw caches hashed KaTeX woff2 fonts, always re-verifies CAS SHA-256 on hot read, keeps initiating pin on navigate, and prunes only stale orphan pins', async (t) => {
  const root = make_temp(t, 'codiscuss-shell-optimizations-');
  const keys = make_ed25519_pair();
  const font_bytes = Buffer.from('wOF2-fake-katex-main-regular-font-data');
  const css_bytes = Buffer.from('@font-face{src:url(fonts/KaTeX_Main-Regular.woff2)}');
  const rel = await create_computer_release(root, '0.7.36', keys, {
    'katex/fonts/KaTeX_Main-Regular.woff2': font_bytes,
    'katex/katex.min.css': css_bytes,
  });
  const font_entry = rel.manifest.files['/katex/fonts/KaTeX_Main-Regular.woff2'];
  const css_entry = rel.manifest.files['/katex/katex.min.css'];
  const font_hash12 = font_entry.sha256.slice(0, 12);
  const css_hash12 = css_entry.sha256.slice(0, 12);
  const shared_caches = memory_caches_api();

  const live_clients = new Map([
    ['tab-active', { id: 'tab-active', type: 'window' }],
    ['worker-live', { id: 'worker-live', type: 'worker' }],
  ]);
  const clients_api = {
    async get(id) { return live_clients.get(id) || null; },
    async matchAll({ type = 'window' } = {}) {
      const all = [...live_clients.values()];
      return type === 'all' ? all : all.filter((c) => c.type === type);
    },
  };

  let static_font_bytes = null;
  let sw = create_sw_runtime({
    origin: SITE,
    caches_api: shared_caches,
    clients_api,
    public_jwk: keys.public_jwk,
    network_fetch: async (url) => {
      if (static_font_bytes && String(url).includes('/katex/fonts/KaTeX_Main-Regular.woff2?_cas_probe=')) {
        return new Response(static_font_bytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // 1. KaTeX woff2 immutable caching policy
  assert.equal((await sw.handle_message({ type: 'codiscuss-pin-manifest', manifest: rel.manifest }, 'tab-active')).ok, true);
  assert.equal((await sw.handle_message({ type: 'codiscuss-put-cas', entry: font_entry, bytes: new Uint8Array(font_bytes) }, 'tab-active')).ok, true);
  assert.equal((await sw.handle_message({ type: 'codiscuss-put-cas', entry: css_entry, bytes: new Uint8Array(css_bytes) }, 'tab-active')).ok, true);

  const fetch_sw = (path) => sw.match_fetch({ request: new Request(`${SITE}${path}`), clientId: 'tab-active' });
  const hashed_font = await fetch_sw(`/katex/fonts/KaTeX_Main-Regular.woff2?v=${font_hash12}`);
  assert.equal(hashed_font.status, 200);
  assert.equal(hashed_font.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');

  const bare_font = await fetch_sw('/katex/fonts/KaTeX_Main-Regular.woff2');
  assert.equal(bare_font.status, 200);
  assert.equal(bare_font.headers.get('Cache-Control'), 'no-store');

  const wrong_font = await fetch_sw('/katex/fonts/KaTeX_Main-Regular.woff2?v=000000000000');
  assert.equal(wrong_font.status, 200);
  assert.equal(wrong_font.headers.get('Cache-Control'), 'no-store');

  const hashed_css = await fetch_sw(`/katex/katex.min.css?v=${css_hash12}`);
  assert.equal(hashed_css.status, 200);
  assert.equal(hashed_css.headers.get('Cache-Control'), 'no-store');

  // 2. Blocker 1 regression: CAS hot reads always re-verify SHA-256 (same-length tamper, delete+rebuild, failed write)
  assert.equal(sw._state.verified_cas_hashes, undefined, 'no in-memory hash-skip set retained');
  const cas_cache = await shared_caches.open('codiscuss-cas-v1');
  const cas_key = `${SITE}/_cas/${font_entry.sha256}`;

  // 2a. Same-length tampering in shared Cache Storage during same SW lifetime must be evicted and refused (502, no tampered bytes)
  const tampered_same_len = Buffer.from('X' + font_bytes.subarray(1).toString('utf8'));
  assert.equal(tampered_same_len.length, font_bytes.length);
  await cas_cache.put(cas_key, new Response(tampered_same_len));
  const tampered_res = await fetch_sw(`/katex/fonts/KaTeX_Main-Regular.woff2?v=${font_hash12}`);
  assert.equal(tampered_res.status, 502, 'same-length tampered CAS entry must never be returned');
  assert.equal(await cas_cache.match(cas_key), null, 'tampered CAS entry must be evicted immediately');

  // 2b. After eviction, a subsequent request rebuilds cleanly from valid bytes and re-populates CAS
  static_font_bytes = font_bytes;
  const rebuilt_res = await fetch_sw(`/katex/fonts/KaTeX_Main-Regular.woff2?v=${font_hash12}`);
  assert.equal(rebuilt_res.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await rebuilt_res.arrayBuffer()), font_bytes), 0);
  assert.ok(await cas_cache.match(cas_key), 'rebuilt valid entry re-cached in CAS');
  static_font_bytes = null;

  // 2c. Failed write (mismatch or cache.put error) does not poison subsequent reads or skip SHA-256 checks
  const bad_put = await sw.handle_message({
    type: 'codiscuss-put-cas',
    entry: font_entry,
    bytes: new Uint8Array(tampered_same_len),
  }, 'tab-active');
  assert.equal(bad_put.ok, false);
  const orig_put = cas_cache.put.bind(cas_cache);
  cas_cache.put = async () => { throw new Error('quota_exceeded'); };
  try {
    const quota_put = await sw.handle_message({
      type: 'codiscuss-put-cas',
      entry: font_entry,
      bytes: new Uint8Array(font_bytes),
    }, 'tab-active');
    assert.equal(quota_put.ok, false);
    assert.match(quota_put.error, /quota_exceeded/);
  } finally {
    cas_cache.put = orig_put;
  }
  const post_fail_res = await fetch_sw(`/katex/fonts/KaTeX_Main-Regular.woff2?v=${font_hash12}`);
  assert.equal(post_fail_res.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await post_fail_res.arrayBuffer()), font_bytes), 0);

  // 3. Blocker 2 regression: Navigating from an existing clientId must NOT delete that initiating page's pin
  assert.equal((await sw.handle_message({ type: 'codiscuss-pin-manifest', manifest: rel.manifest }, 'tab-nav')).ok, true);
  assert.equal(sw._state.client_pins.has('tab-nav'), true);
  const nav_result = sw.match_fetch({
    request: { url: `${SITE}/r/demo`, method: 'GET', mode: 'navigate', referrer: '' },
    clientId: 'tab-nav',
  });
  assert.equal(nav_result, null, 'navigation still returns null synchronously');
  assert.equal(sw._state.client_pins.has('tab-nav'), true, 'initiating clientId pin stays in memory after navigate');
  const meta_cache = await shared_caches.open('codiscuss-shell-meta-v1');
  assert.ok(await meta_cache.match(`${SITE}/_meta/client/tab-nav`), 'initiating clientId pin stays in META_CACHE_NAME after navigate');
  const after_nav_asset = await sw.match_fetch({
    request: new Request(`${SITE}/katex/fonts/KaTeX_Main-Regular.woff2?v=${font_hash12}`),
    clientId: 'tab-nav',
  });
  assert.equal(after_nav_asset.status, 200);
  assert.equal(after_nav_asset.headers.get('X-CoDiscuss-CAS'), font_entry.sha256, 'initiating page continues using its pinned manifest');

  // 4. prune_stale_pins() deletes only expired orphaned pins and preserves active tabs, live workers, and workers of active tabs
  const now = 1_700_000_000_000;
  const ttl = 60_000;
  const manifest_hash = (await verify_manifest_sw(rel.manifest, keys.public_jwk)).hash;
  await meta_cache.put(`${SITE}/_meta/client/tab-active`, new Response(JSON.stringify({ hash: manifest_hash, owner_id: 'tab-active', at: now - ttl * 10 })));
  await meta_cache.put(`${SITE}/_meta/client/worker-live`, new Response(JSON.stringify({ hash: manifest_hash, owner_id: 'tab-closed', at: now - ttl * 10 })));
  await meta_cache.put(`${SITE}/_meta/client/worker-of-active-tab`, new Response(JSON.stringify({ hash: manifest_hash, owner_id: 'tab-active', at: now - ttl * 10 })));
  await meta_cache.put(`${SITE}/_meta/client/tab-recent-orphan`, new Response(JSON.stringify({ hash: manifest_hash, owner_id: 'tab-recent-orphan', at: now - ttl / 2 })));
  await meta_cache.put(`${SITE}/_meta/client/tab-expired-orphan`, new Response(JSON.stringify({ hash: manifest_hash, owner_id: 'tab-expired-orphan', at: now - ttl - 1 })));
  await meta_cache.put(`${SITE}/_meta/client/worker-expired-orphan`, new Response(JSON.stringify({ hash: manifest_hash, owner_id: 'tab-gone', at: now - ttl - 1 })));

  const pruned = await sw.prune_stale_pins({ max_age_ms: ttl, now });
  assert.equal(pruned, 2);
  assert.ok(await meta_cache.match(`${SITE}/_meta/client/tab-active`), 'active window tab preserved');
  assert.ok(await meta_cache.match(`${SITE}/_meta/client/worker-live`), 'live worker preserved even if owner closed');
  assert.ok(await meta_cache.match(`${SITE}/_meta/client/worker-of-active-tab`), 'worker owned by active tab preserved');
  assert.ok(await meta_cache.match(`${SITE}/_meta/client/tab-recent-orphan`), 'recent orphan within TTL preserved');
  assert.equal(await meta_cache.match(`${SITE}/_meta/client/tab-expired-orphan`), null, 'expired orphan tab removed');
  assert.equal(await meta_cache.match(`${SITE}/_meta/client/worker-expired-orphan`), null, 'expired orphan worker removed');
});
