import { readFileSync } from 'node:fs';

export const BUNDLED_ROOT = 'bundled';
export const BUNDLED_SKILLS_DIR = `${BUNDLED_ROOT}/skills`;
export const BUNDLED_CATALOG_PATH = `${BUNDLED_ROOT}/catalog.json`;

/** The catalog shared with the web build; `source` paths are relative to the package root. */
export const BUNDLED_CATALOG = JSON.parse(readFileSync(new URL(`../${BUNDLED_CATALOG_PATH}`, import.meta.url), 'utf8'));
export const REQUIRED_BUNDLED_SKILLS = BUNDLED_CATALOG.skills.filter(skill => skill.install === 'required');
export const PACKED_OFFICE_SKILLS = BUNDLED_CATALOG.skills.filter(skill => skill.install === 'optional' && skill.group === 'office');
