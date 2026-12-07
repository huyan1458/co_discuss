/** Private machine defaults, shared across the local service and its subprocesses. */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { adapter_profile, API_PROVIDERS, LEGACY_API_TARGETS, platform_adapters } from './adapters/profiles.mjs';
import { atomic_json } from './files.mjs';

const LOCK_WAIT_MS = 5000;

/** Serialize changes to launch-settings.json, including a migration on first read. */
export function with_launch_settings_lock(home, action) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(home, 'launch-settings-lock.sqlite3'));
  try {
    lock.exec(`PRAGMA busy_timeout=${LOCK_WAIT_MS}; BEGIN IMMEDIATE`);
    const result = action();
    lock.exec('COMMIT');
    return result;
  } finally { lock.close(); }
}

function read_settings(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { participants: {} }; throw error; }
}

/** Setup once saved DeepSeek Harness under DeepSeek; move back to the platform the CLI declares. */
function move_foreign_software(participants) {
  let changed = false;
  for (const [name, profile] of Object.entries(participants)) {
    const facts = adapter_profile(profile?.adapter);
    const owner = facts?.kind === 'cli' && facts.platform;
    if (!owner || owner === name.split('-')[0]) continue;
    if (!participants[owner]) participants[owner] = profile;
    delete participants[name];
    changed = true;
  }
  return changed;
}

/** Move obsolete API defaults to the matching card, keeping a private copy on collision. */
function move_legacy_api_profiles(settings, participants) {
  const entries = [];
  let changed = false;
  for (const [name, profile] of Object.entries(participants)) {
    const adapter = profile?.adapter === 'api' && !Object.hasOwn(API_PROVIDERS, name)
      && platform_adapters(name).find(id => adapter_profile(id).kind === 'cli');
    if (!adapter) {
      entries.push([name, profile]);
      continue;
    }
    const target = LEGACY_API_TARGETS[name];
    const { executable, ...api_profile } = profile;
    entries.push([name, { adapter, ...(executable ? { executable } : {}) }]);
    // External invitations without a model use the first saved API; keep its relative order.
    if (target && !Object.hasOwn(participants, target)) entries.push([target, api_profile]);
    else if (target) (settings.legacy_api_profiles ??= {})[name] ??= profile;
    changed = true;
  }
  if (changed) settings.participants = Object.fromEntries(entries);
  return changed;
}

function migrate_settings(settings) {
  const participants = settings.participants || {};
  const foreign_moved = move_foreign_software(participants);
  return move_legacy_api_profiles(settings, participants) || foreign_moved;
}

/**
 * Read current settings, saving migrations under the same lock as writers. Call with locked=true only while
 * holding that lock for a write, so the on-disk backup survives the update and stays out of read responses.
 */
export function launch_settings(home, { locked = false } = {}) {
  const path = join(home, 'launch-settings.json');
  const settings = read_settings(path);
  if (migrate_settings(settings)) {
    if (!locked) return with_launch_settings_lock(home, () => {
      const { legacy_api_profiles, ...visible } = launch_settings(home, { locked: true });
      return visible;
    });
    atomic_json(path, settings);
  }
  if (!locked) delete settings.legacy_api_profiles;
  return settings;
}
