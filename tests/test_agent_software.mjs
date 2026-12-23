import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { admit_software } from '../runner/software_gate.mjs';
import { run_update_job, read_update_job, wait_for_idle, busy_rooms, agent_software_command, authorize_software_command, busy_adapters, detect_companion_app, detect_windows_appx, inspect_agent_software, update_item } from '../runner/agent_software.mjs';
import { probe_sanitized_login_statuses } from '../runner/cli_login.mjs';
import { adapter_profile } from '../runner/adapters/profiles.mjs';
import { admin_cli } from '../runner/admin_cli.mjs';
import { card_platform_ready, cached_quotas, launch_settings, refresh_account_quotas, save_launch_settings } from '../runner/discussion_launch.mjs';
import { member_delivery_block } from '../runner/free_runner.mjs';
import { set_software_disabled } from '../runner/launch_settings.mjs';
import { preload_software_cache, read_software_cache, read_software_snapshot, write_software_cache } from '../frontend/latest-guard.js';

function home_with_device(t, device = 'dev1') {
  const home = mkdtempSync(join(tmpdir(), 'codiscuss-software-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'devices.json'), JSON.stringify({ devices: { [device]: {} }, origins: {} }));
  return home;
}
const refused = code => error => error.code === code && error.http_status === 403;

test('only the local administrator page or a paired device may manage software', t => {
  const home = home_with_device(t);
  const clean = {};
  authorize_software_command(home, 'list', { browser: true, env: clean });
  authorize_software_command(home, 'update', { browser: true, remote: true, device: 'dev1', env: clean });
  // A member's room credential, an unpaired or missing device and a plain CLI call are all refused.
  assert.throws(() => authorize_software_command(home, 'list', { browser: true, access_file: 'x', env: clean }), refused('software_admin_required'));
  assert.throws(() => authorize_software_command(home, 'list', { browser: true, env: { DISCUSS_ACCESS_FILE: 'x' } }), refused('software_admin_required'));
  assert.throws(() => authorize_software_command(home, 'list', { browser: true, input: { token: 't' }, env: clean }), refused('software_admin_required'));
  assert.throws(() => authorize_software_command(home, 'update', { browser: false, env: clean }), refused('software_admin_required'));
  assert.throws(() => authorize_software_command(home, 'update', { browser: true, remote: true, device: 'ghost', env: clean }), refused('software_admin_required'));
  assert.throws(() => authorize_software_command(home, 'update', { browser: true, remote: true, env: clean }), refused('software_admin_required'));
});

test('an update names a known installed npm package only, and hosted accounts cannot update', async t => {
  const home = home_with_device(t);
  await assert.rejects(agent_software_command(home, { action: 'update' }, { browser: true, env: {} }), { code: 'software_target_missing' });
  await assert.rejects(agent_software_command(home, { action: 'update', id: 'ghost' }, { browser: true, env: {}, fetch_impl: async () => ({ ok: false }) }), { code: 'software_unknown' });
  await assert.rejects(agent_software_command(home, { action: 'update', id: 'claude' }, { browser: true, env: { CODISCUSS_ISOLATED_ACCOUNT: '1' } }), refused('software_hosted_forbidden'));
});

test('software with a member execution in progress is not updated', async t => {
  const home = home_with_device(t);
  const runtime = join(home, 'launches', 'one', 'runtime');
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(home, 'launches', 'one', 'config.json'), JSON.stringify({ participants: { Grok: { adapter: 'grok_cli' } } }));
  const db = new DatabaseSync(join(runtime, 'runtime.sqlite3'));
  db.exec('CREATE TABLE free_deliveries(member TEXT PRIMARY KEY, client_id TEXT, execution_id INTEGER, status TEXT, attempts INTEGER, started INTEGER, last_renew INTEGER, error TEXT)');
  db.prepare('INSERT INTO free_deliveries VALUES (?,?,?,?,?,?,?,?)').run('Grok', 'c', 1, 'running', 0, Date.now(), Date.now(), '');
  db.close();
  assert.deepEqual([...busy_adapters(home)], ['grok_cli']);
  assert.deepEqual([...busy_rooms(home).get('grok_cli')], ['one']);
  const item = { id: 'grok_cli', adapter: 'grok_cli', label: 'Grok', update_method: 'self', current_version: '1.0.0', executable: 'x' };
  const result = await update_item(home, item, { exec_impl: async () => { throw new Error('must not run'); } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'busy');
});

test('an update that leaves the version unchanged counts as failed', async t => {
  const home = home_with_device(t);
  const item = { id: 'grok_cli', adapter: 'grok_cli', label: 'Grok', update_method: 'self', current_version: '1.0.0', executable: 'x' };
  const same = async () => ({ items: [{ id: 'grok_cli', current_version: '1.0.0' }] });
  const unchanged = await update_item(home, item, { exec_impl: async () => '', inspect_impl: same });
  assert.deepEqual([unchanged.ok, unchanged.reason], [false, 'version_unchanged']);
  const newer = await update_item(home, item, { exec_impl: async () => '', inspect_impl: async () => ({ items: [{ id: 'grok_cli', current_version: '1.1.0' }] }) });
  assert.deepEqual([newer.ok, newer.after_version], [true, '1.1.0']);
});

const quiet_network = { browser: true, env: {}, fetch_impl: async () => ({ ok: false }) };

test('disabling a software row keeps the saved model and effort', async t => {
  const home = home_with_device(t);
  const executable = join(home, 'claude.cmd');
  writeFileSync(executable, '@exit /b 0\r\n');
  save_launch_settings(home, { participants: { Claude: { adapter: 'claude', executable, model: 'opus', effort: 'high' } } });
  const disabled = await agent_software_command(home, { action: 'disable', id: 'claude' }, quiet_network);
  assert.equal(disabled.items.find(item => item.id === 'claude').disabled, true);
  assert.deepEqual(disabled.disabled_software, ['claude']);
  const saved = launch_settings(home).participants.Claude;
  assert.deepEqual({ model: saved.model, effort: saved.effort, executable: saved.executable }, { model: 'opus', effort: 'high', executable });
  const enabled = await agent_software_command(home, { action: 'enable', id: 'claude' }, quiet_network);
  assert.equal(enabled.items.find(item => item.id === 'claude').disabled, false);
  assert.deepEqual(enabled.disabled_software, []);
  assert.equal(launch_settings(home).participants.Claude.model, 'opus');
});

test('a software that is not installed cannot be disabled, and an unknown id is refused', async t => {
  const home = home_with_device(t);
  const listed = await agent_software_command(home, {}, quiet_network);
  const missing = listed.items.find(item => !item.installed);
  if (missing) {
    await assert.rejects(agent_software_command(home, { action: 'disable', id: missing.id }, quiet_network), { code: 'software_not_installed' });
    assert.equal(launch_settings(home).disabled_software, undefined);
  }
  await assert.rejects(agent_software_command(home, { action: 'disable', id: 'not-a-software' }, quiet_network), { code: 'software_unknown' });
});

function pin_chinese(t) {
  const language = process.env.CODISCUSS_LANG;
  process.env.CODISCUSS_LANG = 'zh-CN';
  t.after(() => { if (language === undefined) delete process.env.CODISCUSS_LANG; else process.env.CODISCUSS_LANG = language; });
}

test('quota refresh and launch quota skip an account only when every configured app is disabled', async t => {
  pin_chinese(t);
  const home = home_with_device(t);
  const executable = join(home, 'claude.cmd');
  writeFileSync(executable, '@exit /b 0\r\n');
  save_launch_settings(home, { participants: {
    Claude: { adapter: 'claude', executable, model: 'opus', effort: 'high' },
    Codex: { adapter: 'codex_cli', executable, model: 'gpt-5.4', effort: 'medium' },
  } });
  set_software_disabled(home, 'claude', true);
  let reads = 0;
  const once = await refresh_account_quotas({ api_home: home }, [
    { adapter: 'claude' }, { adapter: 'codex_cli' }, { adapter: 'codex' },
  ], undefined, { read: async () => { reads += 1; return { windows: [{ kind: 'five_hour', used: 0.2 }] }; }, report: async () => {} });
  assert.equal(reads, 1);
  assert.deepEqual(once.disabled, ['Claude']);
  await assert.rejects(refresh_account_quotas({ api_home: home }, [{ adapter: 'claude' }], 'Claude', {
    read: async () => { reads += 1; return null; }, report: async () => {},
  }), /停用/);
  assert.equal(reads, 1);
  set_software_disabled(home, 'codex_cli', true);
  set_software_disabled(home, 'codex', true);
  const both = await refresh_account_quotas({ api_home: home }, [{ adapter: 'codex_cli' }, { adapter: 'codex' }], undefined, {
    read: async () => { throw new Error('must not read'); }, report: async () => {},
  });
  assert.deepEqual(both, { refreshed: [], failed: [], pending: [], disabled: ['Codex'] });
  const cached = await cached_quotas(home, { read_view: async () => ({ quotas: { Claude: { updated_at: 10, windows: [{ kind: 'five_hour', minutes: 300, used: 0.4, resets_at: 9e9 }] } } }) });
  assert.deepEqual(cached.accounts, [{ account: 'Claude', status: 'disabled', disabled: true }]);
});

test('disabled software leaves the invite list and is refused before a room wake', async t => {
  pin_chinese(t);
  const home = home_with_device(t);
  const executable = join(home, 'claude.cmd');
  writeFileSync(executable, '@exit /b 0\r\n');
  save_launch_settings(home, { participants: { Claude: { adapter: 'claude', executable, model: 'opus', effort: 'high' } } });
  assert.equal(card_platform_ready(home, 'Claude'), true);
  assert.equal(member_delivery_block(home, { adapter: 'claude' }), '');
  set_software_disabled(home, 'claude', true);
  assert.equal(card_platform_ready(home, 'Claude'), false);
  assert.equal(member_delivery_block(home, { adapter: 'claude' }), '该软件已在设置中停用');
  assert.equal(member_delivery_block(home, { adapter: 'codex_cli' }), '');
});

test('admin software disable and enable call the software endpoint', async t => {
  const home = home_with_device(t);
  const access = process.env.DISCUSS_ACCESS_FILE;
  delete process.env.DISCUSS_ACCESS_FILE;
  t.after(() => { if (access === undefined) delete process.env.DISCUSS_ACCESS_FILE; else process.env.DISCUSS_ACCESS_FILE = access; });
  const calls = [];
  const client = async () => async (path, body) => { calls.push([path, body]); return { ok: true }; };
  await admin_cli(['software', 'disable', 'claude', '--data', home], { print() {}, client });
  await admin_cli(['software', 'enable', 'claude', '--data', home], { print() {}, client });
  for (const args of [['connect', 'doubao', process.execPath], ['install', 'doubao', 'pkg@1'], ['defer', 'claude'], ['cancel', 'claude']])
    await admin_cli(['software', ...args, '--data', home], { print() {}, client });
  assert.deepEqual(calls, [
    ['agent-software', { action: 'disable', id: 'claude' }],
    ['agent-software', { action: 'enable', id: 'claude' }],
    ['agent-software', { action: 'connect', id: 'doubao', path: process.execPath }],
    ['agent-software', { action: 'install', id: 'doubao', source: 'pkg@1' }],
    ['agent-software', { action: 'defer', id: 'claude' }],
    ['agent-software', { action: 'cancel', id: 'claude' }],
  ]);
  await assert.rejects(admin_cli(['software', 'disable', '--data', home], { print() {}, client }), /software/);
});

function memory_storage(quota) {
  const bag = new Map();
  return {
    getItem: (key) => bag.has(key) ? bag.get(key) : null,
    setItem: (key, value) => {
      if (quota && value.length > quota) throw new Error('quota');
      bag.set(key, value);
    },
    removeItem: (key) => bag.delete(key),
  };
}

test('the software list cache is isolated per computer and survives a full store', () => {
  const storage = memory_storage();
  const claude = { items: [{ id: 'claude', disabled: false }], disabled_software: [] };
  write_software_cache('http://local|local|', claude, storage);
  write_software_cache('http://local|paired|', { items: [{ id: 'codex', disabled: true }], disabled_software: ['codex'] }, storage);
  assert.deepEqual(read_software_cache('http://local|local|', storage), claude);
  assert.equal(read_software_cache('http://other|local|', storage), null);
  storage.setItem('codiscuss.agent-software-cache', '{');
  assert.equal(read_software_cache('http://local|local|', storage), null);
  const tight = memory_storage(1);
  write_software_cache('http://local|local|', claude, tight);
  assert.equal(read_software_cache('http://local|local|', tight), null);
  const once = memory_storage();
  const real = once.setItem;
  once.setItem = (key, value) => { once.setItem = real; throw new Error('quota'); };
  write_software_cache('http://local|local|', claude, once);
  assert.deepEqual(read_software_cache('http://local|local|', once), claude);
});

test('agent-software list uses the local disk snapshot cache and overlays live disabled state', async t => {
  const home = home_with_device(t);
  const now = Date.now();
  writeFileSync(join(home, 'software-list-cache.json'), JSON.stringify({
    checked_at: now,
    items: [{ id: 'claude', label: 'Claude Code', installed: true, status: 'ok', disabled: false }],
  }));
  const first = await agent_software_command(home, {}, { browser: true, env: {}, now: now + 1000 });
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].id, 'claude');
  assert.equal(first.items[0].disabled, false);

  // Toggling disable updates both live state and the cached list without re-probing.
  const disabled = await agent_software_command(home, { action: 'disable', id: 'claude' }, { browser: true, env: {}, now: now + 2000 });
  assert.equal(disabled.items[0].disabled, true);
  assert.deepEqual(disabled.disabled_software, ['claude']);

  // A subsequent list still hits the fresh cache and reflects the disabled flag.
  const again = await agent_software_command(home, {}, { browser: true, env: {}, now: now + 3000 });
  assert.equal(again.items[0].disabled, true);
  assert.deepEqual(again.disabled_software, ['claude']);
});

