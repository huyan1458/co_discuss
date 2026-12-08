import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ASSET_PACKAGE = 'ai_co_discuss_assets';
const source = fileURLToPath(new URL('../packages/assets/', import.meta.url));
const require = createRequire(import.meta.url);

/** Find the companion using Node's usual workspace, nested or hoisted resolution. */
export function asset_package_directory() {
  if (existsSync(join(source, 'package.json'))) return source;
  try {
    return dirname(require.resolve(`${ASSET_PACKAGE}/package.json`));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return '';
  }
}

/** Check for published resources, since a workspace link can point to a manifest alone. */
export function has_packed_assets(directory) {
  return Boolean(directory && existsSync(join(directory, 'skills.json')));
}
