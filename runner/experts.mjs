import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { BUNDLED_CATALOG } from './bundled_catalog.mjs';
import { ARCHITECT_PRESET, LEGACY_SENIOR_DESIGNER, SEEDED_EXPERT_PRESETS, SENIOR_DESIGNER_PRESET, SENIOR_DESIGNER_ROLE } from './expert_prompts.mjs';
import { atomic_json } from './files.mjs';
import { t } from './i18n.mjs';
import { read_custom_portrait, save_custom_portrait } from './portraits.mjs';
import { expert_disk_key, expert_skills, parse_markdown, serialize_markdown } from './workflows.mjs';

const ID = /^[a-zA-Z0-9_]{1,16}$/;
// Project access is a member's setting in a room (the user or host gives it), never part of an expert's definition.
const FIELDS = ['label', 'description', 'model', 'effort', 'service_tier', 'portrait'];
const MERGE_FIELDS = ['platform', ...FIELDS, 'system_prompt'];
const PLATFORM_RUNTIME_FIELDS = new Set(['model', 'effort', 'service_tier']);
const BUNDLED_IDS = new Set((BUNDLED_CATALOG.experts || []).map(item => item.id.toLowerCase()));
const official_snapshot_cache = new Map();

function hash_value(value) {
  const normalized = Buffer.isBuffer(value) ? value : String(value ?? '').replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized).digest('hex');
}

function is_text_path(rel_path) {
  return /\.(md|txt|json|ya?ml|mjs|js|css|html|csv|svg)$/i.test(rel_path);
}

function hash_file_bytes(file_path, rel_path) {
  const raw = readFileSync(file_path);
  return hash_value(is_text_path(rel_path) ? raw.toString('utf8') : raw);
}

function collect_skill_files(skills_dir, base_dir = skills_dir, out = {}) {
  if (!existsSync(skills_dir)) return out;
  for (const entry of readdirSync(skills_dir, { withFileTypes: true })) {
    const full = checked(join(skills_dir, entry.name));
    if (entry.isDirectory()) collect_skill_files(full, base_dir, out);
    else if (entry.isFile()) {
      const rel = relative(base_dir, full).replace(/\\/g, '/');
      out[rel] = full;
    }
  }
  return out;
}

function read_expert_snapshot(directory, disk_key) {
  const path = location(directory, disk_key);
  if (!existsSync(path)) return null;
  const { fields, body } = parse_markdown(readFileSync(path, 'utf8'), path);
  const values = {
    platform: fields.platform || '',
    label: fields.label || '',
    description: fields.description || '',
    model: fields.model || '',
    effort: fields.effort || '',
    service_tier: fields.service_tier || '',
    portrait: fields.portrait || '',
    system_prompt: body || '',
  };
  const skill_files = collect_skill_files(checked(join(directory, disk_key), join(directory, disk_key, 'skills')));
  const field_hashes = Object.fromEntries(MERGE_FIELDS.map(key => [key, hash_value(values[key])]));
  const skill_hashes = Object.fromEntries(
    Object.keys(skill_files).sort().map(rel => [rel, hash_file_bytes(skill_files[rel], rel)]),
  );
  const official_hash = hash_value(JSON.stringify({ fields: field_hashes, skills: skill_hashes }));
  return {
    id: fields.name || fields.platform || disk_key,
    disk_key,
    path,
    values,
    skill_files,
    hashes: { fields: field_hashes, skills: skill_hashes, official_hash },
  };
}

function default_bundled_sources() {
  return (BUNDLED_CATALOG.experts || []).map(({ id, source }) => ({
    id,
    dir: fileURLToPath(new URL('../' + source, import.meta.url)),
  }));
}

function official_snapshot(id, source_dir, use_cache = true) {
  if (use_cache && official_snapshot_cache.has(source_dir)) return official_snapshot_cache.get(source_dir);
  const snap = read_expert_snapshot(dirname(source_dir), source_dir.split(/[\\/]/).at(-1));
  // Fallback when source_dir itself contains <id>.md
  const resolved = snap || read_expert_snapshot(source_dir, id);
  if (use_cache && resolved) official_snapshot_cache.set(source_dir, resolved);
  return resolved;
}

