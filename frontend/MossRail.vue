<script setup>
import { computed, inject, onUnmounted, reactive, ref, watch } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import { access_label, access_levels, access_options } from "../runner/expert_prompts.mjs";
import ConfirmDialog from "./ConfirmDialog.vue";
import ContextMeter from "./ContextMeter.vue";
import MossSoftwareDialog from "./MossSoftwareDialog.vue";
import MossAddBotDialog from "./MossAddBotDialog.vue";
import SpeedBadge from "./SpeedBadge.vue";
import { member_efforts, pick_member_model } from "./member-actions.js";
import { begin_moss_change, delegation_state, load_moss_bots, load_moss_steward, load_moss_work, moss_bot_name, moss_bot_request, moss_bot_test_error, moss_bot_wait, moss_bots, moss_running, moss_scope_state, moss_steward, moss_window_key, moss_work, patch_moss_window, report_state_label, report_tone, room_attention, use_moss_scope } from "./moss.js";
import { calendar_day, format_clock_time, format_date } from "./timezone.js";
import { member_usage } from "./quota.js";
import { t } from "./i18n.js";

/**
 * MOSS's rail, laid out as a room's rail is (#15890): the software it runs on as one member row (state light, context
 * ring and configuration menu), then the work it has sent out with where each piece stands.
 * Emits `open-room` with a room id when a row is chosen.
 */
const { view, bridge, act } = inject("discussion");
// What waits for the owner on the 经验 page (suggestions and rules MOSS has finished checking), shown as a count here.
const experience_waiting = computed(() => {
  const data = view.value.launch.host_experience;
  if (!data) return 0;
  // Candidates still to decide, plus a MOSS merge stuck in conflict (same count as the experience page's 总览).
  const conflict = (data.admissions || []).filter(job => job.operation === "merge").at(-1)?.status === "conflict" ? 1 : 0;
  return conflict + (data.suggestions || []).filter(item => item.stage !== "intent" && !item.merge_id && !item.decided_at).length;
});
function open_experience_page() { document.dispatchEvent(new CustomEvent("discuss:experience", { detail: {} })); }
const emit = defineEmits(["open-room"]);
const scope = use_moss_scope(view);
const settings = computed(() => moss_steward.settings);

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
const bot_editing = ref(false);
const bot_delete_open = ref(false);
const bot_deleting = ref(false);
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
  if (!bot_entry.value?.last_test_at) return { tone: "neutral", label: t("尚未检测") };
  if (bot_entry.value.last_test_ok) return { tone: "success", label: t("连接正常 · {time}", { time: bot_last_test_time.value }) };
  return { tone: "error", label: t("连接异常 · {time}", { time: bot_last_test_time.value }) };
});
const bot_conn_error = computed(() => bot_entry.value?.last_test_ok === false ? moss_bot_test_error(bot_entry.value.last_error) : "");
async function run_bot_test() {
  const id = bot.value?.bot_id;
  if (!id || bot_testing.value || bot_reason.value) return;
  const connection = moss_scope_state.generation, room_id = view.value.room?.id;
  bot_testing.value = true;
  bot_test.value = { webhook: "checking", mcp: "checking", detail: "" };
  try {
    const result = await moss_bot_request(bridge, "/test", { bot_id: id });
    if (moss_scope_state.generation !== connection || view.value.room?.id !== room_id) return;
    const webhook = result.webhook_accepted ? "ok" : "failed";
    bot_test.value = { webhook, mcp: !result.webhook_accepted ? "idle" : result.mcp_received ? "ok" : "failed",
      detail: moss_bot_test_error(result.error, !result.webhook_accepted ? result.webhook_status : 0) };
  } catch (error) {
    if (moss_scope_state.generation === connection && view.value.room?.id === room_id) {
      bot_test.value = { webhook: "failed", mcp: "idle", detail: error.message };
    }
  } finally {
    if (moss_scope_state.generation === connection) {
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
function open_bot_app() { if (bot.value?.external_url) window.open(bot.value.external_url, "_blank", "noopener,noreferrer"); }
async function end_bot_wait() {
  const member = moss_member.value;
  if (!member) return;
  try { await act("change_member", { member_id: member.id, name: member.name, action: "interrupt" }); }
  catch (error) { bridge.notify("error", error.message); }
}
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
  { label: t("编辑配置"), icon: "i-lucide-settings-2", disabled: Boolean(bot_reason.value), description: bot_reason.value || undefined, onSelect: () => { bot_editing.value = true; } },
  { label: t("打开 {platform} ↗", { platform: bot_platform.value }), icon: "i-lucide-external-link", disabled: !bot.value?.external_url, onSelect: open_bot_app },
], [
  { label: t("删除外部 Bot"), icon: "i-lucide-trash-2", color: "error", disabled: Boolean(bot_reason.value) || !bot.value?.bot_id, description: bot_reason.value || undefined, onSelect: () => { bot_delete_open.value = true; } },
]]);
const bot_reason = computed(() => {
  if (!view.value.access?.can_manage || view.value.share) return t("只有房主可以修改外部 Bot 的配置。");
  if (!view.value.launch.available) return t("连接本机服务后才能修改");
  return "";
});
watch(() => [scope.value, is_bot.value, view.value.room?.id], () => {
  bot_test.value = null;
  bot_testing.value = false;
  bot_delete_open.value = false;
  bot_deleting.value = false;
  if (is_bot.value) load_moss_bots(bridge);
}, { immediate: true });

