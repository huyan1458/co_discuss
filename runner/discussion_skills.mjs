/**
 * Shared helpers for bundled skills (hashes, catalog lookup, persistent office-skill cache, read-only CLI) and,
 * when asked, installing the workflows this package ships.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomic_json } from './files.mjs';
import { asset_package_directory, has_packed_assets } from './asset_package.mjs';
import { BUNDLED_CATALOG, PACKED_OFFICE_SKILLS, REQUIRED_BUNDLED_SKILLS } from './bundled_catalog.mjs';
import { setup_clients } from './adapters/profiles.mjs';
import { t } from './i18n.mjs';
import { install_workflow_folder, parse_markdown, workflow_directory } from './workflows.mjs';

const PROJECT = fileURLToPath(new URL('../', import.meta.url));
const PACKAGE_VERSION = JSON.parse(readFileSync(join(PROJECT, 'package.json'), 'utf8')).version;
const REQUIRED_SKILL_SOURCES = new Map(REQUIRED_BUNDLED_SKILLS.map(({ id, source }) => [id, join(PROJECT, source)]));
export const SKILLS = [...REQUIRED_SKILL_SOURCES.keys()];
const HOST_DIGEST_SKILLS = BUNDLED_CATALOG.skills.filter(skill => skill.host_digest).map(skill => skill.id);
const OPTIONAL_SKILL_CATALOG = new Map(BUNDLED_CATALOG.skills.filter(skill => skill.install === 'optional').map(skill => [skill.id, skill]));
const PACKED_SKILLS = new Set(PACKED_OFFICE_SKILLS.map(skill => skill.id));
const OPTIONAL_GROUP_LABELS = { office: '办公', research: '调研' };
const WORKFLOW_SOURCES = new Map(BUNDLED_CATALOG.workflows.map(({ id, source }) => [id, join(PROJECT, source)]));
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

let expanded_skills;

/** Validate and write packaged office skill trees into a target folder, verifying every object SHA-256. */
function write_packed_skills(assets, manifest, target) {
  for (const [name, files] of Object.entries(manifest)) {
    if (!PACKED_SKILLS.has(name)) throw new Error(t('技能名无效'), { cause: name });
    for (const [path, [object, mode]] of Object.entries(files)) {
      const parts = path.split('/');
      if (parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))
        || !/^[a-f0-9]{64}(?:\.[a-zA-Z0-9]+)?$/.test(object)) {
        throw new Error(t('技能暂存内容不一致'), { cause: path });
      }
      const destination = join(target, name, ...parts);
      mkdirSync(dirname(destination), { recursive: true });
      const content = readFileSync(join(assets, 'objects', object));
      if (createHash('sha256').update(content).digest('hex') !== object.slice(0, 64)) {
        throw new Error(t('技能暂存内容不一致'), { cause: `${name}/${path}` });
      }
      writeFileSync(destination, content, { mode });
    }
  }
}

