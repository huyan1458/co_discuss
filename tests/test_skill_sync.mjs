/** Focused tests for the read-only `codiscuss skill` CLI and persistent packed office-skill cache. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';

import {
  packaged_skill_path,
  shipped_skill_names,
} from '../runner/discussion_skills.mjs';

const CLI = resolve('runner/codiscuss.mjs');

function make_temp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('packaged_skill_path and codiscuss skill CLI return local paths and reject invalid names', () => {
  assert.ok(shipped_skill_names().includes('discuss-participant'));
  const path = packaged_skill_path('discuss-participant');
  assert.ok(isAbsolute(path));
  assert.ok(existsSync(path));

  assert.throws(() => packaged_skill_path('../package.json'));
  assert.throws(() => packaged_skill_path('rooms-overview')); // steward skill must not be exposed
  assert.throws(() => packaged_skill_path('does-not-exist'));

  const path_run = spawnSync(process.execPath, [CLI, 'skill', 'path', 'discuss-participant'], { encoding: 'utf8' });
  assert.equal(path_run.status, 0);
  assert.equal(path_run.stdout.trim(), path);

  const show_run = spawnSync(process.execPath, [CLI, 'skill', 'show', 'discuss-participant', '--json'], { encoding: 'utf8' });
  assert.equal(show_run.status, 0);
  const parsed = JSON.parse(show_run.stdout);
  assert.equal(parsed.name, 'discuss-participant');
  assert.equal(parsed.path, path);
  assert.ok(parsed.content.includes('discuss-participant'));

  const bad_run = spawnSync(process.execPath, [CLI, 'skill', 'path', '../secret'], { encoding: 'utf8' });
  assert.notEqual(bad_run.status, 0);
});

test('codiscuss skill path for packed office skill persists in cache after CLI exits', () => {
  const base = make_temp('codiscuss-skill-packed-');
  try {
    const fake_pkg = join(base, 'pkg');
    const home = join(base, 'home');
    mkdirSync(join(fake_pkg, 'runner'), { recursive: true });
    mkdirSync(join(fake_pkg, 'bundled'), { recursive: true });
    mkdirSync(join(fake_pkg, 'packages', 'assets', 'objects'), { recursive: true });

    writeFileSync(join(fake_pkg, 'package.json'), JSON.stringify({ name: 'codiscuss', version: '9.9.9' }), 'utf8');
    cpSync(resolve('bundled/catalog.json'), join(fake_pkg, 'bundled', 'catalog.json'));
    for (const file of ['discussion_skills.mjs', 'asset_package.mjs', 'bundled_catalog.mjs', 'files.mjs', 'i18n.mjs', 'i18n_en.mjs', 'workflows.mjs', 'workflow_flow.mjs']) {
      cpSync(resolve('runner', file), join(fake_pkg, 'runner', file));
    }
    const content = Buffer.from('# Packed DOCX Skill\n', 'utf8');
    const sha = createHash('sha256').update(content).digest('hex');
    writeFileSync(join(fake_pkg, 'packages', 'assets', 'package.json'), JSON.stringify({ name: 'codiscuss-assets', version: '1.0.0' }), 'utf8');
    writeFileSync(join(fake_pkg, 'packages', 'assets', 'objects', sha), content);
    writeFileSync(join(fake_pkg, 'packages', 'assets', 'skills.json'), JSON.stringify({
      docx: { 'SKILL.md': [sha, 0o644] },
    }), 'utf8');

    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); m.skill_cli(['path', 'docx']);`, join(fake_pkg, 'runner', 'discussion_skills.mjs')],
      { encoding: 'utf8', env: { ...process.env, DISCUSS_SERVICE_HOME: home } },
    );
    assert.equal(child.status, 0, child.stderr);
    const returned = child.stdout.trim();
    assert.ok(isAbsolute(returned));
    assert.ok(returned.startsWith(join(home, 'cache', 'office-skills')), `expected persistent cache path, got ${returned}`);
    assert.equal(existsSync(returned), true, 'SKILL.md must still exist after CLI process exits');
    assert.equal(readFileSync(returned, 'utf8'), '# Packed DOCX Skill\n');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