test('preload_software_cache shares an in-flight read and populates both memory and browser storage', async () => {
  const storage = memory_storage();
  const scope = 'https://ai-co-discuss.pages.dev|machine-1|';
  let calls = 0;
  let finish;
  const bridge = {
    local_request(action) {
      assert.equal(action, 'agent-software');
      calls += 1;
      return new Promise(resolve => { finish = resolve; });
    },
  };
  const first = preload_software_cache(bridge, scope, { storage });
  const second = preload_software_cache(bridge, scope, { force: true, storage });
  assert.equal(calls, 1);
  assert.equal(first, second);
  const payload = { items: [{ id: 'claude', label: 'Claude Code', status: 'ok' }], disabled_software: [] };
  finish(payload);
  assert.deepEqual(await first, payload);
  assert.deepEqual(read_software_snapshot(scope, storage), payload);
  assert.deepEqual(read_software_cache(scope, storage), payload);
});

test('agent-software reports non-blocking version_warning across adapters and reserves restricted_access for unsupported installs', async t => {
  const home = home_with_device(t);
  const now = Date.now();
  const windows = process.platform === 'win32';
  const pkg = windows ? join(home, 'node_modules', '@deepseek-ai', 'dsh') : join(home, 'dsh');
  const entry = join(pkg, 'lib', 'bin.js');
  const manifest = join(pkg, 'package.json');
  mkdirSync(join(pkg, 'lib'), { recursive: true });
  writeFileSync(entry, '');
  writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.3' }));
  const dsh_exec = windows ? join(home, 'dsh.cmd') : entry;
  if (windows) writeFileSync(dsh_exec, '@echo off\r\n');
  const doubao_exec = join(home, windows ? 'doubao.cmd' : 'doubao');
  writeFileSync(doubao_exec, windows ? '@echo off\r\n' : '');
  const codex_exec = join(home, windows ? 'codex.exe' : 'codex');
  writeFileSync(codex_exec, '');

  writeFileSync(join(home, 'software-list-cache.json'), JSON.stringify({
    checked_at: now,
    items: [
      { id: 'deepseek_harness', adapter: 'deepseek_harness', label: 'DeepSeek Harness', installed: true, status: 'ok', executable: dsh_exec, current_version: '0.3.0-rc.3' },
      { id: 'doubao', adapter: 'doubao', label: '豆包 CLI', installed: true, status: 'ok', executable: doubao_exec, current_version: '2.40.2' },
      { id: 'codex_cli', adapter: 'codex_cli', label: 'Codex CLI', installed: true, status: 'ok', executable: codex_exec, current_version: '0.199.0' },
    ],
  }));

  // Verified baseline versions have neither restricted_access nor version_warning; newer versions of any software get non-blocking version_warning.
  const listed = await agent_software_command(home, {}, { browser: true, env: {}, now: now + 1000 });
  const dsh_verified = listed.items.find(item => item.id === 'deepseek_harness');
  assert.equal(dsh_verified.restricted_access, undefined);
  assert.equal(dsh_verified.version_warning, undefined);
  assert.equal(dsh_verified.verified_version, '0.3.0-rc.3');
  const doubao_verified = listed.items.find(item => item.id === 'doubao');
  assert.equal(doubao_verified.restricted_access, undefined);
  assert.equal(doubao_verified.version_warning, undefined);
  const codex_newer = listed.items.find(item => item.id === 'codex_cli');
  assert.equal(codex_newer.restricted_access, undefined);
  assert.equal(codex_newer.version_warning?.unverified, true);
  assert.equal(codex_newer.version_warning?.version, '0.199.0');
  assert.equal(codex_newer.version_warning?.verified_version, adapter_profile('codex_cli').verified_version);
  assert.equal(codex_newer.version_warning?.reason_text?.params?.version, '0.199.0');

  // Newer DSH version (9.9.9 > 0.3.0-rc.3) gets non-blocking version_warning and NO restricted_access block.
  writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9' }));
  writeFileSync(join(home, 'software-list-cache.json'), JSON.stringify({
    checked_at: now,
    items: [
      { id: 'deepseek_harness', adapter: 'deepseek_harness', label: 'DeepSeek Harness', installed: true, status: 'ok', executable: dsh_exec, current_version: '9.9.9' },
      { id: 'doubao', adapter: 'doubao', label: '豆包 CLI', installed: true, status: 'ok', executable: doubao_exec, current_version: '2.99.0' },
    ],
  }));
  const newer = await agent_software_command(home, {}, { browser: true, env: {}, now: now + 2000 });
  const dsh_newer = newer.items.find(item => item.id === 'deepseek_harness');
  assert.equal(dsh_newer.restricted_access, undefined);
  assert.equal(dsh_newer.version_warning?.unverified, true);
  assert.equal(dsh_newer.version_warning?.version, '9.9.9');
  assert.equal(dsh_newer.version_warning?.verified_version, '0.3.0-rc.3');
  const doubao_newer = newer.items.find(item => item.id === 'doubao');
  assert.equal(doubao_newer.restricted_access, undefined);
  assert.equal(doubao_newer.version_warning?.unverified, true);
  assert.equal(doubao_newer.version_warning?.verified_version, '2.40.2');

  // Below-minimum DSH (< 0.2.2-rc.3) still reports hard restricted_access.supported === false.
  writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1' }));
  writeFileSync(join(home, 'software-list-cache.json'), JSON.stringify({
    checked_at: now,
    items: [{ id: 'deepseek_harness', adapter: 'deepseek_harness', label: 'DeepSeek Harness', installed: true, status: 'ok', executable: dsh_exec, current_version: '0.2.1' }],
  }));
  const old = await agent_software_command(home, {}, { browser: true, env: {}, now: now + 3000 });
  const dsh_old = old.items.find(item => item.id === 'deepseek_harness');
  assert.equal(dsh_old.restricted_access?.supported, false);
  assert.equal(dsh_old.restricted_access?.version, '0.2.1');
  assert.equal(dsh_old.version_warning, undefined);
});