function bundled_base_path(home, id) {
  return join(home, 'expert-bundled-' + id + '-base.json');
}

function read_bundled_base(home, id) {
  const file = bundled_base_path(home, id);
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data && data.version === 1 && data.fields && data.skills) return data;
  } catch { /* treat corrupted base as missing so local stays untouched */ }
  return null;
}

function write_bundled_base(home, id, fields, skills, dismissed_official_hash = '') {
  const official_hash = hash_value(JSON.stringify({ fields, skills }));
  atomic_json(bundled_base_path(home, id), {
    version: 1,
    fields,
    skills,
    official_hash,
    ...(dismissed_official_hash ? { dismissed_official_hash } : {}),
  });
}

function find_local_disk_by_id(directory, id) {
  if (!existsSync(directory)) return null;
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const disk = item.isDirectory() ? item.name : item.name.replace(/\.md$/, '');
    if (!/^(?:[a-z]+-)?[A-Za-z0-9_]{1,16}$/.test(disk) || (!item.isDirectory() && !item.name.endsWith('.md'))) continue;
    const path = location(directory, disk);
    if (!existsSync(path)) continue;
    const { fields } = parse_markdown(readFileSync(path, 'utf8'), path);
    const entry_id = fields.name || fields.platform;
    if (entry_id && entry_id.toLowerCase() === id.toLowerCase()) return disk;
  }
  return null;
}

function compute_bundled_diff(local, official, base) {
  const conflicts = [];
  const field_conflicts = [];
  const skill_conflicts = [];
  const auto_fields = {};
  const auto_skills = [];
  const platform_changed = Boolean(base && local.hashes.fields.platform !== base.fields.platform);

  if (!base) {
    for (const key of MERGE_FIELDS) {
      if (local.hashes.fields[key] !== official.hashes.fields[key]) {
        conflicts.push(key);
        field_conflicts.push(key);
      }
    }
    const all_skills = [...new Set([...Object.keys(local.hashes.skills), ...Object.keys(official.hashes.skills)])].sort();
    for (const rel of all_skills) {
      if ((local.hashes.skills[rel] ?? null) !== (official.hashes.skills[rel] ?? null)) {
        conflicts.push('skills/' + rel);
        skill_conflicts.push(rel);
      }
    }
    return { conflicts, field_conflicts, skill_conflicts, auto_fields, auto_skills, legacy_base: true, platform_changed: false };
  }

  for (const key of MERGE_FIELDS) {
    if (platform_changed && PLATFORM_RUNTIME_FIELDS.has(key)) continue;
    const b = base.fields[key] ?? '';
    const l = local.hashes.fields[key] ?? '';
    const o = official.hashes.fields[key] ?? '';
    if (o === b || l === o) continue;
    if (l === b) auto_fields[key] = official.values[key];
    else {
      conflicts.push(key);
      field_conflicts.push(key);
    }
  }
  const all_skills = [...new Set([
    ...Object.keys(base.skills || {}),
    ...Object.keys(local.hashes.skills),
    ...Object.keys(official.hashes.skills),
  ])].sort();
  for (const rel of all_skills) {
    const b = base.skills?.[rel] ?? null;
    const l = local.hashes.skills[rel] ?? null;
    const o = official.hashes.skills[rel] ?? null;
    if (o === b || l === o) continue;
    if (l === b) auto_skills.push(rel);
    else {
      conflicts.push('skills/' + rel);
      skill_conflicts.push(rel);
    }
  }
  return { conflicts, field_conflicts, skill_conflicts, auto_fields, auto_skills, legacy_base: false, platform_changed };
}

