import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { AI_PLATFORMS, HOST_MODEL_RULES, custom_host_rule_model, member_platform } from './adapters/profiles.mjs';
import { experiences, legacy_text } from './host_experience.mjs';
import { t } from './i18n.mjs';

const BRANCH = 'strategies';
const REF = `refs/heads/${BRANCH}`;
const FILE = 'strategies.json';
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 3000;
const MAX_OUTPUT = 16 * 1024 * 1024;
const STABLE = 'refs/tags/stable/';

// Stable map order, but preserve the owner's order of rules and personal strategies.
function selected_fields(source, select) {
  return Object.fromEntries(Object.keys(source || {}).sort().flatMap(key => {
    const value = select(key, source[key]);
    return value === undefined ? [] : [[key, value]];
  }));
}

function model_rule(id, rule) {
  if (!HOST_MODEL_RULES.some(item => item.id === id) && !custom_host_rule_model(id)) return;
  if (!rule || typeof rule !== 'object') return;
  return {
    ...(typeof rule.text === 'string' ? { text: rule.text } : {}),
    ...(rule.enabled === false ? { enabled: false } : {}),
  };
}

function rule_fields({ id, text, enabled, expires_at }) {
  return {
    id: typeof id === 'string' ? id : '', text: typeof text === 'string' ? text : '',
    enabled: enabled === true, expires_at: typeof expires_at === 'string' ? expires_at : null,
  };
}

function trial_fields(room_id, changes) {
  if (!room_id || !Array.isArray(changes)) return;
  const rows = changes.filter(row => typeof row?.id === 'string').map(({ id, before, after }) => ({
    id, before: before ? rule_fields(before) : null, after: after ? rule_fields(after) : null,
  }));
  return rows.length ? rows : undefined;
}

/** Project only owner-editable fields, including the legacy host paragraph as a single rule. */
export function strategy_snapshot(settings) {
  const prompts = settings.system_prompts || {};
  const { entries: rules, documents } = experiences(settings);
  const entries = rules.map(rule_fields);
  const { version, strategy, memory, created_at, summary } = documents || {};
  const trials = selected_fields(settings.strategy_trials, trial_fields);
  return {
    host_experience: { entries, ...(documents ? { documents: { version, strategy, memory, created_at, summary } } : {}) },
    ...(Object.keys(trials).length ? { strategy_trials: trials } : {}),
    host_strategies: (settings.host_strategies || []).filter(item =>
      typeof item?.name === 'string' && typeof item.text === 'string').map(({ name, text }) => ({ name, text })),
    system_prompts: {
      program: typeof prompts.program === 'string' ? prompts.program : '',
      platforms: selected_fields(prompts.platforms, (id, text) =>
        AI_PLATFORMS.includes(id) && typeof text === 'string' ? text : undefined),
      host_model_rules: selected_fields(prompts.host_model_rules, model_rule),
    },
    participants: selected_fields(settings.participants, (name, profile) =>
      member_platform(name) && typeof profile?.system_prompt === 'string' ? { system_prompt: profile.system_prompt } : undefined),
  };
}

// A private bare repository. Never inherit the caller's repository, index, identity, hooks or Git configuration.
function git(directory, args, input = '') {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'CoDiscuss', GIT_AUTHOR_EMAIL: 'strategies@localhost',
    GIT_COMMITTER_NAME: 'CoDiscuss', GIT_COMMITTER_EMAIL: 'strategies@localhost' };
  return execFileSync('git', ['--git-dir=.', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: directory, env, input, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT,
  }).trimEnd();
}

