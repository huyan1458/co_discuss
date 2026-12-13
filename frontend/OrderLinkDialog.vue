<script setup>
/**
 * "已上架": one place to manage every service (B2 §0 "统一管理", "命名", "上架流程与交付方式"). Three tabs share one
 * service filter, always at the right of the tab row (on a phone shrunk to its icon, lit while a service is chosen): services (list a new one in steps 0–5, copy, pause, unlist), access codes (hand out by the
 * service's billing, filter by state, copy the whole code or the link with the code) and rooms (the rooms each code
 * opened, newest activity first; one opens the room to watch it, B2 §0.4). The dialog keeps one height so the tabs never move; whatever was read
 * before is shown at once and refreshed quietly.
 */
import { computed, inject, nextTick, ref, watch } from "vue";
import { renderSVG } from "uqr";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";
import { drop_link, keep_link, load_order_detail, load_order_links, order_command, order_links_state } from "./order-links.js";
import { picker_candidates } from "./workflow-categories.js";
import { use_workflow_library } from "./workflow-library.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import LimitPicker, { format_duration } from "./LimitPicker.vue";
import RoomTemplateBar from "./RoomTemplateBar.vue";
import WorkflowSelect from "./WorkflowSelect.vue";

const props = defineProps({ open: Boolean });
const emit = defineEmits(["update:open", "settings"]);
const { bridge, act } = inject("discussion");

const ALL = "all";
const CODES_MAX = 50;
const BRIEF_MAX = 2000;
const TIMEOUT_DEFAULT = 30;
// How long a time code lasts from its first order (§0 "按时间的填写位置"): presets, or custom wheels; the last choice is kept here.
const SPAN_PRESETS = [{ value: 60, label: t("1 小时") }, { value: 180, label: t("3 小时") }, { value: 1440, label: t("1 天") },
  { value: 10080, label: t("7 天") }, { value: 43200, label: t("30 天") }];
// A code's amount (§0.3): presets by the service's billing, or custom; the last choice per billing is kept here. By count
// it is the messages the other side may send, greetings included.
const AMOUNT_PRESETS = { time: SPAN_PRESETS, count: [10, 20, 50, 100].map((value) => ({ value, label: t("{count} 条", { count: value }) })) };
const AMOUNT_DEFAULT = { time: 1440, count: 20 };
const AMOUNT_STORE = "codiscuss-order-code-amount";
const FRESH_MS = 4000;
const CHECK_DELAY_MS = 400;
const CHECKS = {
  template: { label: t("模板里的成员都能由本机直接启动"), target: "create" },
  workflow: { label: t("工作流已启用，每张卡片的成员都能用"), target: "workflows" },
  site: { label: t("电脑已接入线上站点"), target: "remote" },
};
// Where a service is offered: only the website for now; the others are listed, greyed (B2 §0 #31004).
const CHANNELS = [{ value: "site", label: t("网站"), icon: "i-lucide-globe" },
  { value: "api", label: t("接口"), icon: "i-lucide-plug", reason: t("还不支持，下一批再做") },
  { value: "bot", label: t("机器人"), icon: "i-lucide-bot", reason: t("还不支持，下一批再做") }];
// Why a check failed, one sentence per problem the computer named (runner/order_links.mjs `link_check`).
const PROBLEMS = {
  not_found: () => t("找不到这个房间模板"),
  workflow_missing: () => t("还没有选工作流"),
  workflow_off: () => t("这个工作流没有启用"),
  card_unready: (item) => t("卡片「{card}」的成员「{member}」还没配好", item),
  workflow_unreadable: (item) => t("工作流读不出来：{message}", { message: item.message || "" }),
  unassigned: (item) => t("卡片「{card}」还没有指定成员", item),
  member_unfit: (item) => t("卡片「{card}」的成员「{member}」不能进服务房间", item),
  no_host: () => t("模板里没有能当主持人的成员"),
  host_unfit: (item) => t("主持人「{member}」不能进服务房间", item),
  manual: (item) => t("「{member}」是手动接入，服务房间要由本机直接启动", item),
  own_window: (item) => t("「{member}」接的是原窗口，服务房间要由本机直接启动", item),
  project_preset: (item) => t("「{member}」用的是项目预设，服务房间在空目录里跑，用不了", item),
  project_files: (item) => t("「{member}」的软件不能在服务房间的空目录里工作", item),
  subscription_cli: (item) => t("「{member}」的接入方式不能进服务房间", item),
  unavailable: (item) => t("「{member}」现在用不了：{message}", { member: item.member, message: item.message || "" }),
  site_unbound: () => t("这台电脑还没有接入线上站点，对方打不开链接"),
};
const problem_text = (item) => PROBLEMS[item.rule]?.(item) || item.message || item.rule;
const CODE_STATES = { active: ["success", t("可用")], spent: ["neutral", t("已用完")], expired: ["neutral", t("已过期")], invalid: ["neutral", t("已失效")], revoked: ["neutral", t("已作废")] };
const code_state = (code) => code.state === "active" && code.mode !== "time" && code.remaining <= 0 ? "spent" : code.state;
// A service room's state in the owner's list (`order-room-list`, B2 §0.4): working, queued behind the one that works,
// idle, or archived after a quiet spell.
const ROOM_STATES = { working: ["success", t("在干活")], queued: ["warning", t("排队中")], idle: ["neutral", t("空闲")], archived: ["neutral", t("已存档")] };

const tab = ref("links");
const filter = ref(ALL);
const code_filter = ref(ALL);
const busy = ref("");
const loading = ref(false);
const creating = ref(false);
const blank_form = () => ({ title: "", intro: "", template_id: "", workflow: null, brief: "", channel: "site", mode: "time",
  timeout_minutes: TIMEOUT_DEFAULT });
const form = ref(blank_form());
function stored_amounts() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(AMOUNT_STORE) || "null"); } catch { /* Nothing kept in this browser. */ }
  const read = (mode) => {
    const item = saved?.[mode], value = Number(item?.value);
    const preset = AMOUNT_PRESETS[mode].some((entry) => entry.value === value);
    return value >= 1 ? { choice: item.choice !== "custom" && preset ? value : "custom", value } : { choice: AMOUNT_DEFAULT[mode], value: AMOUNT_DEFAULT[mode] };
  };
  return { time: read("time"), count: read("count") };
}
const amounts = ref(stored_amounts());
const key_form = ref({ link_id: "", count: 1, days: 30, note: "" });
const key_open = ref(false);
const key_more = ref(false);
// The codes just made: on top, lit for a moment, and copyable together when there are several.
const fresh = ref([]);
let fresh_timer = null;
function keep_amounts() {
  try { localStorage.setItem(AMOUNT_STORE, JSON.stringify(amounts.value)); } catch { /* Private mode. */ }
}
const qr_link = ref("");
const revoking_link = ref(null);
const deleting_link = ref(null);
const revoking_code = ref(null);