test('software list follows platform order with each app immediately after its cli', async t => {
  const home = home_with_device(t);
  const listed = await agent_software_command(home, {}, quiet_network);
  assert.deepEqual(listed.items.map(item => item.id), [
    'claude',
    'codex_cli',
    'codex',
    'antigravity_cli',
    'antigravity',
    'grok_cli',
    'deepseek_harness',
    'doubao',
    'codebuddy',
    'trae_cli',
    'trae_app',
    'cursor',
  ]);
  const cached = await agent_software_command(home, {}, {
    browser: true,
    env: {},
    now: Date.now() + 1000,
  });
  assert.deepEqual(cached.items.map(item => item.id), listed.items.map(item => item.id));
});

test('connecting a missed CLI adds only that platform and reuses the setup skill installer', async t => {
  const home = home_with_device(t);
  const Claude = { adapter: 'claude', executable: process.execPath, model: 'kept' };
  save_launch_settings(home, { participants: { Claude } });
  const context = { ...quiet_network, skills_home: join(home, 'fixture-user'), search_path: '' };
  const result = await agent_software_command(home, { action: 'connect', id: 'doubao', path: process.execPath }, context);
  assert.equal(result.items.find(row => row.id === 'doubao').connected, true);
  const saved = launch_settings(home).participants;
  assert.deepEqual(saved.Claude, Claude);
  assert.equal(saved.Doubao.executable, process.execPath);
  assert.equal(saved.Doubao.adapter, 'doubao');
  assert.ok(existsSync(join(context.skills_home, '.agents', 'skills', 'discuss-participant', 'SKILL.md')));
  await assert.rejects(agent_software_command(home, { action: 'connect', id: 'doubao', path: 'relative' }, context));
  await assert.rejects(agent_software_command(home, { action: 'install', id: 'doubao', source: 'other@1' },
    { ...context, inspect_impl: async () => result }));
  for (const action of ['connect', 'install', 'defer', 'cancel']) {
    assert.throws(() => authorize_software_command(home, action, { browser: true, env: { CODISCUSS_ISOLATED_ACCOUNT: '1' } }), refused('software_hosted_forbidden'));
  }
});

