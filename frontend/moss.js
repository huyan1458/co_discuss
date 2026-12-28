import moss_idle_src from "./moss-idle.png";
import moss_running_src from "./moss-running.png";
import moss_waiting_src from "./moss-waiting.png";
import { computed, effectScope, reactive, ref, watch } from "vue";
import { cache_scope, create_latest_guard } from "./latest-guard.js";
import { locale, t } from "./i18n.js";
import { ADAPTER_IDS, adapter_profile } from "../runner/adapters/profiles.mjs";
import { failure_dismissed, is_unread, wait_ended } from "./room-seen.js";

/** The MOSS window last open (主理人, 私信, group or external bot), kept across sidebar drawer mount/unmount (#24115). */
const MOSS_WINDOW_KEY = "codiscuss.moss-window";
export const last_moss_window = ref((() => {
  try { return localStorage.getItem(MOSS_WINDOW_KEY) || ""; } catch { return ""; }
})());
export function remember_moss_window(id) {
  if (!id || id === last_moss_window.value) return;
  last_moss_window.value = id;
  try { localStorage.setItem(MOSS_WINDOW_KEY, id); } catch { /* storage blocked */ }
}

/**
 * MOSS's three kinds of window (`.dev/plans/MOSS对外窗口/` §12.1): the owner's own (主理人), the private chat every channel
 * comes into (私聊), and one per chat group. Each is a room of its kind; all show as MOSS pages.
 */
// `steward_bot`: an external bot's window (`.dev/plans/MOSS外部Bot接入/CONTRACT_PHASE1.md` §1), one per bound bot.
export const MOSS_LOCAL_KINDS = ["steward", "steward_private", "steward_group"];
export const MOSS_KINDS = [...MOSS_LOCAL_KINDS, "steward_bot"];
export const is_moss_room = (room) => MOSS_KINDS.includes(room?.system_kind);
/** The key a group window's settings are kept under (`steward.windows`), from its room's `window`. */
export const moss_window_key = (room) => room?.window ? `${room.window.channel}:${room.window.chat_id}` : "";
export const GROUP_NOTE_LIMIT = 1000;
export const GROUP_ALIAS_LIMIT = 80;
/** A MOSS window's name (主理人, 私信, a group by its title), or "" for any other room: where a relay came from or went. */
export function moss_window_name(room) {
  if (room?.system_kind === "steward") return t("MOSS · 主理人");
  if (room?.system_kind === "steward_private") return t("MOSS · 私信");
  if (room?.system_kind === "steward_group") return t("MOSS · {name}", { name: moss_group_title(room) });
  if (room?.system_kind === "steward_bot") return moss_bot_name(room);
  return "";
}
/** An external bot window's name: the bound bot's display name, else the room's title. */
export const moss_bot_name = (room) => room?.external_bot?.display_name || room?.title || room?.id || "";
/**
 * When a scheduled duty runs (`schedule: {at, weekdays?}`, weekdays 0–6 from Sunday, none for every day), in the page's
 * language; "" for a duty that answers to state instead of the clock.
 */
export function duty_schedule_label(schedule) {
  if (!schedule?.at) return "";
  const days = (schedule.weekdays || []).slice().sort();
  if (!days.length || days.length === 7) return t("每天 {at}", { at: schedule.at });
  // 2023-01-01 was a Sunday: day n of the week is that date plus n.
  const names = days.map((day) => new Intl.DateTimeFormat(locale, { weekday: "short" }).format(new Date(2023, 0, 1 + day)));
  return t("{days} {at}", { days: names.join(t("、")), at: schedule.at });
}
/** A group window's settings when the owner has not set them (the computer's own defaults, `group-settings`). */
// `adapter` empty: the group runs on 主理人's software. `read_directories`: the folders it may read (#16489; an older
// computer keeps one in `read_directory`, see `read_directories_of`).
export const WINDOW_DEFAULTS = { note: "", work_policy: "small", daily_limit: 30, daily_tasks: 5, adapter: "", model: "", effort: "", service_tier: "", read_directories: [], skills: [] };
/** A group's readable folders, from the list or an older single `read_directory`. */
export const read_directories_of = (value = {}) => Array.isArray(value.read_directories) ? value.read_directories : value.read_directory ? [value.read_directory] : [];
/** The fields of one group's draft that differ from what is saved, defaults filled in: what `group-settings` is sent. */
export function window_changes(draft = {}, saved = {}) {
  const value = (source, field) => field === "read_directories" ? read_directories_of(source) : source[field] ?? WINDOW_DEFAULTS[field];
  return Object.fromEntries(Object.keys(WINDOW_DEFAULTS).filter((field) => JSON.stringify(value(draft, field)) !== JSON.stringify(value(saved, field)))
    .map((field) => [field, value(draft, field)]));
}