function write_local_definition_file(path, id, values, builtin_role) {
  mkdirSync(dirname(path), { recursive: true });
  for (const leftover of readdirSync(dirname(path))) {
    if (/\.md\.[0-9a-f-]{36}\.tmp$/.test(leftover)) rmSync(join(dirname(path), leftover), { force: true });
  }
  const fields = Object.fromEntries(FIELDS.map(key => [key, values[key]]));
  if (builtin_role === SENIOR_DESIGNER_ROLE) fields.builtin_role = SENIOR_DESIGNER_ROLE;
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, serialize_markdown({ name: id === values.platform ? '' : id, platform: values.platform, ...fields }, values.system_prompt || ''));
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function apply_skill_file_from_official(local_dir, rel, official_file) {
  const target = checked(join(local_dir, 'skills', rel));
  if (!official_file) {
    rmSync(target, { force: true });
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  cpSync(official_file, target);
}

function ensure_expert_folder_for_skills(directory, local) {
  const folder = checked(join(directory, local.disk_key));
  if (existsSync(folder) && statSync(folder).isDirectory()) return folder;
  mkdirSync(folder, { recursive: true });
  const moved = checked(join(folder, local.disk_key + '.md'));
  renameSync(local.path, moved);
  local.path = moved;
  return folder;
}

function checked(...paths) {
  for (const path of paths) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('专家路径不能包含符号链接');
  }
  return paths.at(-1);
}

function root_path(root, home) {
  if (!root) return checked(join(home, 'experts'));
  const base = join(root.path, '.codiscuss');
  return checked(base, join(base, 'experts'));
}

function location(directory, id) {
  if (!/^(?:[a-z]+-)?[A-Za-z0-9_]{1,16}$/.test(id)) throw new Error('无效的专家编号');
  const folder = checked(join(directory, id));
  const flat = checked(join(directory, id + '.md'));
  if (existsSync(flat) && existsSync(folder)) throw new Error('专家的单文件和文件夹不能同时存在');
  return existsSync(folder) ? checked(join(folder, id + '.md')) : flat;
}

/** Read the experts saved in a project (or, without a root, the global library). */
export function project_experts(home, root, validate) {
  const directory = root_path(root, home);
  if (!existsSync(directory)) return [];
  const result = [];
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const disk = item.isDirectory() ? item.name : item.name.replace(/\.md$/, '');
    if (!/^(?:[a-z]+-)?[A-Za-z0-9_]{1,16}$/.test(disk) || (!item.isDirectory() && !item.name.endsWith('.md'))) continue;
    const path = location(directory, disk);
    if (!existsSync(path)) continue;
    const { fields, body } = parse_markdown(readFileSync(path, 'utf8'), path);
    const id = fields.name || fields.platform;
    if (!ID.test(id) || (disk !== id && disk !== fields.platform?.toLowerCase() + '-' + id)) throw new Error('专家文件名与编号不一致');
    const preset = { name: fields.name ? fields.platform + '-' + id : fields.platform, system_prompt: body };
    for (const key of FIELDS) if (fields[key]) preset[key] = fields[key];
    validate?.(preset);
    const skills = checked(join(directory, disk), join(directory, disk, 'skills'));
    if (existsSync(skills)) for (const entry of readdirSync(skills)) checked(join(skills, entry), join(skills, entry, 'SKILL.md'));
    const custom_portrait = !root ? read_custom_portrait(home, id) : '';
    const bundled_update = !root && BUNDLED_IDS.has(id.toLowerCase())
      ? bundled_update_status(home, id, directory, disk)
      : null;
    result.push({ ...preset, id, platform: fields.platform, scope: root ? 'project' : 'global',
      ...(custom_portrait ? { custom_portrait } : {}),
      ...(bundled_update ? { bundled_update } : {}),
      ...(root ? { project_id: root.id, project_name: root.name, readonly: root.readonly } : {}),
      ...(!root && fields.builtin_role === SENIOR_DESIGNER_ROLE ? { builtin_role: SENIOR_DESIGNER_ROLE } : {}),
      skills: expert_skills(join(directory, disk)) });
  }
  return result;
}

/** Edit one project preset under the local workflow lock. */
export function change_project_expert(home, root, input, validate) {
  return with_expert_lock(home, () => update_definition(home, root, input, validate));
}