test('waiting can be cancelled and installation gates only its own adapter until verification', async t => {
  const home = home_with_device(t);
  const item = { id: 'grok_cli', adapter: 'grok_cli', label: 'Grok', installed: true, update_method: 'self', current_version: '1.0.0', executable: 'fixture' };
  let token, started;
  const context = { ...quiet_network, inspect_impl: async () => ({ items: [{ ...item }] }), spawn_job: id => { token = id; } };
  const deferred = { action: 'defer', id: item.id };
  const waiting = await agent_software_command(home, deferred, context);
  assert.equal(waiting.items[0].waiting, true);
  await agent_software_command(home, { action: 'cancel', id: item.id }, context);
  await wait_for_idle(home, item.id, token, { ...context, spawn_job: () => assert.fail() });
  assert.equal(read_update_job(home), null);
  await agent_software_command(home, deferred, context);
  await wait_for_idle(home, item.id, token, { ...context, spawn_job: () => { started = true; } });
  assert.ok(started);
  assert.equal(admit_software(home, item.id, () => true), null);
  const result = await run_update_job(home, read_update_job(home).id, { ...context, exec_impl: async () => {
    assert.equal(admit_software(home, item.id, () => true), null);
    assert.equal(admit_software(home, 'claude', () => true), true);
    item.current_version = '2.0.0';
  } });
  assert.equal(result.updated[0].ok, true);
  assert.equal(admit_software(home, item.id, () => true), true);
});