/**
 * MOSS's picture for its room's state: waiting on the user, at work, or idle. No text label; the title says it on hover.
 * @param {object|undefined} room The MOSS room from the room list (`attention`, `running`).
 * @param {boolean} [running] The open room's own live state, fresher than the list's.
 * @returns {{ src: string, title: string, state: string }}
 */
export function moss_avatar(room, running = false) {
  if (room?.attention === "waiting_user") return { src: moss_waiting_src, title: t("MOSS 在等你回答"), state: "waiting" };
  if (running || room?.running || room?.attention === "running") return { src: moss_running_src, title: t("MOSS 正在工作"), state: "running" };
  return { src: moss_idle_src, title: t("MOSS 待机"), state: "idle" };
}

/**
 * A room's one-line state at the end of its sidebar row (MOSS's entry uses the same, #15888); the wait timestamp
 * takes precedence over legacy attention.
 * @returns {{ kind: string, label: string } | null}
 */
export function room_attention(room, running) {
  if (room.waiting_user_since > 0) return { kind: "awaiting", label: t("在等你") };
  const { attention } = room;
  if (attention === "waiting_user") return { kind: attention, label: t("等你回答") };
  if (attention === "failed") return { kind: attention, label: t("执行失败") };
  if (attention === "running" || running) return { kind: "running", label: t("进行中") };
  return null;
}

/** Whether the open room has a run going, from its live member states (fresher than the room list). */
export function moss_running(room) {
  // Reopened from cache: the members are from the last visit, the directory's flag is newer.
  if (room?.cached_view) return Boolean(room.running);
  return (room?.free?.members || []).some((member) => ["dispatched", "started"].includes(member.execution?.status));
}

/**
 * One MOSS window's state as its room row would draw it, shared by the sidebar entry and the window tabs (#23958, #24197):
 * live for the open window, else its directory entry, so a window not on screen still shows it is at work.
 * @param {object} room The window's room from the room list.
 * @param {object} [open_room] The room on screen, with its live member states.
 * @returns {{ kind: string, label: string, running?: boolean } | null}
 */
export function moss_window_state(room, open_room, now = Date.now() / 1000) {
  const is_open = Boolean(open_room?.free) && room.id === open_room.id;
  const entry = is_open && Object.hasOwn(open_room, "attention") ? open_room : room;
  if (room.system_kind === "steward_bot") {
    const target = is_open ? open_room : room;
    const member = (target?.free?.members || []).find((item) => item.status !== "removed");
    const profile = adapter_profile(target?.external_bot?.adapter || room.external_bot?.adapter);
    const wait = moss_bot_wait(member, profile, now);
    if (wait?.approval || (!is_open && (entry.waiting_user_since > 0 || entry.attention === "waiting_user"))) {
      return { kind: "waiting_approval", label: t("等待批准"), running: true };
    }
    if (wait) return { kind: "slow", label: t("处理较久"), running: true };
  }
  if (is_open ? moss_running(open_room) : room.running) return { kind: "running", label: t("进行中"), running: true };
  const own = room_attention(entry, false);
  const asks = own?.kind === "running" || (own?.kind === "failed" && failure_dismissed(entry))
    || (own?.kind === "awaiting" && wait_ended(entry)) ? null : own;
  if (asks) return asks;
  if (!is_open && is_unread(room)) return { kind: "new", label: t("有新结果") };
  return null;
}

/** The tone each report state is drawn in: amber only when the user is the one waited on. */
const REPORT_TONES = { completed: "completed", waiting_user: "waiting_user", waiting: "waiting", failed: "failed", unreported: "unreported", cancelled: "cancelled", running: "running" };

/**
 * The words for where a delegated piece of work stands, shared by the send card and MOSS's rail.
 * @param {string} state `relay_report_state`, or `running` for work under way without a report yet.
 * @param {boolean} [moss] Whether MOSS sent it; another host's relay reads "等主持人决定".
 * @returns {string} The label, or "" when the state has none.
 */
export function report_state_label(state, moss = true) {
  if (state === "completed") return t("已完成");
  if (state === "waiting_user") return t("等你决定");
  if (state === "waiting") return moss ? t("等 MOSS 决定") : t("等主持人决定");
  if (state === "failed") return t("失败");
  if (state === "cancelled") return t("已取消");
  if (state === "unreported") return t("未回报");
  if (state === "running") return t("进行中");
  return "";
}
export const report_tone = (state) => REPORT_TONES[state] || "";