function with_expert_lock(home, action) {
  mkdirSync(home, { recursive: true });
  const lock = new DatabaseSync(join(home, 'workflows-lock.sqlite3'));
  try {
    lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    return action();
  } finally { lock.close(); }
}

function update_definition(home, root, input, validate, builtin_role) {
  const directory = root_path(root, home);
  const name = input.preset?.name || input.name || '';
  const id = input.id || name.split('-').at(-1);
  const entries = name ? [] : project_experts(home, root, validate).filter(item => item.id === id);
  if (!name && entries.length !== 1) throw new Error('请使用完整专家名称');
  const platform = name ? name.split('-')[0] : entries[0].platform;
  const disk = expert_disk_key(directory, platform, id);
  const path = location(directory, disk);
  if (root?.readonly) throw new Error('项目目录只读');
  if (input.action === 'delete') {
    const current = project_experts(home, root, validate).find(item => item.id === id && (!name || item.name === name));
    if (!current) throw new Error('找不到项目专家');
    const target = dirname(path) === directory ? path : dirname(path);
    const backup = join(home, 'backups', 'expert-' + id + '-' + randomUUID());
    mkdirSync(dirname(backup), { recursive: true });
    cpSync(target, backup, { recursive: true });
    rmSync(target, { recursive: true });
    return;
  }
  if (input.action !== 'save') throw new Error('未知的专家操作');
  const preset = Object.fromEntries(['name', 'system_prompt', ...FIELDS].filter(key => input.preset[key] !== undefined).map(key => [key, input.preset[key]]));
  validate?.(preset);
  if (name !== platform && name !== platform + '-' + id) throw new Error('专家名称与编号不一致');
  const original = existsSync(path) ? parse_markdown(readFileSync(path, 'utf8'), path).fields : null;
  if (original && original.platform !== platform) throw new Error('此专家编号已由另一个平台使用');
  if (original && !input.overwrite) throw Object.assign(new Error('专家已存在'), { code: 'preset_exists', details: {} });
  const fields = Object.fromEntries(FIELDS.map(key => [key, preset[key]]));
  if (!root && (builtin_role || original?.builtin_role) === SENIOR_DESIGNER_ROLE) fields.builtin_role = SENIOR_DESIGNER_ROLE;
  mkdirSync(dirname(path), { recursive: true });
  for (const leftover of readdirSync(dirname(path))) {
    if (/\.md\.[0-9a-f-]{36}\.tmp$/.test(leftover)) rmSync(join(dirname(path), leftover), { force: true });
  }
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, serialize_markdown({ name: name === platform ? '' : id, platform, ...fields }, preset.system_prompt));
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
  if (!root && typeof preset.portrait === 'string' && preset.portrait.startsWith('data:image/webp;base64,')) {
    save_custom_portrait(home, id, preset.portrait);
  }
}

/** A platform change keeps the same global role and private knowledge, without overwriting another preset. */
export function change_designer_platform(home, source, preset, validate) {
  return with_expert_lock(home, () => {
    const current = project_experts(home, null, validate).find(item => item.name === source && item.builtin_role === SENIOR_DESIGNER_ROLE);
    if (!current || typeof preset?.name !== 'string' || !preset.name.endsWith('-' + SENIOR_DESIGNER_ROLE))
      throw new Error(t('只能切换内置高级设计师的平台。'));
    const reset = preset.name === source ? {} : { model: '', effort: '', service_tier: '' };
    transfer_expert(home, current, { ...current, ...reset, ...preset }, validate, SENIOR_DESIGNER_ROLE);
  });
}

