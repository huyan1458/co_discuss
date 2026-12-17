import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { AI_PLATFORMS, HOST_MODEL_RULES, custom_host_rule_model, member_platform } from './adapters/profiles.mjs';
import { t } from './i18n.mjs';

const BRANCH = 'strategies';
const REF = `refs/heads/${BRANCH}`;
const FILE = 'strategies.json';
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 3000;
const MAX_OUTPUT = 16 * 1024 * 1024;
const STABLE = 'refs/tags/stable/';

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

/** Project only owner-editable strategy documents and account prompt settings. */
export function strategy_snapshot(settings) {
  const prompts = settings.system_prompts || {};
  const documents = settings.host_experience?.documents;
  const { version, strategy, memory, created_at, summary } = documents || {};
  const rooms = selected_fields(settings.host_experience?.room_documents, (room, doc) => doc && typeof doc.strategy === 'string'
    ? { enabled: Boolean(doc.enabled), version: doc.version, base_version: doc.base_version, strategy: doc.strategy,
      created_at: doc.created_at, summary: doc.summary } : undefined);
  return {
    host_experience: documents ? { documents: { version, strategy, memory, created_at, summary },
      ...(Object.keys(rooms).length ? { room_documents: rooms } : {}) } : {},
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
    const before = previous ? JSON.parse(previous).host_experience : {};
    const record = docs && (!previous || before?.documents?.version !== docs.version);
    const changed_room = Object.entries(JSON.parse(data).host_experience.room_documents || {})
      .find(([room, doc]) => before?.room_documents?.[room]?.version !== doc.version);
    const subject = record ? 'CoDiscuss documents ' + JSON.stringify([docs.version, docs.created_at, docs.summary])
      : changed_room ? 'CoDiscuss room ' + JSON.stringify([changed_room[0], changed_room[1].version, changed_room[1].created_at, changed_room[1].summary])
        : 'CoDiscuss strategies';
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

/** List document saves without presenting unrelated profile commits as new document versions. */
export function document_history(home, room = '') {
  const { versions, version_available: available } = version_list(home);
  if (!versions.length) return { available, versions: [] };
  const stable = new Set(versions.filter(row => row.stable).map(row => row.id));
  try {
    const prefix = room ? 'CoDiscuss room ' : 'CoDiscuss documents ';
    const records = git(repository(home), ['log', '--format=%H %s', '--grep=^' + prefix, REF]);
    const rows = records ? records.split('\n').map(line => {
      const id = line.slice(0, line.indexOf(' '));
      const fields = JSON.parse(line.slice(id.length + 1 + prefix.length));
      const [owner, ...rest] = room ? fields : [room, ...fields];
      const [version, created_at, summary] = rest;
      return { owner, row: { id, version, created_at, summary, stable: stable.has(id), ...(room ? { scope: 'room' } : {}) } };
    }) : [];
    return { available, versions: rows.filter(item => item.owner === room).map(item => item.row) };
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

function version_error(code, http_status, message) {
  return Object.assign(new Error(message), { code, http_status, details: {} });
}

/** Mark or unmark a published strategy commit as stable. */
export function mark_strategy_stable(home, version, stable) {
  if (!read_strategy_version(home, version))
    throw version_error('invalid_strategy_version', 400, t('找不到该文档版本。'));
  if (typeof stable !== 'boolean')
    throw version_error('invalid_strategy_stable', 400, t('标记稳定版本时须提供布尔值 stable。'));
  try {
    const ref = STABLE + version;
    git(repository(home), stable ? ['update-ref', ref, version] : ['update-ref', '-d', ref]);
  } catch {
    throw version_error('strategy_version_write_failed', 503, t('无法保存 Git 项目，请检查项目目录和磁盘空间。'));
  }
}
