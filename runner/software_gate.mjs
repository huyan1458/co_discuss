/** Admission and maintenance share a short cross-process lock. No network or installer runs under it. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomic_json } from './files.mjs';
import { with_launch_settings_lock } from './launch_settings.mjs';

const file = home => join(home, 'software-maintenance.json');
export function process_alive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export function maintenance(home) {
  try { return JSON.parse(readFileSync(file(home), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

export function change_maintenance(home, change) {
  return with_launch_settings_lock(home, () => {
    const state = maintenance(home);
    const result = change(state);
    atomic_json(file(home), state);
    return result;
  });
}

export function admit_software(home, adapter, reserve) {
  if (!home || !adapter) return reserve();
  return with_launch_settings_lock(home, () => maintenance(home)[adapter]?.blocked ? null : reserve());
}