/** Switch any global expert preset to another platform in place, preserving its identity, prompt, portrait and skills. */
export function switch_expert_platform(home, source, preset, validate) {
  return with_expert_lock(home, () => {
    const current = project_experts(home, null, validate).find(item => item.name === source);
    if (!current) throw new Error(t('找不到要切换平台的专家。'));
    const id = current.id;
    const target_name = preset?.name || '';
    const target_platform = target_name.split('-')[0];
    if (!/^[A-Za-z]+$/.test(target_platform) || target_name !== target_platform + '-' + id) {
      throw new Error(t('切换平台后须保留原专家编号。'));
    }
    if (target_name !== source && project_experts(home, null, validate).some(item => item.name === target_name)) {
      throw new Error(t('目标平台已存在同名专家：{name}', { name: target_name }));
    }
    const reset = target_name === source ? {} : { model: '', effort: '', service_tier: '' };
    const clean_current = { ...current };
    delete clean_current.bundled_update;
    delete clean_current.custom_portrait;
    delete clean_current.skills;
    delete clean_current.scope;
    delete clean_current.id;
    delete clean_current.platform;
    transfer_expert(home, current, { ...clean_current, ...reset, ...preset }, validate, current.builtin_role);
  });
}

function transfer_expert(home, source, preset, validate, builtin_role) {
  const input = { action: 'save', preset, overwrite: preset.name === source.name };
  update_definition(home, null, input, validate, builtin_role);
  if (preset.name === source.name) return;
  const directory = root_path(null, home), id = source.id || SENIOR_DESIGNER_ROLE;
  const target = expert_disk_key(directory, preset.name.split('-')[0], id);
  const from = expert_disk_key(directory, source.platform, id);
  const skills = checked(join(directory, from), join(directory, from, 'skills'));
  if (existsSync(skills)) {
    const target_folder = checked(join(directory, target));
    mkdirSync(target_folder, { recursive: true });
    renameSync(join(directory, target + '.md'), join(target_folder, target + '.md'));
    cpSync(skills, join(target_folder, 'skills'), { recursive: true });
  }
  update_definition(home, null, { action: 'delete', name: source.name });
}

function update_templates(home, templates) {
  if (templates === undefined) return;
  const lock = new DatabaseSync(join(home, 'launch-settings-lock.sqlite3'));
  try {
    lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    const file = join(home, 'launch-settings.json');
    const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { participants: {} };
    atomic_json(file, { ...settings, description_templates: templates });
  } finally { lock.close(); }
}

/** Copy legacy skills through a staging directory so an interrupted backup can be retried. */
function backup_legacy_skills(source, destination) {
  if (existsSync(destination)) return;
  mkdirSync(dirname(destination), { recursive: true });
  const staging = destination + '.' + randomUUID() + '.tmp';
  try {
    cpSync(source, staging, { recursive: true });
    renameSync(staging, destination);
  } finally { rmSync(staging, { force: true, recursive: true }); }
}

function bundled_update_status(home, id, directory, disk_key, sources) {
  const list = sources || default_bundled_sources();
  const item = list.find(entry => entry.id.toLowerCase() === id.toLowerCase());
  if (!item) return null;
  const official = official_snapshot(item.id, item.dir, !sources);
  if (!official) return null;
  const local = read_expert_snapshot(directory, disk_key);
  if (!local) return null;
  const base = read_bundled_base(home, item.id);
  if (base?.dismissed_official_hash === official.hashes.official_hash) return null;
  const diff = compute_bundled_diff(local, official, base);
  if (!diff.conflicts.length) return null;
  return {
    official_hash: official.hashes.official_hash,
    conflicts: diff.conflicts,
    legacy_base: diff.legacy_base,
  };
}

