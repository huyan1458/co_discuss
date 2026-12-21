/**
 * Install complete skills without replacing an unmanaged or locally edited copy (hashes live in the service home), and,
 * when asked, the workflows this package ships.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomic_json } from './files.mjs';
import { asset_package_directory, has_packed_assets } from './asset_package.mjs';
import { BUNDLED_CATALOG, PACKED_OFFICE_SKILLS, REQUIRED_BUNDLED_SKILLS } from './bundled_catalog.mjs';
import { t } from './i18n.mjs';
import { install_workflow_folder, parse_markdown, workflow_directory } from './workflows.mjs';

const PROJECT = fileURLToPath(new URL('../', import.meta.url));
const REQUIRED_SKILL_SOURCES = new Map(REQUIRED_BUNDLED_SKILLS.map(({ id, source }) => [id, join(PROJECT, source)]));
export const SKILLS = [...REQUIRED_SKILL_SOURCES.keys()];
const HOST_DIGEST_SKILLS = BUNDLED_CATALOG.skills.filter(skill => skill.host_digest).map(skill => skill.id);
const OPTIONAL_SKILL_CATALOG = new Map(BUNDLED_CATALOG.skills.filter(skill => skill.install === 'optional').map(skill => [skill.id, skill]));
const PACKED_SKILLS = new Set(PACKED_OFFICE_SKILLS.map(skill => skill.id));
const OPTIONAL_GROUP_LABELS = { office: '办公', research: '调研' };
const WORKFLOW_SOURCES = new Map(BUNDLED_CATALOG.workflows.map(({ id, source }) => [id, join(PROJECT, source)]));
const FORMER_STEWARD_SKILLS = ['discuss-report', 'share-card', 'local-tts-setup', 'local-stt-setup', 'notify-setup', 'codiscuss-draft-cleanup'];
const LEGACY_MANIFEST = '.codiscuss-skills.json';
const SKILL_DIGEST_LENGTH = 16;

/** A short hash of a skill file's bytes, shared by the editor and delivery records. */
export function skill_digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, SKILL_DIGEST_LENGTH);
}

/** Fingerprint the complete fixed set of room skills that can steer the host. */
export function host_skill_digest(root) {
  try {
    const paths = HOST_DIGEST_SKILLS.flatMap(name => skill_file_paths(root, name)).sort();
    const files = paths.map(path => [path, skill_digest(readFileSync(join(root, path)))]);
    return skill_digest(JSON.stringify(files));
  } catch {
    return null;
  }
}

/** Enumerate files with portable relative paths and without following symlinks. */
function skill_file_paths(root, path) {
  const target = join(root, path);
  const status = lstatSync(target);
  if (status.isDirectory()) return readdirSync(target).flatMap(name => skill_file_paths(root, `${path}/${name}`));
  if (status.isFile()) return [path];
  throw new Error('技能目录包含无法读取的条目');
}

/** Hash names and contents, rejecting links instead of following them outside a skill. */
export function tree_hash(directory) {
  if (lstatSync(directory).isSymbolicLink()) throw new Error('技能目录包含符号链接');
  const hash = createHash('sha256');
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('技能目录包含符号链接');
    hash.update(`${name}\0${stat.isDirectory() ? 'directory' : 'file'}\0`);
    hash.update(stat.isDirectory() ? tree_hash(path) : readFileSync(path));
  }
  return hash.digest('hex');
}

/** Copy a missing skill or update a previous unmodified installation. */
function install_skill(root, name, previous) {
  const source = REQUIRED_SKILL_SOURCES.get(name);
  const destination = resolve(root, name);
  const hash = tree_hash(source);
  if (existsSync(destination)) {
    let current;
    try { current = tree_hash(destination); } catch { return { name, status: 'conflict', path: destination }; }
    if (current === hash) return { name, status: 'unchanged', path: destination, hash };
    if (current !== previous) return { name, status: 'conflict', path: destination };
    if (destination !== join(resolve(root), name)) throw new Error('技能目标路径无效');
    rmSync(destination, { recursive: true });
  }
  cpSync(source, destination, { recursive: true });
  return { name, status: previous ? 'updated' : 'installed', path: destination, hash };
}