async function load() {
  const connection = moss_scope_state.generation;
  try { await load_moss_steward(bridge); }
  catch (error) { if (moss_scope_state.generation === connection && !moss_steward.settings) bridge.notify("error", error.message); }
}
watch(scope, load, { immediate: true });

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
    choice_menu(t("思考强度"), "i-lucide-brain", reason || (!efforts.length && (no_catalog || state?.effort_note
      || t("所选模型不提供单独思考强度。"))), efforts, { current: current.effort, select: effort => save_window({ effort }) }),
    choice_menu(t("速度"), "i-lucide-gauge", reason || (!speeds.length && t("此软件不支持设置速度档位。")), speeds,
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
// Rooms archived from here leave the list at once; one the site refuses comes back (the directory says why).
const archiving = reactive(new Set());
const archive_target = ref(null);
async function archive_room() {
  const item = archive_target.value;
  archive_target.value = null;
  if (!item || archiving.has(item.id)) return;
  const connection = moss_scope_state.generation;
  archiving.add(item.id);
  try { await act("manage_channel", { id: item.id, action: "archive" }); } catch { /* Reported by the directory's own rollback. */ }
  if (moss_scope_state.generation !== connection) return;
  if (!view.value.rooms.find((room) => room.id === item.id)?.archived) archiving.delete(item.id);
  else load_work();
}
const show_archived = ref(false);
watch(scope, () => { archiving.clear(); archive_target.value = null; });
function load_work() {
  const room_id = view.value.room?.id;
  if (room_id) load_moss_work(bridge, room_id);
}
watch(() => [scope.value, view.value.room?.id, view.value.room?.latest_id, view.value.rooms.filter((room) => room.parent_room_id === view.value.room?.id && room.archived).length],
  load_work, { immediate: true });
const listed_rows = computed(() => (listed.value || []).map((item) => ({ id: item.room_id, title: item.title, state: item.state || "running",
  task: item.preset === "task", archived: Boolean(item.archived) || archiving.has(item.room_id) })).sort(by_order));
const archived_count = computed(() => listed_rows.value.filter((item) => item.archived).length);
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
    if (room?.archived || archiving.has(id) || (!room && !sent?.relay_sent_title)) return null;
    const state = sent ? delegation_state(sent) : ATTENTION_STATE[room?.attention] || "";
    return { id, title: room?.title || sent.relay_sent_title, state, task: room?.preset === "task" };
  }).filter(Boolean).sort(by_order);
});
</script>