test('install pins the confirmed catalog version and connects from the npm prefix without a service restart', async t => {
  const home = home_with_device(t);
  const bin = process.platform === 'win32' ? home : join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, process.platform === 'win32' ? 'doubao.exe' : 'doubao');
  const item = { id: 'doubao', adapter: 'doubao', connectable: true, installable: true, current_version: '',
    label: 'Doubao', npm_package: adapter_profile('doubao').distribution.npm_package, latest_version: '2.40.2' };
  const context = { ...quiet_network, skills_home: join(home, 'user'), spawn_job() {},
    run_sync: () => ({ status: 0, stdout: home }), inspect_impl: async () => ({ items: [{ ...item }] }),
    install_impl: async (pkg, version, prefix) => {
      assert.equal(admit_software(home, 'doubao', () => true), null);
      assert.equal(admit_software(home, 'claude', () => true), true);
      assert.deepEqual([pkg, version, prefix], [item.npm_package, '2.40.2', home]);
      if (process.platform === 'win32') copyFileSync(process.execPath, exe);
      else writeFileSync(exe, '#!/bin/sh\necho 2.40.2\n', { mode: 0o755 });
      Object.assign(item, { current_version: version, installed: true, version_ok: true, executable: exe });
    } };
  const request = { action: 'install', id: 'doubao', source: item.npm_package + '@2.40.2' };
  await assert.rejects(agent_software_command(home, { ...request, source: item.npm_package + '@1.0.0' }, context));
  const { job } = await agent_software_command(home, request, context);
  const finished = await run_update_job(home, job.id, context);
  assert.ok(finished.updated[0].ok);
  assert.equal(launch_settings(home).participants.Doubao.executable, exe);
  assert.equal(admit_software(home, 'doubao', () => true), true);
});