/** Read hashes recorded for one directory, folding in the copy older versions kept inside it. */
function recorded_hashes(record, root) {
  const data = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : {};
  const legacy = join(root, LEGACY_MANIFEST);
  return { data, previous: { ...(existsSync(legacy) ? JSON.parse(readFileSync(legacy, 'utf8')) : {}), ...data[root] } };
}

/** Save the record outside skill directories and drop the in-directory file older versions wrote. */
function save_record(record, root, data) {
  mkdirSync(dirname(record), { recursive: true });
  atomic_json(record, data);
  rmSync(join(root, LEGACY_MANIFEST), { force: true });
}

/** Install all distributed skills together and remember only copies this installer manages. */
export function install_skills(directory, record) {
  const root = resolve(directory);
  mkdirSync(root, { recursive: true });
  const { data, previous } = recorded_hashes(record, root);
  const results = SKILLS.map(name => install_skill(root, name, previous[name]));
  const managed = { ...previous };
  for (const result of results) if (result.hash) managed[result.name] = result.hash;
  save_record(record, root, { ...data, [root]: managed });
  return results.map(({ hash, ...result }) => result);
}

/** Remove only the retired steward copies the installer recorded, preserving edited copies in service backups. */
export function retire_steward_skills(directory, record) {
  const root = resolve(directory);
  if (!existsSync(root)) return [];
  const { data, previous } = recorded_hashes(record, root);
  const retired = FORMER_STEWARD_SKILLS.filter(name => Object.hasOwn(previous, name) && /^[a-f0-9]{64}$/.test(previous[name]));
  if (!retired.length) return [];
  const results = [];
  for (const name of retired) {
    const path = join(root, name);
    let present;
    try { present = lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (present) {
      let current;
      try { current = tree_hash(path); } catch { /* An unreadable or linked tree still needs a backup before removal. */ }
      const backup = current === previous[name] ? undefined : backup_retired_skill(record, name, path);
      rmSync(path, { recursive: true });
      results.push({ name, path, status: backup ? 'backed_up' : 'removed', ...(backup ? { backup } : {}) });
    }
    delete previous[name];
  }
  save_record(record, root, { ...data, [root]: previous });
  return results;
}

/** Copy without following links, and only return a backup once the entire copy succeeds. */
function backup_retired_skill(record, name, path) {
  const directory = join(dirname(record), 'backups', 'skills');
  mkdirSync(directory, { recursive: true });
  const backup = join(mkdtempSync(join(directory, `${name}-`)), name);
  cpSync(path, backup, { recursive: true, dereference: false, verbatimSymlinks: true });
  return backup;
}

/** Remove unmodified copies a previous install left in a retired directory; edited copies stay. */
export function remove_legacy_skills(directory, record) {
  const root = resolve(directory);
  if (!existsSync(root)) return [];
  const { data, previous } = recorded_hashes(record, root);
  if (!Object.keys(previous).length) return [];
  const results = SKILLS.filter(name => previous[name] && existsSync(join(root, name))).map(name => {
    const path = join(root, name);
    let current;
    try { current = tree_hash(path); } catch { return { name, status: 'kept', path }; }
    if (current !== previous[name]) return { name, status: 'kept', path };
    rmSync(path, { recursive: true });
    return { name, status: 'removed', path };
  });
  const kept = Object.fromEntries(results.filter(result => result.status === 'kept').map(result => [result.name, previous[result.name]]));
  const { [root]: _, ...rest } = data;
  save_record(record, root, Object.keys(kept).length ? { ...rest, [root]: kept } : rest);
  if (!readdirSync(root).length) rmSync(root, { recursive: true });
  return results;
}

let expanded_skills;

/** Restore the packaged trees in a private temporary folder for the existing setup and panel installers. */
function packed_skill_source() {
  if (expanded_skills) return expanded_skills;
  const assets = asset_package_directory();
  if (!has_packed_assets(assets)) return '';
  const manifest = JSON.parse(readFileSync(join(assets, 'skills.json'), 'utf8'));
  const stage = mkdtempSync(join(tmpdir(), 'codiscuss-office-skills-'));
  try {
    for (const [name, files] of Object.entries(manifest)) {
      if (!PACKED_SKILLS.has(name)) throw new Error(t('技能名无效'), { cause: name });
      for (const [path, [object, mode]] of Object.entries(files)) {
        const parts = path.split('/');
        if (parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))
          || !/^[a-f0-9]{64}(?:\.[a-zA-Z0-9]+)?$/.test(object)) {
          throw new Error(t('技能暂存内容不一致'), { cause: path });
        }
        const destination = join(stage, name, ...parts);
        mkdirSync(dirname(destination), { recursive: true });
        const content = readFileSync(join(assets, 'objects', object));
        if (createHash('sha256').update(content).digest('hex') !== object.slice(0, 64)) {
          throw new Error(t('技能暂存内容不一致'), { cause: `${name}/${path}` });
        }
        writeFileSync(destination, content, { mode });
      }
    }
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  process.once('exit', () => rmSync(stage, { recursive: true, force: true }));
  expanded_skills = stage;
  return stage;
}
/** Reject symbolic links inside skipped cache folders before ignoring them in optional skill hashes. */
function assert_no_symlinks(directory) {
  if (lstatSync(directory).isSymbolicLink()) throw new Error('技能目录包含符号链接');
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('技能目录包含符号链接');
    if (stat.isDirectory()) assert_no_symlinks(path);
  }
}