/** Restore the packaged trees in a private temporary folder for panel installers and metadata reads. */
function packed_skill_source() {
  if (expanded_skills) return expanded_skills;
  const assets = asset_package_directory();
  if (!has_packed_assets(assets)) return '';
  const manifest = JSON.parse(readFileSync(join(assets, 'skills.json'), 'utf8'));
  const stage = mkdtempSync(join(tmpdir(), 'codiscuss-office-skills-'));
  try {
    write_packed_skills(assets, manifest, stage);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  process.once('exit', () => rmSync(stage, { recursive: true, force: true }));
  expanded_skills = stage;
  return stage;
}

/** Extract packaged office skills into a persistent version/hash cache under the service home so CLI paths survive exit. */
function persistent_packed_skill_source(assets = asset_package_directory()) {
  if (!has_packed_assets(assets)) return '';
  const raw_manifest = readFileSync(join(assets, 'skills.json'));
  const manifest = JSON.parse(raw_manifest.toString('utf8'));
  const digest = createHash('sha256').update(raw_manifest).digest('hex').slice(0, 16);
  const service_root = process.env.DISCUSS_SERVICE_HOME ? resolve(process.env.DISCUSS_SERVICE_HOME) : join(homedir(), '.codiscuss');
  const cache_root = join(service_root, 'cache', 'office-skills');
  const target = join(cache_root, `${PACKAGE_VERSION}-${digest}`);
  const ready = () => {
    try {
      if (lstatSync(target).isSymbolicLink() || !lstatSync(target).isDirectory()) return false;
      return Object.keys(manifest).every(name => {
        const skill_md = join(target, name, 'SKILL.md');
        return existsSync(skill_md) && lstatSync(skill_md).isFile();
      });
    } catch { return false; }
  };
  if (ready()) return target;
  mkdirSync(cache_root, { recursive: true });
  const stage = mkdtempSync(join(cache_root, '.stage-'));
  try {
    write_packed_skills(assets, manifest, stage);
    try {
      renameSync(stage, target);
    } catch (error) {
      if (!ready()) throw error;
      rmSync(stage, { recursive: true, force: true });
    }
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  return target;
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

/** Optional bundled skills, with localized short label and purpose text. */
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

/** Validate a skill directory name against the catalog and reject traversal or symlinks. */
function is_safe_skill_destination(root, name) {
  if (!name || /[\\/:\0]/.test(name) || name === '.' || name === '..') return false;
  const destination = resolve(root, name);
  return destination === join(resolve(root), name);
}

/** Return sorted IDs of bundled required and optional skills available in this package. */
export function shipped_skill_names() {
  return [...new Set([...REQUIRED_SKILL_SOURCES.keys(), ...OPTIONAL_SKILL_CATALOG.keys()])].sort();
}

/** Resolve a bundled skill name to the absolute path of its packaged SKILL.md on this computer. */
export function packaged_skill_path(name) {
  if (!name || typeof name !== 'string' || !is_safe_skill_destination(PROJECT, name)) {
    throw new Error(t('技能名无效：{value1}', { value1: String(name || '') }));
  }
  let source = '';
  if (REQUIRED_SKILL_SOURCES.has(name)) {
    source = REQUIRED_SKILL_SOURCES.get(name);
  } else if (OPTIONAL_SKILL_CATALOG.has(name)) {
    const direct = join(PROJECT, OPTIONAL_SKILL_CATALOG.get(name).source);
    if (!PACKED_SKILLS.has(name) || existsSync(join(direct, 'SKILL.md'))) {
      source = direct;
    } else {
      const cached = persistent_packed_skill_source();
      source = cached ? join(cached, name) : direct;
    }
  }
  if (!source) throw new Error(t('未找到随包技能：{value1}', { value1: name }));
  const file = resolve(source, 'SKILL.md');
  if (!existsSync(file) || !lstatSync(file).isFile()) {
    throw new Error(t('未找到随包技能：{value1}', { value1: name }));
  }
  return file;
}

function skill_frontmatter_description(text) {
  const header = String(text || '').replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!header) return '';
  const match = /^description:\s*(.*)$/m.exec(header);
  if (!match) return '';
  const raw = match[1].trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) return raw.slice(1, -1).trim();
  return raw;
}

/** Return `{ id, description, path }` entries for bundled skills available on this computer. */
export function packaged_skill_list() {
  const catalog_by_id = new Map(BUNDLED_CATALOG.skills.map(skill => [skill.id, skill]));
  const items = [];
  for (const id of shipped_skill_names()) {
    let file = '';
    try { file = packaged_skill_path(id); } catch { continue; }
    let description = '';
    try { description = skill_frontmatter_description(readFileSync(file, 'utf8')); } catch { /* Fall back to catalog. */ }
    if (!description) description = String(catalog_by_id.get(id)?.description || '').trim();
    items.push({ id, description, path: file });
  }
  return items;
}

/** Resolve a relative resource file strictly inside a bundled skill directory, blocking traversal and escaping links. */
export function packaged_skill_resource(name, relpath) {
  if (typeof relpath !== 'string' || !relpath.trim() || relpath.includes('\0')
      || isAbsolute(relpath) || /^[a-zA-Z]:/.test(relpath) || /^[\\/]/.test(relpath)
      || relpath.split(/[\\/]+/).includes('..')) {
    throw new Error(t('技能资源路径无效：{value1}', { value1: String(relpath || '') }));
  }
  const skill_file = packaged_skill_path(name);
  const root = realpathSync.native(dirname(skill_file));
  const candidate = resolve(root, relpath);
  const rel_check = relative(root, candidate);
  if (!rel_check || rel_check === '..' || rel_check.startsWith('..' + sep) || isAbsolute(rel_check)) {
    throw new Error(t('技能资源路径无效：{value1}', { value1: relpath }));
  }
  if (!existsSync(candidate)) throw new Error(t('未找到技能资源：{value1}', { value1: relpath }));
  const stat = lstatSync(candidate);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(t('技能资源路径无效：{value1}', { value1: relpath }));
  }
  const real_target = realpathSync.native(candidate);
  const real_rel = relative(root, real_target);
  if (!real_rel || real_rel === '..' || real_rel.startsWith('..' + sep) || isAbsolute(real_rel)) {
    throw new Error(t('技能资源路径无效：{value1}', { value1: relpath }));
  }
  return real_target;
}

/** Read-only local CLI for inspecting packaged skill lists, paths, contents, and relative resources. */
export function skill_cli(args = []) {
  const usage = t('用法：codiscuss skill list|path|show <技能名> [相对路径] [--json]');
  const json = args.includes('--json');
  const clean = args.filter(arg => arg !== '--json');
  if (!clean.length || ['-h', '--help', 'help'].includes(clean[0])) {
    process.stdout.write(`${usage}\n${t('可用技能：{value1}', { value1: shipped_skill_names().join(', ') })}\n`);
    return;
  }
  const [action, name, relpath] = clean;
  if (action === 'list') {
    if (clean.length !== 1) throw new Error(usage);
    const items = packaged_skill_list();
    if (json) process.stdout.write(`${JSON.stringify(items)}\n`);
    else process.stdout.write(items.map(item => `${item.id}\t${item.description}\t${item.path}\n`).join(''));
    return;
  }
  if (action === 'path') {
    if (clean.length !== 2) throw new Error(usage);
    const file = packaged_skill_path(name);
    process.stdout.write(json ? `${JSON.stringify({ name, path: file })}\n` : `${file}\n`);
    return;
  }
  if (action === 'show') {
    if (clean.length < 2 || clean.length > 3) throw new Error(usage);
    const file = relpath ? packaged_skill_resource(name, relpath) : packaged_skill_path(name);
    const content = readFileSync(file, 'utf8');
    process.stdout.write(json ? `${JSON.stringify({ name, path: file, ...(relpath ? { resource: relpath } : {}), content })}\n` : content);
    return;
  }
  throw new Error(usage);
}