/** Sync bundled advisors against their saved official baseline hashes; never overwrites conflicting local edits. */
export function sync_bundled_advisors(home, sources) {
  const list = sources || default_bundled_sources();
  for (const { id, dir } of list) {
    const marker = join(home, 'expert-bundled-' + id + '-installed');
    const official = official_snapshot(id, dir, !sources);
    if (!official) continue;
    with_expert_lock(home, () => {
      const directory = root_path(null, home);
      mkdirSync(directory, { recursive: true });
      const disk = find_local_disk_by_id(directory, id);
      if (!existsSync(marker)) {
        if (!disk) {
          const staging = join(directory, '.' + randomUUID());
          try {
            cpSync(dir, staging, { recursive: true });
            renameSync(staging, join(directory, id));
          } finally { rmSync(staging, { recursive: true, force: true }); }
          write_bundled_base(home, id, official.hashes.fields, official.hashes.skills);
        }
        writeFileSync(marker, '1\n');
        return;
      }
      if (!disk) return;
      const local = read_expert_snapshot(directory, disk);
      if (!local) return;
      const base = read_bundled_base(home, id);
      if (!base) {
        if (local.hashes.official_hash === official.hashes.official_hash) {
          write_bundled_base(home, id, official.hashes.fields, official.hashes.skills);
        }
        return;
      }
      const diff = compute_bundled_diff(local, official, base);
      const has_field_updates = Object.keys(diff.auto_fields).length > 0;
      const has_skill_updates = diff.auto_skills.length > 0;
      if (has_field_updates) {
        const next_values = { ...local.values, ...diff.auto_fields };
        const original_role = parse_markdown(readFileSync(local.path, 'utf8'), local.path).fields.builtin_role;
        write_local_definition_file(local.path, local.id, next_values, original_role);
      }
      if (has_skill_updates) {
        const folder = ensure_expert_folder_for_skills(directory, local);
        for (const rel of diff.auto_skills) {
          apply_skill_file_from_official(folder, rel, official.skill_files[rel] || null);
        }
      }
      const next_base_fields = { ...base.fields };
      const next_base_skills = { ...base.skills };
      for (const key of MERGE_FIELDS) {
        if (diff.field_conflicts.includes(key)) continue;
        if (diff.platform_changed && PLATFORM_RUNTIME_FIELDS.has(key)) continue;
        next_base_fields[key] = official.hashes.fields[key];
      }
      const all_skills = new Set([...Object.keys(base.skills || {}), ...Object.keys(official.hashes.skills)]);
      for (const rel of all_skills) {
        if (diff.skill_conflicts.includes(rel)) continue;
        if (Object.hasOwn(official.hashes.skills, rel)) next_base_skills[rel] = official.hashes.skills[rel];
        else delete next_base_skills[rel];
      }
      const dismissed = diff.conflicts.length ? (base.dismissed_official_hash || '') : '';
      const changed = has_field_updates || has_skill_updates
        || JSON.stringify(next_base_fields) !== JSON.stringify(base.fields)
        || JSON.stringify(next_base_skills) !== JSON.stringify(base.skills)
        || dismissed !== (base.dismissed_official_hash || '');
      if (changed) write_bundled_base(home, id, next_base_fields, next_base_skills, dismissed);
    });
  }
}

/** Return full local-vs-official diffs for a bundled advisor's conflicting fields and skill files. */
export function bundled_update_diff(home, name, sources) {
  const list = sources || default_bundled_sources();
  const directory = root_path(null, home);
  const id = String(name || '').replace(/^[A-Za-z]+-/, '');
  const item = list.find(entry => entry.id.toLowerCase() === id.toLowerCase());
  if (!item) throw new Error(t('不是随包顾问：{name}', { name }));
  const disk = find_local_disk_by_id(directory, item.id);
  if (!disk) throw new Error(t('找不到顾问：{name}', { name }));
  const local = read_expert_snapshot(directory, disk);
  const official = official_snapshot(item.id, item.dir, !sources);
  if (!local || !official) throw new Error(t('找不到官方顾问源文件：{name}', { name: item.id }));
  const base = read_bundled_base(home, item.id);
  const diff = compute_bundled_diff(local, official, base);
  const field_items = diff.field_conflicts.map(key => ({
    key,
    local: key === 'portrait' ? (local.values[key] ? (local.values[key].startsWith('data:') ? '[custom image]' : local.values[key]) : '') : local.values[key],
    official: key === 'portrait' ? (official.values[key] ? (official.values[key].startsWith('data:') ? '[custom image]' : official.values[key]) : '') : official.values[key],
  }));
  const skill_items = diff.skill_conflicts.map(rel => {
    const read_text = (file) => !file ? '' : is_text_path(rel) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '[binary file]';
    return {
      path: rel,
      local: read_text(local.skill_files[rel] || null),
      official: read_text(official.skill_files[rel] || null),
      missing_local: !local.skill_files[rel],
      missing_official: !official.skill_files[rel],
    };
  });
  return {
    name,
    id: item.id,
    official_hash: official.hashes.official_hash,
    legacy_base: diff.legacy_base,
    conflicts: diff.conflicts,
    fields: field_items,
    skills: skill_items,
  };
}