function repository(home, create = false) {
  const directory = join(home, 'strategies');
  if (create && !lstatSync(directory, { throwIfNoEntry: false })) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const temporary = mkdtempSync(join(home, '.strategies-'));
    try {
      git(temporary, ['init', '--bare', '--template=', `--initial-branch=${BRANCH}`]);
      renameSync(temporary, directory);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  if (!lstatSync(directory).isDirectory() || readFileSync(join(directory, 'HEAD'), 'utf8').trim() !== `ref: ${REF}`)
    throw new Error('invalid_strategy_repository');
  return directory;
}

/** Current account commit ID, or an empty string when version history is unavailable. */
export function strategy_version(home) {
  try {
    return git(repository(home), ['rev-parse', '--verify', `${REF}^{commit}`]);
  } catch { return ''; }
}

/** Call under the settings lock before mutation and after atomic persistence. Empty means no version recorded. */
export function record_strategy_version(home, settings) {
  try {
    const data = JSON.stringify(strategy_snapshot(settings), null, 2);
    const directory = repository(home, true);
    const parent = strategy_version(home);
    const previous = parent && git(directory, ['cat-file', 'blob', `${parent}:${FILE}`]);
    if (previous === data) return parent;
    const docs = settings.host_experience?.documents;
    const record = docs && (!previous || JSON.parse(previous).host_experience?.documents?.version !== docs.version);
    const subject = record ? 'CoDiscuss documents ' + JSON.stringify([docs.version, docs.created_at, docs.summary]) : 'CoDiscuss strategies';
    const blob = git(directory, ['hash-object', '-w', '--stdin'], data + '\n');
    const tree = git(directory, ['mktree'], `100644 blob ${blob}\t${FILE}\n`);
    const parents = parent ? ['-p', parent] : [];
    const commit = git(directory, ['commit-tree', tree, ...parents, '-m', subject]);
    // Publish only a complete snapshot, and never replace a newer or unreadable tip.
    git(directory, ['update-ref', REF, commit, parent || '0'.repeat(commit.length)]);
    return commit;
  } catch { return ''; }
}

function version_list(home) {
  try {
    if (!lstatSync(join(home, 'strategies'), { throwIfNoEntry: false })) {
      git(home, ['--version']);
      return { versions: [], version_available: true };
    }
    const directory = repository(home);
    const stable = new Set(git(directory, ['for-each-ref', '--format=%(objectname)', STABLE]).split('\n'));
    const versions = git(directory, ['log', '--format=%H %cI', REF]).split('\n').map(line => {
      const [id, time] = line.split(' ');
      return { id, time, stable: stable.has(id) };
    });
    return { versions, version_available: true };
  } catch { return { versions: [], version_available: false }; }
}

/** List document saves without presenting unrelated profile or trial commits as new document versions. */
export function document_history(home) {
  const { versions, version_available: available } = version_list(home);
  if (!versions.length) return { available, versions: [] };
  const stable = new Set(versions.filter(row => row.stable).map(row => row.id));
  try {
    const prefix = 'CoDiscuss documents ';
    const records = git(repository(home), ['log', '--format=%H %s', '--grep=^' + prefix, REF]);
    return { available, versions: records ? records.split('\n').map(line => {
      const id = line.slice(0, line.indexOf(' '));
      const [version, created_at, summary] = JSON.parse(line.slice(id.length + 1 + prefix.length));
      return { id, version, created_at, summary, stable: stable.has(id) };
    }) : [] };
  } catch { return { available: false, versions: [] }; }
}

/** List the account's published commit IDs, newest first. */
export function list_strategy_versions(home) {
  return version_list(home).versions.map(({ id }) => id);
}

/** Read a published snapshot for comparison or restoration. A snapshot is not a complete settings object. */
export function read_strategy_version(home, version) {
  if (typeof version !== 'string' || !COMMIT_ID.test(version)) return null;
  try {
    const directory = repository(home);
    git(directory, ['merge-base', '--is-ancestor', version, REF]);
    return strategy_snapshot(JSON.parse(git(directory, ['cat-file', 'blob', `${version}:${FILE}`])));
  } catch { return null; }
}

function restore_entries(settings, entries) {
  const state = experiences(settings);
  const existing = new Map(state.entries.map(item => [item.id, item]));
  const now = new Date().toISOString();
  const restored = entries.map(item => {
    const current = existing.get(item.id);
    if (current && JSON.stringify(rule_fields(current)) === JSON.stringify(item)) return current;
    const metadata = current || { scope: 'global', source: { kind: 'user' }, created_at: now, uses: 0, last_used_at: null };
    return { ...metadata, ...item, updated_at: now, user_modified: true };
  });
  settings.host_experience = { ...state, entries: restored };
}

function restore_snapshot(settings, current, target) {
  const changed = key => JSON.stringify(current[key]) !== JSON.stringify(target[key]);
  if (changed('host_experience')) restore_entries(settings, target.host_experience.entries);
  if (changed('strategy_trials')) settings.strategy_trials = target.strategy_trials || {};
  if (changed('host_strategies')) settings.host_strategies = target.host_strategies;
  const prompts = { ...settings.system_prompts };
  for (const [key, value] of Object.entries(target.system_prompts)) {
    if (JSON.stringify(current.system_prompts[key]) === JSON.stringify(value)) continue;
    if (typeof value === 'string' ? value : Object.keys(value).length) prompts[key] = value;
    else delete prompts[key];
  }
  if (Object.hasOwn(prompts, 'host')) prompts.host = legacy_text(experiences(settings));
  if (settings.system_prompts || Object.keys(prompts).length) settings.system_prompts = prompts;
  if (!changed('participants')) return;
  const participants = { ...settings.participants };
  for (const name of new Set([...Object.keys(current.participants), ...Object.keys(target.participants)])) {
    const profile = { ...participants[name] };
    delete profile.system_prompt;
    participants[name] = { ...profile, ...target.participants[name] };
  }
  settings.participants = participants;
}

function snapshot_rows(snapshot) {
  const rows = new Map();
  const add = (kind, key, value, room_id = '') => {
    const id = room_id ? `${kind}:${room_id}:${key}` : `${kind}:${key}`;
    rows.set(id, { kind, id, room_id, value });
  };
  for (const rule of snapshot.host_experience.entries) add('rule', rule.id, rule);
  for (const strategy of snapshot.host_strategies) add('strategy', strategy.name, strategy.text);
  const { program, platforms, host_model_rules } = snapshot.system_prompts;
  if (program) add('prompt', 'program', program);
  for (const [id, rule] of Object.entries(host_model_rules)) add('model', id, rule);
  for (const [id, text] of Object.entries(platforms)) add('platform', id, text);
  for (const [id, profile] of Object.entries(snapshot.participants)) add('member', id, profile.system_prompt);
  for (const [room_id, trial] of Object.entries(snapshot.strategy_trials || {})) {
    for (const row of trial) add('trial', row.id, row, room_id);
  }
  return rows;
}

function snapshot_changes(current, target) {
  const from = snapshot_rows(current);
  const to = snapshot_rows(target);
  const changes = [];
  for (const key of new Set([...from.keys(), ...to.keys()])) {
    const before = from.get(key)?.value ?? null;
    const after = to.get(key)?.value ?? null;
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const { kind, id, room_id } = from.get(key) || to.get(key);
    changes.push({ kind, id, room_id, before, after, conflict: false });
  }
  // Insertion and deletion are already visible above. Only compare relative order of retained rows.
  const retained = (rows, other) => [...rows.keys()].filter(id => other.has(id));
  const before = retained(from, to);
  const after = retained(to, from);
  if (before.some((id, index) => id !== after[index]))
    changes.push({ kind: 'order', id: 'order', before, after, conflict: false });
  return changes;
}

function version_error(code, http_status, message) {
  return Object.assign(new Error(message), { code, http_status, details: {} });
}

function mark_stable(home, version, stable) {
  if (typeof stable !== 'boolean')
    throw version_error('invalid_strategy_stable', 400,
      t('先用 version_list 读取历史，用 version_diff 带 version 查看差异。恢复或标记时提交 version 和 strategy_revision，标记另填布尔值 stable。'));
  try {
    const ref = STABLE + version;
    git(repository(home), stable ? ['update-ref', ref, version] : ['update-ref', '-d', ref]);
  } catch {
    throw version_error('strategy_version_write_failed', 503, t('无法保存 Git 项目，请检查项目目录和磁盘空间。'));
  }
}

/** Owner operations. The caller checks strategy_revision under lock and persists a restore as a new version. */
export function version_action(home, settings, input) {
  const { action, version } = input;
  if (action === 'version_list') return version_list(home);
  if (!['version_diff', 'version_restore', 'version_stable'].includes(action))
    throw version_error('invalid_strategy_action', 400, t('未知的经验操作。'));
  const target = read_strategy_version(home, version);
  if (!target)
    throw version_error('invalid_strategy_version', 400, t('预览对象无效或不唯一，请从可选对象中选择。'));
  if (action === 'version_stable') {
    mark_stable(home, version, input.stable);
    return version_list(home);
  }
  const current = strategy_snapshot(settings);
  const changes = snapshot_changes(current, target);
  if (action === 'version_restore') restore_snapshot(settings, current, target);
  return { changes, version_available: true };
}
