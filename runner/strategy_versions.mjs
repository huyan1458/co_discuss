import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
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
  const { version, strategy, created_at, summary, source } = documents || {};
  const rooms = selected_fields(settings.host_experience?.room_documents, (room, doc) => doc && typeof doc.strategy === 'string'
    ? { enabled: Boolean(doc.enabled), version: doc.version, base_version: doc.base_version, strategy: doc.strategy,
      created_at: doc.created_at, summary: doc.summary } : undefined);
  const branches = selected_fields(settings.host_experience?.branches, (name, branch) => typeof branch?.head?.strategy === 'string'
    ? { from: branch.from, base_version: branch.base_version, head: { version: branch.head.version, strategy: branch.head.strategy,
      created_at: branch.head.created_at, summary: branch.head.summary, ...(branch.head.source ? { source: branch.head.source } : {}) } } : undefined);
  const pointers = settings.host_experience?.room_branches;
  const default_branch = settings.host_experience?.default_branch;
  return {
    host_experience: documents ? { documents: { version, strategy, created_at, summary, ...(source ? { source } : {}) },
      ...(Object.keys(rooms).length ? { room_documents: rooms } : {}),
      ...(Object.keys(branches).length ? { branches } : {}),
      ...(default_branch && default_branch !== 'main' ? { default_branch } : {}),
      ...(pointers && Object.keys(pointers).length ? { room_branches: selected_fields(pointers, (room, name) => typeof name === 'string' ? name : undefined) } : {}) } : {},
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
function git(directory, args, input = '', encoding = 'utf8') {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'CoDiscuss', GIT_AUTHOR_EMAIL: 'strategies@localhost',
    GIT_COMMITTER_NAME: 'CoDiscuss', GIT_COMMITTER_EMAIL: 'strategies@localhost' };
  const output = execFileSync('git', ['--git-dir=.', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: directory, env, input, ...(encoding ? { encoding } : {}), windowsHide: true, stdio: 'pipe',
    timeout: GIT_TIMEOUT_MS * 4, maxBuffer: MAX_OUTPUT,
  });
  return encoding ? output.trimEnd() : output;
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

// Migration only. New strategy snapshots deliberately omit memory.
export function legacy_strategy_memory(home) {
  if (!existsSync(join(home,'strategies','HEAD'))) return '';
  const version = strategy_version(home);
  if (!version) return '';
  const snapshot = JSON.parse(git(repository(home), ['cat-file','blob',version + ':' + FILE]));
  return snapshot.host_experience?.documents?.memory ?? '';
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
    // A new version number is one above every number seen before; a branch made from an existing version adds none.
    const seen = Math.max(before?.documents?.version || 0, ...Object.values(before?.branches || {}).map(branch => branch.head.version));
    const changed_branches = Object.entries(JSON.parse(data).host_experience.branches || {})
      .filter(([name, branch]) => branch.head.version > seen)
      .map(([name, branch]) => [name, branch.head.version, branch.head.created_at, branch.head.summary]);
    const subject = record ? 'CoDiscuss documents ' + JSON.stringify([docs.version, docs.created_at, docs.summary])
      : changed_branches.length ? 'CoDiscuss branch ' + JSON.stringify(changed_branches) : 'CoDiscuss strategies';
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

const SUBJECT = /^CoDiscuss (documents|branch|room) (.*)$/;

// Every version-bearing commit as rows of the branch that made it, newest first. Old room drafts count as branch 房间-房间号.
function version_rows(records, stable) {
  return records.flatMap(line => {
    const id = line.slice(0, line.indexOf(' '));
    const match = SUBJECT.exec(line.slice(id.length + 1));
    if (!match) return [];
    const fields = JSON.parse(match[2]);
    const row = (branch, version, created_at, summary, extra = {}) => ({ id, version, created_at, summary, stable: stable.has(id), branch, ...extra });
    if (match[1] === 'documents') return [row('main', ...fields)];
    if (match[1] === 'room') return [row('房间-' + fields[0], ...fields.slice(1), { legacy: true })];
    return fields.map(([name, ...rest]) => row(name, ...rest));
  });
}

/**
 * List a branch's version commits, newest first: its own, then those of the branch it was made from up to the version
 * it was made at. `chain` is `[{ name, up_to }]` from the branch itself outwards; `up_to` is null for no limit.
 */
export function document_history(home, chain = [{ name: 'main', up_to: null }]) {
  const { versions, version_available: available } = version_list(home);
  if (!versions.length) return { available, versions: [] };
  const stable = new Set(versions.filter(row => row.stable).map(row => row.id));
  try {
    const records = git(repository(home), ['log', '--format=%H %s', '-E', '--grep=^CoDiscuss (documents|branch|room) ', REF]);
    const rows = records ? version_rows(records.split('\n'), stable) : [];
    // A branch made before this fix left a second row for the version it was forked at: keep the older, original row.
    const repeated = (row, index) => row.branch !== 'main' && !row.legacy &&
      rows.slice(index + 1).some(older => older.version === row.version && older.summary === row.summary);
    return { available, versions: rows.filter((row, index) => !repeated(row, index) && chain.some(link => link.name === row.branch &&
      (link.up_to === null || row.version <= link.up_to))).map(row => ({ ...row, scope: row.branch === 'main' ? undefined : 'branch' })) };
  } catch { return { available: false, versions: [] }; }
}

// The committed text a history row holds for the branch that made it; old room drafts read from their legacy field.
export function snapshot_head(snapshot, row) {
  const documents = snapshot?.documents;
  if (!documents) return null;
  if (row.branch === 'main') return documents;
  const head = snapshot.branches?.[row.branch]?.head;
  const legacy = row.legacy && snapshot.room_documents?.[row.branch.replace(/^房间-/, '')];
  return head || legacy ? { ...(head || legacy), memory: documents.memory } : null;
}

const ORIGIN_LIMIT = 100;

function read_snapshots(directory, ids) {
  const output = git(directory, ['cat-file', '--batch'], ids.map(id => `${id}:${FILE}\n`).join(''), null);
  const snapshots = [];
  let at = 0;
  for (let index = 0; index < ids.length && at < output.length; index++) {
    const end = output.indexOf('\n', at);
    const [, type, size] = output.toString('utf8', at, end).split(' ');
    if (type !== 'blob') { snapshots.push(null); at = end + 1; continue; }
    const length = Number(size);
    snapshots.push(strategy_snapshot(JSON.parse(output.toString('utf8', end + 1, end + 1 + length)))?.host_experience);
    at = end + 1 + length + 1;
  }
  return snapshots;
}

/**
 * The branch's committed texts oldest first, each with the version and source it was committed with, so a line can be
 * traced to the commit that wrote it. Only the newest ORIGIN_LIMIT commits are read; older lines count as manual.
 */
export function line_origins(home, rows) {
  const recent = rows.slice(0, ORIGIN_LIMIT).reverse();
  if (!recent.length) return [];
  try {
    const snapshots = read_snapshots(repository(home), recent.map(row => row.id));
    return recent.flatMap((row, index) => {
      const head = snapshot_head(snapshots[index], row);
      return head ? [{ strategy: head.strategy, version: head.version, source: head.source || null }] : [];
    });
  } catch { return []; }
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