const links = computed(() => order_links_state.links || []);
const link_of = (link_id) => links.value.find((link) => link.link_id === link_id) || null;
const link_title = (link_id) => (link_of(link_id) || order_links_state.unlisted?.find((link) => link.link_id === link_id))?.title || t("已下架的服务");
const in_filter = (item) => filter.value === ALL || item.link_id === filter.value;
const shown_links = computed(() => links.value.filter(in_filter));
// Unlisted services fold into one group under the listed ones, as the unusable codes do; deleting one is for good.
const unlisted_links = computed(() => order_links_state.unlisted || []);
const unlisted_open = ref(false);
const all_codes = computed(() => (order_links_state.codes || []).filter(in_filter));
// Under "全部" the usable codes come first; spent, expired, unlisted and revoked ones sit in one folded group at the bottom.
const unusable_open = ref(false);
const code_groups = computed(() => code_filter.value !== ALL ? [{ key: "shown", codes: shown_codes.value }]
  : [{ key: "usable", codes: shown_codes.value.filter((code) => code_state(code) === "active") },
    { key: "unusable", codes: shown_codes.value.filter((code) => code_state(code) !== "active"), folding: true }]);
const shown_codes = computed(() => all_codes.value.filter((code) => code_filter.value === ALL || code_state(code) === code_filter.value));
const code_of = (code_id) => (order_links_state.codes || []).find((code) => code.code_id === code_id) || null;
// The rooms each code opened, grouped under the code; the code with the latest activity first, its rooms likewise.
const all_rooms = computed(() => (order_links_state.rooms || []).filter(in_filter));
const room_groups = computed(() => {
  const groups = new Map();
  for (const room of all_rooms.value) {
    if (!groups.has(room.code_id)) groups.set(room.code_id, { code_id: room.code_id, link_id: room.link_id, rooms: [] });
    groups.get(room.code_id).rooms.push(room);
  }
  const latest = (group) => Math.max(...group.rooms.map((room) => room.last_activity_at || 0));
  for (const group of groups.values()) group.rooms.sort((a, b) => (b.last_activity_at || 0) - (a.last_activity_at || 0));
  return [...groups.values()].sort((a, b) => latest(b) - latest(a));
});
const working_rooms = computed(() => all_rooms.value.filter((room) => room.state === "working" || room.state === "queued").length);

const filter_items = computed(() => [{ label: t("全部服务"), value: ALL }, ...links.value.map((link) => ({ label: link.title, value: link.link_id }))]);
const tab_items = computed(() => [
  { label: t("服务"), value: "links", icon: "i-lucide-link", badge: shown_links.value.length || undefined },
  { label: t("使用码"), value: "codes", icon: "i-lucide-key-round", badge: all_codes.value.length || undefined },
  { label: t("房间"), value: "rooms", icon: "i-lucide-messages-square", badge: working_rooms.value || undefined },
]);
const code_filter_items = computed(() => [ALL, "active", "spent", "expired", "invalid", "revoked"].map((value) => ({ value,
  label: value === ALL ? t("全部") : CODE_STATES[value][1], count: value === ALL ? all_codes.value.length : all_codes.value.filter((code) => code_state(code) === value).length })));

// ---- Listing a new service: name, template, workflow, note for the host, channel, delivery ----
const workflow_library = use_workflow_library();
const workflow_candidates = computed(() => picker_candidates(workflow_library.all_list.value
  ? [...workflow_library.all_project.value, ...workflow_library.all_global.value] : workflow_library.global_workflows.value));
const workflow_listed = computed(() => Boolean(workflow_library.all_list.value));
const workflow_open = ref(false);
// Time rows (#31037): a value that opens its wheels in place, one row open at a time; an open wheel settles before sending.
const span_open = ref("");
const span_pickers = {};
const span_text = (minutes) => format_duration(minutes, { days: true });
async function toggle_span(key, event) {
  if (span_open.value) span_pickers[span_open.value]?.settle();
  span_open.value = span_open.value === key ? "" : key;
  if (!span_open.value) return;
  await nextTick();
  event?.target?.closest(".order-span")?.scrollIntoView({ block: "nearest" });
}
function settle_spans() {
  for (const picker of Object.values(span_pickers)) picker?.settle();
}
function choose_workflow(item) {
  form.value.workflow = { id: item.id, scope: item.scope || "global", ...(item.scope === "project" ? { project_id: item.project_id } : {}), label: item.label };
  workflow_open.value = false;
}
// What the check and the listing are made of; the revision binds the two (red line 1).
const setup = computed(() => {
  const { template_id, workflow, brief, channel, mode, timeout_minutes } = form.value;
  return { ...(template_id ? { template_id } : {}), workflow: workflow ? { id: workflow.id, scope: workflow.scope, ...(workflow.project_id ? { project_id: workflow.project_id } : {}) } : null,
    brief, channel, delivery: { mode, timeout_minutes } };
});
const check = ref(null);
const checking = ref(false);
const checks = computed(() => Object.keys(CHECKS).map((id) => ({ id, ...CHECKS[id], ...(check.value?.checks || []).find((item) => item.item === id) })));
const ready = computed(() => Boolean(check.value?.ready));
function isolation_hints(id) {
  const members = check.value?.checks?.find(item => item.item === id)?.unisolated || [];
  const global_context = members.flatMap(item => typeof item === "string" ? [item] : item.warnings.includes("global_context") ? [item.member] : []);
  const outside_reads = members.filter(item => item.warnings?.includes("outside_reads")).map(item => item.member);
  return [
    global_context.length && t("无法屏蔽本机全局指令、记忆或技能的成员：{members}", { members: global_context.join(", ") }),
    outside_reads.length && t("无法限制读取房间目录外文件的成员：{members}", { members: outside_reads.join(", ") }),
  ].filter(Boolean);
}
// The computer refuses a time of use under a minute; such a form is not checked until it is fixed.
// The workflow is optional (§0.2): without one the room is a general one, and the name cannot come from it.
const create_reason = computed(() => !form.value.workflow && !form.value.title.trim() ? t("没选工作流时要填名称") : checking.value || !check.value ? t("正在检查…") : !ready.value ? t("先完成未通过的检查") : "");
let check_timer = null, check_serial = 0;
/** Check the setup as it is now; a later edit makes an earlier answer stale, so only the latest is kept. */
async function run_check() {
  const serial = ++check_serial;
  checking.value = true;
  try {
    const result = await order_command(bridge, "order-link-check", "", setup.value);
    if (serial === check_serial) check.value = result;
  } catch (failure) { if (serial === check_serial) { check.value = null; bridge.notify("error", failure.message); } }
  finally { if (serial === check_serial) checking.value = false; }
}
watch(setup, () => {
  if (!creating.value) return;
  clearTimeout(check_timer);
  check_timer = setTimeout(run_check, CHECK_DELAY_MS);
}, { deep: true });
function start_creating() {
  creating.value = true;
  form.value = blank_form(); check.value = null; span_open.value = "";
  workflow_library.load_all(); run_check();
}