/** A MOSS send card's state: its report once the program has one, else the work is under way. */
export const delegation_state = (message) => message.relay_report_state || "running";

const local_empty = () => ({ channels: null, groups: null, error: "", loading: false });
const bots_empty = () => ({ items: null, error: "", loading: false });
const steward_empty = () => ({ status: null, settings: null, error: "", loading: false });
export const moss_local = reactive(local_empty());
export const moss_steward = reactive(steward_empty());
export const moss_scope_state = reactive({ key: "", generation: 0 });
export const moss_work = reactive(new Map());
/** Per-room group metadata overlay (fresh `group-sync` results and optimistic alias edits) so UI updates at once. */
export const moss_window_meta = reactive(new Map());
/** This computer's bound external bots (`GET /launch/moss/bots`), shared by the window list, the rail and the add dialog. */
export const moss_bots = reactive(bots_empty());
const reads = create_latest_guard();
const writes = create_latest_guard();
const pending = new Map();
let confirmed = null;
let local_reading, steward_reading, bots_reading;
let channel_identity = null;
let observed_view, scope_effect;

/** Keep only the current connection's snapshots and invalidate its predecessor's operations. */
export function use_moss_scope(view) {
  const scope = computed(() => cache_scope(view.value));
  // The shared state can still be read after the drawer or tab that registered it unmounts.
  if (observed_view !== view) {
    scope_effect?.stop();
    observed_view = view;
    scope_effect = effectScope(true);
    scope_effect.run(() => watch(scope, reset_moss_scope, { immediate: true, flush: "sync" }));
  }
  return scope;
}

function reset_moss_scope(key) {
  if (key === moss_scope_state.key) return;
  reads.invalidate_all();
  writes.invalidate_all();
  pending.clear();
  confirmed = local_reading = steward_reading = bots_reading = channel_identity = null;
  moss_work.clear();
  moss_window_meta.clear();
  Object.assign(moss_local, local_empty());
  Object.assign(moss_bots, bots_empty());
  Object.assign(moss_steward, steward_empty());
  moss_scope_state.key = key;
  moss_scope_state.generation += 1;
}

/** Refresh the shared channel and group list without displaying groups from a replaced account. */
export function load_moss_local(bridge, { fresh = false } = {}) {
  if (local_reading && !fresh) return local_reading;
  const key = "channels", token = reads.next(key);
  moss_local.loading = true;
  local_reading = Promise.resolve().then(async () => {
    try {
      if (!reads.is_current(token, key)) return;
      const channels = (await bridge.local_request("notify", {})).channels || [];
      if (!reads.is_current(token, key)) return;
      const identity = JSON.stringify(channels.filter((item) => item.capabilities?.groups)
        .map((item) => [item.id, item.account_id || "", Boolean(item.ready)]).sort());
      if (channel_identity !== null && identity !== channel_identity) {
        moss_local.groups = null;
        moss_local.error = "";
      }
      channel_identity = identity;
      moss_local.channels = channels;
      const lists = await Promise.all(channels.filter((item) => item.capabilities?.groups && item.ready).map(async (channel) =>
        ((await bridge.local_request("notify", { channel: channel.id, action: "groups" })).groups || [])
          .map((group) => ({ ...group, channel: channel.id, channel_label: channel.label }))));
      if (reads.is_current(token, key)) Object.assign(moss_local, { groups: lists.flat(), error: "" });
    } catch (error) {
      if (reads.is_current(token, key)) moss_local.error = error.message;
    } finally {
      if (reads.is_current(token, key)) { moss_local.loading = false; local_reading = null; }
    }
  });
  return local_reading;
}

function publish_settings() {
  moss_steward.settings = [...pending.values()].reduce((settings, apply) => apply(settings || {}), confirmed);
  if (moss_steward.status) moss_steward.status = { ...moss_steward.status, settings: moss_steward.settings };
}

function invalidate_steward_read() {
  reads.invalidate("steward");
  steward_reading = null;
  moss_steward.loading = false;
}

/** Apply one window's fields without replacing other windows or rows. */
export function patch_moss_window(settings, window, patch) {
  if (window === "private") return { ...settings, private: { ...settings.private, ...patch } };
  if (window) return { ...settings, windows: { ...settings.windows, [window]: { ...settings.windows?.[window], ...patch } } };
  return { ...settings, ...patch };
}

/** Overlay a local change and settle only that operation, never a whole response snapshot. */
export function begin_moss_change(key, apply) {
  const token = writes.next(key);
  invalidate_steward_read();
  pending.delete(key);
  pending.set(key, apply);
  publish_settings();
  return (ok) => {
    if (!writes.is_current(token, key)) return false;
    invalidate_steward_read();
    if (ok) confirmed = apply(confirmed || {});
    pending.delete(key);
    publish_settings();
    return true;
  };
}

