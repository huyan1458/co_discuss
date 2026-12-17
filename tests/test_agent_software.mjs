import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { agent_software_command, authorize_software_command } from '../runner/agent_software.mjs';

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
