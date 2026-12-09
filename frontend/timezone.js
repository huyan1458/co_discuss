import { computed, shallowRef } from "vue";
import { locale, t } from "./i18n.js";
import { cache_scope } from "./latest-guard.js";
import * as fallback_runtime from "./timezone-runtime.js";

const runtime = globalThis.codiscuss_i18n?.display_timezone ? globalThis.codiscuss_i18n : fallback_runtime;
const zone_state = shallowRef({ preference: runtime.timezone_preference(), effective: runtime.display_timezone() });
runtime.on_timezone_change((preference) => {
  zone_state.value = { preference, effective: runtime.display_timezone() };
});

export const timezone_preference = computed(() => zone_state.value.preference);
export const { local_midnight, set_timezone, system_timezone } = runtime;
/** Read the effective zone from Vue computed state, templates or watchers. */
export const display_timezone = () => zone_state.value.effective;

export function format_datetime(value, options, kind) {
  return runtime.format_datetime(value, locale, { timeZone: display_timezone(), ...options }, kind);
}

export const format_date = (value, options) => format_datetime(value, options, "date");
export const format_clock_time = (value, options) => format_datetime(value, options, "time");
export const short_clock_time = (value) => format_clock_time(value, { hour: "2-digit", minute: "2-digit" });
export const calendar_day = (value, zone = display_timezone()) => runtime.calendar_day(value, zone);
export const timezone_offset = (value, zone = display_timezone()) => runtime.timezone_offset(value, zone);
/** Fixed compact date and clock for quick room names and compact timestamps. */
export function compact_datetime(value) {
  return `${calendar_day(value).slice(5)} ${runtime.format_datetime(value, "en-GB", {
    timeZone: display_timezone(), hour: "2-digit", minute: "2-digit",
  })}`;
}

const checked_schedule_scopes = new Set();
let manual_sync_epoch = 0;
let pending_schedule_zone = null;
let schedule_sync_promise = null;

/** Persist the effective display zone to the connected computer's schedule_timezone when changed by the user. */
export async function sync_schedule_timezone(bridge, view, zone = display_timezone()) {
  manual_sync_epoch += 1;
  if (!bridge?.local_request || view?.value?.share || !view?.value?.launch?.available || !zone) return;
  checked_schedule_scopes.add(cache_scope(view.value));
  pending_schedule_zone = zone;
  if (schedule_sync_promise) return schedule_sync_promise;
  schedule_sync_promise = (async () => {
    while (pending_schedule_zone !== null) {
      const next = pending_schedule_zone;
      pending_schedule_zone = null;
      try {
        await bridge.local_request("settings", { schedule_timezone: next });
      } catch (error) {
        bridge.notify?.("error", t("定时任务时区未同步：{error}", { error: error?.message || String(error) }));
      }
    }
  })().finally(() => {
    schedule_sync_promise = null;
  });
  return schedule_sync_promise;
}

/** Backfill an empty server schedule_timezone once on connect so pre-upgrade display timezone selections take effect. */
export async function ensure_schedule_timezone(bridge, view) {
  if (!bridge?.local_request || view?.value?.share || !view?.value?.launch?.available) return;
  const scope = cache_scope(view.value);
  if (checked_schedule_scopes.has(scope)) return;
  checked_schedule_scopes.add(scope);
  const epoch = manual_sync_epoch;
  try {
    const settings = await bridge.local_request("settings");
    if (epoch !== manual_sync_epoch || view.value.share || !view.value.launch?.available || cache_scope(view.value) !== scope) return;
    if (settings && typeof settings === "object" && "schedule_timezone" in settings && !settings.schedule_timezone) {
      const zone = display_timezone();
      if (zone) await bridge.local_request("settings", { schedule_timezone: zone });
    }
  } catch {
    checked_schedule_scopes.delete(scope);
  }
}
