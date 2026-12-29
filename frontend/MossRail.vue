<script setup>
import { computed, inject, nextTick, onUnmounted, reactive, ref, watch } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import { access_label, access_levels, access_options } from "../runner/expert_prompts.mjs";
import ConfirmDialog from "./ConfirmDialog.vue";
import LimitPicker from "./LimitPicker.vue";
import ContextMeter from "./ContextMeter.vue";
import MossSoftwareDialog from "./MossSoftwareDialog.vue";
import MossAddBotDialog from "./MossAddBotDialog.vue";
import SpeedBadge from "./SpeedBadge.vue";
import { member_efforts, pick_member_model } from "./member-actions.js";
import { MOSS_KINDS, begin_moss_change, bot_config_state, delegation_state, dismiss_moss_work, duty_schedule_label, load_moss_bots, load_moss_steward, load_moss_work, moss_bot_name, moss_bot_request, moss_bot_test_error, moss_bot_wait, moss_bots, moss_running, moss_scope_state, moss_steward, moss_window_key, moss_window_name, moss_work, patch_moss_window, report_state_label, report_tone, room_attention, use_moss_scope } from "./moss.js";
import { calendar_day, format_clock_time, format_date } from "./timezone.js";
import { member_usage } from "./quota.js";
import { locale, t } from "./i18n.js";

/**
 * MOSS's rail, laid out as a room's rail is (#15890): the software it runs on as one member row (state light, context
 * ring and configuration menu), then the work it has sent out with where each piece stands.
 * Emits `open-room` with the chosen room id, and `navigate` when it switches the room's tab (the phone drawer closes).
 */