/** Hash an optional Python skill's tree while ignoring `__pycache__` and `.pyc`/`.pyo` interpreter bytecode. */
export function optional_tree_hash(directory) {
  if (lstatSync(directory).isSymbolicLink()) throw new Error('技能目录包含符号链接');
  const hash = createHash('sha256');
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('技能目录包含符号链接');
    if (stat.isDirectory() && name === '__pycache__') { assert_no_symlinks(path); continue; }
    if (!stat.isDirectory() && /\.py[co]$/i.test(name)) continue;
    hash.update(`${name}\0${stat.isDirectory() ? 'directory' : 'file'}\0`);
    hash.update(stat.isDirectory() ? optional_tree_hash(path) : readFileSync(path));
  }
  return hash.digest('hex');
}

/**
 * Install or update an optional skill only when absent or recorded in the manifest and unmodified.
 * An existing folder with no manifest entry (`!previous`) is kept as `'conflict'` even when its bytes match the package.
 */
function install_optional_skill(root, name, previous) {
  const source = optional_skill_directory(name);
  const destination = resolve(root, name);
  const hash = optional_tree_hash(source);
  if (existsSync(destination)) {
    if (!previous) return { name, status: 'conflict', path: destination };
    let current;
    try { current = optional_tree_hash(destination); } catch { return { name, status: 'conflict', path: destination }; }
    if (current === hash && current === previous) return { name, status: 'unchanged', path: destination, hash };
    if (current !== previous) return { name, status: 'conflict', path: destination };
    if (destination !== join(resolve(root), name)) throw new Error('技能目标路径无效');
    rmSync(destination, { recursive: true });
  }
  cpSync(source, destination, { recursive: true });
  return { name, status: previous ? 'updated' : 'installed', path: destination, hash };
}

/** Optional bundled skills, offered unchecked in setup with localized short label and purpose text. */
export function shipped_optional_skills(locale) {
  return [...OPTIONAL_SKILL_CATALOG.keys()].sort()
    .filter(name => existsSync(join(optional_skill_directory(name), 'SKILL.md')))
    .map(name => {
      const { group, label, description } = OPTIONAL_SKILL_CATALOG.get(name);
      return { name, group, group_label: t(OPTIONAL_GROUP_LABELS[group], undefined, locale),
        label: t(label, undefined, locale), description: t(description, undefined, locale) };
    });
}

/** Resolve one validated name from the optional skill catalog. */
export function optional_skill_directory(name) {
  const source = join(PROJECT, OPTIONAL_SKILL_CATALOG.get(name).source);
  if (!PACKED_SKILLS.has(name) || existsSync(join(source, 'SKILL.md'))) return source;
  const expanded = packed_skill_source();
  return expanded ? join(expanded, name) : source;
}

