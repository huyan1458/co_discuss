import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { lockdown_support } from '../runner/adapters/profiles.mjs';
import { trae_app } from '../runner/adapters/trae_app.mjs';
import { assert_trae_access, trae_restricted_access } from '../runner/adapters/trae_permissions.mjs';

test('TRAE CN rechecks the selected installation after upgrades and missing chat components', context => {
  const root = mkdtempSync(join(tmpdir(), 'trae-permission-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'Trae CN.exe');
  const app = join(root, 'resources', 'app');
  const chat = join(app, 'node_modules', '@byted-icube', 'ai-modules-chat', 'dist', 'index.mjs');
  mkdirSync(dirname(chat), { recursive: true });
  writeFileSync(executable, '');
  writeFileSync(chat, '');
  const inspect = () => trae_restricted_access({ executable, cwd: root });
  mkdirSync(join(root, '.trae'));
  writeFileSync(join(root, '.trae', 'hooks.json'), JSON.stringify({
    version: 1, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'exit 2' }] }] },
  }));
  assert.equal(inspect().supported, false);
  for (const version of ['3.4.35', '3.4.36']) {
    writeFileSync(join(app, 'product.json'), JSON.stringify({ applicationName: 'trae-cn', appVersion: version }));
    const result = inspect();
    assert.equal(result.version, version);
    assert.equal(result.chat_available, true);
    assert.equal(result.supported, false);
  }
  rmSync(chat);
  assert.equal(inspect().chat_available, false);
  assert.equal(inspect().supported, false);
  assert.throws(() => trae_app.validate({ executable, project_access: 'full' }), /TRAE CN/);
});

test('TRAE CN rejects old restricted room settings before launching a window', async () => {
  let launches = 0;
  for (const project_access of ['read', 'write', 'auto']) {
    const profile = { project_access };
    await assert.rejects(trae_app.deliver(profile, { session_id: 'previous' }, {}, () => { launches++; }),
      error => error.message === trae_app.restricted_access(profile).reason);
  }
  assert.equal(launches, 0);
});

test('TRAE CN never inherits full access after a downgrade or qualifies for confined work', () => {
  const profile = { adapter: 'trae_app', project_access: 'full' };
  assert.doesNotThrow(() => assert_trae_access(profile));
  for (const level of ['read', 'write', 'auto', 'own', undefined]) {
    profile.project_access = level;
    assert.throws(() => assert_trae_access(profile), /TRAE CN/);
    assert.equal(profile.project_access, level);
  }
  assert.equal(lockdown_support('trae_app', { platform: 'win32' }).supported, false);
});
