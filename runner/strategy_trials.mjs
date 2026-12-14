import { randomUUID } from 'node:crypto';

import { citable_entries, experiences, has_expired_entries, normalize_experience_expiry } from './host_experience.mjs';
import { t } from './i18n.mjs';

const MAX_ENABLED = 20;
const MAX_TEXT = 4000;

// strategy_trials[room_id] = [{ id, before, after }]. Null means absent.
// Keep the original baseline private to the trial. The UI compares against today's default.
function rule(item) {
  if (!item) return null;
  const { id, text, enabled, expires_at = null } = item;
  return { id, text, enabled, expires_at };
}

function same(left, right) {
  return left === right || Boolean(left && right && left.text === right.text &&
    left.enabled === right.enabled && (left.expires_at ?? null) === (right.expires_at ?? null));
}

function by_id(entries) {
  return new Map(entries.map(item => [item.id, item]));
}

function resolve_scope(settings, room_id) {
  const defaults = experiences(settings).entries;
  const trial = room_id && Object.hasOwn(settings.strategy_trials || {}, room_id) ? settings.strategy_trials[room_id] : [];
  const entries = by_id(defaults);
  const changes = [];
  for (const { id, before: base, after } of trial) {
    const current = entries.get(id);
    const before = rule(current);
    if (same(before, after)) continue;
    changes.push({ id, before, after, conflict: !same(before, base) });
    if (after) entries.set(id, { ...current, ...after });
    else entries.delete(id);
  }
  return { room_id, trial: trial.length > 0, entries: [...entries.values()], changes };
}

/** Project expiry for display only. Saving and promoting use the original owner preferences. */
export function strategy_scope(settings, room_id = '') {
  const scope = resolve_scope(settings, room_id);
  const entries = scope.entries.map(item => ({
    ...item,
    // Check the deadline independently of whether the owner also disabled this rule.
    expired: has_expired_entries({ entries: [{ enabled: true, expires_at: item.expires_at }] }),
  }));
  return { ...scope, entries };
}

function checked_rule(item, current) {
  const { text, enabled = current?.enabled ?? true, expires_at = current?.expires_at ?? null } = item;
  if (text !== current?.text && (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT))
    throw new Error(t('经验正文须为 1 至 4000 字。'));
  if (typeof enabled !== 'boolean') throw new Error(t('经验检查结果无效。'));
  return { id: item.id || randomUUID(), text, enabled,
    expires_at: expires_at === (current?.expires_at ?? null) ? expires_at : normalize_experience_expiry(expires_at) };
}

function check_limit(entries) {
  if (citable_entries({ entries }).length > MAX_ENABLED) throw new Error(t('最多启用 20 条经验。'));
}

function trial_changes(settings, scope, entries) {
  if (!Array.isArray(entries)) throw new Error(t('经验检查结果无效。'));
  const defaults = by_id(experiences(settings).entries);
  const current = by_id(scope.entries);
  const previous = by_id(settings.strategy_trials?.[scope.room_id] || []);
  const edited = new Map();
  for (const item of entries) {
    if (!item || typeof item.text !== 'string' || (item.id != null && typeof item.id !== 'string'))
      throw new Error(t('经验检查结果无效。'));
    const row = checked_rule(item, current.get(item.id) || defaults.get(item.id));
    if (edited.has(row.id)) throw new Error(t('一批中不能同时修改同一条经验。'));
    edited.set(row.id, row);
  }
  check_limit([...edited.values()]);
  const changes = [];
  for (const id of new Set([...defaults.keys(), ...edited.keys()])) {
    const before = rule(defaults.get(id));
    const after = edited.get(id) || null;
    if (same(before, after)) continue;
    const old = previous.get(id);
    changes.push(old && same(old.after, after) ? old : { id, before, after });
  }
  return changes;
}

function promote(settings, scope) {
  if (scope.changes.some(change => change.conflict))
    throw Object.assign(new Error(t('经验账本已变更，请重新读取。')), {
      code: 'strategy_trial_conflict', http_status: 409, details: { changes: scope.changes },
    });
  check_limit(scope.entries);
  const state = experiences(settings);
  const changed = by_id(scope.changes);
  const now = new Date().toISOString();
  const entries = scope.entries.map(item => {
    const change = changed.get(item.id);
    if (!change) return item;
    const initial = change.before ? {} : { scope: 'global', source: { kind: 'user' }, created_at: now, uses: 0, last_used_at: null };
    return { ...initial, ...item, updated_at: now, user_modified: true };
  });
  settings.host_experience = { ...state, entries };
}

/** Apply an owner-approved write after the caller checks room ownership and strategy_revision under lock. */
export function apply_strategy_trial(settings, input) {
  const { action, room_id } = input;
  if (typeof room_id !== 'string' || !room_id.trim()) throw new Error(t('房间编号无效'));
  const scope = resolve_scope(settings, room_id);
  let changes = [];
  if (action === 'trial_save') changes = trial_changes(settings, scope, input.entries);
  else if (action === 'trial_promote' && scope.trial) promote(settings, scope);
  else if (action !== 'trial_end') throw new Error(t('当前状态不能执行此经验操作。'));
  const trials = { ...settings.strategy_trials };
  if (changes.length) settings.strategy_trials = { ...trials, [room_id]: changes };
  else {
    delete trials[room_id];
    settings.strategy_trials = trials;
  }
}