/** Read current status; discard responses that crossed a write or a connection switch. */
export function load_moss_steward(bridge) {
  if (steward_reading) return steward_reading;
  const key = "steward", token = reads.next(key);
  moss_steward.loading = true;
  steward_reading = Promise.resolve().then(async () => {
    try {
      if (!reads.is_current(token, key)) return;
      const status = await bridge.local_request("steward", { lang: locale });
      if (!reads.is_current(token, key)) return;
      confirmed = status.settings || {};
      moss_steward.status = status;
      moss_steward.error = "";
      publish_settings();
    } catch (error) {
      if (reads.is_current(token, key)) { moss_steward.error = error.message; throw error; }
    } finally {
      if (reads.is_current(token, key)) { moss_steward.loading = false; steward_reading = null; }
    }
  });
  return steward_reading;
}

/**
 * One call to the computer's external-bot API (`/launch/moss/bots…`, contract §2); every bot request goes through here,
 * as the `moss-bots` local action carrying `{ method, path, body }`.
 * @param {object} bridge The page bridge.
 * @param {string} [path] After `moss/bots`: "", "/prepare", "/test" or "/<bot_id>".
 * @param {object} [body] The request body.
 * @param {string} [method] GET, POST, PATCH or DELETE.
 */
export function moss_bot_request(bridge, path = "", body = {}, method = "POST") {
  return bridge.local_request("moss-bots", { method, path: `/launch/moss/bots${path}`, body });
}

/** Describe a `/launch/moss/bots/test` failure code (or `last_error`) in user-facing words. */
export function moss_bot_test_error(error, status = 0) {
  if (error === "webhook_unreachable") return t("无法连接 Webhook，请检查网络或代理后重试。");
  if (error === "webhook_rate_limited") return t("Webhook 触发频率达到上限，请稍后重试。");
  if (error === "webhook_not_accepted") return t("Webhook 没有受理：检查地址和密钥是否复制完整。");
  if (error === "mcp_callback_timeout") return t("45 秒内没收到 Bot 回传：检查第 1 步的 MCP 服务器是否已添加并启用。");
  if (error === "remote_execution_timeout") return t("上次执行超时未收到 Bot 回传：可点「测试连接」检查连通性。");
  if (error) return error;
  if (status === 429) return t("Webhook 触发频率达到上限，请稍后重试。");
  return status ? t("Webhook 返回 HTTP {status}", { status }) : "";
}

/** Classify an external bot window's local binding state from room metadata and `moss_bots`. */
export function bot_config_state(view, bot_meta, bot_entry) {
  if (!view?.launch?.available) return "offline";
  if (!bot_meta?.bot_id) return "missing";
  if (moss_bots.items === null) return moss_bots.error ? "offline" : "loading";
  if (!bot_entry) return "missing";
  if (bot_entry.mcp_url_changed) return "mcp_changed";
  if (!bot_entry.has_webhook) return "no_webhook";
  return "ok";
}

/** Reason why copying the Routine update prompt is unavailable for the current binding state. */
export function bot_prompt_disabled_reason(state) {
  if (state === "missing") return t("本机缺少绑定记录，请先重新配置");
  return t("连接本机服务后可复制最新口令");
}

/** Latest update prompt for an existing external bot, falling back to `routine_prompt` on older local services. */
export const bot_update_prompt = (bot_entry) => bot_entry?.routine_update_prompt || bot_entry?.routine_prompt || "";

/** Copy an existing external bot's latest Routine update prompt to the clipboard and notify. */
export async function copy_bot_routine_prompt(bridge, bot_entry) {
  const prompt = bot_update_prompt(bot_entry);
  if (!prompt) return;
  try {
    await navigator.clipboard.writeText(prompt);
    bridge.notify("info", t("已复制最新 Routine 口令"));
  } catch (error) { bridge.notify("error", t("复制失败：{error}", { error: error.message })); }
}

/** Refresh the bound bots, keeping the last list on a failed read (cache first). */
export function load_moss_bots(bridge, { fresh = false } = {}) {
  if (bots_reading && !fresh) return bots_reading;
  const key = "bots", token = reads.next(key);
  moss_bots.loading = true;
  bots_reading = Promise.resolve().then(async () => {
    try {
      if (!reads.is_current(token, key)) return;
      const { bots } = await moss_bot_request(bridge, "", {}, "GET");
      if (reads.is_current(token, key)) Object.assign(moss_bots, { items: Array.isArray(bots) ? bots : [], error: "" });
    } catch (error) {
      if (reads.is_current(token, key)) moss_bots.error = error.message;
    } finally {
      if (reads.is_current(token, key)) { moss_bots.loading = false; bots_reading = null; }
    }
  });
  return bots_reading;
}