// ---- Reading and acting ----
async function refresh() {
  loading.value = true;
  try { await Promise.all([load_order_links(bridge), load_order_detail(bridge)]); }
  catch (failure) { bridge.notify("error", failure.message); }
  finally { loading.value = false; }
}
watch(() => props.open, (open) => {
  if (!open) return;
  tab.value = "links";
  creating.value = false; qr_link.value = "";
  if (filter.value !== ALL && !link_of(filter.value)) filter.value = ALL;
  refresh();
}, { immediate: true });
watch(filter, (link_id) => { if (link_id !== ALL) key_form.value.link_id = link_id; });

/** Run one owner action under its own busy key; the shown state changes only with the computer's answer. */
async function run(key, work) {
  if (busy.value) return;
  busy.value = key;
  try { return await work(); }
  catch (failure) {
    bridge.notify("error", failure.message);
    // The room or the order changed after it was read: read again so the next try carries the new revision or turn.
    if (["setup_changed", "not_ready", "turn_changed"].includes(failure.code)) { refresh(); if (creating.value) run_check(); }
  } finally { busy.value = ""; }
}
function create_link() {
  settle_spans();
  return run("create", async () => {
    const { title, intro } = form.value;
    const result = await order_command(bridge, "order-link-create", "", { ...setup.value, revision: check.value.revision, title, intro });
    keep_link(result.link);
    creating.value = false;
    key_form.value.link_id = result.link.link_id;
    bridge.notify("info", t("已上架，服务链接可以发给对方了"));
  });
}
function set_link_state(link, action) {
  return run(`${action}:${link.link_id}`, async () => {
    const result = await order_command(bridge, `order-link-${action}`, "", { link_id: link.link_id });
    keep_link(result.link);
    if (action === "revoke" && filter.value === link.link_id) filter.value = ALL;
    bridge.notify("info", { pause: t("服务已暂停：不能新开房间，已开的房间对方只能看不能发"), resume: t("服务已恢复"), revoke: t("服务已下架") }[action]);
  });
}
/** Delete an unlisted service with its codes: gone from here at once; put back by a fresh read if the computer refuses. */
async function delete_link(link) {
  drop_link(link.link_id);
  try { await order_command(bridge, "order-link-delete", "", { link_id: link.link_id }); }
  catch (failure) { bridge.notify("error", failure.message); refresh(); }
}
// The service follows the filter on top; only "all services" with several of them asks in the form.
const key_asks_service = computed(() => filter.value === ALL && links.value.length > 1);
const key_link = computed(() => filter.value !== ALL ? link_of(filter.value) : links.value.length === 1 ? links.value[0] : link_of(key_form.value.link_id));
const key_reason = computed(() => !links.value.length ? t("先上架一项服务") : !key_link.value ? t("先选服务") : "");
const key_link_items = computed(() => links.value.map((link) => ({ label: link.title, value: link.link_id })));
// A code carries what its service bills: a number of messages, or a time of use from its first message.
const key_by_time = computed(() => key_link.value?.delivery?.mode === "time");
const amount = computed(() => amounts.value[key_by_time.value ? "time" : "count"]);
const amount_text = computed(() => key_by_time.value ? span_text(amount.value.value) : t("{count} 条", { count: amount.value.value }));
const key_result = computed(() => key_by_time.value
  ? t("{count} 个码，对方 {days} 天内开始用，可用 {span}", { count: key_form.value.count || 0, days: key_form.value.days || 0, span: amount_text.value })
  : t("{count} 个码，每个 {amount}，{days} 天内有效", { count: key_form.value.count || 0, days: key_form.value.days || 0, amount: amount_text.value }));
function pick_amount(choice) {
  settle_spans();
  amount.value.choice = choice;
  if (choice !== "custom") amount.value.value = choice;
  keep_amounts();
}
function set_amount(value) {
  amount.value.value = Math.max(1, Math.round(Number(value) || 1));
  keep_amounts();
}
function open_key_form() {
  key_open.value = !key_open.value;
  key_more.value = false;
  if (key_open.value) fresh.value = [];
}
function create_codes() {
  settle_spans();
  return run("codes", async () => {
    const { count, days, note } = key_form.value;
    const terms = key_by_time.value ? { minutes: amount.value.value } : { credits: amount.value.value };
    const result = await order_command(bridge, "order-key-create", "", { link_id: key_link.value.link_id, count, days, note, ...terms });
    code_filter.value = ALL;
    await load_order_detail(bridge);
    key_open.value = false;
    fresh.value = (result.codes || []).map((code) => code.code_id);
    clearTimeout(fresh_timer);
    fresh_timer = setTimeout(() => { fresh_lit.value = false; }, FRESH_MS);
    fresh_lit.value = true;
    bridge.notify("info", t("已生成 {count} 个使用码", { count: fresh.value.length }));
  });
}
const fresh_lit = ref(false);
const fresh_codes = computed(() => fresh.value.map(code_of).filter(Boolean));
function copy_fresh() {
  copy(fresh_codes.value.map(link_with_code).join("\n"), t("已复制 {count} 个链接和使用码", { count: fresh_codes.value.length }));
}
function revoke_code(code) {
  return run(`code:${code.code_id}`, async () => {
    await order_command(bridge, "order-key-revoke", "", { code_id: code.code_id });
    await load_order_detail(bridge);
    bridge.notify("info", t("使用码已作废"));
  });
}
/** Watch a service room: the dialog closes and the room opens like any other. */
function watch_room(room) {
  emit("update:open", false);
  act("room", room.room_id);
}
async function copy(text, message) {
  try { await navigator.clipboard.writeText(text); bridge.notify("info", message); }
  catch { bridge.notify("error", t("复制失败，请手动选中后复制")); }
}
// Codes made before the plain code was kept show only their last 4 characters and cannot be copied.
const copy_reason = (code) => !code.code ? t("这个码生成得早，只存了末 4 位，不能复制") : "";
const link_with_code = (code) => t("打开 {url} ，输入使用码 {code}", { url: link_of(code.link_id)?.url || "", code: code.code });
function open_settings(target) {
  emit("update:open", false);
  emit("settings", { room: null, target });
}
const delivery_text = (delivery) => delivery?.mode === "time"
  ? t("按时间：单任务最长 {limit}", { limit: span_text(delivery.timeout_minutes) })
  : t("按条数：单任务最长 {limit}", { limit: span_text(delivery?.timeout_minutes || TIMEOUT_DEFAULT) });
