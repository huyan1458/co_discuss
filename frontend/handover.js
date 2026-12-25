import { cache_health, settings } from "./cache-health.js";
import { external_of } from "./external-members.js";
import { t } from "./i18n.js";
import { context_fraction } from "./quota.js";

const IDLE_MS = 30 * 60 * 1000;

/**
 * Whether 任务交接 can run from this page, shared by its entries and the dialog: the entries stay in place,
 * greyed with this reason, rather than hiding (Design_UI 布局稳定).
 * @param {object} view The current snapshot.
 * @returns {string} The reason it cannot, or "".
 */
export function handover_blocked(view) {
  const room = view.room || {};
  if (!view.access?.can_manage || view.share) return t("只有房主可以任务交接");
  if (room.archived) return t("已存档房间不能任务交接");
  if (!view.launch?.available) return t("连接本机服务后才能任务交接");
  return "";
}

/** Whether a room shows the entries at all: a free room that is not a MOSS, group or bot window. */
export function handover_offered(view) {
  const room = view.room || {};
  return room.mode === "free" && !room.system_kind;
}

/**
 * Whether the composer status row should gently suggest a room handover (#40870, #40874): the room is idle for at
 * least 30 minutes and half or more of its active local members (including a single-member room) have both a high
 * context (>= 70% or >= 120k tokens) and an expired prompt cache.
 */
export function handover_room_suggested(view, now = Date.now()) {
  if (!handover_offered(view) || handover_blocked(view)) return false;
  const room = view.room || {};
  const free = room.free || {};
  if (free.queued_messages?.busy) return false;
  const active = (free.members || []).filter(member => member.status === "active" && member.access === "runner" && !external_of(member));
  if (!active.length) return false;
  const last_msg = (view.messages || []).at(-1)?.created_at;
  const last_ms = last_msg ? Date.parse(last_msg) : Math.max(0, ...active.map(member => (member.usage?.updated_at || 0) * 1000));
  if (!last_ms || Number.isNaN(last_ms) || now - last_ms < IDLE_MS) return false;
  const heavy_cold = active.filter((member) => {
    const usage = member.usage;
    if (!usage?.context_used) return false;
    const fraction = context_fraction(usage);
    const high = (fraction !== null && fraction >= 0.7) || usage.context_used >= 120000;
    if (!high) return false;
    const health = cache_health(usage, { model: member.execution?.model, software: member.adapter,
      execution: member.execution, overrides: settings.value.ttl }, now);
    return health?.state === "cold";
  });
  return heavy_cold.length * 2 >= active.length ? { count: active.length, stale: heavy_cold.length } : false;
}
