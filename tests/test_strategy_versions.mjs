import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  document_history, list_strategy_versions, mark_strategy_stable, read_strategy_version,
  record_strategy_version, strategy_snapshot, strategy_version,
} from '../runner/strategy_versions.mjs';

const COMMIT_ID = /^[0-9a-f]{40}$/;
const DOC_V1 = { version: 1, strategy: '## 通用\n初版策略', created_at: '2026-12-16T00:00:00.000Z', summary: '保存初版' };
const DOC_V2 = { version: 2, strategy: '## 通用\n更新后策略', created_at: '2026-12-16T01:00:00.000Z', summary: '确认修改' };

function home_for_test(t) {
  const home = mkdtempSync(join(tmpdir(), 'strategies-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function git(home, ...args) {
  return execFileSync('git', args, { cwd: join(home, 'strategies'), windowsHide: true, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trimEnd();
}

test('document versions record clean history, ignore unrelated profile commits in document_history and support restore', t => {
  const home = home_for_test(t);
  assert.equal(strategy_version(home), '');
  assert.equal(existsSync(join(home, 'strategies')), false);
  const first = record_strategy_version(home, { host_experience: { documents: { ...DOC_V1, memory: 'must stay private' } } });
  assert.match(first, COMMIT_ID);
  assert.deepEqual(read_strategy_version(home, first).host_experience.documents, DOC_V1);
  // Repeating the same snapshot creates no extra commit.
  assert.equal(record_strategy_version(home, { host_experience: { documents: DOC_V1, document_proposals: [{ id: 'p1' }] } }), first);
  // A member prompt change creates an account snapshot commit, but not a new document_history row.
  const prompt_commit = record_strategy_version(home, {
    host_experience: { documents: DOC_V1 },
    participants: { Codex: { system_prompt: '专注后端' } },
  });
  assert.notEqual(prompt_commit, first);
  const second = record_strategy_version(home, {
    host_experience: { documents: DOC_V2 },
    participants: { Codex: { system_prompt: '专注后端' } },
  });
  assert.deepEqual(list_strategy_versions(home), [second, prompt_commit, first]);
  const history = document_history(home);
  assert.equal(history.available, true);
  assert.deepEqual(history.versions.map(row => [row.id, row.version, row.summary, row.stable]), [
    [second, 2, '确认修改', false],
    [first, 1, '保存初版', false],
  ]);
});

test('only active documents and editable prompt layers reach the Git tree while legacy and private fields are omitted', t => {
  const home = home_for_test(t);
  const secret = 'private-fixture';
  const settings = {
    host_experience: {
      documents: { ...DOC_V1, extra: secret },
      document_proposals: [{ id: 'p1', source: secret }],
      entries: [{ id: 'rule', text: secret, enabled: true }],
      history: [secret], reviews: [secret], organized: { text: secret }, admissions: [secret], suggestions: [{ text: secret }],
    },
    host_strategies: [{ name: '个人', text: secret }],
    strategy_trials: { one: [{ id: 'rule', after: { text: secret } }] },
    system_prompts: { program: '共用', managed: secret, host: secret, platforms: { Codex: '平台', token: secret },
      host_model_rules: { 'model:example': { text: '模型', source: secret }, 'neon-ui-delivery': { enabled: false }, token: secret } },
    participants: { Codex: { system_prompt: '专属', api_key_ref: secret, project_access: secret }, Claude: { system_prompt: '' } },
    messages: [secret], owner_token: secret, allowed_tools: [secret], host_permissions: { invite: true },
  };
  const version = record_strategy_version(home, settings);
  assert.match(version, COMMIT_ID);
  const file = git(home, 'ls-tree', '-r', '--name-only', version);
  const raw = git(home, 'cat-file', 'blob', `${version}:${file}`);
  assert.doesNotMatch(raw, /private-fixture/);
  assert.deepEqual(JSON.parse(raw), {
    host_experience: { documents: DOC_V1 },
    system_prompts: { program: '共用', platforms: { Codex: '平台' },
      host_model_rules: { 'model:example': { text: '模型' }, 'neon-ui-delivery': { enabled: false } } },
    participants: { Codex: { system_prompt: '专属' }, Claude: { system_prompt: '' } },
  });
  settings.host_experience.entries[0].text = 'changed-legacy';
  settings.participants = { Claude: settings.participants.Claude, Codex: settings.participants.Codex };
  assert.equal(record_strategy_version(home, settings), version);
  settings.participants.Codex.system_prompt = '新提示';
  const next = record_strategy_version(home, settings);
  assert.equal(read_strategy_version(home, next).participants.Codex.system_prompt, '新提示');
  assert.deepEqual(strategy_snapshot({}), {
    host_experience: {},
    system_prompts: { program: '', platforms: {}, host_model_rules: {} },
    participants: {},
  });
});

test('accounts have independent histories and ignore inherited Git repository and configuration', t => {
  const first = home_for_test(t);
  const second = home_for_test(t);
  const original = record_strategy_version(first, { system_prompts: { program: '甲' } });
  const config = join(first, 'gitconfig');
  const index = join(first, 'index');
  writeFileSync(config, 'invalid git config');
  const inherited = { GIT_DIR: join(first, 'strategies'), GIT_INDEX_FILE: index,
    GIT_CONFIG_GLOBAL: config, GIT_AUTHOR_NAME: 'private-fixture', GIT_WORK_TREE: first };
  const saved = Object.keys(inherited).map(key => [key, process.env[key]]);
  let other;
  try {
    Object.assign(process.env, inherited);
    other = record_strategy_version(second, { system_prompts: { program: '乙' } });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.match(other, COMMIT_ID);
  assert.equal(readFileSync(config, 'utf8'), 'invalid git config');
  assert.equal(existsSync(index), false);
  assert.doesNotMatch(git(second, 'cat-file', 'commit', other), /private-fixture/);
  assert.deepEqual(list_strategy_versions(first), [original]);
  assert.deepEqual(list_strategy_versions(second), [other]);
  assert.equal(read_strategy_version(second, original), null);
  assert.equal(read_strategy_version(second, 'HEAD'), null);
  assert.equal(read_strategy_version(second, '--help'), null);
  assert.throws(() => mark_strategy_stable(second, original, true), { code: 'invalid_strategy_version' });
});

test('missing Git leaves settings usable and a later attempt can initialize history', t => {
  const home = home_for_test(t);
  const settings = { host_experience: { documents: DOC_V1 } };
  const path = process.env.PATH;
  assert.deepEqual(document_history(home), { available: true, versions: [] });
  try {
    process.env.PATH = home;
    assert.equal(record_strategy_version(home, settings), '');
    assert.equal(strategy_version(home), '');
    assert.deepEqual(document_history(home), { available: false, versions: [] });
    assert.deepEqual(readdirSync(home), []);
  } finally { process.env.PATH = path; }
  assert.match(record_strategy_version(home, settings), COMMIT_ID);
});

test('failed publication preserves the last snapshot and retry publishes exactly one new version', t => {
  const home = home_for_test(t);
  const first = record_strategy_version(home, { host_experience: { documents: { ...DOC_V1, memory: 'must stay private' } } });
  assert.match(first, COMMIT_ID);
  const branch = git(home, 'symbolic-ref', 'HEAD');
  const lock = join(home, 'strategies', branch + '.lock');
  writeFileSync(lock, 'another writer');
  const settings = { host_experience: { documents: DOC_V2 } };
  assert.equal(record_strategy_version(home, settings), '');
  assert.equal(strategy_version(home), first);
  assert.deepEqual(list_strategy_versions(home), [first]);
  assert.equal(readFileSync(lock, 'utf8'), 'another writer');
  unlinkSync(lock);
  const next = record_strategy_version(home, settings);
  assert.match(next, COMMIT_ID);
  assert.equal(record_strategy_version(home, settings), next);
  assert.deepEqual(list_strategy_versions(home), [next, first]);
});

test('stable marks do not create commits and accept only boolean changes on existing versions', t => {
  const home = home_for_test(t);
  const first = record_strategy_version(home, { host_experience: { documents: { ...DOC_V1, memory: 'must stay private' } } });
  const second = record_strategy_version(home, { host_experience: { documents: DOC_V2 } });
  assert.throws(() => mark_strategy_stable(home, first, 'false'), { code: 'invalid_strategy_stable' });
  mark_strategy_stable(home, first, true);
  assert.deepEqual(document_history(home).versions.map(row => [row.id, row.stable]), [
    [second, false],
    [first, true],
  ]);
  mark_strategy_stable(home, first, false);
  assert.equal(document_history(home).versions.some(row => row.stable), false);
});