function code_terms_text(code) {
  if (code.mode !== "time") return t("剩余 {left}/{total} 条 · {time} 到期 · 最近使用 {used}", { left: code.remaining, total: code.credits, time: time_text(code.expires_at), used: time_text(code.last_used_at) });
  if (!code.started_at) return t("可用 {span}，还没开始用，须在 {time} 前开始", { span: span_text(code.minutes), time: time_text(code.expires_at) });
  return t("可用 {span}，{time} 结束 · 最近使用 {used}", { span: span_text(code.minutes), time: time_text(code.expires_at), used: time_text(code.last_used_at) });
}

const time_text = (value) => value ? format_datetime(value, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const qr_svg = computed(() => qr_link.value ? renderSVG(link_of(qr_link.value)?.url || "", { border: 1 }) : "");
</script>

<template>
  <UModal :open="open" :title="t('已上架')" :description="t('对方打开服务链接、输入你发的使用码后，进入按这项服务新开的房间。')"
    :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal order-manage-dialog', body: 'dialog-body order-manage-body' }"
    @update:open="emit('update:open', $event)">
    <template #body>
      <div class="order-manage" :aria-busy="loading">
        <div class="order-manage-bar">
          <UTabs v-model="tab" :items="tab_items" :content="false" variant="pill" color="neutral" size="sm" class="order-manage-tabs" :aria-label="t('已上架的服务')" />
          <div class="order-manage-tools">
            <!-- Same trigger and menu as the room template picker (RoomTemplateBar): as wide as its text, a floating menu, a check
                 before the chosen one. -->
            <USelect v-model="filter" :items="filter_items" icon="i-lucide-list-filter" size="sm" :content="{ align: 'end', sideOffset: 6 }"
              :aria-label="t('按服务筛选')" :title="filter === ALL ? t('按服务筛选') : link_of(filter)?.title"
              :ui="{ base: ['order-filter-trigger', filter !== ALL && 'is-filtered'], value: 'order-filter-value', trailingIcon: 'order-filter-chevron', content: 'channel-select-menu order-filter-menu', itemTrailingIcon: 'hidden' }">
              <template #item-leading="{ item }"><span class="order-filter-check"><UIcon v-if="item.value === filter" name="i-lucide-check" /></span></template>
            </USelect>
            <UButton icon="i-lucide-refresh-cw" size="sm" color="neutral" variant="ghost" :loading="loading" :aria-label="t('刷新')" :title="t('刷新')" @click="refresh" />
          </div>
        </div>

        <div v-if="tab === 'links'" class="order-manage-panel">
          <div class="order-manage-actions">
            <UButton size="sm" color="primary" variant="soft" icon="i-lucide-plus" :label="t('上架服务')" @click="start_creating" />
          </div>
          <p v-if="!shown_links.length" class="order-link-empty">{{ order_links_state.links ? t("暂无已上架的服务。") : t("正在读取…") }}</p>
          <article v-for="link in shown_links" :key="link.link_id" class="order-manage-card">
            <div class="order-manage-card-head">
              <strong>{{ link.title }}</strong>
              <UBadge size="sm" variant="soft" :color="link.state === 'paused' ? 'neutral' : 'success'">{{ link.state === "paused" ? t("已暂停") : t("上架中") }}</UBadge>
            </div>
            <small class="order-manage-meta">{{ t("模板 {template} · 工作流 {workflow} · {codes} 个可用码 · {rooms} 间房", { template: link.template_name || t("默认"), workflow: link.workflow || t("不用"), codes: link.codes ?? 0, rooms: link.rooms ?? 0 }) }}</small>
            <small class="order-manage-meta">{{ delivery_text(link.delivery) }}</small>
            <div class="order-link-url">
              <input :value="link.url || ''" readonly :aria-label="t('公开链接')" @focus="$event.target.select()" />
              <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="soft" :aria-label="t('复制链接')" :title="t('复制链接')" :disabled="!link.url" @click="copy(link.url, t('已复制链接'))" />
              <UButton icon="i-lucide-qr-code" size="xs" color="neutral" variant="soft" :aria-label="t('二维码')" :title="t('二维码')" :disabled="!link.url" @click="qr_link = qr_link === link.link_id ? '' : link.link_id" />
              <UButton icon="i-lucide-external-link" size="xs" color="neutral" variant="soft" :aria-label="t('自己试试')" :title="t('自己试试')" :disabled="!link.url" :to="link.url || undefined" target="_blank" rel="noopener noreferrer" />
            </div>
            <div v-if="qr_link === link.link_id && qr_svg" class="order-link-qr" role="img" :aria-label="t('链接二维码')" v-html="qr_svg" />
            <div class="order-manage-actions">
              <UButton size="xs" color="neutral" variant="soft" :icon="link.state === 'paused' ? 'i-lucide-play' : 'i-lucide-pause'" :label="link.state === 'paused' ? t('恢复服务') : t('暂停服务')"
                :loading="busy === `pause:${link.link_id}` || busy === `resume:${link.link_id}`" @click="set_link_state(link, link.state === 'paused' ? 'resume' : 'pause')" />
              <UButton size="xs" color="neutral" variant="soft" icon="i-lucide-key-round" :label="t('发使用码')" @click="filter = link.link_id; tab = 'codes'; key_open = true; key_more = false" />
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-link-2-off" :label="t('下架')" @click="revoking_link = link" />
            </div>
          </article>
          <button v-if="filter === ALL && unlisted_links.length" type="button" class="order-key-more order-code-fold" :aria-expanded="unlisted_open" @click="unlisted_open = !unlisted_open">
            <UIcon :name="unlisted_open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ t("已下架 {count}", { count: unlisted_links.length }) }}
          </button>
          <ul v-if="filter === ALL && unlisted_open && unlisted_links.length" class="order-link-list">
            <li v-for="link in unlisted_links" :key="link.link_id" class="order-link-row">
              <span class="order-link-row-main">
                <strong>{{ link.title }}<UBadge size="sm" variant="soft" color="neutral">{{ t("已下架") }}</UBadge></strong>
                <small>{{ t("模板 {template} · 工作流 {workflow} · {rooms} 间房", { template: link.template_name || t("默认"), workflow: link.workflow || t("不用"), rooms: link.rooms ?? 0 }) }}</small>
              </span>
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-trash-2" :aria-label="t('删除服务')" :title="t('删除服务')" @click="deleting_link = link" />
            </li>
          </ul>
        </div>

        <div v-else-if="tab === 'codes'" class="order-manage-panel">
          <div class="order-key-bar">
            <div class="order-manage-chips" role="group" :aria-label="t('按状态筛选')">
              <UButton v-for="item in code_filter_items" :key="item.value" size="xs" color="neutral" :variant="code_filter === item.value ? 'solid' : 'ghost'" @click="code_filter = item.value">{{ item.label }} {{ item.count }}</UButton>
            </div>
            <span :title="links.length ? '' : t('先上架一项服务')">
              <UButton size="sm" color="primary" :variant="key_open ? 'solid' : 'soft'" :icon="key_open ? 'i-lucide-x' : 'i-lucide-key-round'" :label="t('发使用码')" :aria-expanded="key_open" :disabled="!links.length" @click="open_key_form" />
            </span>
          </div>
          <form v-if="key_open" class="order-key-new" @submit.prevent="create_codes">
            <label v-if="key_asks_service" class="order-link-field">{{ t("给哪项服务") }}<USelect :model-value="key_link?.link_id" :items="key_link_items" :placeholder="t('选服务')" size="sm" @update:model-value="key_form.link_id = $event" /></label>
            <div class="order-key-main">
              <label class="order-link-field">{{ t("给谁") }}<UInput v-model="key_form.note" :maxlength="80" :placeholder="t('可不填')" /></label>
              <div class="order-link-field">{{ key_by_time ? t("可用时长") : t("每个几条") }}
                <div class="order-new-choices" role="radiogroup" :aria-label="key_by_time ? t('可用时长') : t('每个几条')">
                  <UButton v-for="preset in AMOUNT_PRESETS[key_by_time ? 'time' : 'count']" :key="preset.value" size="sm" color="neutral" :variant="amount.choice === preset.value ? 'solid' : 'outline'" :label="preset.label"
                    role="radio" :aria-checked="amount.choice === preset.value" @click="pick_amount(preset.value)" />
                  <UButton size="sm" color="neutral" :variant="amount.choice === 'custom' ? 'solid' : 'outline'" icon="i-lucide-sliders-horizontal" :label="t('自定义')"
                    role="radio" :aria-checked="amount.choice === 'custom'" @click="pick_amount('custom')" />
                </div>
              </div>
            </div>
            <div v-if="amount.choice === 'custom' && key_by_time" class="order-span-wheel is-wide">
              <LimitPicker :ref="(picker) => { span_pickers.key = picker; }" inline :duration="amount.value" duration-days :duration-label="t('可用时长')" @update:duration="set_amount" />
            </div>
            <label v-else-if="amount.choice === 'custom'" class="order-link-field order-key-custom">{{ t("自定义条数") }}
              <UInput :model-value="amount.value" type="number" :min="1" @update:model-value="set_amount"><template #trailing><span class="order-days-unit">{{ t("条") }}</span></template></UInput>
            </label>
            <button type="button" class="order-key-more" :aria-expanded="key_more" @click="key_more = !key_more">
              <UIcon :name="key_more ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ t("更多") }}
            </button>
            <div v-if="key_more" class="order-key-extra">
              <label class="order-link-field">{{ t("生成几个") }}<UInput v-model.number="key_form.count" type="number" :min="1" :max="CODES_MAX" /></label>
              <label class="order-link-field">{{ t("激活期限") }}<UInput v-model.number="key_form.days" type="number" :min="1"><template #trailing><span class="order-days-unit">{{ t("天内") }}</span></template></UInput></label>
            </div>
            <div class="order-key-submit">
              <UButton type="submit" size="sm" color="primary" icon="i-lucide-key-round" :label="t('生成')" :loading="busy === 'codes'" :disabled="Boolean(key_reason)" :title="key_reason" />
              <small class="order-new-hint">{{ key_result }}</small>
            </div>
          </form>
          <div v-if="fresh_codes.length > 1" class="order-key-fresh">
            <small>{{ t("刚生成 {count} 个使用码", { count: fresh_codes.length }) }}</small>
            <UButton size="xs" color="primary" variant="soft" icon="i-lucide-copy" :label="t('复制全部')" :disabled="fresh_codes.some((code) => !link_of(code.link_id)?.url)" @click="copy_fresh" />
          </div>
          <p v-if="!shown_codes.length" class="order-link-empty">{{ !order_links_state.codes ? t("正在读取…") : all_codes.length ? t("没有这个状态的使用码。") : links.length ? t("还没有使用码。") : t("上架服务后可以发使用码。") }}</p>
          <template v-for="group in code_groups" :key="group.key">
          <button v-if="group.folding && group.codes.length" type="button" class="order-key-more order-code-fold" :aria-expanded="unusable_open" @click="unusable_open = !unusable_open">
            <UIcon :name="unusable_open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ t("不可用 {count}", { count: group.codes.length }) }}
          </button>
          <ul v-if="!group.folding || unusable_open" class="order-link-list">
            <li v-for="code in group.codes" :key="code.code_id" class="order-link-row" :class="{ 'is-fresh': fresh_lit && fresh.includes(code.code_id) }">
              <span class="order-link-row-main">
                <strong>{{ code.note || t("未备注") }}<UBadge size="sm" variant="soft" :color="CODE_STATES[code_state(code)]?.[0] || 'neutral'">{{ CODE_STATES[code_state(code)]?.[1] || code.state }}</UBadge></strong>
                <small><code class="order-link-code">{{ code.code || `…${code.tail}` }}</code> · {{ link_title(code.link_id) }}</small>
                <small>{{ code_terms_text(code) }}</small>
                <!-- A code of an unlisted service stays, read-only for its visitor (B2 §0.2); nothing more to send or revoke. A revoked
                     code has nothing to send either. -->
                <small v-if="code.state === 'invalid'">{{ t("服务已下架") }}</small>
              </span>
              <span v-if="code.state !== 'invalid' && code.state !== 'revoked'" class="order-link-copy" :title="copy_reason(code) || (link_of(code.link_id)?.url ? '' : t('服务已下架'))"><UButton size="xs" color="primary" variant="soft" icon="i-lucide-send" :label="t('复制链接加码')" :disabled="!code.code || !link_of(code.link_id)?.url" @click="copy(link_with_code(code), t('已复制链接和使用码'))" /></span>
              <span class="order-link-copy" :title="copy_reason(code) || t('复制使用码')"><UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-copy" :aria-label="t('复制使用码')" :disabled="!code.code" @click="copy(code.code, t('已复制使用码'))" /></span>
              <UButton v-if="code.state !== 'invalid'" size="xs" color="neutral" variant="ghost" icon="i-lucide-ban" :aria-label="t('作废使用码')" :title="code.state === 'revoked' ? t('已作废') : t('作废使用码')" :disabled="code.state === 'revoked' || busy === `code:${code.code_id}`" @click="revoking_code = code" />
            </li>
          </ul>
          </template>
        </div>

        <div v-else class="order-manage-panel">
          <p v-if="!room_groups.length" class="order-link-empty">{{ order_links_state.rooms ? t("还没有房间。对方输入使用码后，开的房间会列在这里。") : t("正在读取…") }}</p>
          <article v-for="group in room_groups" :key="group.code_id" class="order-link-order">
            <div class="order-link-order-head">
              <strong>{{ group.rooms[0].note || t("未备注") }}</strong>
              <small><code class="order-link-code">…{{ group.rooms[0].code_tail || "????" }}</code> · {{ link_title(group.link_id) }} · {{ t("{count} 间房", { count: group.rooms.length }) }}</small>
            </div>
            <small v-if="code_of(group.code_id)" class="order-manage-meta">{{ code_terms_text(code_of(group.code_id)) }}</small>
            <ul class="order-link-list">
              <li v-for="room in group.rooms" :key="room.room_id">
                <button type="button" class="order-link-room" :title="t('进房旁观')" @click="watch_room(room)">
                  <span class="order-link-row-main"><strong>{{ room.title || t("新房间") }}</strong><small>{{ t("最近活动 {time}", { time: time_text(room.last_activity_at) }) }}</small></span>
                  <UBadge class="shrink-0 whitespace-nowrap" v-if="room.connected === false" size="sm" variant="soft" color="neutral" :title="t('访客已不能进这间房，记录保留')">{{ t("已断开") }}</UBadge>
                  <UBadge class="shrink-0 whitespace-nowrap" size="sm" variant="soft" :color="ROOM_STATES[room.state]?.[0] || 'neutral'">{{ ROOM_STATES[room.state]?.[1] || room.state }}</UBadge>
                  <UIcon name="i-lucide-chevron-right" class="order-link-room-go" />
                </button>
              </li>
            </ul>
          </article>
        </div>
      </div>
    </template>
  </UModal>
  <!-- Listing a service opens its own dialog, so the list behind keeps its size and place. -->
  <UModal v-model:open="creating" :title="t('上架服务')"
    :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal order-new-dialog', body: 'dialog-body order-new-body' }">
    <template #body>
      <section class="order-manage-new">
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">0</span>{{ t("名称与描述") }}</legend>
          <div class="order-link-form">
            <label class="order-link-field is-wide">{{ t("名称") }}<UInput v-model="form.title" :maxlength="80" :placeholder="form.workflow ? t('默认用工作流名称') : t('必填')" /></label>
            <label class="order-link-field is-wide">{{ t("对外简介") }}<UTextarea v-model="form.intro" :maxlength="1000" :rows="2" :placeholder="form.workflow ? t('默认用工作流说明') : t('可不填')" /></label>
          </div>
        </fieldset>
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">1</span>{{ t("房间模板") }}</legend>
          <RoomTemplateBar v-model="form.template_id" />
          <small class="order-new-hint">{{ t("访客新建的房间按此模板配置成员与主持人。") }}</small>
          <small v-for="hint in isolation_hints('template')" :key="hint" class="order-new-hint">{{ hint }}</small>
        </fieldset>
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">2</span>{{ t("工作流") }}</legend>
          <WorkflowSelect v-model:open="workflow_open" wide :selected="form.workflow" :items="workflow_candidates" :listed="workflow_listed" :empty-label="t('不用工作流（通用房间）')"
            @pick="choose_workflow">
            <template v-if="form.workflow" #panel-top>
              <button type="button" class="order-new-workflow-clear" @click="form.workflow = null; workflow_open = false"><UIcon name="i-lucide-x" />{{ t("不用工作流") }}</button>
            </template>
          </WorkflowSelect>
          <small class="order-new-hint">{{ t("选填。主持人按所选工作流推进房间；未选择时为通用房间。") }}</small>
          <small class="order-new-hint">{{ t("工作流内容对成员可见，存在被访客获取的风险。") }}</small>
          <small v-for="hint in isolation_hints('workflow')" :key="hint" class="order-new-hint">{{ hint }}</small>
        </fieldset>
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">3</span>{{ t("给主持人的服务说明") }}</legend>
          <UTextarea v-model="form.brief" :maxlength="BRIEF_MAX" :rows="3" :placeholder="t('例：仅承接室内效果图；预算未明确时先行确认；交付前核对尺寸')" />
          <small class="order-new-hint">{{ t("仅用于本服务的房间，不对访客显示。") }}</small>
        </fieldset>
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">4</span>{{ t("上架方式") }}</legend>
          <div class="order-new-choices" role="radiogroup" :aria-label="t('上架方式')">
            <span v-for="item in CHANNELS" :key="item.value" :title="item.reason || ''">
              <UButton size="sm" color="neutral" :variant="form.channel === item.value ? 'solid' : 'outline'" :icon="item.icon" :label="item.label"
                role="radio" :aria-checked="form.channel === item.value" :disabled="Boolean(item.reason)" @click="form.channel = item.value" />
            </span>
          </div>
        </fieldset>
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">5</span>{{ t("计费方式") }}</legend>
          <div class="order-new-choices" role="radiogroup" :aria-label="t('计费方式')">
            <UButton size="sm" color="neutral" :variant="form.mode === 'time' ? 'solid' : 'outline'" icon="i-lucide-timer" :label="t('按时间')" role="radio" :aria-checked="form.mode === 'time'" @click="form.mode = 'time'" />
            <UButton size="sm" color="neutral" :variant="form.mode === 'count' ? 'solid' : 'outline'" icon="i-lucide-hash" :label="t('按条数')" role="radio" :aria-checked="form.mode === 'count'" @click="form.mode = 'count'" />
          </div>
          <div class="order-link-form order-new-delivery">
            <div class="order-spans">
              <div class="order-span">
                <span>{{ t("单任务最长") }}</span>
                <button type="button" class="order-span-value" :class="{ 'is-open': span_open === 'limit' }" :aria-expanded="span_open === 'limit'" @click="toggle_span('limit', $event)">{{ span_text(form.timeout_minutes) }}</button>
              </div>
              <div v-if="span_open === 'limit'" class="order-span-wheel">
                <LimitPicker :ref="(picker) => { span_pickers.limit = picker; }" inline :duration="form.timeout_minutes" :duration-label="t('单任务最长')" @update:duration="form.timeout_minutes = $event" />
              </div>
            </div>
            <small class="order-new-hint">{{ form.mode === "time" ? t("时长在发放使用码时设定，自访客首条消息起计，期间不限条数。") : t("条数在发放使用码时设定，访客每发送一条消息计一条（含问候）。") }}</small>
          </div>
        </fieldset>
        <ul class="order-link-checks">
          <li v-for="item in checks" :key="item.id">
            <UIcon :name="!check ? 'i-lucide-circle-dashed' : item.ok ? 'i-lucide-circle-check' : 'i-lucide-circle-x'" class="order-link-check-icon" :class="{ 'is-ok': check && item.ok, 'is-bad': check && !item.ok }" />
            <span class="order-link-check-text"><strong>{{ item.label }}</strong><small v-if="check && !item.ok">{{ (item.problems || []).map(problem_text).join("；") }}</small></span>
            <UButton size="xs" color="neutral" variant="soft" :label="t('去设置')" :disabled="!check || item.ok" :title="!check || item.ok ? t('这一项已通过') : ''" @click="open_settings(item.target)" />
          </li>
        </ul>
        <p class="order-link-note">{{ t("访客与房间之间的消息经 Cloudflare 中转，与远程访问相同。") }}</p>
        <div class="order-manage-actions">
          <UButton color="primary" size="sm" icon="i-lucide-link" :label="t('上架')" :loading="busy === 'create' || checking" :disabled="Boolean(create_reason)" :title="create_reason" @click="create_link" />
          <small v-if="create_reason" class="order-link-reason">{{ create_reason }}</small>
        </div>
      </section>
    </template>
  </UModal>
  <ConfirmDialog :open="Boolean(revoking_link)" :title="t('下架这项服务')" :description="t('下架后服务链接立即失效，对方不能再新开房间或发消息；正在做的那一轮照常做完。之后可以重新上架，生成新链接。')"
    :confirm-label="t('下架')" danger @update:open="(value) => { if (!value) revoking_link = null; }" @confirm="set_link_state(revoking_link, 'revoke')" />
  <ConfirmDialog :open="Boolean(deleting_link)" :title="t('删除这项服务')" :description="t('连同它的使用码一起彻底删除，不能恢复；“房间”标签里也不再列出这些码开的房间。对方再输入这些码会提示使用码不对。')"
    :confirm-label="t('删除')" danger @update:open="(value) => { if (!value) deleting_link = null; }" @confirm="delete_link(deleting_link)" />
  <ConfirmDialog :open="Boolean(revoking_code)" :title="t('作废使用码 …{tail}', { tail: revoking_code?.tail || '' })" :description="t('作废后这个码不能再新开房间，它开的房间也不能再发消息；已有记录保留。')"
    :confirm-label="t('作废使用码')" danger @update:open="(value) => { if (!value) revoking_code = null; }" @confirm="revoke_code(revoking_code)" />
</template>

<style scoped>
.order-manage { display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 10px; height: 100%; min-height: 0; }
/* Tabs on the left, the filter and refresh on the right, on one row at every width: on a phone the filter shrinks to its
   icon and the tabs drop theirs, so no row is spent on a filter that is mostly "all services". */
.order-manage-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.order-manage-tabs { flex: 1 1 260px; min-width: 0; min-height: 40px; }
.order-manage-tools { display: flex; flex: none; align-items: center; justify-content: flex-end; gap: 6px; min-width: 0; max-width: 100%; margin-inline-start: auto; }
@media (max-width: 480px) {
  .order-manage-bar { flex-wrap: nowrap; gap: 4px; }
  .order-manage-tabs { flex-basis: 0; }
  .order-manage-tabs :deep([data-slot="leadingIcon"]) { display: none; }
  .order-manage-tools { gap: 2px; }
}
/* Rows keep their full height when the panel overflows; a squeezed row let the wrapped status chips stick out above it. */
.order-manage-panel { display: grid; grid-auto-rows: max-content; align-content: start; gap: 10px; min-height: 0; overflow: auto; padding-right: 2px; }
.order-manage-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.order-manage-new { display: grid; gap: 10px; }
.order-manage-card { display: grid; gap: 6px; padding: 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-manage-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 14px; }
.order-manage-meta { color: var(--ui-text-muted); font-size: 12px; }
.order-manage-chips { display: flex; gap: 4px; flex-wrap: wrap; }
.order-link-checks, .order-link-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.order-link-checks li, .order-link-row { display: flex; align-items: center; gap: 8px; min-height: 40px; }
.order-link-row { padding: 6px 0; border-bottom: 1px solid var(--ui-border); }
.order-link-check-icon { flex: none; width: 18px; height: 18px; color: var(--ui-text-dimmed); }
.order-link-check-icon.is-ok { color: var(--ui-success); }
.order-link-check-icon.is-bad { color: var(--ui-error); }
.order-link-check-text, .order-link-row-main { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.order-link-check-text strong, .order-link-row-main strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 500; }
.order-link-check-text small, .order-link-row-main small, .order-link-note, .order-link-reason, .order-link-empty { color: var(--ui-text-muted); font-size: 12px; }
.order-link-url { display: flex; align-items: center; gap: 6px; }
.order-link-url input { flex: 1; min-width: 0; padding: 5px 8px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg-muted); font-size: 12px; }
.order-link-qr { width: 168px; padding: 8px; border-radius: 8px; background: #fff; }
.order-link-form { display: grid; grid-template-columns: 1fr 160px; gap: 10px; }
.order-key-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; }
.order-key-new { display: grid; gap: 10px; padding: 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-key-main { display: grid; grid-template-columns: minmax(0, 200px) minmax(0, 1fr); gap: 10px; align-items: start; }
.order-key-custom { max-width: 160px; }
.order-key-more { display: inline-flex; align-items: center; gap: 4px; justify-self: start; color: var(--ui-text-muted); font-size: 12px; }
.order-key-extra { display: grid; grid-template-columns: repeat(2, minmax(0, 140px)); gap: 10px; }
.order-key-submit { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.order-key-fresh { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--ui-text-muted); font-size: 12px; }
.order-link-row.is-fresh { background: color-mix(in srgb, var(--channel-accent) 10%, transparent); transition: background-color .6s; }
.order-days-unit { color: var(--ui-text-muted); font-size: 12px; }
.order-new-step { display: grid; gap: 6px; min-width: 0; margin: 0; padding: 0 0 10px; border: 0; border-bottom: 1px solid var(--ui-border); }
.order-new-step legend { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; padding: 0; font-size: 13px; font-weight: 600; }
.order-new-num { display: inline-grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--ui-bg-accented); font-size: 12px; font-weight: 600; }
.order-new-hint { color: var(--ui-text-muted); font-size: 12px; }
.order-new-choices { display: flex; gap: 6px; flex-wrap: wrap; }
.order-new-delivery { align-items: end; }
.order-new-delivery .order-new-hint { grid-column: 1 / -1; }
.order-spans { display: grid; grid-column: 1 / -1; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-spans > .order-span + .order-span-wheel, .order-spans > * + .order-span { border-top: 1px solid var(--ui-border); }
.order-spans > .order-span { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 60px; padding: 6px 12px; font-size: 13px; }
.order-span-value { padding: 2px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-highlighted); font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.4; white-space: nowrap; }
.order-span-value.is-open { color: var(--channel-accent); }
.order-span-value.is-field { display: flex; align-items: center; height: 40px; padding: 0 10px; font-size: 14px; font-weight: 500; }
.order-span-wheel { padding: 0 12px 8px; }
.order-span-wheel.is-wide { grid-column: 1 / -1; padding: 0; }
.order-link-field { display: grid; gap: 4px; font-size: 12px; color: var(--ui-text-muted); }
.order-link-field.is-wide { grid-column: 1 / -1; }
.order-link-note, .order-link-empty { margin: 0; }
.order-link-copy { display: inline-flex; }
.order-link-code { font-family: ui-monospace, monospace; font-size: 13px; user-select: all; }
.order-link-order { display: grid; gap: 6px; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-link-order.is-waiting { border-color: color-mix(in srgb, var(--ui-warning) 55%, transparent); }
.order-link-order-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
.order-link-order-head small { color: var(--ui-text-muted); font-size: 12px; }
.order-link-room { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; border-radius: 6px; text-align: left; }
.order-link-room:hover { background: var(--ui-bg-elevated); }
.order-link-room-go { flex-shrink: 0; color: var(--ui-text-dimmed); }
.order-new-workflow-clear { display: flex; align-items: center; gap: 6px; width: 100%; padding: 8px 10px; border-bottom: 1px solid var(--ui-border); color: var(--ui-text-muted); font-size: 13px; text-align: left; }
.order-new-workflow-clear:hover { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
@media (max-width: 640px) {
  .order-link-form { grid-template-columns: 1fr 1fr; }
  .order-key-main { grid-template-columns: minmax(0, 1fr); }
  .order-link-row { flex-wrap: wrap; }
  .order-link-row-main { flex-basis: 100%; }
}
</style>

<style>
/* One height for every tab and state: the filter and the tabs stay where they are; the panel below scrolls. */
html[data-theme^="channel"] .channel-folder-modal.order-manage-dialog { max-width: 760px; height: min(760px, calc(100dvh - 2rem)); display: flex; flex-direction: column; }
html[data-theme^="channel"] .order-manage-dialog .order-manage-body { flex: 1; min-height: 0; overflow: hidden; }
html[data-theme^="channel"] .channel-folder-modal.order-new-dialog { max-width: 760px; max-height: calc(100dvh - 2rem); display: flex; flex-direction: column; }
html[data-theme^="channel"] .order-new-dialog .order-new-body { flex: 1; min-height: 0; overflow: auto; }
html[data-theme^="channel"] .order-filter-trigger { width: auto; max-width: 220px; height: 32px; border: 1px solid var(--ui-border); border-radius: 7px; background: transparent; box-shadow: none; color: var(--ui-text-toned); font-size: 12px; font-weight: 400; }
html[data-theme^="channel"] .order-filter-trigger:hover, html[data-theme^="channel"] .order-filter-trigger[data-state="open"] { border-color: var(--ui-border-accented); background: var(--ui-bg-elevated); }
html[data-theme^="channel"] .order-filter-trigger.is-filtered { border-color: color-mix(in srgb, var(--channel-accent) 60%, transparent); color: var(--channel-accent); }
html[data-theme^="channel"] .order-filter-trigger.is-filtered [data-slot="leadingIcon"] { color: inherit; }
/* As wide as the longest service name, not a fixed 280px panel around one short row. */
html[data-theme^="channel"] .order-filter-menu { width: max-content; min-width: 140px; max-width: min(280px, calc(100vw - 16px)); }
@media (max-width: 480px) {
  html[data-theme^="channel"] .order-filter-trigger { justify-content: center; width: 32px; padding: 0; }
  html[data-theme^="channel"] .order-filter-trigger [data-slot="leading"] { position: static; padding: 0; }
  html[data-theme^="channel"] .order-filter-trigger .order-filter-value, html[data-theme^="channel"] .order-filter-trigger .order-filter-chevron { display: none; }
}
/* Rows as in the room template menu (RoomTemplateBar): 34px, check first, 7px in and between. */
html[data-theme^="channel"] .order-filter-menu [data-slot="item"] { min-height: 34px; margin: 0; padding: 0 7px; gap: 7px; }
html[data-theme^="channel"] .order-filter-menu [data-state="checked"] { color: var(--ui-text-highlighted); font-weight: 600; }
.order-filter-check { display: grid; flex: none; place-items: center; width: 14px; color: var(--channel-accent); }
</style>