/** The adapters whose software is a remote bot (`kind: 'remote_bot'`), read from the adapter layer, never by name. */
export const remote_bot_adapters = () => ADAPTER_IDS.filter((id) => adapter_profile(id)?.kind === "remote_bot");

const BOT_SLOW_WAIT_SECONDS = 120;

/**
 * Whether an external bot's run explicitly asks for approval (`waiting_approval`), or has been silent past the slow
 * threshold (at least 120s). Null when no run is going or it is still responding normally.
 * @param {object|undefined} member The bot's member in its open room, with its live execution.
 * @param {object|null} profile Its adapter profile.
 * @param {number} now Seconds since the epoch.
 * @returns {{ approval: boolean, silent_seconds: number } | null}
 */
export function moss_bot_wait(member, profile, now) {
  const execution = member?.execution;
  if (!["dispatched", "started"].includes(execution?.status)) return null;
  const silent = Math.max(0, Math.floor(now - (execution.activity_at || execution.created_at || now)));
  if (execution.activity === "waiting_approval") return { approval: true, silent_seconds: silent };
  const declared = profile?.capabilities?.remote_approval_wait_seconds;
  const limit = declared || profile?.kind === "remote_bot" ? Math.max(BOT_SLOW_WAIT_SECONDS, declared || 0) : 0;
  return limit && silent >= limit ? { approval: false, silent_seconds: silent } : null;
}

/** Refresh a room's delegated work, retaining its last snapshot on transient failure. */
export function load_moss_work(bridge, room_id) {
  const key = JSON.stringify([moss_scope_state.key, room_id]);
  if (!moss_work.has(key)) moss_work.set(key, { items: null, unsupported: false, reading: null, again: false });
  const entry = moss_work.get(key);
  if (entry.unsupported) return null;
  if (entry.reading) { entry.again = true; return entry.reading; }
  const token = reads.next(key);
  entry.reading = Promise.resolve().then(async () => {
    try {
      if (!reads.is_current(token, key)) return;
      const { items } = await bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/steward-work`);
      if (reads.is_current(token, key) && Array.isArray(items)) entry.items = items;
    } catch (error) {
      if (reads.is_current(token, key) && [404, 405].includes(error.status)) entry.unsupported = true;
    } finally {
      if (reads.is_current(token, key)) {
        entry.reading = null;
        if (entry.again && !entry.unsupported) { entry.again = false; load_moss_work(bridge, room_id); }
      }
    }
  });
  return entry.reading;
}

/** Hide one or all delegated-work rows from a MOSS window without archiving their target rooms. */
export async function dismiss_moss_work(bridge, room_id, payload) {
  const key = JSON.stringify([moss_scope_state.key, room_id]);
  const entry = moss_work.get(key);
  const result = await bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/steward-work/dismiss`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (entry && Array.isArray(result?.items)) entry.items = result.items;
  return result;
}

/** Merge the room's server-side `window` metadata with any fresher local `group-sync` result and in-flight alias edit. */
export function moss_group_window(room) {
  const base = room?.window || {};
  const overlay = room?.id ? moss_window_meta.get(room.id) : null;
  if (!overlay) return base;
  const cached = overlay.window;
  let merged = base;
  if (cached) {
    const base_time = Date.parse(base.synced_at || "") || 0;
    const cached_time = Date.parse(cached.synced_at || "") || 0;
    const use_cached = cached_time >= base_time || (!Array.isArray(base.members) && Array.isArray(cached.members));
    merged = use_cached ? { ...base, ...cached } : { ...cached, ...base };
  }
  return overlay.has_alias ? { ...merged, alias: overlay.alias } : merged;
}

/** Effective display title for a group window, reflecting optimistic alias edits immediately. */
export function moss_group_title(room) {
  const win = moss_group_window(room);
  const overlay = room?.id ? moss_window_meta.get(room.id) : null;
  if (overlay?.has_alias) return overlay.alias || win.external_title || win.chat_id || room?.title || "";
  return room?.title || win.alias || win.external_title || win.chat_id || "";
}

/** Store a freshly synced `window` snapshot or optimistic alias for one group room. */
export function patch_moss_window_meta(room_id, patch) {
  if (!room_id) return;
  const current = moss_window_meta.get(room_id) || {};
  moss_window_meta.set(room_id, { ...current, ...patch });
}