test('a failed executable check keeps only the affected adapter paused until a successful recheck', async t => {
  const home = home_with_device(t);
  const item = { id: 'grok_cli', adapter: 'grok_cli', label: 'Grok', installed: true, update_method: 'self',
    executable: 'fixture', current_version: '1.0.0', version_ok: true };
  const context = { ...quiet_network, spawn_job() {}, inspect_impl: async () => ({ items: [{ ...item }] }),
    exec_impl: async () => { item.version_ok = false; } };
  const { job } = await agent_software_command(home, { action: 'update', id: item.id }, context);
  assert.equal((await run_update_job(home, job.id, context)).updated[0].ok, false);
  await agent_software_command(home, { action: 'refresh' }, context);
  assert.equal(admit_software(home, item.id, () => true), null);
  assert.equal(admit_software(home, 'claude', () => true), true);
  item.version_ok = true;
  await agent_software_command(home, { action: 'refresh' }, context);
  assert.equal(admit_software(home, item.id, () => true), true);
});

test('windows_appx detection resolves versioned Microsoft Store apps without hardcoding paths', async t => {
  const home = home_with_device(t);
  const pkg_dir = join(home, 'OpenAI.Codex_26.1215.9514.0_x64__test');
  const exe = join(pkg_dir, 'app', 'Codex.exe');
  mkdirSync(join(pkg_dir, 'app'), { recursive: true });
  writeFileSync(exe, 'stub');
  const spec = adapter_profile('codex').windows_appx;
  assert.deepEqual(spec, { package: 'OpenAI.Codex', executable: ['app', 'Codex.exe'] });

  const mock_run = (cmd, args, opts) => {
    if (cmd !== 'powershell.exe') return { status: 1, stdout: '' };
    if (opts?.env?.DISCUSS_APPX_PACKAGE === 'OpenAI.Codex') {
      return { status: 0, stdout: JSON.stringify({ path: pkg_dir, version: '26.1215.9514.0' }) };
    }
    return { status: 0, stdout: '' };
  };

  assert.deepEqual(detect_windows_appx(spec, { platform: 'darwin', run_sync: mock_run }), { executable: '', version: '' });
  assert.deepEqual(detect_windows_appx(spec, { platform: 'win32', run_sync: mock_run }), { executable: exe, version: '26.1215.9514.0' });
  assert.deepEqual(detect_windows_appx({ package: 'Missing.App', executable: ['app', 'Missing.exe'] }, { platform: 'win32', run_sync: mock_run }), { executable: '', version: '' });

  if (process.platform === 'win32') {
    const report = await inspect_agent_software(home, { env: {}, search_path: '', fetch_impl: async () => ({ ok: false }), run_sync: mock_run });
    const codex_app = report.items.find(item => item.id === 'codex');
    assert.equal(codex_app.installed, true);
    assert.equal(codex_app.version_ok, true);
    assert.equal(codex_app.status, 'ok');
    assert.equal(codex_app.executable, exe);
    assert.equal(codex_app.current_version, '26.1215.9514.0');
  }
});

