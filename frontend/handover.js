import { t } from "./i18n.js";

/**
 * Whether 换一批接手 can run from this page, shared by its three entries and the dialog: the entries stay in place,
 * greyed with this reason, rather than hiding (Design_UI 布局稳定).
 * @param {object} view The current snapshot.
 * @returns {string} The reason it cannot, or "".
 */
export function handover_blocked(view) {
  const room = view.room || {};
  if (!view.access?.can_manage || view.share) return t("只有房主可以换一批接手");
  if (room.archived) return t("已存档房间不能换一批接手");
  if (!view.launch?.available) return t("连接本机服务后才能换一批接手");
  return "";
}

/** Whether a room shows the entries at all: a free room that is not a MOSS, group or bot window. */
export function handover_offered(view) {
  const room = view.room || {};
  return room.mode === "free" && !room.system_kind;
}

/**
 * Whether a member's session is heavy enough to suggest a handover from its context popover (#40449 §一.3): 80% of
 * the window or more, or a large context whose prompt cache is about to expire or has expired.
 */
export function handover_suggested(fraction, fresh) {
  return (fraction || 0) >= 0.8 || Boolean(fresh?.large && ["expiring", "cold"].includes(fresh.state));
}
