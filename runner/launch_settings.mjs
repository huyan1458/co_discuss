/** Private machine defaults, shared across the local service and its subprocesses. */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { adapter_profile, API_PROVIDERS, LEGACY_API_TARGETS, platform_adapters, quota_account } from './adapters/profiles.mjs';
import { atomic_json } from './files.mjs';
import { reading_count } from './reading.mjs';

const LOCK_WAIT_MS = 5000;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const LEGACY_REVIEW_TEXT = /^(?:执行主持人经验每日排查|Run the daily host-experience review)/;

export const EXPERIENCE_REVIEW_DUTY = 'host-experience-review';
export const DEFAULT_REVIEW_DUTY_TEXT = '/dispatch-analysis\n\n复盘近期房间的派活与房主纠正，并顺带检查记忆中已到期的条目；有明确依据时先用 document_read 读取当前文档，再用 document_propose 在本条消息下提策略或记忆修改确认卡（到期记忆按情况提删除、续期或转策略，没有新到期或无需调整就简短说明）。';
export const READING_DIGEST_DUTY = 'reading-digest';
export const DEFAULT_READING_DUTY_TEXT = '/reading-digest\n\n处理待读库里的待办帖子与周日回看，合并新读与回看发一条含篇数和短号的简报。';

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

function migrate_review_duty(settings) {
  const duties = settings.steward?.proactive?.duties;
  if (!Array.isArray(duties)) return false;
  let changed = false;
  const next = duties.map(duty => {
    if (duty?.id !== EXPERIENCE_REVIEW_DUTY) return duty;
    const text = typeof duty.text === 'string' && duty.text.trim() && !LEGACY_REVIEW_TEXT.test(duty.text.trim())
      ? duty.text.trim() : DEFAULT_REVIEW_DUTY_TEXT;
    const weekdays = Array.isArray(duty.schedule?.weekdays)
      ? [...new Set(duty.schedule.weekdays.filter(day => Number.isInteger(day) && day >= 0 && day <= 6))].sort() : [];
    const clean = {
      id: EXPERIENCE_REVIEW_DUTY,
      text,
      created_at: typeof duty.created_at === 'string' && duty.created_at ? duty.created_at : new Date().toISOString(),
      schedule: {
        at: typeof duty.schedule?.at === 'string' && TIME.test(duty.schedule.at) ? duty.schedule.at : '08:00',
        ...(weekdays.length ? { weekdays } : {}),
        ...(typeof duty.schedule?.timezone === 'string' && duty.schedule.timezone ? { timezone: duty.schedule.timezone } : {}),
      },
      deliver: ['window', 'channel'].includes(duty.deliver) ? duty.deliver : 'window',
      ...(duty.disabled ? { disabled: true } : {}),
    };
    if (JSON.stringify(clean) === JSON.stringify(duty)) return duty;
    changed = true;
    return clean;
  });
  if (changed) settings.steward.proactive.duties = next;
  return changed;
}

function migrate_reading_duty(settings, home) {
  if (!home || !settings.steward) return false;
  const proactive = settings.steward.proactive;
  if (proactive?.reading_duty_migrated) return false;
  if (reading_count(home) <= 0) return false;
  const next_proactive = { ...(proactive || {}), reading_duty_migrated: true };
  const duties = Array.isArray(next_proactive.duties) ? next_proactive.duties : [];
  if (!duties.some(item => item?.id === READING_DIGEST_DUTY)) {
    next_proactive.duties = [...duties, {
      id: READING_DIGEST_DUTY,
      title: '阅读晨报',
      text: DEFAULT_READING_DUTY_TEXT,
      created_at: '1970-01-01T00:00:00.000Z',
      schedule: { at: '09:00' },
      deliver: 'channel',
      channel: 'onebot',
      when: 'reading_due',
    }];
  }
  if (Array.isArray(settings.steward.skills) && !settings.steward.skills.includes('reading-digest')) {
    settings.steward.skills = [...settings.steward.skills, 'reading-digest'];
  }
  settings.steward.proactive = next_proactive;
  return true;
}

function migrate_settings(settings, home) {
  const participants = settings.participants || {};
  const foreign_moved = move_foreign_software(participants);
  const review_moved = migrate_review_duty(settings);
  const reading_moved = migrate_reading_duty(settings, home);
  return move_legacy_api_profiles(settings, participants) || foreign_moved || review_moved || reading_moved;
}