test('companion_app detection attaches Claude Desktop status under the claude adapter', async t => {
  const home = home_with_device(t);
  const local_app_data = join(home, 'LocalAppData');
  const claude_desktop = join(local_app_data, 'AnthropicClaude', 'claude.exe');
  mkdirSync(join(local_app_data, 'AnthropicClaude'), { recursive: true });
  writeFileSync(claude_desktop, 'stub');
  const spec = adapter_profile('claude').companion_app;
  const mock_run = () => ({ status: 1, stdout: '' });

  assert.deepEqual(detect_companion_app(spec, { platform: 'win32', env: { LOCALAPPDATA: local_app_data }, run_sync: mock_run }), {
    label: 'Claude Desktop',
    installed: true,
    executable: claude_desktop,
    version: '',
  });
  assert.deepEqual(detect_companion_app(spec, { platform: 'win32', env: { LOCALAPPDATA: join(home, 'empty') }, run_sync: mock_run }), {
    label: 'Claude Desktop',
    installed: false,
    executable: '',
    version: '',
  });

  if (process.platform === 'win32') {
    const report = await inspect_agent_software(home, { env: { LOCALAPPDATA: local_app_data }, search_path: '', fetch_impl: async () => ({ ok: false }), run_sync: mock_run });
    const claude = report.items.find(item => item.id === 'claude');
    assert.equal(claude.companion_app.installed, true);
    assert.equal(claude.companion_app.executable, claude_desktop);
  }
});


test('probe_sanitized_login_statuses strips emails and custom API URLs while classifying sign-in states', t => {
  const home = home_with_device(t);
  const codex_exe = join(home, 'codex.exe');
  const agy_exe = join(home, 'agy.exe');
  const claude_exe = join(home, 'claude.exe');
  writeFileSync(codex_exe, 'stub');
  writeFileSync(agy_exe, 'stub');
  writeFileSync(claude_exe, 'stub');

  const sanitized = probe_sanitized_login_statuses(
    { codex: codex_exe, agy: agy_exe, claude: claude_exe, grok_cli: codex_exe },
    {
      run_sync: () => ({
        status: 0,
        stdout: JSON.stringify({
          codex: { installed: true, signed_in: true, method: 'third_party', detail: 'https://secret-gateway.example/v1' },
          agy: { installed: true, signed_in: true, method: 'google', detail: 'owner@example.com' },
          claude: { installed: true, signed_in: false, method: 'none', detail: '' },
        }),
      }),
    },
  );
  assert.deepEqual(sanitized, {
    codex: { state: 'signed_in', method: 'third_party' },
    agy: { state: 'signed_in', method: 'google' },
    claude: { state: 'signed_out', method: '' },
  });
  assert.equal(JSON.stringify(sanitized).includes('example'), false);
});