<template>
  <!-- A room's rail in structure and classes: title bar level with the page header, flat sections, a member row. -->
  <div class="moss-rail progress-board is-docked">
    <header class="pb-header"><strong>MOSS</strong></header>
    <section v-if="is_bot" class="pb-section" :aria-label="t('外部 Bot')">
      <h4 class="moss-heading">{{ t("外部 Bot") }}</h4>
      <!-- The same three lines as the software row, so a bot window's rail lines up with MOSS's other windows. -->
      <div class="pb-member moss-member">
        <UAvatar :src="bot?.avatar || bot_entry?.avatar || undefined" :icon="bot?.avatar || bot_entry?.avatar ? undefined : 'i-lucide-bot'" size="xs" class="channel-avatar" />
        <div class="pb-member-body">
          <div class="pb-member-name"><span class="moss-member-label">{{ bot_display_name }}</span></div>
          <div v-if="bot_subtitle" class="moss-setup"><span>{{ bot_subtitle }}</span></div>
          <div class="pb-member-status" :class="`is-${bot_wait ? 'warning' : status.tone}`"><span class="pb-dot"></span><span class="pb-member-status-text" role="status">{{ bot_wait ? t("等待批准") : status.label }}</span></div>
        </div>
        <UDropdownMenu :items="bot_menu" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }">
          <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('{value1} 的更多操作', { value1: moss_bot_name(view.room) })" />
        </UDropdownMenu>
      </div>
      <!-- Connectivity status from passive traffic or the last explicit probe, plus one-click test using saved credentials. -->
      <div class="moss-bot-conn">
        <div class="moss-bot-conn-head">
          <span class="moss-bot-conn-state" :class="`is-${bot_conn_status.tone}`"><span class="pb-dot"></span><span>{{ bot_conn_status.label }}</span></span>
          <UButton size="xs" color="neutral" variant="soft" icon="i-lucide-plug-zap" :label="t('测试连接')" :loading="bot_testing" :disabled="Boolean(bot_reason) || !bot?.bot_id" :title="bot_reason || undefined" @click="run_bot_test" />
        </div>
        <p v-if="!bot_test && bot_conn_error" class="moss-bot-conn-error">{{ bot_conn_error }}</p>
        <template v-if="bot_test">
          <ul class="moss-bot-lights" role="status">
            <li :data-state="bot_test.webhook"><UIcon :name="BOT_LIGHTS[bot_test.webhook]" /><span>{{ t("Webhook 已受理") }}</span></li>
            <li :data-state="bot_test.mcp"><UIcon :name="BOT_LIGHTS[bot_test.mcp]" /><span>{{ bot_test.mcp === "checking" ? t("等待 Bot 回传（最长 45 秒）…") : t("收到 Bot 回传") }}</span></li>
          </ul>
          <p v-if="bot_test.detail" class="moss-bot-conn-error">{{ bot_test.detail }}</p>
        </template>
      </div>
      <!-- Only while a run waits (#16043): a floating-free note under the row, gone when the bot speaks again. -->
      <div v-if="bot_wait" class="moss-bot-wait" role="alert">
        <p>{{ bot_wait.approval ? t("{platform} 在等你批准一个操作，去它的 App 里确认后会自动继续。", { platform: bot_platform }) : t("{platform} 已 {seconds} 秒没有动静，可能在等你批准。", { platform: bot_platform, seconds: bot_wait.silent_seconds }) }}</p>
        <div class="moss-bot-wait-actions">
          <UButton v-if="bot?.external_url" size="xs" color="warning" variant="soft" icon="i-lucide-external-link" :label="t('打开 {platform} ↗', { platform: bot_platform })" @click="open_bot_app" />
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-circle-stop" :label="t('结束等待')" :disabled="Boolean(bot_reason)" :title="bot_reason || undefined" @click="end_bot_wait" />
        </div>
      </div>
    </section>
    <section v-else class="pb-section" :aria-label="t('软件')">
      <h4 class="moss-heading">{{ t("软件") }}</h4>
      <!-- The same three lines whether loading or loaded, so nothing below moves when the settings arrive. -->
      <UContextMenu :items="menu" :ui="{ content: 'channel-menu' }" @update:open="load_menu">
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
        <UDropdownMenu :items="menu" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }" @update:open="load_menu">
          <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('{value1} 的更多操作', { value1: 'MOSS' })" />
        </UDropdownMenu>
      </div>
      </UContextMenu>
    </section>
    <section v-if="kind === 'steward'" class="pb-section moss-experience">
      <button type="button" class="moss-experience-link" :title="t('打开经验页')" @click="open_experience_page">
        <UIcon name="i-lucide-book-open" /><span>{{ t("经验") }}</span><span v-if="experience_waiting" class="moss-experience-count">{{ experience_waiting }}</span>
        <UIcon name="i-lucide-chevron-right" class="moss-experience-arrow" />
      </button>
    </section>
    <section v-if="!is_bot" class="pb-section moss-work" :aria-label="t('派出的工作')">
      <h4 class="moss-heading">{{ t("派出的工作") }}<span v-if="work.length">{{ work.length }}</span></h4>
      <ul v-if="work.length">
        <li v-for="item in work" :key="item.id">
          <button type="button" :class="{ 'is-archived': item.archived }" :title="item.archived ? t('已存档') : t('打开房间')" @click="emit('open-room', item.id)">
            <UIcon :name="item.task ? 'i-lucide-clipboard-check' : 'i-lucide-hash'" class="moss-work-icon" :title="item.task ? t('任务房间') : t('项目房间')" />
            <span class="moss-work-title">{{ item.title }}</span>
            <span v-if="report_state_label(item.state)" class="channel-relay-report" :data-state="report_tone(item.state)">{{ report_state_label(item.state) }}</span>
          </button>
          <UButton v-if="!item.archived" icon="i-lucide-archive" size="xs" color="neutral" variant="ghost" class="moss-work-archive" :title="t('存档房间')" :aria-label="t('存档 {name}', { name: item.title })" @click="archive_target = item" />
        </li>
      </ul>
      <p v-else class="moss-work-empty">{{ t("这个窗口还没有派出工作。MOSS 把事情交给其他房间时，会列在这里。") }}</p>
      <USwitch v-if="archived_count" v-model="show_archived" size="xs" class="moss-work-archived" :label="t('显示已存档（{count}）', { count: archived_count })" />
    </section>
    <ConfirmDialog :open="Boolean(archive_target)" :title="t('存档「{name}」', { name: archive_target?.title || '' })" :description="t('存档后房间移入已存档列表，记录保留，可随时恢复。')"
      :confirm-label="t('存档')" @update:open="!$event && (archive_target = null)" @confirm="archive_room" />
    <MossSoftwareDialog v-model:open="choosing" />
    <MossAddBotDialog v-if="is_bot" v-model:open="bot_editing" :bot="bot_entry || bot" />
    <ConfirmDialog v-if="is_bot" v-model:open="bot_delete_open" danger
      :title="t('删除「{name}」', { name: bot_display_name })"
      :description="t('会移除本机绑定并归档当前窗口，不会删掉 {platform} 侧的配置。', { platform: bot_platform || t('外部 Bot') })"
      :confirm-label="t('删除')" :busy="bot_deleting" @confirm="delete_bot" />
  </div>