/**
 * Read current settings, saving migrations under the same lock as writers. Call with locked=true only while
 * holding that lock for a write, so the on-disk backup survives the update and stays out of read responses.
 */
export function launch_settings(home, { locked = false } = {}) {
  const path = join(home, 'launch-settings.json');
  const settings = read_settings(path);
  if (migrate_settings(settings, home)) {
    if (!locked) return with_launch_settings_lock(home, () => {
      const { legacy_api_profiles, ...visible } = launch_settings(home, { locked: true });
      return visible;
    });
    atomic_json(path, settings);
  }
  if (!locked) delete settings.legacy_api_profiles;
  return settings;
}

/** A local CLI or App the Settings page can disable. Model APIs and remote bots are not software rows. */
function local_software(id) {
  const facts = adapter_profile(id);
  return Boolean(facts && facts.kind !== 'api' && facts.kind !== 'remote_bot');
}

/** Software ids turned off in Settings, ignoring anything that is not a local software row. */
export function disabled_software_ids(settings) {
  const raw = settings?.disabled_software;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(id => typeof id === 'string' && local_software(id)))].sort();
}

/** Whether this computer has turned that software off. The saved model and effort stay put. */
export function software_is_disabled(home, adapter) {
  if (!home || !local_software(adapter)) return false;
  return disabled_software_ids(launch_settings(home)).includes(adapter);
}

/**
 * Whether every configured local software row of one quota account is turned off.
 * `extra` profiles (a room's members, for example) count as configured beside the saved defaults.
 * An account with no configured local software is not treated as disabled.
 */
export function account_fully_disabled(home, account, extra = []) {
  if (!home || !account) return false;
  const disabled = new Set(disabled_software_ids(launch_settings(home)));
  if (!disabled.size) return false;
  const adapters = new Set();
  for (const profile of [...Object.values(launch_settings(home).participants || {}), ...extra]) {
    if (!profile || quota_account(profile) !== account) continue;
    if (!local_software(profile.adapter)) continue;
    adapters.add(profile.adapter);
  }
  return adapters.size > 0 && [...adapters].every(id => disabled.has(id));
}

/**
 * Turn one software row off or on. Only `disabled_software` changes; saved participants stay as they are.
 * @returns {string[]} The software ids that are off afterwards.
 */
export function set_software_disabled(home, id, disabled) {
  if (!local_software(id)) throw Object.assign(new Error(`未知的 AI 软件：${id}`), { code: 'software_unknown' });
  return with_launch_settings_lock(home, () => {
    const settings = launch_settings(home, { locked: true });
    const ids = new Set(disabled_software_ids(settings));
    if (disabled) ids.add(id);
    else ids.delete(id);
    if (ids.size) settings.disabled_software = [...ids].sort();
    else delete settings.disabled_software;
    atomic_json(join(home, 'launch-settings.json'), settings);
    return disabled_software_ids(settings);
  });
}

/**
 * Clear a saved CLI/App executable or IPC path for `id` from `launch-settings.json` while keeping any saved model,
 * effort or system_prompt fields on the participant entry (if nothing else was customized, remove the entry cleanly).
 */
export function clear_software_connection(home, id) {
  if (!local_software(id)) throw Object.assign(new Error(`未知的 AI 软件：${id}`), { code: 'software_unknown' });
  return with_launch_settings_lock(home, () => {
    const settings = launch_settings(home, { locked: true });
    const participants = { ...(settings.participants || {}) };
    let changed = false;
    for (const [name, profile] of Object.entries(participants)) {
      if (!profile || profile.adapter !== id) continue;
      const { executable, ipc_directory, ...rest } = profile;
      if (!executable && !ipc_directory) continue;
      const extra_keys = Object.keys(rest).filter(key => key !== 'adapter' && rest[key] !== '' && rest[key] !== undefined);
      if (extra_keys.length) participants[name] = rest;
      else delete participants[name];
      changed = true;
    }
    if (changed) {
      settings.participants = participants;
      atomic_json(join(home, 'launch-settings.json'), settings);
    }
    return changed;
  });
}
