import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const BUNDLED_ROOT = 'bundled';
export const BUNDLED_SKILLS_DIR = `${BUNDLED_ROOT}/skills`;

// Check both the supplied tree and its real location, including junctions and linked SKILL.md files.
export function mountable_skill_roots(candidates, excluded) {
  if (!candidates?.length) return [];
  const trees = new Set();
  for (const root of excluded.filter(Boolean)) {
    trees.add(resolve(root));
    try { trees.add(realpathSync.native(root)); }
    catch (error) { if (error.code !== 'ENOENT') return []; }
  }
  function blocked(path) {
    for (const tree of trees) {
      const rest = relative(tree, path);
      if (rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest)) return true;
    }
    return false;
  }
  const roots = new Set();
  for (const path of candidates) {
    try {
      if (blocked(path) || basename(path).startsWith('discuss-')) continue;
      const root = realpathSync.native(path);
      if (blocked(root) || basename(root).startsWith('discuss-')) continue;
      const file = realpathSync.native(join(root, 'SKILL.md'));
      if (!blocked(file) && statSync(file).isFile()) roots.add(root);
    } catch { /* Unavailable skills are never registered. */ }
  }
  return [...roots];
}
export const BUNDLED_CATALOG_PATH = `${BUNDLED_ROOT}/catalog.json`;

/** The catalog shared with the web build; `source` paths are relative to the package root. */
export const BUNDLED_CATALOG = JSON.parse(readFileSync(new URL(`../${BUNDLED_CATALOG_PATH}`, import.meta.url), 'utf8'));
export const REQUIRED_BUNDLED_SKILLS = BUNDLED_CATALOG.skills.filter(skill => skill.install === 'required');
export const PACKED_OFFICE_SKILLS = BUNDLED_CATALOG.skills.filter(skill => skill.install === 'optional' && skill.group === 'office');