const { view, bridge, act } = inject("discussion");
const emit = defineEmits(["open-room", "open-message", "navigate"]);
const scope = use_moss_scope(view);
const settings = computed(() => moss_steward.settings);
// MOSS's scheduled duties share the same right-rail list and slideover editor as external bots (`定时任务`).
// `steward-duty` `list` also returns disabled duties (`disabled: true`); until it answers, the cached settings show.
const listed_duties = ref(null);
const duty_saving = ref(false);
const duty_open = ref(false);
const duty_time_open = ref(false);
const duty_time_picker = ref(null);
const duty_draft = reactive({ id: "", title: "", text: "", at: "09:00", weekdays: [], enabled: true, deliver: "window", channel: "", when: "" });
const duty_shown = computed(() => kind.value === "steward" && view.value.access?.can_manage && !view.value.share && !view.value.guest);
const moss_scheduled_duties = computed(() => (listed_duties.value || settings.value?.proactive?.duties || []).filter((item) => item?.schedule));
const DUTY_DELIVERY_ITEMS = computed(() => [
  { label: t("只留在主理人窗口"), value: "window" },
  { label: t("发到已绑定渠道"), value: "channel" },
  { label: t("发到 QQ 私信"), value: "channel:onebot" },
]);
const duty_delivery_value = computed({
  get: () => duty_draft.deliver === "channel" && duty_draft.channel === "onebot" ? "channel:onebot" : duty_draft.deliver,
  set: (value) => {
    if (value === "channel:onebot") { duty_draft.deliver = "channel"; duty_draft.channel = "onebot"; }
    else { duty_draft.deliver = value === "channel" ? "channel" : "window"; duty_draft.channel = ""; }
  },
});
function duty_title(item) {
  if (item?.title) return item.title;
  const first = String(item?.text || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
  return first.replace(/^\/([a-z0-9-]+)$/i, "$1") || item?.id || "";
}
function duty_delivery_label(item) {
  const base = item?.deliver === "channel"
    ? (item?.channel === "onebot" ? t("发到 QQ 私信") : t("发到已绑定渠道"))
    : t("只留在主理人窗口");
  return item?.when === "reading_due" ? `${base} · ${t("有待读时触发")}` : base;
}
function duty_run_tip(item) {
  if (item?.last_run) {
    const ms = Date.parse(item.last_run);
    if (ms) {
      const when = `${format_date(new Date(ms), { month: "numeric", day: "numeric" })} ${format_clock_time(new Date(ms), { hour: "2-digit", minute: "2-digit", hour12: false })}`;
      return t("上次执行：{time}", { time: when });
    }
  }
  return item?.text || "";
}
async function load_duties() {
  if (!duty_shown.value) return;
  try { listed_duties.value = (await bridge.local_request("steward-duty", { action: "list" }))?.duties || null; }
  catch { /* The cached settings stay on show. */ }
}
function open_duty_dialog(item = null) {
  duty_draft.id = item?.id || "";
  duty_draft.title = item?.title || "";
  duty_draft.text = item?.text || "";
  duty_draft.at = item?.schedule?.at || "09:00";
  duty_draft.weekdays = Array.isArray(item?.schedule?.weekdays) ? [...item.schedule.weekdays] : [];
  duty_draft.enabled = item ? !item.disabled : true;
  duty_draft.deliver = item?.deliver === "channel" ? "channel" : "window";
  duty_draft.channel = item?.channel || "";
  duty_draft.when = item?.when || "";
  duty_time_open.value = false;
  duty_open.value = true;
}
function toggle_duty_time() {
  if (duty_time_open.value) duty_time_picker.value?.settle();
  duty_time_open.value = !duty_time_open.value;
}
function toggle_duty_weekday(day) {
  const index = duty_draft.weekdays.indexOf(day);
  if (index >= 0) duty_draft.weekdays.splice(index, 1);
  else duty_draft.weekdays.push(day);
}
async function mutate_duty(payload, notice_text = "") {
  if (duty_saving.value) return false;
  duty_saving.value = true;
  try {
    const result = await bridge.local_request("steward-duty", payload);
    if (Array.isArray(result?.duties)) listed_duties.value = result.duties;
    load_moss_steward(bridge).catch(() => {});
    if (notice_text) bridge.notify("info", notice_text);
    return true;
  } catch (error) {
    bridge.notify("error", error.message);
    return false;
  } finally { duty_saving.value = false; }
}
async function save_duty() {
  if (duty_time_open.value) duty_time_picker.value?.settle();
  const text = duty_draft.text.trim();
  const at = duty_draft.at.trim();
  if (!text || !/^\d{2}:\d{2}$/.test(at)) return;
  const weekdays = [...new Set(duty_draft.weekdays)].sort((a, b) => a - b);
  const payload = {
    action: duty_draft.id ? "update" : "add",
    ...(duty_draft.id ? { id: duty_draft.id } : {}),
    title: duty_draft.title.trim(),
    text,
    enabled: Boolean(duty_draft.enabled),
    schedule: weekdays.length && weekdays.length < 7 ? { at, weekdays } : { at },
    deliver: duty_draft.deliver,
    channel: duty_draft.deliver === "channel" ? duty_draft.channel : "",
    when: duty_draft.when || "",
  };
  if (await mutate_duty(payload, t("已保存"))) duty_open.value = false;
}
async function toggle_duty_enabled(item, enabled) {
  await mutate_duty({ action: "toggle", id: item.id, enabled: Boolean(enabled) });
}
async function remove_duty(item) {
  await mutate_duty({ action: "remove", id: item.id }, t("已删除定时任务"));
}

// MOSS's own member in its room: its context in use is the same ring as on any member's row (#15623).
const moss_member = computed(() => (view.value.room?.free?.members || []).find((member) => member.status !== "removed"));
const moss_usage = computed(() => moss_member.value ? member_usage(view.value, moss_member.value.name) : null);
// The same light and words as the room's row in the sidebar (#15888), grey 空闲 when nothing is going on.
const STATUS_TONES = { awaiting: "warning", waiting_user: "warning", failed: "error", running: "primary" };
const status = computed(() => {
  const room = view.value.room;
  const listed_room = view.value.rooms.find((item) => item.id === room?.id) || room;
  const attention = listed_room ? room_attention(listed_room, moss_running(room)) : null;
  return { label: attention?.label || t("空闲"), tone: STATUS_TONES[attention?.kind] || "neutral" };
});
// Which of MOSS's windows this rail belongs to (§12.1): its settings are that window's own.
const kind = computed(() => view.value.room?.system_kind);
const settings_window = computed(() => kind.value === "steward_private" ? "private" : kind.value === "steward_group" ? moss_window_key(view.value.room) : "");
// 软件与模型 on the row itself (#17383): switch software or model, or start a fresh session, for this window.
const choosing = ref(false);

// An external bot's window (`steward_bot`): the bot as one member row, what its software is from the adapter layer
// (never its name), and an amber reminder when its run waits on an approval in its own app (contract §4).
const is_bot = computed(() => kind.value === "steward_bot");
const bot = computed(() => is_bot.value ? view.value.room?.external_bot || null : null);
const bot_profile = computed(() => adapter_profile(bot.value?.adapter));
const bot_platform = computed(() => bot_profile.value?.platform || (bot_profile.value ? t(bot_profile.value.label) : ""));
const bot_display_name = computed(() => moss_bot_name(view.value.room));
const bot_subtitle = computed(() => {
  const label = bot_profile.value ? t(bot_profile.value.label) : "";
  return label && label !== bot_display_name.value ? label : "";
});
const bot_entry = computed(() => (moss_bots.items || []).find((item) => item.bot_id === bot.value?.bot_id) || null);
const bot_state = computed(() => bot_config_state(view.value, bot.value, bot_entry.value));
const bot_missing = computed(() => bot_state.value === "missing");
const bot_no_webhook = computed(() => bot_state.value === "no_webhook");
const bot_prompt_outdated = computed(() => Boolean(bot_entry.value?.prompt_outdated));
const bot_mcp_outdated = computed(() => Boolean(bot_entry.value?.mcp_url_changed));
const bot_mcp_copied = ref(false);
let bot_mcp_copy_timer = 0;
function copy_bot_mcp_url() {
  const url = bot_entry.value?.mcp_url;
  if (!url) return;
  act("copy", url);
  bot_mcp_copied.value = true;
  clearTimeout(bot_mcp_copy_timer);
  bot_mcp_copy_timer = setTimeout(() => { bot_mcp_copied.value = false; }, 2000);
}
onUnmounted(() => clearTimeout(bot_mcp_copy_timer));
const bot_editing = ref(false);
const bot_reconfiguring = ref(false);
function open_bot_editor(reconfigure = false) {
  bot_reconfiguring.value = reconfigure || bot_missing.value;
  bot_editing.value = true;
}
const bot_delete_open = ref(false);
const bot_deleting = ref(false);
// Scheduled triggers owned by this computer for the external bot (`schedules` on `PATCH /launch/moss/bots/{bot_id}`).
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const weekday_options = WEEKDAY_ORDER.map((day) => ({
  day,
  label: new Intl.DateTimeFormat(locale, { weekday: "short" }).format(new Date(2023, 0, 1 + day)),
}));
const SCHEDULE_PROMPT_MAX = 32000;
const bot_schedules = computed(() => Array.isArray(bot_entry.value?.schedules) ? bot_entry.value.schedules : []);
const schedule_open = ref(false);
const schedule_saving = ref(false);
const NO_HANDOFF = "__none__";
const STEWARD_HANDOFF = "steward";
const HANDOFF_INSTRUCTION_MAX = 500;
const schedule_draft = reactive({ id: "", title: "", prompt: "", at: "09:00", weekdays: [], enabled: true, handoff_room: NO_HANDOFF, handoff_instruction: "" });
const schedule_prompt_length = computed(() => schedule_draft.prompt.trim().length);
const schedule_prompt_over = computed(() => schedule_prompt_length.value > SCHEDULE_PROMPT_MAX);
// The rooms a scheduled answer can be handed to: MOSS's own windows (主理人, 私信, 群) and other external bots.
// A target already saved on this schedule stays listed when editing so nothing is silently dropped.
const HANDOFF_KIND_ORDER = { steward: 0, steward_private: 1, steward_group: 2, steward_bot: 3 };
const handoff_room_label = (room) => moss_window_name(room) || room?.title || room?.id || "";
const handoff_options = computed(() => {
  const self_id = view.value.room?.id;
  const saved = schedule_draft.handoff_room;
  const has_steward = view.value.rooms.some((room) => room.system_kind === "steward" && !room.archived);
  const candidates = view.value.rooms
    .filter((room) => room.id !== self_id && !room.archived && MOSS_KINDS.includes(room.system_kind) && room.system_kind !== "steward")
    .sort((a, b) => (HANDOFF_KIND_ORDER[a.system_kind] ?? 9) - (HANDOFF_KIND_ORDER[b.system_kind] ?? 9));
  const options = [{ label: t("不转交"), value: NO_HANDOFF }];
  if (has_steward || saved === STEWARD_HANDOFF) options.push({ label: t("MOSS · 主理人"), value: STEWARD_HANDOFF });
  for (const room of candidates) options.push({ label: handoff_room_label(room), value: room.id });
  if (saved && saved !== NO_HANDOFF && saved !== STEWARD_HANDOFF && !options.some((item) => item.value === saved)) {
    const existing = view.value.rooms.find((room) => room.id === saved);
    options.push({ label: existing ? handoff_room_label(existing) : saved, value: saved });
  }
  return options;
});
const handoff_title = (item) => {
  const id = item?.handoff?.room_id;
  if (!id) return "";
  if (id === STEWARD_HANDOFF) return t("MOSS · 主理人");
  const room = view.value.rooms.find((entry) => entry.id === id);
  return room ? handoff_room_label(room) : id;
};
function open_schedule_dialog(item = null) {
  schedule_draft.id = item?.id || "";
  schedule_draft.title = item?.title || "";
  schedule_draft.prompt = item?.prompt || "";
  schedule_draft.handoff_room = item?.handoff?.room_id || NO_HANDOFF;
  schedule_draft.handoff_instruction = item?.handoff?.instruction || "";
  schedule_draft.at = item?.schedule?.at || "09:00";
  schedule_draft.weekdays = Array.isArray(item?.schedule?.weekdays) ? [...item.schedule.weekdays] : [];
  schedule_draft.enabled = item ? item.enabled !== false : true;
  schedule_time_open.value = false;
  schedule_open.value = true;
}
// The time row is a big clock that opens the hour and minute wheels in place, a shared control.
const schedule_time_open = ref(false), schedule_time_picker = ref(null);
function toggle_schedule_time() {
  if (schedule_time_open.value) schedule_time_picker.value?.settle();
  schedule_time_open.value = !schedule_time_open.value;
}
function toggle_schedule_weekday(day) {
  const index = schedule_draft.weekdays.indexOf(day);
  if (index >= 0) schedule_draft.weekdays.splice(index, 1);
  else schedule_draft.weekdays.push(day);
}
// `change` maps the list to its next value. The Bot may add or edit schedules through its MCP tools while this
// rail shows an older list, so it is applied to a fresh read to avoid dropping those.
async function persist_schedules(change) {
  const id = bot.value?.bot_id;
  if (!id || schedule_saving.value || bot_reason.value) return false;
  const connection = moss_scope_state.generation;
  schedule_saving.value = true;
  try {
    await load_moss_bots(bridge, { fresh: true });
    if (moss_scope_state.generation !== connection) return false;
    await moss_bot_request(bridge, `/${encodeURIComponent(id)}`, { schedules: change(bot_schedules.value) }, "PATCH");
    if (moss_scope_state.generation !== connection) return false;
    await load_moss_bots(bridge, { fresh: true });
    return true;
  } catch (error) {
    if (moss_scope_state.generation === connection) {
      const message = error.message === "invalid_bot_schedules"
        ? t("定时任务参数无效，请检查提示词长度和触发时间")
        : error.message;
      bridge.notify("error", message);
    }
    return false;
  } finally { if (moss_scope_state.generation === connection) schedule_saving.value = false; }
}
async function save_schedule() {
  if (schedule_time_open.value) schedule_time_picker.value?.settle();
  const prompt = schedule_draft.prompt.trim();
  const at = schedule_draft.at.trim();
  if (!prompt || !/^\d{2}:\d{2}$/.test(at)) return;
  if (prompt.length > SCHEDULE_PROMPT_MAX) {
    bridge.notify("error", t("任务提示词不能超过 {limit} 字（当前 {count} 字）", { limit: SCHEDULE_PROMPT_MAX, count: prompt.length }));
    return;
  }
  const weekdays = [...new Set(schedule_draft.weekdays)].sort((a, b) => a - b);
  const entry = {
    id: schedule_draft.id || `sched_${Date.now().toString(36)}`,
    title: schedule_draft.title.trim(),
    prompt,
    enabled: Boolean(schedule_draft.enabled),
    schedule: weekdays.length && weekdays.length < 7 ? { at, weekdays } : { at },
    // Undefined clears an earlier hand-off when the row is merged over the saved one.
    handoff: schedule_draft.handoff_room === NO_HANDOFF ? undefined
      : { room_id: schedule_draft.handoff_room, instruction: schedule_draft.handoff_instruction.trim() },
  };
  if (entry.handoff?.instruction.length > HANDOFF_INSTRUCTION_MAX) {
    bridge.notify("error", t("转交指令不能超过 {limit} 字", { limit: HANDOFF_INSTRUCTION_MAX }));
    return;
  }
  const editing = schedule_draft.id;
  const next = (current) => editing
    ? current.map((item) => (item.id === editing ? { ...item, ...entry } : item))
    : [...current, entry];
  if (await persist_schedules(next)) {
    schedule_open.value = false;
    bridge.notify("info", t("已保存"));
  }
}
async function toggle_schedule_enabled(item, enabled) {
  await persist_schedules((rows) => rows.map((row) => (row.id === item.id ? { ...row, enabled: Boolean(enabled) } : row)));
}
async function remove_schedule(item) {
  if (await persist_schedules((rows) => rows.filter((row) => row.id !== item.id))) bridge.notify("info", t("已删除定时任务"));
}
function schedule_run_tip(item) {
  if (!item?.last_run_at) return "";
  const ms = Date.parse(item.last_run_at);
  if (!ms) return "";
  const when = `${format_date(new Date(ms), { month: "numeric", day: "numeric" })} ${format_clock_time(new Date(ms), { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  const run = item.last_status ? t("上次执行：{time}（{status}）", { time: when, status: item.last_status }) : t("上次执行：{time}", { time: when });
  return item.last_error ? `${run}\n${t("转交失败：{reason}", { reason: item.last_error })}` : run;
}
const BOT_LIGHTS = { idle: "i-lucide-circle", checking: "i-lucide-loader-circle", ok: "i-lucide-circle-check", failed: "i-lucide-circle-x" };
const bot_testing = ref(false);
const bot_test = ref(null);
const bot_last_test_time = computed(() => {
  const raw = bot_entry.value?.last_test_at;
  const ms = raw ? Date.parse(raw) : 0;
  if (!ms) return "";
  const date = new Date(ms), today = new Date();
  const clock = format_clock_time(date, { hour: "2-digit", minute: "2-digit", hour12: false });
  return calendar_day(date) === calendar_day(today) ? clock : `${format_date(date, { month: "numeric", day: "numeric" })} ${clock}`;
});
const bot_conn_status = computed(() => {
  if (bot_missing.value) return { tone: "warning", label: t("本机缺少绑定") };
  if (bot_no_webhook.value) return { tone: "warning", label: t("尚未配置 Webhook") };
  if (!bot_entry.value?.last_test_at) return { tone: "neutral", label: t("尚未检测") };
  if (bot_entry.value.last_test_ok) return { tone: "success", label: t("连接正常 · {time}", { time: bot_last_test_time.value }) };
  return { tone: "error", label: t("连接异常 · {time}", { time: bot_last_test_time.value }) };
});
const bot_conn_error = computed(() => bot_entry.value?.last_test_ok === false ? moss_bot_test_error(bot_entry.value.last_error) : "");
let bot_test_seq = 0;
async function run_bot_test() {
  const id = bot.value?.bot_id;
  if (!id || bot_testing.value || bot_reason.value) return;
  const seq = ++bot_test_seq, room_id = view.value.room?.id;
  const still_same_bot = () => seq === bot_test_seq && is_bot.value && view.value.room?.id === room_id && bot.value?.bot_id === id;
  bot_testing.value = true;
  bot_test.value = { webhook: "checking", mcp: "checking", detail: "" };
  try {
    const result = await moss_bot_request(bridge, "/test", { bot_id: id });
    if (!still_same_bot()) return;
    const webhook = result.webhook_accepted ? "ok" : "failed";
    bot_test.value = { webhook, mcp: !result.webhook_accepted ? "idle" : result.mcp_received ? "ok" : "failed",
      detail: moss_bot_test_error(result.error, !result.webhook_accepted ? result.webhook_status : 0) };
  } catch (error) {
    if (still_same_bot()) {
      bot_test.value = { webhook: "failed", mcp: "idle", detail: error.message };
    }
  } finally {
    if (still_same_bot()) {
      bot_testing.value = false;
      load_moss_bots(bridge, { fresh: true });
    }
  }
}
const WAIT_TICK_MS = 5000;
const now = ref(Date.now() / 1000);
const tick = setInterval(() => { now.value = Date.now() / 1000; }, WAIT_TICK_MS);
onUnmounted(() => clearInterval(tick));
const bot_wait = computed(() => is_bot.value ? moss_bot_wait(moss_member.value, bot_profile.value, now.value) : null);
const bot_wait_tip = computed(() => !bot_wait.value ? "" : bot_wait.value.approval
  ? t("{platform} 在等你批准一个操作，去它的 App 里确认后会自动继续。", { platform: bot_platform.value })
  : t("{platform} 处理时间较长，可打开它的 App 查看进展。", { platform: bot_platform.value }));
function open_bot_app() { if (bot.value?.external_url) window.open(bot.value.external_url, "_blank", "noopener,noreferrer"); }
async function bot_deleted() {
  const connection = moss_scope_state.generation;
  const fallback = view.value.rooms.find((item) => item.system_kind === "steward" && !item.archived);
  if (fallback) emit("open-room", fallback.id);
  else bridge.open_steward();
  await act("refresh", { quiet_history: true }).catch(() => {});
  if (moss_scope_state.generation === connection) load_moss_bots(bridge, { fresh: true });
}
async function delete_bot() {
  const id = bot.value?.bot_id;
  if (!id || bot_deleting.value || bot_reason.value) return;
  const connection = moss_scope_state.generation;
  bot_deleting.value = true;
  try {
    await moss_bot_request(bridge, `/${encodeURIComponent(id)}`, {}, "DELETE");
    if (moss_scope_state.generation !== connection) return;
    await bot_deleted();
  } catch (error) {
    if (moss_scope_state.generation === connection) bridge.notify("error", error.message);
  } finally { if (moss_scope_state.generation === connection) bot_deleting.value = false; }
}
const bot_menu = computed(() => [[
  { label: t("编辑配置"), icon: "i-lucide-settings-2", disabled: Boolean(bot_reason.value), description: bot_reason.value || undefined, onSelect: () => open_bot_editor(false) },
  { label: t("重新配置"), icon: "i-lucide-refresh-cw", disabled: Boolean(bot_reason.value) || !bot.value?.bot_id, description: bot_reason.value || undefined, onSelect: () => open_bot_editor(true) },
  { label: t("测试连接"), icon: "i-lucide-plug-zap", disabled: Boolean(bot_reason.value) || !bot.value?.bot_id || bot_missing.value || bot_testing.value, description: bot_reason.value || bot_conn_status.value.label, onSelect: run_bot_test },
  { label: t("打开 {platform}", { platform: bot_platform.value }), icon: "i-lucide-external-link", disabled: !bot.value?.external_url, onSelect: open_bot_app },
], [
  { label: t("删除外部 Bot"), icon: "i-lucide-trash-2", color: "error", disabled: Boolean(bot_reason.value) || !bot.value?.bot_id, description: bot_reason.value || undefined, onSelect: () => { bot_delete_open.value = true; } },
]]);
const bot_reason = computed(() => {
  if (!view.value.access?.can_manage || view.value.share) return t("只有房主可以修改外部 Bot 的配置。");
  if (!view.value.launch.available) return t("连接本机服务后才能修改");
  return "";
});
watch(
  () => [is_bot.value, view.value.room?.id || "", bot.value?.bot_id || ""],
  ([next_bot_room, next_room, next_bot], prev) => {
    const switched = !prev
      || !next_bot_room
      || next_room !== prev[1]
      || (Boolean(prev[2]) && Boolean(next_bot) && next_bot !== prev[2]);
    if (!switched) return;
    bot_test_seq += 1;
    bot_test.value = null;
    bot_testing.value = false;
    bot_delete_open.value = false;
    bot_deleting.value = false;
    schedule_open.value = false;
  },
  { immediate: true },
);
watch(() => [scope.value, is_bot.value, view.value.room?.id, bot.value?.bot_id], () => {
  if (is_bot.value) load_moss_bots(bridge);
}, { immediate: true });
// The Bot can change its schedules while answering, so reread them when a new message lands in the window.
watch(() => is_bot.value && view.value.messages?.at(-1)?.id, (latest, previous) => {
  if (latest && previous && latest !== previous) load_moss_bots(bridge);
});

async function load() {
  if (is_bot.value) return;
  const connection = moss_scope_state.generation;
  try { await load_moss_steward(bridge); }
  catch (error) { if (moss_scope_state.generation === connection && !moss_steward.settings) bridge.notify("error", error.message); }
}
watch(scope, load, { immediate: true });
watch([scope, duty_shown], load_duties, { immediate: true });

// This window's software: the private chat's own, a group's own or else 主理人's, 主理人's.
const window_software = computed(() => {
  const value = settings.value;
  if (kind.value === "steward_private") return value?.private || {};
  if (kind.value === "steward_group") {
    const own = value?.windows?.[settings_window.value] || {};
    return own.adapter ? own : { ...own, adapter: value?.adapter || "", preset: value?.preset || "" };
  }
  return value || {};
});
const software = computed(() => {
  const value = window_software.value;
  if (!value?.adapter) return null;
  const profile = adapter_profile(value.adapter);
  const platform = profile?.platform || bridge.platform_of(value.adapter);
  return { name: profile ? t(profile.label) : value.adapter, identity: bridge.identities[platform] || {} };
});

/** Project this window's preferences over the last registered member without editing the room snapshot. */
const rail_models = computed(() => {
  const name = moss_member.value?.name, { room, launch } = view.value;
  const models = launch.room_models;
  const choice = window_software.value;
  if (!name || !choice.adapter) return models;
  const registered = models?.room_id === room.id ? models.participants?.[name] : null;
  const profile = registered?.adapter === choice.adapter ? { ...registered } : { adapter: choice.adapter };
  for (const field of ["model", "effort"]) {
    const value = choice[field];
    // An explicit choice (or a reset of a registered choice) wins. Otherwise keep the last observed value.
    if (value === undefined || (!value && !profile[field])) continue;
    profile[field] = value;
    delete profile[`actual_${field}`];
    delete profile.model_pending;
    if (value) delete profile.defaults_pending;
  }
  if (choice.service_tier !== undefined) {
    profile.service_tier = choice.service_tier;
    // "Follow software" uses its known default, never the previous turn's speed.
    delete profile.actual_service_tier;
  }
  return { room_id: room.id, participants: { [name]: profile } };
});
const model_summary = computed(() => moss_member.value
  ? bridge.participant_model(moss_member.value.name, view.value.room, rail_models.value) : "");
const speed_tier = computed(() => moss_member.value
  ? bridge.participant_speed_tier(moss_member.value.name, view.value.room, rail_models.value) : "");

const settings_reason = computed(() => {
  if (!view.value.access?.can_manage || view.value.share) return t("只有房主可以修改 MOSS 的配置。");
  if (!view.value.launch.available || !settings.value) return t("连接本机服务后读取模型列表");
  return "";
});
const preset = computed(() => {
  const { adapter, preset } = window_software.value;
  const profiles = view.value.launch.saved_profiles || {};
  return profiles[preset]?.adapter === adapter ? preset : Object.keys(profiles).find(name => profiles[name].adapter === adapter);
});
const draft = computed(() => {
  const { adapter, model, effort, service_tier } = window_software.value;
  return { ...view.value.launch.profiles?.[preset.value], adapter, model: model || "", effort: effort || "", service_tier: service_tier || "" };
});

function load_menu(open) {
  if (open && !settings_reason.value && preset.value && adapter_profile(draft.value.adapter)?.models) {
    bridge.load_launch_models(preset.value, false, draft.value);
  }
}

/** Save only the selected window's changed fields and keep its current session. */
async function save_window(patch) {
  const window = settings_window.value, generation = moss_scope_state.generation, room_id = view.value.room.id;
  const [channel, chat_id] = window.split(":");
  const changes = Object.entries(patch).map(([key, value]) => begin_moss_change(`rail:${window}:${key}`,
    settings => patch_moss_window(settings, window, { [key]: value })));
  const settle = ok => changes.map(finish => finish(ok)).some(Boolean);
  try {
    const status = channel && chat_id
      ? await bridge.local_request("notify", { action: "group-settings", channel, chat_id, settings: patch })
      : await bridge.local_request("steward-settings", window ? { private: patch } : patch);
    if (generation !== moss_scope_state.generation || !settle(true)) return;
    bridge.notify(status?.busy ? "warning" : "info", status?.busy
      ? t("MOSS 正在工作，切换会在它这一轮做完后生效")
      : t("已切换，下一次对话起生效，保留当前会话"));
    if (view.value.room?.id === room_id) bridge.reload_room_models()?.catch(() => {});
  } catch (error) {
    if (generation === moss_scope_state.generation && settle(false)) bridge.notify("error", error.message);
  } finally {
    if (generation === moss_scope_state.generation) load_moss_steward(bridge).catch(() => {});
  }
}

function choice_menu(label, icon, reason, items, choice) {
  return { label, icon, disabled: Boolean(reason), description: reason || undefined,
    children: items.map(item => ({ type: "checkbox", label: item.label, checked: item.value === choice.current,
      disabled: item.disabled, description: item.hint,
      onSelect: () => { if (!item.disabled && item.value !== choice.current) choice.select(item.value); } })) };
}

function select_model(value) {
  const current = draft.value;
  const next = pick_member_model(preset.value, current, value, view.value.launch, bridge);
  save_window(Object.fromEntries(["model", "effort", "service_tier"]
    .filter(key => next[key] !== current[key]).map(key => [key, next[key]])));
}

function model_actions() {
  const current = draft.value;
  const facts = adapter_profile(current.adapter);
  const reason = settings_reason.value || (!preset.value && t("尚未读取成员的模型设置。"))
    || (facts?.kind === "app" && t("模型与思考强度在 App 原聊天中选择，本页不覆盖 App 设置。"));
  const state = !reason && bridge.launch_model_state(preset.value, view.value.launch, current, true);
  const models = state?.items || [], efforts = state ? member_efforts(current, state) : [];
  const speeds = state?.service_tier_items || [];
  const no_catalog = state?.loading ? t("正在读取软件模型列表…") : state?.error;
  return [
    choice_menu(t("模型"), "i-lucide-cpu", reason || (!models.some(item => !item.disabled && item.value !== "__default__")
      && (no_catalog || t("请在“软件与模型”中设置模型。"))), models,
    { current: current.model || "__default__", select: select_model }),
    choice_menu(t("思考强度"), "i-lucide-brain", reason || (!efforts.length && (state?.effort_supported === false ? t("此软件不支持")
      : (no_catalog || t("所选模型不支持")))), efforts, { current: current.effort, select: effort => save_window({ effort }) }),
    choice_menu(t("速度"), "i-lucide-gauge", reason || (!speeds.length && t("此软件不支持")), speeds,
      { current: current.service_tier || "__default__", select: value => save_window({ service_tier: value === "__default__" ? "" : value }) }),
  ];
}

function access_action() {
  const adapter = window_software.value.adapter;
  const is_private = kind.value === "steward_private", group = kind.value === "steward_group";
  const current = is_private ? window_software.value.project_access || "read" : group
    ? rail_models.value?.participants?.[moss_member.value?.name]?.project_access || window_software.value.project_access || "read"
    : settings.value?.project_access || access_levels(adapter).at(-1);
  const allowed = is_private || group ? access_levels(adapter) : [];
  const options = access_options(adapter, bridge.full_only_hint?.(adapter)).map(option => ({
    ...option, label: t(option.label), disabled: !allowed.includes(option.value) || option.disabled,
    hint: allowed.includes(option.value) ? (option.disabled ? t(option.hint) : undefined) : t("主理人固定使用软件支持的最高档。"),
  }));
  return choice_menu(t("项目权限"), "i-lucide-shield", settings_reason.value, options, {
    current, select: async project_access => {
      if (!allowed.includes(project_access) || project_access === current) return;
      if (!group) return save_window({ project_access });
      if (!moss_member.value) return;
      try {
        if (await bridge.set_member_access({ name: moss_member.value.name, project_access })) bridge.notify("info", t("已保存"));
      } catch (error) { bridge.notify("error", error.message); }
    },
  });
}

const menu = computed(() => [[...model_actions(), access_action()], [{
  label: t("软件与模型"), icon: "i-lucide-arrow-left-right", disabled: Boolean(settings_reason.value),
  description: settings_reason.value || undefined, onSelect: () => { choosing.value = true; },
}]]);

// The work MOSS sent out: rooms it created and rooms it delegated to, one row each, waiting on the user first.
// The site lists them with each room's latest delegation (`steward-work`, #15610); a site without that list leaves the
// page to read the send cards it has loaded, and the room list's attention for the rest.
const ORDER = { waiting_user: 0, unreported: 1, failed: 1, waiting: 2, running: 3, cancelled: 4, completed: 5 };
const ATTENTION_STATE = { waiting_user: "waiting_user", failed: "failed", running: "running" };
const by_order = (left, right) => (ORDER[left.state] ?? 4) - (ORDER[right.state] ?? 4);
const listed = computed(() => moss_work.get(JSON.stringify([scope.value, view.value.room?.id]))?.items ?? null);
// Rooms dismissed from here leave the list at once without archiving the room itself; a failed call restores them.
const dismissing = reactive(new Set());
const clearing_work = ref(false);
const clear_open = ref(false);
async function dismiss_item(item) {
  const room_id = view.value.room?.id;
  if (!room_id || !item || dismissing.has(item.id)) return;
  const connection = moss_scope_state.generation;
  dismissing.add(item.id);
  try {
    await dismiss_moss_work(bridge, room_id, { room_id: item.id });
    if (moss_scope_state.generation === connection) bridge.notify("info", t("已移出列表，原房间未存档"));
  } catch (error) {
    if (moss_scope_state.generation === connection) {
      dismissing.delete(item.id);
      bridge.notify("error", error.message);
    }
    return;
  }
  if (moss_scope_state.generation === connection) dismissing.delete(item.id);
}
async function clear_work() {
  const room_id = view.value.room?.id;
  const items = dismissable_work.value;
  clear_open.value = false;
  if (!room_id || !items.length || clearing_work.value) return;
  const connection = moss_scope_state.generation;
  const ids = items.map((item) => item.id);
  clearing_work.value = true;
  for (const id of ids) dismissing.add(id);
  try {
    const result = await dismiss_moss_work(bridge, room_id, { all: true });
    if (moss_scope_state.generation === connection) {
      bridge.notify("info", t("已清空 {count} 项，原房间未存档", { count: result?.dismissed ?? ids.length }));
    }
  } catch (error) {
    if (moss_scope_state.generation === connection) {
      bridge.notify("error", error.message);
    }
  } finally {
    if (moss_scope_state.generation === connection) {
      for (const id of ids) dismissing.delete(id);
      clearing_work.value = false;
    }
  }
}
const show_archived = ref(false);
watch(scope, () => { dismissing.clear(); clear_open.value = false; clearing_work.value = false; });
function load_work() {
  const room_id = view.value.room?.id;
  if (room_id) load_moss_work(bridge, room_id);
}
watch(() => [scope.value, view.value.room?.id, view.value.room?.latest_id, view.value.rooms.filter((room) => room.parent_room_id === view.value.room?.id && room.archived).length],
  load_work, { immediate: true });
const listed_rows = computed(() => {
  const rooms = new Map(view.value.rooms.map((room) => [room.id, room]));
  return (listed.value || []).map((item) => ({
    id: item.room_id, title: item.title, state: item.state || "running",
    task: item.preset === "task", archived: Boolean(item.archived),
    pinned: Boolean(item.pinned ?? rooms.get(item.room_id)?.pinned),
  })).filter((item) => !dismissing.has(item.id)).sort(by_order);
});
const archived_count = computed(() => listed_rows.value.filter((item) => item.archived).length);
const dismissable_work = computed(() => work.value.filter((item) => !item.archived));
const work = computed(() => listed.value ? listed_rows.value.filter((item) => show_archived.value || !item.archived) : loaded_work.value);
const loaded_work = computed(() => {
  const moss_id = view.value.room?.id;
  const rooms = new Map(view.value.rooms.map((room) => [room.id, room]));
  const latest = new Map();
  for (const message of view.value.messages || []) {
    if (message.source !== "room_relay_sent" || !message.relay_sent_room) continue;
    if ((latest.get(message.relay_sent_room)?.id || 0) < message.id) latest.set(message.relay_sent_room, message);
  }
  const ids = new Set([...latest.keys(), ...view.value.rooms.filter((room) => room.parent_room_id === moss_id && !room.archived).map((room) => room.id)]);
  return [...ids].map((id) => {
    const room = rooms.get(id), sent = latest.get(id);
    if (room?.archived || dismissing.has(id) || (!room && !sent?.relay_sent_title)) return null;
    const state = sent ? delegation_state(sent) : ATTENTION_STATE[room?.attention] || "";
    return { id, title: room?.title || sent.relay_sent_title, state, task: room?.preset === "task", pinned: Boolean(room?.pinned) };
  }).filter(Boolean).sort(by_order);
});
</script>

<template>
  <!-- A room's rail in structure and classes: title bar level with the page header, flat sections, a member row. -->
  <div class="moss-rail progress-board is-docked">
    <header class="pb-header"><strong>{{ is_bot ? bot_display_name : "MOSS" }}</strong></header>
    <section v-if="is_bot" class="pb-section" :aria-label="t('外部 Bot')">
      <h4 class="moss-heading">{{ t("外部 Bot") }}</h4>
      <!-- The same three lines as the software row, so a bot window's rail lines up with MOSS's other windows. -->
      <UContextMenu :items="bot_menu" :ui="{ content: 'channel-menu pb-member-menu' }">
      <div class="pb-member moss-member">
        <UAvatar :src="bot?.avatar || bot_entry?.avatar || undefined" :icon="bot?.avatar || bot_entry?.avatar ? undefined : 'i-lucide-bot'" size="xs" class="channel-avatar" />
        <div class="pb-member-body">
          <div class="pb-member-name"><span class="moss-member-label">{{ bot_display_name }}</span></div>
          <div v-if="bot_subtitle" class="moss-setup"><span>{{ bot_subtitle }}</span></div>
          <!-- A slow or approval-waiting run is one quiet line here (#28404): stopping lives on the run's card, the app link also in ⋯. -->
          <div class="pb-member-status moss-bot-wait-status" :class="`is-${bot_wait ? 'warning' : status.tone}`"><span class="pb-dot"></span><span class="pb-member-status-text" role="status" :title="bot_wait_tip || undefined">{{ bot_wait ? (bot_wait.approval ? t("等待批准") : t("处理较久")) : status.label }}</span><template v-if="bot_wait && bot?.external_url"><span class="moss-bot-wait-sep" aria-hidden="true">·</span><button type="button" class="moss-bot-wait-link" :title="bot_wait_tip" @click="open_bot_app">{{ t("打开 {platform}", { platform: bot_platform }) }}</button></template></div>
        </div>
        <UDropdownMenu :items="bot_menu" :content="{ align: 'end' }" :ui="{ content: 'channel-menu pb-member-menu' }">
          <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('{value1} 的更多操作', { value1: moss_bot_name(view.room) })" />
        </UDropdownMenu>
      </div>
      </UContextMenu>
      <!-- The test lives in the bot's menu, whose item also shows the last result (#29054); this block only appears for a failure, a running test, a missing/incomplete binding, an outdated prompt, or a changed relay MCP URL. -->
      <div v-if="bot_test || bot_conn_error || bot_missing || bot_no_webhook || bot_prompt_outdated || bot_mcp_outdated" class="moss-bot-conn">
        <div v-if="bot_missing" class="moss-bot-notice" role="status">
          <div class="moss-bot-notice-head">
            <UIcon name="i-lucide-alert-circle" class="moss-bot-notice-icon" aria-hidden="true" />
            <span>{{ t("本机缺少绑定记录") }}</span>
            <UButton size="xs" color="neutral" variant="soft" :label="t('重新配置')" :disabled="Boolean(bot_reason)" @click="open_bot_editor(true)" />
          </div>
          <p class="moss-bot-notice-desc">{{ t("可能从其他电脑迁移不完整；重新配置会保留当前窗口和历史记录。") }}</p>
        </div>
        <div v-else-if="bot_no_webhook" class="moss-bot-notice" role="status">
          <div class="moss-bot-notice-head">
            <UIcon name="i-lucide-alert-circle" class="moss-bot-notice-icon" aria-hidden="true" />
            <span>{{ t("尚未配置 Webhook") }}</span>
            <UButton size="xs" color="neutral" variant="soft" :label="t('去配置')" :disabled="Boolean(bot_reason)" @click="open_bot_editor(false)" />
          </div>
        </div>
        <p v-if="!bot_test && !bot_mcp_outdated && !bot_missing && bot_conn_error" class="moss-bot-conn-error">{{ bot_conn_error }}</p>
        <template v-if="bot_test">
          <ul class="moss-bot-lights" role="status">
            <li :data-state="bot_test.webhook"><UIcon :name="BOT_LIGHTS[bot_test.webhook]" /><span>{{ t("Webhook 已受理") }}</span></li>
            <li :data-state="bot_test.mcp"><UIcon :name="BOT_LIGHTS[bot_test.mcp]" /><span>{{ bot_test.mcp === "checking" ? t("等待 Bot 回传（最长 45 秒）…") : t("收到 Bot 回传") }}</span></li>
          </ul>
          <p v-if="bot_test.detail" class="moss-bot-conn-error">{{ bot_test.detail }}</p>
        </template>
        <div v-if="bot_mcp_outdated" class="moss-bot-notice" role="status">
          <div class="moss-bot-notice-head">
            <UIcon name="i-lucide-alert-circle" class="moss-bot-notice-icon" aria-hidden="true" />
            <span>{{ t("中转地址已变更") }}</span>
            <UButton size="xs" color="neutral" variant="ghost" :label="t('测试连接')" :loading="bot_testing" :disabled="Boolean(bot_reason) || bot_testing" @click="run_bot_test" />
          </div>
          <p class="moss-bot-notice-desc">{{ t("请将下方 MCP 地址更新到 {platform} 后测试连接。", { platform: bot_platform || t("外部 Bot") }) }}</p>
          <div class="moss-bot-copy-row">
            <code class="notranslate" translate="no" :title="bot_entry?.mcp_url || undefined">{{ bot_entry?.mcp_url || "—" }}</code>
            <UButton size="xs" color="neutral" variant="soft" :icon="bot_mcp_copied ? 'i-lucide-check' : 'i-lucide-copy'" :disabled="!bot_entry?.mcp_url" :aria-label="t('复制 MCP 地址')" @click="copy_bot_mcp_url" />
          </div>
        </div>
        <button v-if="bot_prompt_outdated" type="button" class="moss-bot-outdated" :disabled="Boolean(bot_reason)"
          :title="bot_reason || t('打开编辑配置复制最新指令')" @click="open_bot_editor(false)">
          <UIcon name="i-lucide-arrow-up-circle" aria-hidden="true" />
          <span>{{ t("任务指令有新版，去更新") }}</span>
          <UIcon name="i-lucide-chevron-right" class="moss-bot-outdated-arrow" aria-hidden="true" />
        </button>
      </div>
      <!-- Scheduled triggers for this external bot: compact list + add button, no empty reserved block. -->
      <div class="moss-bot-schedules">
        <div class="moss-bot-schedules-head">
          <h4 class="moss-heading">{{ t("定时任务") }}<span v-if="bot_schedules.length">{{ bot_schedules.length }}</span></h4>
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-plus" :label="t('添加')" :disabled="Boolean(bot_reason) || !bot?.bot_id || schedule_saving" :title="bot_reason || t('添加定时任务')" @click="open_schedule_dialog()" />
        </div>
        <ul v-if="bot_schedules.length" class="moss-bot-schedule-list">
          <li v-for="item in bot_schedules" :key="item.id" class="moss-bot-schedule-row" :class="{ 'is-off': item.enabled === false }" :title="schedule_run_tip(item) || item.prompt">
            <div class="moss-bot-schedule-info">
              <strong class="moss-bot-schedule-title">{{ item.title || item.prompt }}</strong>
              <span class="moss-bot-schedule-when">{{ duty_schedule_label(item.schedule) }}</span>
              <span v-if="item.handoff?.room_id" class="moss-bot-schedule-source" :class="{ 'is-failed': item.last_error }">{{ item.last_error ? t("转交失败：{reason}", { reason: item.last_error }) : t("完成后交给 {room}", { room: handoff_title(item) }) }}</span>
              <!-- Created through the Bot's own schedule tools (backend/bot_schedules.py): link back to the asking message. -->
              <span v-if="item.created_by === 'bot'" class="moss-bot-schedule-source">{{ t("由 {name} 创建", { name: bot_display_name }) }}<template v-if="item.source_message_id"> · <button type="button" class="subtle-link" :title="t('查看创建它的消息')" @click="emit('open-message', item.source_message_id)">#{{ item.source_message_id }}</button></template></span>
            </div>
            <USwitch :model-value="item.enabled !== false" size="xs" :disabled="Boolean(bot_reason) || schedule_saving" :aria-label="t('启用或停用定时任务')" @update:model-value="toggle_schedule_enabled(item, $event)" />
            <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-pencil" :disabled="Boolean(bot_reason) || schedule_saving" :aria-label="t('编辑定时任务')" @click="open_schedule_dialog(item)" />
            <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-trash-2" :disabled="Boolean(bot_reason) || schedule_saving" :aria-label="t('删除定时任务')" @click="remove_schedule(item)" />
          </li>
        </ul>
        <p v-else class="moss-bot-schedule-empty">{{ t("还没有定时任务") }}</p>
      </div>
    </section>
    <section v-else class="pb-section" :aria-label="t('软件')">
      <h4 class="moss-heading">{{ t("软件") }}</h4>
      <!-- The same three lines whether loading or loaded, so nothing below moves when the settings arrive. -->
      <UContextMenu :items="menu" :ui="{ content: 'channel-menu pb-member-menu' }" @update:open="load_menu">
      <div class="pb-member moss-member">
        <UAvatar v-if="software" :src="software.identity.icon" :text="software.identity.initials" size="xs" class="channel-avatar" :class="software.identity.style" />
        <USkeleton v-else class="size-6 shrink-0 rounded-full" />
        <div class="pb-member-body">
          <div class="pb-member-name">
            <template v-if="settings"><span class="moss-member-label">{{ software?.name || t("还没有选择软件") }}</span></template>
            <USkeleton v-else class="h-3 w-28" :aria-label="t('正在读取…')" />
          </div>
          <div class="moss-setup" translate="no" :title="model_summary || undefined">
            <span v-if="settings" class="notranslate">{{ model_summary || "—" }}</span>
            <USkeleton v-else class="h-2.5 w-20" />
          </div>
          <div class="pb-member-status" :class="`is-${status.tone}`"><span class="pb-dot"></span><span class="pb-member-status-text" role="status">{{ status.label }}</span><SpeedBadge v-if="speed_tier" class="pb-speed-badge" :tier="speed_tier" size="xs" /><ContextMeter :usage="moss_usage" mode="row" class="pb-member-usage" /></div>
        </div>
        <UDropdownMenu :items="menu" :content="{ align: 'end' }" :ui="{ content: 'channel-menu pb-member-menu' }" @update:open="load_menu">
          <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('{value1} 的更多操作', { value1: 'MOSS' })" />
        </UDropdownMenu>
      </div>
      </UContextMenu>
    </section>
    <section v-if="duty_shown" class="pb-section">
      <div class="moss-bot-schedules moss-duty-schedules">
        <div class="moss-bot-schedules-head">
          <h4 class="moss-heading">{{ t("定时任务") }}<span v-if="moss_scheduled_duties.length">{{ moss_scheduled_duties.length }}</span></h4>
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-plus" :label="t('添加')" :disabled="!settings || duty_saving" :title="t('添加定时任务')" @click="open_duty_dialog()" />
        </div>
        <ul v-if="moss_scheduled_duties.length" class="moss-bot-schedule-list">
          <li v-for="item in moss_scheduled_duties" :key="item.id" class="moss-bot-schedule-row" :class="{ 'is-off': item.disabled }" :title="duty_run_tip(item)">
            <div class="moss-bot-schedule-info">
              <strong class="moss-bot-schedule-title">{{ duty_title(item) }}</strong>
              <span class="moss-bot-schedule-when">{{ duty_schedule_label(item.schedule) }}</span>
              <span class="moss-bot-schedule-source">{{ duty_delivery_label(item) }}</span>
            </div>
            <USwitch :model-value="!item.disabled" size="xs" :disabled="!settings || duty_saving" :aria-label="t('启用或停用定时任务')" @update:model-value="toggle_duty_enabled(item, $event)" />
            <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-pencil" :disabled="!settings || duty_saving" :aria-label="t('编辑定时任务')" @click="open_duty_dialog(item)" />
            <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-trash-2" :disabled="!settings || duty_saving" :aria-label="t('删除定时任务')" @click="remove_duty(item)" />
          </li>
        </ul>
        <p v-else class="moss-bot-schedule-empty">{{ t("还没有定时任务") }}</p>
      </div>
    </section>
    <section v-if="!is_bot" class="pb-section moss-work" :aria-label="t('派出的工作')">
      <div class="moss-work-head">
        <h4 class="moss-heading">{{ t("派出的工作") }}<span v-if="work.length">{{ work.length }}</span></h4>
        <UButton v-if="dismissable_work.length" size="xs" color="neutral" variant="ghost" class="moss-work-clear"
          :label="t('清空')" :title="t('从列表移出全部工作（不存档原房间）')" :disabled="clearing_work" @click="clear_open = true" />
      </div>
      <ul v-if="work.length">
        <li v-for="item in work" :key="item.id">
          <button type="button" :class="{ 'is-archived': item.archived }" :title="item.archived ? t('已存档') : t('打开房间')" @click="emit('open-room', item.id)">
            <UIcon :name="item.task ? 'i-lucide-clipboard-check' : 'i-lucide-hash'" class="moss-work-icon" :title="item.task ? t('任务房间') : t('项目房间')" />
            <span class="moss-work-title">{{ item.title }}</span>
            <span v-if="report_state_label(item.state)" class="channel-relay-report" :data-state="report_tone(item.state)">{{ report_state_label(item.state) }}</span>
          </button>
          <UButton v-if="!item.archived" icon="i-lucide-x" size="xs" color="neutral" variant="ghost" class="moss-work-archive" :title="t('移出列表（不存档原房间）')" :aria-label="t('将 {name} 移出列表', { name: item.title })" @click="dismiss_item(item)" />
        </li>
      </ul>
      <p v-else class="moss-work-empty">{{ t("这个窗口还没有派出工作。MOSS 把事情交给其他房间时，会列在这里。") }}</p>
      <USwitch v-if="archived_count" v-model="show_archived" size="xs" class="moss-work-archived" :label="t('显示已存档（{count}）', { count: archived_count })" />
    </section>
    <ConfirmDialog :open="clear_open" :title="t('清空「派出的工作」')"
      :description="t('将 {count} 个房间从列表移出，不会存档或删除原房间；之后重新派活会再次出现。', { count: dismissable_work.length })"
      :confirm-label="t('清空')" @update:open="!$event && (clear_open = false)" @confirm="clear_work" />
    <MossSoftwareDialog v-model:open="choosing" />
    <MossAddBotDialog v-if="is_bot" v-model:open="bot_editing" :bot="bot_entry || bot" :start-reconfigure="bot_reconfiguring" />
    <ConfirmDialog v-if="is_bot" v-model:open="bot_delete_open" danger
      :title="t('删除「{name}」', { name: bot_display_name })"
      :description="t('会移除本机绑定并归档当前窗口，不会删掉 {platform} 侧的配置。', { platform: bot_platform || t('外部 Bot') })"
      :confirm-label="t('删除')" :busy="bot_deleting" @confirm="delete_bot" />
    <!-- A master switch, then labelled groups of rows, the big clock opening the wheels. -->
    <USlideover v-if="duty_shown" v-model:open="duty_open" :title="duty_draft.id ? t('编辑定时任务') : t('添加定时任务')">
      <template #body>
        <div class="sched-settings" :class="{ 'is-off': !duty_draft.enabled }">
          <div class="sched-group">
            <div class="sched-row">
              <span>{{ t("启用此定时任务") }}</span>
              <USwitch v-model="duty_draft.enabled" :aria-label="t('启用此定时任务')" />
            </div>
          </div>
          <h3 class="sched-group-title">{{ t("何时") }}</h3>
          <div class="sched-group sched-dim">
            <div class="sched-row">
              <span>{{ t("触发时间") }}</span>
              <button type="button" class="sched-time" :class="{ 'is-open': duty_time_open }" :aria-expanded="duty_time_open" @click="toggle_duty_time">{{ duty_draft.at }}</button>
            </div>
            <div v-if="duty_time_open" class="sched-wheel">
              <LimitPicker ref="duty_time_picker" inline :clock="duty_draft.at || '09:00'" :clock-label="t('触发时间')" @update:clock="duty_draft.at = $event" />
            </div>
            <div class="sched-row sched-row-stack">
              <span>{{ t("重复星期") }}</span>
              <div class="sched-weekdays" role="group" :aria-label="t('重复星期')">
                <button v-for="item in weekday_options" :key="item.day" type="button" class="sched-weekday"
                  :class="{ 'is-active': duty_draft.weekdays.includes(item.day) }" :aria-pressed="duty_draft.weekdays.includes(item.day)"
                  @click="toggle_duty_weekday(item.day)">{{ item.label }}</button>
              </div>
            </div>
            <div class="sched-row">
              <span>{{ t("仅待读库有内容时触发") }}</span>
              <USwitch :model-value="duty_draft.when === 'reading_due'" size="xs" :aria-label="t('仅待读库有内容时触发')" @update:model-value="duty_draft.when = $event ? 'reading_due' : ''" />
            </div>
          </div>
          <p class="sched-foot">{{ t("不选则每天触发 · 按显示时区执行") }}</p>
          <h3 class="sched-group-title">{{ t("内容") }}</h3>
          <div class="sched-group sched-dim">
            <label class="sched-field">
              <span>{{ t("任务标题（可选）") }}</span>
              <UInput v-model="duty_draft.title" variant="none" :placeholder="t('例如：阅读晨报')" class="w-full" maxlength="80" :ui="{ base: 'px-0' }" />
            </label>
            <label class="sched-field">
              <span>{{ t("任务提示词") }}</span>
              <UTextarea v-model="duty_draft.text" variant="none" :placeholder="t('到点后发给 MOSS 的指令（如 /reading-digest）')" :rows="3" autoresize :maxrows="8" class="w-full" :ui="{ base: 'px-0' }" />
            </label>
          </div>
          <h3 class="sched-group-title">{{ t("投递方式") }}</h3>
          <div class="sched-group sched-dim">
            <div class="sched-field">
              <span>{{ t("结果去向") }}</span>
              <USelect v-model="duty_delivery_value" :items="DUTY_DELIVERY_ITEMS" value-key="value" size="sm" class="w-full sched-handoff-room" :aria-label="t('结果去向')" />
            </div>
          </div>
          <p class="sched-foot">{{ t("删除后立即停止；到点执行不受“主动汇报”开关和活跃时段约束。") }}</p>
        </div>
      </template>
      <template #footer>
        <div class="sched-footer">
          <UButton color="neutral" variant="ghost" :label="t('取消')" :disabled="duty_saving" @click="duty_open = false" />
          <UButton class="channel-primary-button" :label="t('保存')" :loading="duty_saving"
            :disabled="duty_saving || !duty_draft.text.trim() || !/^\d{2}:\d{2}$/.test(duty_draft.at)"
            @click="save_duty" />
        </div>
      </template>
    </USlideover>
    <USlideover v-if="is_bot" v-model:open="schedule_open" :title="schedule_draft.id ? t('编辑定时任务') : t('添加定时任务')">
      <template #body>
        <div class="sched-settings" :class="{ 'is-off': !schedule_draft.enabled }">
          <div class="sched-group">
            <div class="sched-row">
              <span>{{ t("启用此定时任务") }}</span>
              <USwitch v-model="schedule_draft.enabled" :aria-label="t('启用此定时任务')" />
            </div>
          </div>
          <h3 class="sched-group-title">{{ t("何时") }}</h3>
          <div class="sched-group sched-dim">
            <div class="sched-row">
              <span>{{ t("触发时间") }}</span>
              <button type="button" class="sched-time" :class="{ 'is-open': schedule_time_open }" :aria-expanded="schedule_time_open" @click="toggle_schedule_time">{{ schedule_draft.at }}</button>
            </div>
            <div v-if="schedule_time_open" class="sched-wheel">
              <LimitPicker ref="schedule_time_picker" inline :clock="schedule_draft.at || '09:00'" :clock-label="t('触发时间')" @update:clock="schedule_draft.at = $event" />
            </div>
            <div class="sched-row sched-row-stack">
              <span>{{ t("重复星期") }}</span>
              <div class="sched-weekdays" role="group" :aria-label="t('重复星期')">
                <button v-for="item in weekday_options" :key="item.day" type="button" class="sched-weekday"
                  :class="{ 'is-active': schedule_draft.weekdays.includes(item.day) }" :aria-pressed="schedule_draft.weekdays.includes(item.day)"
                  @click="toggle_schedule_weekday(item.day)">{{ item.label }}</button>
              </div>
            </div>
          </div>
          <p class="sched-foot">{{ t("不选则每天触发 · 按显示时区执行") }}</p>
          <h3 class="sched-group-title">{{ t("内容") }}</h3>
          <div class="sched-group sched-dim">
            <label class="sched-field">
              <span>{{ t("任务标题（可选）") }}</span>
              <UInput v-model="schedule_draft.title" variant="none" :placeholder="t('例如：每日 AI 热点')" class="w-full" maxlength="80" :ui="{ base: 'px-0' }" />
            </label>
            <label class="sched-field">
              <span class="sched-field-head">
                <span>{{ t("任务提示词") }}</span>
                <span class="sched-count" :class="{ 'is-over': schedule_prompt_over }">{{ schedule_prompt_length }} / {{ SCHEDULE_PROMPT_MAX }}</span>
              </span>
              <UTextarea v-model="schedule_draft.prompt" variant="none" :placeholder="t('到点后发给外部 Bot 的消息内容')" :rows="3" autoresize :maxrows="8" class="w-full" :ui="{ base: 'px-0' }" />
            </label>
          </div>
          <h3 class="sched-group-title">{{ t("完成后交给") }}</h3>
          <div class="sched-group sched-dim">
            <div class="sched-field">
              <span>{{ t("目标房间") }}</span>
              <USelect v-model="schedule_draft.handoff_room" :items="handoff_options" value-key="value" size="sm" class="w-full sched-handoff-room" :aria-label="t('目标房间')" />
            </div>
            <label v-if="schedule_draft.handoff_room !== NO_HANDOFF" class="sched-field">
              <span>{{ t("给主持人的指令（可选）") }}</span>
              <UTextarea v-model="schedule_draft.handoff_instruction" variant="none" :placeholder="t('例如：把这些热点整理成选题')" :rows="2" autoresize :maxrows="5" class="w-full" :maxlength="HANDOFF_INSTRUCTION_MAX" :ui="{ base: 'px-0' }" />
            </label>
          </div>
          <p class="sched-foot">{{ t("Bot 交回回答后，平台把回答和附件发给该房间的主持人；Bot 的内容只作材料。") }}</p>
        </div>
      </template>
      <template #footer>
        <div class="sched-footer">
          <UButton color="neutral" variant="ghost" :label="t('取消')" :disabled="schedule_saving" @click="schedule_open = false" />
          <UButton class="channel-primary-button" :label="t('保存')" :loading="schedule_saving"
            :disabled="schedule_saving || !schedule_draft.prompt.trim() || schedule_prompt_over || !/^\d{2}:\d{2}$/.test(schedule_draft.at)"
            :title="schedule_prompt_over ? t('任务提示词不能超过 {limit} 字（当前 {count} 字）', { limit: SCHEDULE_PROMPT_MAX, count: schedule_prompt_length }) : undefined"
            @click="save_schedule" />
        </div>
      </template>
    </USlideover>
  </div>
</template>

<style scoped>
/* Section spacing, heading type, the member row, lights and the title bar all come from the room rail (`pb-*`). */
.moss-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.moss-duty-schedules { margin-top: 0; padding-top: 0; border-top: 0; }
.moss-heading > span { font-weight: 400; font-variant-numeric: tabular-nums; }
/* The one row is not something to press, so it has no hover fill and starts flush with the heading. */
.moss-member { align-items: start; padding: 4px 0; }
.moss-member:hover { background: none; }
.moss-member > :first-child { margin-top: 1px; }
.moss-member .pb-member-body { display: grid; gap: 2px; }
.moss-member .pb-member-body > div { display: flex; align-items: center; height: 18px; }
.moss-member .pb-member-body > .pb-member-name { height: 20px; }
.moss-member-label { flex-shrink: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.moss-setup { min-width: 0; color: var(--ui-text-dimmed); font-size: 12px; }
.moss-setup > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.moss-work-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; }
.moss-work-head > .moss-heading { margin: 0; }
.moss-work-clear { flex-shrink: 0; }
.moss-work ul { display: grid; gap: 2px; min-width: 0; margin: 0 -8px; padding: 0; list-style: none; }
/* Each row's archive button sits at its end; with a mouse it shows on hover, on touch it stays. */
.moss-work li { display: flex; align-items: center; gap: 2px; min-width: 0; }
@media (hover: hover) and (pointer: fine) { .moss-work-archive { opacity: 0; } .moss-work li:is(:hover, :focus-within) .moss-work-archive { opacity: 1; } }
/* A long room name gives way to its state instead of pushing it out. */
.moss-work li > button:first-child { flex: 1; display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 32px; padding: 0 8px; border-radius: 6px; text-align: left; font-size: 13px; line-height: 20px; }
@media (hover: hover) { .moss-work li > button:first-child:hover { background: color-mix(in srgb, var(--ui-bg-accented) 60%, transparent); } }
.moss-work li > button.is-archived { opacity: .6; }
.moss-work-icon { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.moss-work-title { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-toned); text-overflow: ellipsis; white-space: nowrap; }
.moss-work:lang(en) .moss-work-archive { flex: none; }
.moss-work:lang(en) .channel-relay-report { max-width: 55%; height: auto; min-height: 18px; padding-block: 2px; line-height: 12px; white-space: normal; }
.moss-work-empty { margin: 0; color: var(--ui-text-dimmed); font-size: 12px; line-height: 1.7; }
.moss-work-archived { margin-top: 8px; }
.moss-bot-wait-status { min-width: 0; }
.moss-bot-wait-sep { flex-shrink: 0; color: var(--ui-text-dimmed); }
.moss-bot-wait-link { flex-shrink: 0; color: var(--ui-text-muted); font-size: 12px; text-decoration: underline; text-decoration-color: color-mix(in srgb, currentColor 40%, transparent); text-underline-offset: 2px; }
.moss-bot-wait-link:hover { color: var(--ui-text-highlighted); }
.moss-bot-conn { display: grid; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--ui-border-muted); }
.moss-bot-conn-error { margin: 0; padding: 6px 8px; border-left: 2px solid color-mix(in srgb, var(--ui-warning) 65%, transparent); border-radius: 0 6px 6px 0; background: color-mix(in srgb, var(--ui-text) 4%, transparent); color: var(--ui-text-toned); font-size: 12px; line-height: 1.5; }
.moss-bot-notice { display: grid; gap: 6px; padding: 8px 10px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.moss-bot-notice-head { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--ui-text-highlighted); font-size: 12px; font-weight: 500; }
.moss-bot-notice-head > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-notice-icon { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-warning); }
.moss-bot-notice-desc { margin: 0; color: var(--ui-text-muted); font-size: 11px; line-height: 1.5; }
.moss-bot-copy-row { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 4px 4px 4px 8px; border: 1px solid var(--ui-border-muted); border-radius: 6px; background: color-mix(in srgb, var(--ui-bg) 70%, transparent); }
.moss-bot-copy-row > code { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-toned); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-lights { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; font-size: 12px; }
.moss-bot-lights > li { display: flex; align-items: center; gap: 6px; color: var(--ui-text-muted); }
.moss-bot-lights > li > :deep(svg) { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.moss-bot-lights > li[data-state="checking"] > :deep(svg) { color: var(--ui-primary); animation: spin 1s linear infinite; }
.moss-bot-lights > li[data-state="ok"] { color: var(--ui-text-highlighted); }
.moss-bot-lights > li[data-state="ok"] > :deep(svg) { color: var(--ui-success); }
.moss-bot-lights > li[data-state="failed"] > :deep(svg) { color: var(--ui-error); }
.moss-bot-outdated { display: flex; align-items: center; gap: 6px; width: 100%; min-height: 30px; padding: 5px 8px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); color: var(--ui-text-toned); font-size: 12px; line-height: 1.4; text-align: left; transition: background .12s, border-color .12s, color .12s; }
@media (hover: hover) { .moss-bot-outdated:hover:not(:disabled) { border-color: var(--ui-border-accented); background: color-mix(in srgb, var(--ui-text) 6%, transparent); color: var(--ui-text-highlighted); } }
.moss-bot-outdated:disabled { opacity: .6; cursor: not-allowed; }
.moss-bot-outdated > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-outdated > :deep(svg) { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-warning); }
.moss-bot-outdated-arrow { color: var(--ui-text-dimmed) !important; }
.moss-bot-schedules { display: grid; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--ui-border-muted); }
.moss-bot-schedules-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.moss-bot-schedules-head > .moss-heading { margin: 0; }
.moss-bot-schedule-list { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
.moss-bot-schedule-row { display: flex; align-items: center; gap: 4px; min-width: 0; padding: 4px 0; }
.moss-bot-schedule-row.is-off { opacity: .6; }
.moss-bot-schedule-info { flex: 1; display: grid; gap: 1px; min-width: 0; }
.moss-bot-schedule-title { overflow: hidden; color: var(--ui-text-toned); font-size: 12px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-schedule-when { color: var(--ui-text-dimmed); font-size: 11px; font-variant-numeric: tabular-nums; }
.moss-bot-schedule-source { overflow: hidden; color: var(--ui-text-dimmed); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-schedule-source .subtle-link { font-size: inherit; font-variant-numeric: tabular-nums; }
.moss-bot-schedule-source.is-failed { color: var(--ui-error); }
.sched-handoff-room { margin-top: 4px; }
.moss-bot-schedule-empty { margin: 0; color: var(--ui-text-dimmed); font-size: 12px; }
/* Schedule editor for an external bot's scheduled triggers. */
.sched-settings { display: grid; gap: 8px; }
.sched-group { overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.sched-group + .sched-group-title, .sched-foot + .sched-group-title { margin-top: 8px; }
.sched-group-title { margin: 8px 14px 0; color: var(--ui-text-dimmed); font-size: 12px; font-weight: 400; }
.sched-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 0 14px; font-size: 14px; }
.sched-group > * + * { border-top: 1px solid var(--ui-border-muted); }
.sched-row-stack { flex-direction: column; align-items: stretch; gap: 8px; padding-block: 12px; }
.sched-time { padding: 2px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-highlighted); font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.4; }
.sched-time.is-open { color: var(--channel-accent, var(--ui-primary)); }
.sched-wheel { padding: 0 14px 10px; }
.sched-weekdays { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 4px; }
.sched-weekday { height: 32px; padding: 0; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 6%, transparent); color: var(--ui-text-muted); font-size: 13px; transition: background .12s, color .12s; }
.sched-weekday:hover { color: var(--ui-text-highlighted); }
.sched-weekday.is-active { background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 22%, transparent); color: var(--ui-text-highlighted); font-weight: 600; }
.sched-foot { margin: 0 14px; color: var(--ui-text-dimmed); font-size: 12px; }
.sched-field { display: grid; gap: 2px; padding: 10px 14px; font-size: 14px; }
.sched-field > span { color: var(--ui-text-dimmed); font-size: 12px; }
.sched-field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sched-count { font-variant-numeric: tabular-nums; }
.sched-count.is-over { color: var(--ui-error); font-weight: 500; }
.sched-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; width: 100%; }
.sched-settings.is-off .sched-dim { opacity: .55; }
</style>
