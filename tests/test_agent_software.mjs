import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { agent_software_command, authorize_software_command, busy_adapters, update_item } from '../runner/agent_software.mjs';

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