/** Resolve pending conflicts for a bundled advisor: 'keep' dismisses this official revision, 'overwrite' backs up and applies official content. */
export function apply_bundled_update(home, name, mode, validate, sources) {
  if (!['keep', 'overwrite'].includes(mode)) throw new Error(t('无效的顾问更新方式。'));
  const list = sources || default_bundled_sources();
  const id = String(name || '').replace(/^[A-Za-z]+-/, '');
  const item = list.find(entry => entry.id.toLowerCase() === id.toLowerCase());
  if (!item) throw new Error(t('不是随包顾问：{name}', { name }));
  const official = official_snapshot(item.id, item.dir, !sources);
  if (!official) throw new Error(t('找不到官方顾问源文件：{name}', { name: item.id }));
  return with_expert_lock(home, () => {
    const directory = root_path(null, home);
    const disk = find_local_disk_by_id(directory, item.id);
    if (!disk) throw new Error(t('找不到顾问：{name}', { name }));
    const local = read_expert_snapshot(directory, disk);
    if (!local) throw new Error(t('找不到顾问：{name}', { name }));
    if (mode === 'keep') {
      const base = read_bundled_base(home, item.id);
      if (base) write_bundled_base(home, item.id, base.fields, base.skills, official.hashes.official_hash);
      else write_bundled_base(home, item.id, local.hashes.fields, local.hashes.skills, official.hashes.official_hash);
      return;
    }
    const target_dir = dirname(local.path) === directory ? local.path : dirname(local.path);
    const backup = join(home, 'backups', 'expert-' + item.id + '-' + randomUUID());
    mkdirSync(dirname(backup), { recursive: true });
    cpSync(target_dir, backup, { recursive: true });
    const keep_platform = local.values.platform !== official.values.platform;
    const next_values = { ...official.values };
    if (keep_platform) {
      next_values.platform = local.values.platform;
      for (const field of PLATFORM_RUNTIME_FIELDS) next_values[field] = local.values[field];
    }
    const original_role = parse_markdown(readFileSync(local.path, 'utf8'), local.path).fields.builtin_role;
    write_local_definition_file(local.path, local.id, next_values, original_role);
    const folder = ensure_expert_folder_for_skills(directory, local);
    const base = read_bundled_base(home, item.id);
    const managed_skills = new Set([...Object.keys(base?.skills || {}), ...Object.keys(official.skill_files)]);
    for (const rel of managed_skills) {
      apply_skill_file_from_official(folder, rel, official.skill_files[rel] || null);
    }
    write_bundled_base(home, item.id, official.hashes.fields, official.hashes.skills, '');
    if (validate) project_experts(home, null, validate);
  });
}

/** Migrate existing definitions first so local presets take precedence over bundled advisors. */
export function ensure_global_experts_migrated(home) {
  migrate_global_presets(home);
  sync_bundled_advisors(home);
}