test('inspect_agent_software distinguishes signed_in, signed_out, manual, app, path_missing and supports disconnect', async t => {
  const home = home_with_device(t);
  const missing_claude = join(home, 'gone', 'claude.exe');
  const codex_stub = join(home, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const agy_stub = join(home, process.platform === 'win32' ? 'agy.exe' : 'agy');
  const grok_stub = join(home, process.platform === 'win32' ? 'grok.exe' : 'grok');
  for (const [file, ver] of [[codex_stub, '0.179.0'], [agy_stub, '1.6.1'], [grok_stub, '2.0.25']]) {
    if (process.platform === 'win32') copyFileSync(process.execPath, file);
    else writeFileSync(file, `#!/bin/sh\necho ${ver}\n`, { mode: 0o755 });
  }
  save_launch_settings(home, {
    participants: {
      Claude: { adapter: 'claude', executable: missing_claude, model: 'opus', effort: 'high' },
      Codex: { adapter: 'codex_cli', executable: codex_stub },
      Antigravity: { adapter: 'antigravity_cli', executable: agy_stub },
      Grok: { adapter: 'grok_cli', executable: grok_stub },
    },
  });

  const pkg_dir = join(home, 'OpenAI.Codex_26.1215.9514.0_x64__test');
  const codex_app_exe = join(pkg_dir, 'app', 'Codex.exe');
  mkdirSync(join(pkg_dir, 'app'), { recursive: true });
  writeFileSync(codex_app_exe, 'stub');
  const mock_run = (cmd, _args, opts) => {
    if (cmd === 'powershell.exe' && opts?.env?.DISCUSS_APPX_PACKAGE === 'OpenAI.Codex') {
      return { status: 0, stdout: JSON.stringify({ path: pkg_dir, version: '26.1215.9514.0' }) };
    }
    return { status: 1, stdout: '' };
  };

  const context = {
    browser: true,
    env: {},
    search_path: '',
    fetch_impl: async () => ({ ok: false }),
    run_sync: mock_run,
    login_probe_impl: () => ({
      codex: { state: 'signed_in', method: 'chatgpt' },
      agy: { state: 'signed_out', method: '' },
    }),
  };

  const report = await agent_software_command(home, { action: 'refresh' }, context);
  const by_id = Object.fromEntries(report.items.map(item => [item.id, item]));

  assert.equal(by_id.claude.installed, false);
  assert.equal(by_id.claude.path_missing, true);
  assert.equal(by_id.claude.configured_executable, missing_claude);
  assert.equal(by_id.claude.connected, false);
  assert.equal(by_id.claude.login_state, 'none');

  assert.equal(by_id.codex_cli.login_state, 'signed_in');
  assert.equal(by_id.codex_cli.login_method, 'chatgpt');
  assert.equal(by_id.antigravity_cli.login_state, 'signed_out');
  assert.equal(by_id.grok_cli.login_state, 'manual');
  if (process.platform === 'win32') {
    assert.equal(by_id.codex.login_state, 'app');
  }
  assert.equal(by_id.cursor.login_state, 'none');

  assert.throws(() => authorize_software_command(home, 'disconnect', { browser: true, env: { CODISCUSS_ISOLATED_ACCOUNT: '1' } }), refused('software_hosted_forbidden'));
  const cli_calls = [];
  const access = process.env.DISCUSS_ACCESS_FILE;
  delete process.env.DISCUSS_ACCESS_FILE;
  t.after(() => { if (access === undefined) delete process.env.DISCUSS_ACCESS_FILE; else process.env.DISCUSS_ACCESS_FILE = access; });
  await admin_cli(['software', 'disconnect', 'claude', '--data', home], { print() {}, client: async () => async (p, b) => { cli_calls.push([p, b]); return { ok: true }; } });
  assert.deepEqual(cli_calls, [['agent-software', { action: 'disconnect', id: 'claude' }]]);

  const cleaned = await agent_software_command(home, { action: 'disconnect', id: 'claude' }, context);
  const claude_after = cleaned.items.find(item => item.id === 'claude');
  assert.equal(claude_after.path_missing, false);
  assert.equal(claude_after.configured_executable, '');
  assert.deepEqual(launch_settings(home).participants.Claude, { adapter: 'claude', model: 'opus', effort: 'high' });
});