/** Single source of truth for the 10 thin skill stubs installed into discovered global skill dirs. */
export const STUB_SKILL_IDS = Object.freeze([
  'docx', 'pdf', 'pptx', 'xlsx', 'forum-browsing',
  'model-generation', 'video-generation', 'juice-design', 'screen-acceptance', 'prompt-design',
]);
export const STUB_MARKER_PREFIX = '<!-- codiscuss-skill-stub: ';

/** Render a minimal SKILL.md stub containing only name, description, marker, and CLI lookup line. */
export function render_skill_stub(id) {
  if (!STUB_SKILL_IDS.includes(id)) throw new Error(t('不支持的薄空壳技能：{value1}', { value1: String(id || '') }));
  const catalog_by_id = new Map(BUNDLED_CATALOG.skills.map(skill => [skill.id, skill]));
  let description = '';
  try {
    const file = packaged_skill_path(id);
    description = skill_frontmatter_description(readFileSync(file, 'utf8'));
  } catch { /* Fall back to catalog description when skill body isn't unpacked yet. */ }
  if (!description) description = String(catalog_by_id.get(id)?.description || id).trim();
  const safe_desc = JSON.stringify(description.replace(/\r?\n/g, ' ').trim());
  return `---\nname: ${id}\ndescription: ${safe_desc}\n---\n\n${STUB_MARKER_PREFIX}${id} -->\n需要时运行 \`codiscuss skill show ${id}\` 读取完整说明并照做；如需参考资料或脚本，运行 \`codiscuss skill path ${id}\` 获取目录。\n`;
}

/** Always include `~/.agents/skills`, plus standalone global skill dirs for software detected under `home`. */
export function default_stub_targets(home = homedir()) {
  const seen = new Set();
  const targets = [];
  const add = path => {
    const full = resolve(path);
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(full);
  };
  add(join(home, '.agents', 'skills'));
  for (const client of setup_clients()) {
    if (!Array.isArray(client.skills) || !client.skills.length) continue;
    const target = join(home, ...client.skills);
    if (resolve(target) === resolve(home, '.agents', 'skills')) continue;
    if (existsSync(dirname(target))) add(target);
  }
  return targets;
}

/**
 * Install/update thin stubs for the 10 optional/specialist skills into target skill directories.
 * Never copies bodies/scripts, never installs `discuss-*` or workflows, and strictly skips user-owned skills
 * lacking the `<!-- codiscuss-skill-stub:` marker.
 */
export function install_skill_stubs({ home = homedir(), targets = null } = {}) {
  const list = Array.isArray(targets) ? [...new Set(targets.map(p => resolve(p)))] : default_stub_targets(home);
  const rendered = new Map(STUB_SKILL_IDS.map(id => [id, render_skill_stub(id)]));
  const entries = [];
  for (const target of list) {
    mkdirSync(target, { recursive: true });
    for (const id of STUB_SKILL_IDS) {
      const skill_dir = join(target, id);
      const dest = join(skill_dir, 'SKILL.md');
      try {
        if (existsSync(skill_dir) && lstatSync(skill_dir).isSymbolicLink()) {
          entries.push({ target, id, path: dest, status: 'skipped_user' });
          continue;
        }
        const next = rendered.get(id);
        if (existsSync(dest)) {
          const stat = lstatSync(dest);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            entries.push({ target, id, path: dest, status: 'skipped_user' });
            continue;
          }
          const current = readFileSync(dest, 'utf8');
          if (!current.includes(STUB_MARKER_PREFIX)) {
            entries.push({ target, id, path: dest, status: 'skipped_user' });
            continue;
          }
          if (current === next) {
            entries.push({ target, id, path: dest, status: 'unchanged' });
            continue;
          }
          writeFileSync(dest, next, 'utf8');
          entries.push({ target, id, path: dest, status: 'updated' });
          continue;
        }
        mkdirSync(skill_dir, { recursive: true });
        writeFileSync(dest, next, 'utf8');
        entries.push({ target, id, path: dest, status: 'installed' });
      } catch {
        entries.push({ target, id, path: dest, status: 'skipped_user' });
      }
    }
  }
  const count = status => entries.filter(item => item.status === status).length;
  return {
    targets: list,
    installed: count('installed'),
    updated: count('updated'),
    unchanged: count('unchanged'),
    skipped: count('skipped_user'),
    entries,
  };
}