/**
 * Install selected optional shipped skills into one client skill directory, keeping locally modified or unmanaged copies
 * untouched (`status: 'conflict'`) using `skills-manifest.json`.
 */
export function install_optional_skills(directory, record, names = shipped_optional_skills().map(item => item.name)) {
  const available = new Set(shipped_optional_skills().map(item => item.name));
  const picked = [...new Set(names)].filter(name => available.has(name));
  if (!picked.length) return [];
  const root = resolve(directory);
  mkdirSync(root, { recursive: true });
  const { data, previous } = recorded_hashes(record, root);
  const results = picked.map(name => install_optional_skill(root, name, previous[name]));
  const managed = { ...previous };
  for (const result of results) if (result.hash) managed[result.name] = result.hash;
  save_record(record, root, { ...data, [root]: managed });
  return results.map(({ hash, ...result }) => result);
}

/** The workflows this package ships, with the name and description their SKILL.md gives, for setup to offer. */
export function shipped_workflows() {
  return [...WORKFLOW_SOURCES.keys()].sort().filter(name => existsSync(WORKFLOW_SOURCES.get(name))).map(name => {
    const { fields } = parse_markdown(readFileSync(join(WORKFLOW_SOURCES.get(name), 'SKILL.md'), 'utf8'), `${name}/SKILL.md`);
    return { name, label: fields.label || name, description: fields.description || '' };
  });
}

/** The shipped workflows a service home has whose copy differs from the shipped version (edited or older). */
export function outdated_workflows(home) {
  return shipped_workflows().map(item => item.name).filter(name => {
    const destination = workflow_directory(home, name);
    return existsSync(destination) && tree_hash(destination) !== tree_hash(WORKFLOW_SOURCES.get(name));
  });
}

const WORKFLOW_MANIFEST = 'workflows-manifest.json';

function read_workflow_manifest(home) {
  const path = join(home, WORKFLOW_MANIFEST);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function save_workflow_manifest(home, manifest) {
  atomic_json(join(home, WORKFLOW_MANIFEST), manifest);
}

/**
 * Install shipped workflows into the service home's library, recording shipped hashes in `workflows-manifest.json`.
 * With `preserve_modified: true` (used by setup), a copy that matches no recorded hash or was locally edited is kept
 * untouched (`status: 'conflict'`); an unmodified older shipped copy or an explicit update is backed up first and replaced.
 * @param {string} home - the service home.
 * @param {string[]} [names] - which shipped workflows; all when left out.
 * @param {{preserve_modified?: boolean}} [options]
 * @returns {{name: string, status: 'installed' | 'updated' | 'unchanged' | 'conflict', path: string, backup?: string}[]}
 */
export function install_workflows(home, names = shipped_workflows().map(item => item.name), { preserve_modified = false } = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const previous = read_workflow_manifest(home);
  const managed = { ...previous };
  let manifest_dirty = false;
  const results = shipped_workflows().map(item => item.name).filter(name => names.includes(name)).map(name => {
    const source = WORKFLOW_SOURCES.get(name), destination = workflow_directory(home, name);
    const source_hash = tree_hash(source);
    if (!existsSync(destination)) {
      install_workflow_folder(home, name, source);
      managed[name] = source_hash;
      manifest_dirty = true;
      return { name, status: 'installed', path: destination };
    }
    const current_hash = tree_hash(destination);
    if (current_hash === source_hash) {
      if (managed[name] !== source_hash) { managed[name] = source_hash; manifest_dirty = true; }
      return { name, status: 'unchanged', path: destination };
    }
    if (preserve_modified && (!previous[name] || current_hash !== previous[name])) {
      return { name, status: 'conflict', path: destination };
    }
    const backup = join(home, 'backups', 'workflows', `${name}-${stamp}`);
    mkdirSync(dirname(backup), { recursive: true });
    cpSync(destination, backup, { recursive: true });
    install_workflow_folder(home, name, source);
    managed[name] = source_hash;
    manifest_dirty = true;
    return { name, status: 'updated', path: destination, backup };
  });
  if (manifest_dirty) save_workflow_manifest(home, managed);
  return results;
}
