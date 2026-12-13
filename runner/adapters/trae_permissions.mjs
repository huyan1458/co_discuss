import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { t } from '../i18n.mjs';

/** Read the desktop build without launching it or loading the user's permission settings. */
function desktop_build(executable) {
  const entry = realpathSync(executable);
  if (basename(entry).toLowerCase() !== 'trae cn.exe' || !statSync(entry).isFile()) return null;
  const app = join(dirname(entry), 'resources', 'app');
  const product = JSON.parse(readFileSync(join(app, 'product.json'), 'utf8'));
  if (product.applicationName !== 'trae-cn' || !/^\d+\.\d+\.\d+$/.test(product.appVersion)) return null;
  const chat = join(app, 'node_modules', '@byted-icube', 'ai-modules-chat', 'dist', 'index.mjs');
  return { version: product.appVersion, chat_available: statSync(chat, { throwIfNoEntry: false })?.isFile() === true };
}

/** Report the selected installation. No desktop build has verified per-turn restrictions. */
export function trae_restricted_access({ executable } = {}) {
  let build;
  try { build = desktop_build(executable); } catch { /* Unreadable installation. */ }
  const version = build?.version || '';
  const software = version ? `TRAE CN ${version}` : 'TRAE CN';
  return {
    supported: false, version, chat_available: Boolean(build?.chat_available),
    reason: t('{software} 不支持此档位', { software }),
  };
}

/** Recheck each requested level, including old room settings and downgraded turns. */
export function assert_trae_access(profile) {
  if (profile.project_access !== 'full') throw new Error(trae_restricted_access(profile).reason);
}
