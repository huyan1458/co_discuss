import { t } from "./i18n.js";

/**
 * Describe an unhealthy local discussion service when `view.launch` is directly connected to this computer.
 * Returns `null` when healthy, starting, or when not connected to a local service (`launch.available === false`).
 */
export function local_service_issue(launch) {
  if (!launch?.available) return null;
  const health = launch.service_health;
  if (!health || health.healthy || health.state === "starting") return null;
  if (health.state === "stalled") {
    const seconds = Number(health.stale_seconds) || 90;
    return {
      state: "stalled",
      short: t("服务无响应"),
      detail: t("本机讨论服务已 {seconds} 秒无响应，请在管理面板点“重启”或运行 codiscuss service restart", { seconds }),
    };
  }
  if (health.state === "stale_lock") {
    return {
      state: "stale_lock",
      short: t("服务未运行"),
      detail: health.reused && health.lock_pid
        ? t("检测到过期的服务锁（PID {pid} 已被其他程序复用），请在管理面板点“重启”或运行 codiscuss service restart", { pid: health.lock_pid })
        : t("讨论服务异常退出并遗留了旧锁文件，请在管理面板点“重启”或运行 codiscuss service restart"),
    };
  }
  if (health.stopped_by_user) {
    return {
      state: "stopped",
      short: t("服务已停止"),
      detail: t("本机讨论服务已手动停止，请在管理面板点“重启”或运行 codiscuss service start"),
    };
  }
  return {
    state: "stopped",
    short: t("服务未运行"),
    detail: t("本机讨论服务未运行，请在管理面板点“重启”或运行 codiscuss local open"),
  };
}
