import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = /^[a-zA-Z0-9_]{1,16}$/;
const OFFICIAL_FILE = /^card-(?:0[1-9]|1[0-6])\.webp$/;
const WEBP_DATA_URL = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_PORTRAIT_DATA_URL = 160000;
const BUNDLED_ICONS_DIR = fileURLToPath(new URL('../web/icons', import.meta.url));

function checked(...paths) {
  for (const path of paths) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('形象图路径不能包含符号链接');
  }
  return paths.at(-1);
}

/** Root directory for portraits (`~/.codiscuss/portraits/`). */
export function portraits_root(home) {
  return checked(join(home, 'portraits'));
}

/** Directory for official card portraits (`~/.codiscuss/portraits/official/`). */
export function official_portraits_dir(home) {
  return checked(join(home, 'portraits'), join(home, 'portraits', 'official'));
}

/** Directory for per-expert custom portraits (`~/.codiscuss/portraits/custom/`). */
export function custom_portraits_dir(home) {
  return checked(join(home, 'portraits'), join(home, 'portraits', 'custom'));
}

/** Path to an expert's custom portrait file (`custom/<id>.webp`). */
export function custom_portrait_path(home, id) {
  if (!ID.test(id)) throw new Error('无效的专家编号');
  const dir = custom_portraits_dir(home);
  return checked(dir, join(dir, `${id}.webp`));
}

/** Read `custom/<id>.webp` as a `data:image/webp;base64,...` URL, or `''` if absent. */
export function read_custom_portrait(home, id) {
  if (!home || !ID.test(id)) return '';
  const path = custom_portrait_path(home, id);
  if (!existsSync(path)) return '';
  const bytes = readFileSync(path);
  if (!bytes.length) return '';
  const url = `data:image/webp;base64,${bytes.toString('base64')}`;
  return url.length <= MAX_PORTRAIT_DATA_URL ? url : '';
}

/** Save a `data:image/webp;base64,...` portrait atomically to `custom/<id>.webp`. */
export function save_custom_portrait(home, id, data_url) {
  if (!home || !ID.test(id) || typeof data_url !== 'string') return '';
  if (data_url.length > MAX_PORTRAIT_DATA_URL) throw new Error('形象图超过 160 KB 上限');
  const match = WEBP_DATA_URL.exec(data_url);
  if (!match) return '';
  const bytes = Buffer.from(match[1], 'base64');
  if (!bytes.length) return '';
  const target = custom_portrait_path(home, id);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
  return target;
}

/**
 * Sync missing or size-mismatched official card portraits (`card-01.webp`..`card-16.webp`)
 * from repo `web/icons/` into `~/.codiscuss/portraits/official/`. `web/icons/` stays as the source.
 */
export function ensure_official_portraits(home, source_dir = BUNDLED_ICONS_DIR) {
  if (!home || !existsSync(source_dir)) return [];
  const target_dir = official_portraits_dir(home);
  mkdirSync(target_dir, { recursive: true });
  const synced = [];
  for (const name of readdirSync(source_dir).sort()) {
    if (!OFFICIAL_FILE.test(name)) continue;
    const src = join(source_dir, name);
    const dst = checked(target_dir, join(target_dir, name));
    const src_size = statSync(src).size;
    if (!existsSync(dst) || statSync(dst).size !== src_size) {
      copyFileSync(src, dst);
      synced.push(name);
    }
  }
  return synced;
}
