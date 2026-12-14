import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { apply_strategy_trial, strategy_scope } from '../runner/strategy_trials.mjs';
import {
  list_strategy_versions, read_strategy_version, record_strategy_version, strategy_snapshot, strategy_version, version_action,
} from '../runner/strategy_versions.mjs';

const COMMIT_ID = /^[0-9a-f]{40}$/;
const LEGACY = '  前端用 Opus，讨论与审查用 Fable。\r\n后端用 Sol。\n';
const UPDATED = '  前端用 Opus，讨论与审查用 Fable。\r\n改用 Astra 6.3，停用 Sol 和 DSH。\n';
const home_for_test = () => mkdtempSync(join(tmpdir(), 'strategies-'));

function git(home, ...args) {
  return execFileSync('git', args, { cwd: join(home, 'strategies'), windowsHide: true, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trimEnd();
}

test('legacy text survives migration, an edit and a restore without unrelated commits or history loss', () => {
  const home = home_for_test();
  assert.equal(strategy_version(home), '');
  assert.equal(existsSync(join(home, 'strategies')), false);
  const first = record_strategy_version(home, { system_prompts: { host: LEGACY } });
  assert.match(first, COMMIT_ID);
  const old = read_strategy_version(home, first);
  assert.deepEqual(old.host_experience.entries, [{ id: 'host', text: LEGACY, enabled: true, expires_at: null }]);
  const entry = { id: 'host', text: LEGACY, enabled: true, updated_at: '2026-12-12', uses: 3 };
  const settings = { host_experience: { entries: [entry], suggestions: [{ text: UPDATED }] } };
  assert.equal(record_strategy_version(home, settings), first);
  entry.text = UPDATED;
  const second = record_strategy_version(home, settings);
  assert.match(second, COMMIT_ID);
  assert.notEqual(second, first);
  assert.equal(read_strategy_version(home, second).host_experience.entries[0].text, UPDATED);
  assert.equal(read_strategy_version(home, first).host_experience.entries[0].text, LEGACY);
  const restored = record_strategy_version(home, old);
  assert.equal(strategy_version(home), restored);
  assert.deepEqual(read_strategy_version(home, restored), old);
  assert.deepEqual(list_strategy_versions(home), [restored, second, first]);
});

test('only editable rules, strategies and member prompts reach the actual Git tree', () => {
  const home = home_for_test();
  const secret = 'private-fixture';
  const expires_at = '2027-01-01T00:00:00Z';
  const settings = {
    host_experience: {
      entries: [{ id: 'rule', text: '保留', enabled: false, expires_at, source: { text: secret }, sources: [secret] }],
      history: [secret], reviews: [secret], organized: { text: secret }, admissions: [secret], suggestions: [{ text: secret }],
    },
    host_strategies: [{ name: '个人', text: '先复核', token: secret }],
    system_prompts: { program: '共用', managed: secret, host: secret, platforms: { Codex: '平台', token: secret },
      host_model_rules: { 'model:example': { text: '模型', source: secret }, 'neon-ui-delivery': { enabled: false }, token: secret } },
    participants: { Codex: { system_prompt: '专属', api_key_ref: secret, project_access: secret }, Claude: { system_prompt: '' } },
    messages: [secret], owner_token: secret, allowed_tools: [secret], host_permissions: { invite: true },
  };
  const version = record_strategy_version(home, settings);
  assert.match(version, COMMIT_ID);
  const file = git(home, 'ls-tree', '-r', '--name-only', version);
  const raw = git(home, 'cat-file', 'blob', `${version}:${file}`);
  assert.deepEqual(JSON.parse(raw), {
    host_experience: { entries: [{ id: 'rule', text: '保留', enabled: false, expires_at }] },
    host_strategies: [{ name: '个人', text: '先复核' }],
    system_prompts: { program: '共用', platforms: { Codex: '平台' },
      host_model_rules: { 'model:example': { text: '模型' }, 'neon-ui-delivery': { enabled: false } } },
    participants: { Codex: { system_prompt: '专属' }, Claude: { system_prompt: '' } },
  });
  settings.host_experience.entries[0].source.text = 'changed';
  settings.participants = { Claude: settings.participants.Claude, Codex: settings.participants.Codex };
  assert.equal(record_strategy_version(home, settings), version);
  settings.participants.Codex.system_prompt = '新提示';
  const next = record_strategy_version(home, settings);
  assert.equal(read_strategy_version(home, next).participants.Codex.system_prompt, '新提示');
});

test('accounts have independent histories and ignore inherited Git repository and configuration', () => {
  const first = home_for_test();
  const second = home_for_test();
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
  const settings = { system_prompts: { program: '乙' } };
  for (const action of ['version_stable', 'version_diff', 'version_restore'])
    assert.throws(() => version_action(second, settings, { action, version: original, stable: true }),
      { code: 'invalid_strategy_version' });
  assert.deepEqual(settings, { system_prompts: { program: '乙' } });
});

test('missing Git leaves settings usable and a later attempt can initialize history', () => {
  const home = home_for_test();
  const settings = { system_prompts: { host: LEGACY } };
  const path = process.env.PATH;
  assert.deepEqual(version_action(home, settings, { action: 'version_list' }), { version_available: true, versions: [] });
  try {
    process.env.PATH = home;
    assert.equal(record_strategy_version(home, settings), '');
    assert.equal(strategy_version(home), '');
    assert.deepEqual(version_action(home, settings, { action: 'version_list' }), { version_available: false, versions: [] });
    assert.deepEqual(readdirSync(home), []);
  } finally { process.env.PATH = path; }
  assert.equal(settings.system_prompts.host, LEGACY);
  assert.match(record_strategy_version(home, settings), COMMIT_ID);
});

test('failed publication preserves the last snapshot and retry publishes exactly one new version', () => {
  const home = home_for_test();
  const first = record_strategy_version(home, { system_prompts: { host: LEGACY } });
  assert.match(first, COMMIT_ID);
  const branch = git(home, 'symbolic-ref', 'HEAD');
  const lock = join(home, 'strategies', branch + '.lock');
  writeFileSync(lock, 'another writer');
  const settings = { system_prompts: { host: UPDATED } };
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

test('stable marks survive restores, do not create versions and accept only boolean changes', () => {
  const home = home_for_test();
  const first = record_strategy_version(home, { system_prompts: { host: LEGACY } });
  const settings = { system_prompts: { host: UPDATED } };
  const second = record_strategy_version(home, settings);
  const mark = stable => version_action(home, settings, { action: 'version_stable', version: first, stable });
  assert.throws(() => mark('false'), { code: 'invalid_strategy_stable' });
  assert.deepEqual(mark(true).versions.map(row => row.stable), [false, true]);
  assert.deepEqual(mark(true).versions.map(row => row.id), [second, first]);
  version_action(home, settings, { action: 'version_restore', version: first });
  assert.equal(settings.system_prompts.host, LEGACY);
  const restored = record_strategy_version(home, settings);
  const { versions } = version_action(home, {}, { action: 'version_list' });
  assert.deepEqual(versions.map(row => row.id), [restored, second, first]);
  assert.ok(versions.every(row => Number.isFinite(Date.parse(row.time))));
  assert.deepEqual(versions.map(row => row.stable), [false, false, true]);
  assert.equal(mark(false).versions.some(row => row.stable), false);
});

test('diff and repeated restores affect only editable fields and defer publication to the settings writer', () => {
  const home = home_for_test();
  const original = {
    host_experience: { entries: [{ id: 'host', text: LEGACY, enabled: true }, { id: 'old', text: '原文', enabled: false }] },
    host_strategies: [{ name: '校对', text: '留意数字' }],
    participants: { Codex: { system_prompt: '' } },
    system_prompts: { platforms: { Claude: '旧值' }, host_model_rules: { 'model:example': { enabled: false } } },
  };
  const version = record_strategy_version(home, original);
  const secret = 'private-fixture';
  const settings = {
    host_experience: { entries: [{ id: 'host', text: UPDATED, enabled: true, source: { text: secret }, uses: 4 }],
      suggestions: [{ text: secret }], history: [{ text: secret }] },
    system_prompts: { managed: secret, program: '共用' },
    participants: { Codex: { api_key_ref: secret, system_prompt: '提示' }, Claude: { project_access: secret, system_prompt: '复审' } },
    host_permissions: { invite: false },
  };
  const second = record_strategy_version(home, settings);
  const before = structuredClone(settings);
  const { changes } = version_action(home, settings, { action: 'version_diff', version });
  assert.deepEqual(settings, before);
  assert.ok(!JSON.stringify(changes).includes(secret));
  const rule = changes.find(row => row.before?.id === 'host');
  assert.deepEqual([rule.before.text, rule.after.text], [UPDATED, LEGACY]);
  assert.deepEqual(version_action(home, settings, { action: 'version_restore', version }).changes, changes);
  assert.equal(strategy_version(home), second);
  assert.deepEqual(strategy_snapshot(settings), strategy_snapshot(original));
  assert.equal(settings.host_experience.entries[0].source.text, secret);
  assert.equal(settings.host_experience.entries[0].uses, 4);
  assert.deepEqual(settings.host_experience.suggestions, before.host_experience.suggestions);
  assert.deepEqual(settings.host_experience.history, before.host_experience.history);
  assert.equal(settings.system_prompts.managed, secret);
  assert.equal(settings.participants.Codex.api_key_ref, secret);
  assert.deepEqual(settings.participants.Claude, { project_access: secret });
  assert.deepEqual(settings.host_permissions, before.host_permissions);
  const third = record_strategy_version(home, settings);
  version_action(home, settings, { action: 'version_restore', version: second });
  assert.deepEqual(strategy_snapshot(settings), strategy_snapshot(before));
  const fourth = record_strategy_version(home, settings);
  assert.deepEqual(list_strategy_versions(home), [fourth, third, second, version]);
});

test('room trials keep separate baselines and deletions without recording private evidence', () => {
  const home = home_for_test();
  const settings = { system_prompts: { host: LEGACY } };
  const first = record_strategy_version(home, settings);
  apply_strategy_trial(settings, { action: 'trial_save', room_id: 'one', entries: [{ id: 'host', text: UPDATED }] });
  apply_strategy_trial(settings, { action: 'trial_save', room_id: 'two', entries: [] });
  const private_data = { source: 'private-fixture', messages: ['private-fixture'], api_key: 'private-fixture' };
  const change = settings.strategy_trials.one[0];
  for (const row of [change, change.before, change.after]) Object.assign(row, private_data);
  const second = record_strategy_version(home, settings);
  const file = git(home, 'ls-tree', '-r', '--name-only', second);
  assert.doesNotMatch(git(home, 'cat-file', 'blob', `${second}:${file}`), /private-fixture/);
  const { changes } = version_action(home, settings, { action: 'version_diff', version: first });
  assert.deepEqual(changes.map(row => row.room_id), ['one', 'two']);
  assert.equal(new Set(changes.map(row => row.id)).size, 2);
  version_action(home, settings, { action: 'version_restore', version: first });
  assert.equal(strategy_scope(settings, 'one').trial, false);
  assert.equal(strategy_scope(settings, 'two').trial, false);
  version_action(home, settings, { action: 'version_restore', version: second });
  assert.equal(strategy_scope(settings, 'one').entries[0].text, UPDATED);
  assert.equal(strategy_scope(settings, 'one').changes[0].conflict, false);
  assert.deepEqual(strategy_scope(settings, 'two').entries, []);
  settings.system_prompts.host = '后来修改默认';
  assert.equal(strategy_scope(settings, 'one').changes[0].conflict, true);
});