</template>

<style scoped>
/* Section spacing, heading type, the member row, lights and the title bar all come from the room rail (`pb-*`). */
.moss-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.moss-experience-link { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 4px 6px; border-radius: 6px; color: var(--ui-text-toned); font-size: 13px; text-align: left; }
@media (hover: hover) { .moss-experience-link:hover { background: color-mix(in srgb, var(--ui-text) 6%, transparent); color: var(--ui-text-highlighted); } }
.moss-experience-count { padding: 0 7px; border-radius: 999px; background: color-mix(in srgb, var(--channel-accent) 16%, transparent); color: var(--channel-accent); font-size: 12px; line-height: 18px; }
.moss-experience-arrow { margin-left: auto; color: var(--ui-text-muted); }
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
.moss-work ul { display: grid; gap: 2px; min-width: 0; margin: 0 -8px; padding: 0; list-style: none; }
/* Each row's archive button sits at its end; with a mouse it shows on hover, on touch it stays. */
.moss-work li { display: flex; align-items: center; gap: 2px; min-width: 0; }
@media (hover: hover) and (pointer: fine) { .moss-work-archive { opacity: 0; } .moss-work li:is(:hover, :focus-within) .moss-work-archive { opacity: 1; } }
/* A long room name gives way to its state instead of pushing it out. */
.moss-work li > button:first-child { flex: 1; display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 32px; padding: 0 8px; border-radius: 6px; text-align: left; font-size: 13px; }
@media (hover: hover) { .moss-work li > button:first-child:hover { background: color-mix(in srgb, var(--ui-bg-accented) 60%, transparent); } }
.moss-work li > button.is-archived { opacity: .6; }
.moss-work-icon { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.moss-work-title { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-toned); text-overflow: ellipsis; white-space: nowrap; }
.moss-work:lang(en) .moss-work-archive { flex: none; }
.moss-work:lang(en) .channel-relay-report { max-width: 55%; height: auto; min-height: 18px; padding-block: 2px; line-height: 12px; white-space: normal; }
.moss-work-empty { margin: 0; color: var(--ui-text-dimmed); font-size: 12px; line-height: 1.7; }
.moss-work-archived { margin-top: 8px; }
.moss-bot-wait { display: grid; gap: 6px; margin-top: 6px; padding: 8px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-warning) 12%, transparent); color: var(--ui-text-highlighted); font-size: 12px; line-height: 1.6; }
.moss-bot-wait > p { margin: 0; }
.moss-bot-wait-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.moss-bot-conn { display: grid; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--ui-border-muted); }
.moss-bot-conn-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.moss-bot-conn-state { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--ui-text-muted); font-size: 12px; }
.moss-bot-conn-state > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-conn-state.is-success .pb-dot { background: var(--ui-success); }
.moss-bot-conn-state.is-error .pb-dot { background: var(--ui-error); }
.moss-bot-conn-error { margin: 0; color: var(--ui-warning); font-size: 12px; line-height: 1.5; }
.moss-bot-lights { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; font-size: 12px; }
.moss-bot-lights > li { display: flex; align-items: center; gap: 6px; color: var(--ui-text-muted); }
.moss-bot-lights > li > :deep(svg) { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.moss-bot-lights > li[data-state="checking"] > :deep(svg) { color: var(--ui-primary); animation: spin 1s linear infinite; }
.moss-bot-lights > li[data-state="ok"] { color: var(--ui-text-highlighted); }
.moss-bot-lights > li[data-state="ok"] > :deep(svg) { color: var(--ui-success); }
.moss-bot-lights > li[data-state="failed"] > :deep(svg) { color: var(--ui-error); }
</style>