function migrate_global_presets(home) {
  const marker = join(home, 'experts-migrated-v1');
  const architect_marker = join(home, 'expert-architect-installed');
  const designer_marker = join(home, 'expert-senior-designer-installed');
  if (existsSync(marker)) {
    install_additional_preset(home, architect_marker, ARCHITECT_PRESET);
    return migrate_designer(home, designer_marker);
  }
  with_expert_lock(home, () => {
    if (existsSync(marker)) return;
    const legacy = join(home, 'expert-presets.json'), archived = legacy + '.migrated';
    const source = existsSync(legacy) ? legacy : archived;
    const data = existsSync(source) ? JSON.parse(readFileSync(source, 'utf8')) : {};
    const presets = [...(data.presets || [])];
    for (const preset of SEEDED_EXPERT_PRESETS) {
      if (!data.hidden_builtins?.includes(preset.name) && !presets.some(item => item.name === preset.name)) presets.push(preset);
    }
    const names = new Set(presets.map(item => item.name));
    const directory = root_path(null, home), backups = join(home, 'backups');
    if (existsSync(source)) {
      mkdirSync(backups, { recursive: true });
      const copy = join(backups, 'expert-presets-migration-v1.json');
      if (!existsSync(copy)) cpSync(source, copy);
    }
    for (const original of presets) {
      const preset = { ...original }, [platform] = preset.name.split('-');
      if (!/^[A-Za-z]+$/.test(platform)) throw new Error('无效的旧专家平台');
      const original_id = preset.name.slice(platform.length + 1) || platform;
      let id = original_id;
      if (!ID.test(id)) {
        let index = 1;
        while (names.has(platform + '-preset' + index)) index++;
        id = 'preset' + index;
        preset.label ||= preset.name;
        preset.name = platform + '-' + id;
        names.add(preset.name);
      }
      const disk = expert_disk_key(directory, platform, id);
      if (disk !== original_id && /^[\p{L}\p{N}_-]+$/u.test(original_id)) {
        const shared = checked(join(directory, original_id), join(directory, original_id, 'skills'));
        if (existsSync(shared)) {
          const backup = join(backups, 'expert-skills-v1-' + original_id);
          backup_legacy_skills(shared, backup);
          cpSync(backup, join(directory, disk, 'skills'), { recursive: true });
        }
      }
      update_definition(home, null, { action: 'save', preset, overwrite: true }, undefined,
        original === SENIOR_DESIGNER_PRESET ? SENIOR_DESIGNER_ROLE : undefined);
    }
    update_templates(home, data.description_templates);
    if (existsSync(legacy)) renameSync(legacy, archived);
    writeFileSync(architect_marker, '1\n');
    writeFileSync(designer_marker, '2\n');
    writeFileSync(marker, '1\n');
  });
}

/** Upgrade the original Codex card while preserving edits and honoring previous deletion. */
function migrate_designer(home, marker) {
  if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === '2') return;
  with_expert_lock(home, () => {
    const installed = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : '';
    if (installed === '2') return;
    const presets = project_experts(home, null);
    const old = presets.find(item => item.name === LEGACY_SENIOR_DESIGNER);
    const new_taken = presets.some(item => item.name === SENIOR_DESIGNER_PRESET.name);
    if (old && installed === '1') {
      const next = new_taken ? old : { ...old, name: SENIOR_DESIGNER_PRESET.name, model: SENIOR_DESIGNER_PRESET.model, effort: '', service_tier: '' };
      transfer_expert(home, old, next, undefined, SENIOR_DESIGNER_ROLE);
    } else if (!installed && !new_taken) {
      update_definition(home, null, { action: 'save', preset: SENIOR_DESIGNER_PRESET }, undefined, SENIOR_DESIGNER_ROLE);
    }
    writeFileSync(marker, '2\n');
  });
}

function install_additional_preset(home, marker, preset) {
  if (existsSync(marker)) return;
  with_expert_lock(home, () => {
    if (existsSync(marker)) return;
    if (!project_experts(home, null).some(item => item.name === preset.name))
      update_definition(home, null, { action: 'save', preset });
    writeFileSync(marker, '1\n');
  });
}

/** Reconcile legacy bulk updates with definitions while preserving unchanged skill folders. */
export function replace_global_experts(home, presets, templates, validate) {
  with_expert_lock(home, () => {
    if (presets) {
      const before = project_experts(home, null, validate);
      for (const preset of presets) update_definition(home, null, { action: 'save', preset, overwrite: true }, validate);
      for (const previous of before) if (!presets.some(item => item.name === previous.name)) {
        update_definition(home, null, { action: 'delete', name: previous.name }, validate);
      }
    }
    update_templates(home, templates);
  });
}
