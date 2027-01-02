<script>
import { reactive } from "vue";
const expanded_goals = reactive(new Set());
const expanded_tasks = reactive(new Set());
</script>

<script setup>
import { format_clock_time, short_clock_time, display_timezone } from "./timezone.js";
import { awaiting_member } from "./external-members.js";
import { local_service_issue } from "./service-health.js";
import { t } from './i18n.js';
/** Right-rail board of a free room, laid out like the discussion progress board. */
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import InviteDialog from "./InviteDialog.vue";
import LinkedRooms from "./LinkedRooms.vue";
import RoomDaemons from "./RoomDaemons.vue";
import WorkflowControl from "./WorkflowControl.vue";
import { active_workflow } from "./workflow-state.js";
import StartDiscussionDialog from "./StartDiscussionDialog.vue";
import StartGoalDialog from "./StartGoalDialog.vue";
import { format_duration } from "./LimitPicker.vue";
import ProgressBoard from "./ProgressBoard.vue";
import SpeakingOrder from "./SpeakingOrder.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import MemberDescriptionDialog from "./MemberDescriptionDialog.vue";
import MemberNameEdit from "./MemberNameEdit.vue";
import SpeedBadge from "./SpeedBadge.vue";
import { PERSISTENT_EFFORT, adapter_profile } from "../runner/adapters/profiles.mjs";
import { access_choice_checked, access_choices, busy, same_model_source, shared_choices, member_actions, member_efforts, member_model_settings, pick_member_model, project_files, save_member_model } from "./member-actions.js";
import { member_quota, member_usage, quota_state } from "./quota.js";
import ContextMeter from "./ContextMeter.vue";
import HandoverDialog from "./HandoverDialog.vue";
import { handover_blocked, handover_offered } from "./handover.js";
import MemoBlock from "./memo-block.js";
import ExternalMemberDialog from "./ExternalMemberDialog.vue";
import { copy_seat_link, declined, external_of, external_tag, revoke_member } from "./external-members.js";
import GuestPresence from "./GuestPresence.vue";
import { member_protection, use_guest_state } from "./external-guests.js";
import { room_attention } from "./moss.js";
import { failure_dismissed, wait_ended } from "./room-seen.js";


const { view, bridge, act, is_running } = inject("discussion");
const LIVE = ["dispatched", "started"];
const ACCESS_LABELS = { runner: t('本机唤醒'), manual: t('手动接入') };
const TASK_PREVIEW_LENGTH = 90;
const room = computed(() => view.value.room);
const free = computed(() => room.value.free || {});
// A room opened for the first time holds only its directory entry until the site answers: the rail shows placeholders
// in the loaded layout instead of an empty room ("暂无成员", no host) that turns into its members a moment later (#16963).
const read = computed(() => Array.isArray(room.value.members));
// While an external user is in, the conservative mode reads every woken member as temporarily read-only, or paused
// when its software cannot be confined (external-guests.js member_protection).
const guest_state = use_guest_state(bridge, () => (view.value.access?.can_manage && !view.value.share ? room.value?.id : "")).state;
const protection_of = (member) => member_protection(guest_state.value, member, view.value.launch.room_models?.room_id === room.value.id ? view.value.launch.room_models : null);
const discussion = computed(() => ["active", "paused"].includes(room.value.session?.status));
// The open goal, if any; an ended one only leaves its end notice in the transcript.
const goal = computed(() => ["active", "paused"].includes(room.value.goal_state?.goal?.status) ? room.value.goal_state.goal : null);
// Outside a discussion the brief bar is hidden, so past briefs, consensus and discussions open from here.
const has_history = computed(() => !discussion.value && !!(room.value.host_brief?.text || room.value.state_text || room.value.discussions?.length));
const emit = defineEmits(["history", "locate", "manage"]);
// The rail is narrow: about four lines of objective show before it folds.
const GOAL_PREVIEW_LENGTH = 60;
const goal_usage = computed(() => {
  const value = goal.value;
  if (!value) return "";
  const continues = t('已续跑 {value1}{value2} 次', { value1: value.continues, value2: value.max_continues ? ` / ${value.max_continues}` : "" });
  const minutes = Math.floor((value.elapsed_seconds || 0) / 60);
  return t('{value1} · 用时 {value2}{value3}', { value1: continues, value2: format_duration(minutes), value3: value.max_minutes ? ` / ${format_duration(value.max_minutes)}` : "" });
});
// What the goal is doing now: the host may say it waits on background work or on you, which holds idle wake-ups.
const goal_phase = computed(() => {
  const value = goal.value;
  if (!value) return "";
  if (value.status !== "active") return t('已暂停');
  const until = value.phase_until ? t('，{value1} 兜底唤醒', { value1: format_clock_time(value.phase_until * 1000, { hour: "2-digit", minute: "2-digit" }) }) : "";
  if (value.phase === "pending") return t('待你确认{value1}', { value1: until || t('，等你回复') });
  if (value.phase === "waiting") return t('等待后台工作{value1}', { value1: until });
  return value.idle ? t('进行中 · 空闲，稍后唤醒主持人') : t('进行中');
});
const goal_expanded = computed({
  get: () => expanded_goals.has(room.value.id),
  set: (expanded) => expanded ? expanded_goals.add(room.value.id) : expanded_goals.delete(room.value.id),
});
const goal_dialog = ref(false);
const current_round = computed(() => discussion.value ? room.value.current_turn?.round || (room.value.completed_rounds || 0) + 1 : 0);
const host = computed(() => (free.value.members || []).find((member) => member.role === "host" && member.status === "active"));
// External members that have gone stay listed, dimmed, with why: they take no requests.
const ended_externals = computed(() => free.value.ended_externals || []);
const ENDED_REASONS = { expired: t("已到期"), left: t("对方已退出"), revoked: t("已撤销") };
const ended_reason = (member) => ENDED_REASONS[member.external?.end_reason] || t("已结束");
// Shown only while in use: sending its members away ends it, and "/" starts it again.
const workflow = computed(() => active_workflow(view.value.launch.room_models?.workflow, free.value.members));
const in_workflow = (name) => Boolean(workflow.value?.enabled && Object.values(workflow.value.members || {}).includes(name));
const invite_workflow_id = ref("");
// Without one in use, the section offers the room's choices (#15749), to whoever could pick one with "/" as well.
const can_pick_workflow = computed(() => Boolean(view.value.access?.can_manage && !room.value.archived && !view.value.share
  && (view.value.launch.available || view.value.launch.remote)));
/** 管理: the workflow page, on this room's project when it has one. */
function manage_workflows() {
  const models = view.value.launch.room_models?.room_id === room.value.id ? view.value.launch.room_models : null;
  const root = (models?.project_roots || view.value.launch.project_roots || [])[0];
  document.dispatchEvent(new CustomEvent("discuss:open-workflows", { detail: root?.id ? `project:${root.id}` : "all" }));
}
// Closing the section only hides it in this browser; the workflow keeps running. The mark is per room and cleared once
// the room's settings are read and that workflow is no longer in use, so another or a restarted workflow shows again.
const WORKFLOW_HIDDEN_PREFIX = "discuss-workflow-hidden:";
const workflow_hidden = ref(false);
watch(() => [room.value.id, view.value.launch.room_models, workflow.value?.id], ([room_id, models, workflow_id]) => {
  const key = WORKFLOW_HIDDEN_PREFIX + room_id;
  let saved = "";
  try { saved = localStorage.getItem(key) || ""; } catch { /* Treat as not hidden. */ }
  const settled = models?.room_id === room_id && !models.loading && !models.error;
  if (saved && settled && saved !== workflow_id) {
    try { localStorage.removeItem(key); } catch { /* Cleared on a later read. */ }
    saved = "";
  }
  workflow_hidden.value = Boolean(workflow_id) && saved === workflow_id;
}, { immediate: true });
function hide_workflow() {
  try { localStorage.setItem(WORKFLOW_HIDDEN_PREFIX + room.value.id, workflow.value.id); } catch { /* Shown again on the next refresh. */ }
  workflow_hidden.value = true;
}

// Rows follow the room's speaking order; members who left are listed after it.
const member_named = (name) => (free.value.members || []).find((member) => member.name === name);
const away_names = computed(() => (free.value.members || []).filter((member) => member.status === "away").map((member) => member.name));
const away_removable = computed(() => (free.value.members || []).filter((member) =>
  member.status === "away" && member.role !== "host" && !external_of(member)));
const away_remove_all_partial = computed(() => away_removable.value.length > 0 && away_removable.value.length < away_names.value.length);
const away_remove_label = computed(() => away_remove_all_partial.value
  ? t('移除 {count} 位', { count: away_removable.value.length })
  : t('全部移除'));
const away_remove_title = computed(() => away_remove_all_partial.value
  ? t('移除可批量移除的 {count} 位已离开成员（跳过主持人与外部成员）', { count: away_removable.value.length })
  : t('移除全部已离开的成员'));
const speaking_order = ref(null);
const selection = ref(null);
const selection_anchor = ref("");
const confirming_removal = ref(false);
// 换一批接手 (#40468): from the multi-select only the picked members start checked; from a heavy context every member.
const handing_over = ref(false);
const handover_preselect = ref([]);
function open_handover(members = []) {
  if (handover_blocked(view.value)) return;
  handover_preselect.value = members.filter(member => member.status === "active").map(member => member.name);
  handing_over.value = true;
}
const confirming_away_removal = ref(false);
const away_removing = ref(false);
// The member whose 移除 from its menu waits for confirmation.
const removing_member = ref(null);
/** Titles of the 移除 confirmation: an external member's seat is removed, or its access revoked. */
function removal_title(member) {
  if (!member) return "";
  const name = bridge.display_name(member.name);
  if (!external_of(member)) return t("移除 {name}？", { name });
  return external_of(member).pending ? t("移除 {name} 的席位？", { name }) : t("撤销 {name} 的授权？", { name });
}
function removal_description(member) {
  if (!member || !external_of(member)) return t("该成员将移出房间名单。");
  return external_of(member).pending ? t("邀请链接将失效，席位移出房间名单。") : t("对方之后的请求都会被拒绝。");
}
function confirm_member_removal() {
  const member = removing_member.value;
  removing_member.value = null;
  if (!member) return;
  if (external_of(member)) revoke_member(bridge, act, member);
  else act("change_member", { member_id: member.id, name: member.name, action: "remove" });
}
const presence_pending = ref(null);
const selected_members = computed(() => (free.value.members || []).filter(member =>
  selection.value?.has(member.name) && !selection_blocked(member)));
const can_select = computed(() => view.value.access?.can_manage && !room.value.archived);

function selection_blocked(member) {
  if (!member) return t("成员不可用");
  if (external_of(member)) return t("外部成员请通过成员菜单撤销授权");
  return "";
}
function start_selection() {
  if (!can_select.value || selection.value) return;
  menu_open.value = "";
  card_close();
  selection.value = new Set();
}
const selectable_names = computed(() => (speaking_order.value?.visible_names || [])
  .filter(name => !selection_blocked(member_named(name))));
const all_selected = computed(() => selectable_names.value.every(name => selection.value?.has(name)));
function select_all() {
  for (const name of selectable_names.value) selection.value.add(name);
  selection_anchor.value = "";
}
function toggle_selected_member(name) {
  if (!selection.value || presence_pending.value === selection.value) return;
  const member = member_named(name);
  if (!member || selection_blocked(member)) return;
  if (selection.value.has(name)) selection.value.delete(name);
  else selection.value.add(name);
  selection_anchor.value = name;
}
function select_member_range(name) {
  if (!selection.value || presence_pending.value === selection.value) return;
  const member = member_named(name);
  if (!member || selection_blocked(member)) return;
  const order = speaking_order.value?.visible_names || [];
  const anchor = selection_anchor.value;
  const from = anchor ? order.indexOf(anchor) : -1;
  const to = order.indexOf(name);
  if (from < 0 || to < 0) return toggle_selected_member(name);
  const should_select = selection.value.has(anchor);
  const [start, end] = from < to ? [from, to] : [to, from];
  for (let i = start; i <= end; i += 1) {
    const current = member_named(order[i]);
    if (!current || selection_blocked(current)) continue;
    if (should_select) selection.value.add(current.name);
    else selection.value.delete(current.name);
  }
}
function select_member_checkbox(name, event) {
  if (event.shiftKey && selection_anchor.value) select_member_range(name);
  else toggle_selected_member(name);
  // Shift may keep the clicked endpoint selected even after the native checkbox toggled.
  event.target.checked = selection.value.has(name);
}
/** A modified row click starts selection without changing the ordinary row or menu actions. */
function select_order_member(name, event) {
  if ((event.ctrlKey || event.metaKey || event.shiftKey) && can_select.value) {
    event.preventDefault();
    const reason = selection_blocked(member_named(name));
    if (reason) return bridge.notify("warning", reason);
    const already_selecting = Boolean(selection.value);
    if (!already_selecting) start_selection();
    if (event.shiftKey && already_selecting && selection_anchor.value) return select_member_range(name);
    return toggle_selected_member(name);
  }
  if (selection.value) toggle_selected_member(name);
  else tap_member(name);
}
function enter_order_member(name, event) {
  if (!selection.value) card_enter(name, event);
}
function stop_selection() {
  selection.value = null;
  selection_anchor.value = "";
  confirming_removal.value = false;
  confirming_away_removal.value = false;
}
function selection_escape(event) {
  if (event.key !== "Escape" || event.defaultPrevented || !selection.value || confirming_removal.value || menu_open.value) return;
  if (event.target?.closest?.('input:not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
  // Menus and dialogs may be teleported outside the board, but still get the first Escape.
  if (document.querySelector(':is([role="menu"], [role="dialog"], [role="alertdialog"]):not([data-state="closed"])')) return;
  event.preventDefault();
  event.stopPropagation();
  stop_selection();
}
watch(selection, selecting => {
  if (selecting) window.addEventListener("keydown", selection_escape, true);
  else window.removeEventListener("keydown", selection_escape, true);
});
onBeforeUnmount(() => window.removeEventListener("keydown", selection_escape, true));
watch(() => room.value.id, stop_selection);
watch(can_select, allowed => { if (!allowed) stop_selection(); });

async function change_selected_presence(action) {
  const current = selection.value;
  if (!current || presence_pending.value === current || !selected_members.value.length) return;
  if (action === "away" && selected_members.value.every(member => member.status === "away")) return;
  presence_pending.value = current;
  try {
    const saved = await act("change_members_presence", { action, members: selected_members.value });
    if (saved && selection.value === current) stop_selection();
  } finally {
    if (presence_pending.value === current) presence_pending.value = null;
  }
}

async function remove_away_members() {
  const targets = away_removable.value;
  if (away_removing.value || !targets.length) return;
  away_removing.value = true;
  try {
    await act("change_members_presence", { action: "remove", members: targets });
  } finally {
    away_removing.value = false;
  }
}

// The room resends its conflicts on every refresh. Only pairs that appear while the page is open are announced:
// conflicts already there on the first read were handed to the host as a room notice when they happened.
/** Status dot colour, matching the discussion progress board. */
const unregistered = awaiting_member;
const service_issue = computed(() => local_service_issue(view.value.launch));
function service_blocked(member) {
  return Boolean(service_issue.value && member.pending && member.access === "runner"
    && !LIVE.includes(member.execution?.status) && !member.held_until);
}
function member_adapter(member) {
  const models = view.value.launch.room_models;
  const saved = models?.room_id === room.value.id ? models?.participants?.[member.name]?.adapter : "";
  return saved || member.adapter || "";
}
function member_software_disabled(member) {
  const adapter = member_adapter(member);
  return Boolean(adapter && adapter !== "api" && (view.value.launch.disabled_software || []).includes(adapter));
}
function member_tone(member) {
  if (member.status === "away") return "neutral";
  if (member_software_disabled(member) && !LIVE.includes(member.execution?.status)) return "warning";
  // An external member that ended or expired is inert; one whose computer refused the last request needs a look.
  const external = external_of(member);
  if (external && (external.ended || (external.expires_at && external.expires_at <= clock.value))) return "neutral";
  if (external_declined.value.has(member.id) && !busy(member)) return "warning";
  if (unregistered(member) || protection_of(member)?.paused) return "warning";
  if (member.pending && member.adopt_error) return "error";
  if (service_blocked(member)) return "error";
  // Answers are still accepted in the grace period: amber like the card, red only once it fails.
  if (member.execution?.stale) return "warning";
  if (member.held_until) return "warning";
  if (busy(member)) return member.pending && !LIVE.includes(member.execution?.status) ? "warning" : "primary";
  return member.execution?.status === "failed" ? "error" : "neutral";
}

/** One line per member: live execution, queued requests, its place in a one-after-another queue, or the last outcome. */
function member_status(member, state) {
  if (external_of(member)?.ended) return t('已结束：不能再领取请求或读取文件');
  if (external_of(member) && external_of(member).expires_at && external_of(member).expires_at <= clock.value) return t('已到期：不能再领取请求或读取文件');
  if (member.status === "away") return t('已离开：不会被唤醒，可请回');
  const held = protection_of(member);
  if (held?.paused) return held.order ? t('暂停接单：订单房间按保守档运行，{reason}', { reason: held.reason }) : t('暂停接单：外部用户在场，{reason}', { reason: held.reason });
  if (unregistered(member)) return member.access === 'external' ? t('待签到') : t('待注册');
  const execution = member.execution;
  if (execution && LIVE.includes(execution.status)) return execution.stale ? t('等待接入程序续租') : t('正在处理');
  if (member_software_disabled(member)) return t('已停用');
  // Out of quota: nothing is delivered until the reset, except that the owner's next message to it is tried at once.
  if (member.quota_until) return t('额度已用尽，预计 {value1} 恢复；给它发新消息会立即再试', { value1: format_clock_time(member.quota_until * 1000, { hour: "2-digit", minute: "2-digit" }) });
  // Voided in a window or App the runner cannot stop: that turn may still run, so new messages wait for it.
  if (member.held_until) return t('{value1}，等待结束确认或迟到回答；{value2}最晚 {value3} 送达', { value1: execution?.stop_result === "unconfirmed" ? t('上一轮停止未确认') : t('上一轮已作废，可能仍在生成'), value2: member.pending ? t('{value1} 条新消息', { value1: member.pending }) : t('新消息'), value3: short_clock_time(member.held_until * 1000) });
  if (member.pending && member.adopt_error) return t('无法投递 {value1} 条', { value1: member.pending });
  if (service_blocked(member)) return t('{reason} · {count} 条', { reason: service_issue.value.short, count: member.pending });
  if (member.pending) return t('待投递 {value1} 条', { value1: member.pending });
  if (external_declined.value.has(member.id)) return t('对方未同意');
  if (state === "queued") return discussion.value ? t('本轮排队') : t('等待依次发言');
  if (execution?.status === "failed") return t('执行失败');
  return !execution && member.access === "manual" ? t('已注册') : t('空闲');
}

/**
 * The quiet line beside a name: a woken CLI shows only its model and effort, since being woken here is the usual case;
 * API, manual and web members also say how they take part; one that can make images names its image model too. The crown already marks the host.
 */
function member_tag(member, brief = true) {
  // An external member's tag sits on its own line below (member_setup): beside a name like "DeepSeek-ext" it would be cut.
  if (external_of(member)) return "";
  if (member.access !== "runner") return ACCESS_LABELS[member.access];
  return [member.adapter === "api" ? "API" : "", member_model(member, brief)].filter(Boolean).join(" · ");
}

function member_effort(member) {
  if (member?.access !== "runner") return "";
  const saved = view.value.launch.room_models;
  const profile = saved?.room_id === room.value.id ? saved.participants?.[member.name] : null;
  return profile ? (profile.actual_effort || profile.effort || profile.default_effort || "") : "";
}
const is_persistent_member = member => member_effort(member) === PERSISTENT_EFFORT;

/** Only woken members have a model the site knows; others choose it in their own chat. The one-line tag beside the name stays brief. */
function member_model(member, brief = false) {
  return member.access === "runner" ? bridge.participant_model(member.name, room.value, view.value.launch.room_models, brief) : "";
}

/** Session and project files of a woken member, e.g. "借用会话 · 可写"; web members only read. */
function member_setup(member) {
  // The line below the name wraps, so "外部 · 只读文件 · 剩 56 分" stays whole at the rail's default 280px.
  if (external_of(member)?.pending) return "";
  if (external_of(member)) return external_tag(member, clock.value);
  const session = member.access === "runner" ? (member.session_mode === "borrowed" ? t('借用会话') : t('独立会话')) : "";
  const held = protection_of(member);
  const files = held && !held.paused ? t('临时只读') : bridge.participant_files(member.name, room.value, view.value.launch.room_models);
  return [session, files].filter(Boolean).join(" · ");
}

/** Ways to let a stopped chain run on: what the host asked for, else one more round or as many as the room's limit. */
const continue_choices = computed(() => status.value.asked_rounds ? [...new Set([status.value.asked_rounds, 1])]
  : [...new Set([1, free.value.max_rounds || 1])]);
const continue_actions = computed(() => {
  const { continue_chain: chain_id, asked_rounds } = status.value;
  return continue_choices.value.map(rounds => ({
    label: rounds === asked_rounds ? t('批准 {value1} 轮', { value1: rounds }) : t('继续 {value1} 轮', { value1: rounds }),
    onSelect: () => continue_chain(chain_id, rounds),
  }));
});
const continuing = ref(0);
async function continue_chain(chain_id, rounds) {
  continuing.value = rounds;
  try { await bridge.continue_chain(chain_id, rounds); } catch { /* The controller shows the error as a toast. */ }
  finally { continuing.value = 0; }
}

const status = computed(() => {
  if (room.value.archived) return { tone: "neutral", title: t('已存档'), detail: t('房间已存档；恢复后才能继续协作') };
  if (!read.value) return { tone: "neutral", title: "", detail: "" };
  const working = (free.value.members || []).filter(busy);
  if (working.some((member) => member.execution?.stale)) return { tone: "warning", title: t('等待接入程序续租'), can_stop: true };
  const undeliverable = working.find((member) => member.pending && member.adopt_error && !LIVE.includes(member.execution?.status));
  if (undeliverable) return { tone: "error", title: t('无法投递'), detail: t('{value1} 的消息未送达，原因见对话区', { value1: bridge.display_name(undeliverable.name) }) };
  if (working.length && working.every(service_blocked)) {
    return { tone: "error", title: service_issue.value.short, detail: service_issue.value.detail };
  }
  const latest_chain = latest_chain_id.value;
  if (working.length) return { tone: "primary", title: t('处理中'), can_stop: true, detail:
    working.map((member) => `${bridge.display_name(member.name)} ${LIVE.includes(member.execution?.status) ? t('正在处理') : member.held_until ? t('等上一轮结束') : t('待投递 {value1} 条', { value1: member.pending })}`).join(" · ") };
  const halted = (free.value.halted_chains || []).find((chain) => chain.chain_id === latest_chain);
  if (halted?.reason === "budget" && halted.asked_rounds) return { tone: "warning", title: t('主持人申请轮数'), continue_chain: latest_chain,
    asked_rounds: halted.asked_rounds, detail: t('申请再给 {value1} 轮：{value2}。批准即发出暂存的派活；发新消息则重新开始', { value1: halted.asked_rounds, value2: halted.asked_reason }) };
  if (halted?.reason === "budget") return { tone: "warning", title: t('任务链已停'), continue_chain: latest_chain,
    detail: t('任务链轮数已用完。继续可增加轮数，并发出暂存的派活（如有）。发新消息则重新开始') };
  if (halted) return { tone: "error", title: t('任务链已停'), detail: t('派出的成员都失败了；发新消息即重新开始') };
  if (!(free.value.members || []).length) return { tone: "neutral", title: t('暂无成员'), detail: t('在下方邀请 AI 加入') };
  const idle_detail = host.value
    ? t('消息默认交给 {value1}；@ 其他成员让它们发言', { value1: bridge.display_name(host.value.name) }) : t('没有主持人：消息只作留言');
  const entry = Object.hasOwn(room.value || {}, "attention")
    ? room.value : (view.value.rooms || []).find((item) => item.id === room.value?.id) || room.value;
  const own = entry && room_attention(entry, false);
  if ((own?.kind === "awaiting" && !wait_ended(entry)) || own?.kind === "waiting_user") {
    return { tone: "warning", title: own.label, detail: idle_detail };
  }
  if (own?.kind === "failed" && !failure_dismissed(entry)) {
    return { tone: "error", title: t('执行失败'), detail: idle_detail };
  }
  return { tone: "neutral", title: t('空闲'), detail: idle_detail };
});

/** Requests on messages the user has not retracted or rewound; the rest no longer count as work. */
const live_requests = computed(() => {
  const withdrawn = new Set((room.value.withdrawals || []).map((item) => item.message_id));
  return (free.value.requests || []).filter((request) => !withdrawn.has(request.message_id));
});

const latest_chain_id = computed(() => Math.max(0, ...(free.value.requests || []).map((request) => request.chain_id)));
const latest_rounds = computed(() => (free.value.chain_rounds || []).find((chain) => chain.chain_id === latest_chain_id.value) || null);

/** How far the latest chain got against the room's chain limit, while it runs or after it stopped there; it says when the room stops by itself. */
const rounds_meter = computed(() => {
  const rounds = latest_rounds.value;
  if (!rounds || !(status.value.title === t('处理中') || status.value.continue_chain)) return null;
  if (rounds.allowed == null) return { text: t('第 {value1} 轮 · 不限', { value1: rounds.used }), ratio: null };
  const used = Math.min(rounds.used, rounds.allowed);
  return { text: t('{value1} / {value2} 轮', { value1: used, value2: rounds.allowed }), ratio: used / rounds.allowed };
});

/** The user message behind the newest unfinished request, so the rail says what the room is working on; none once all are answered. */
const task = computed(() => {
  const request = live_requests.value.filter((item) => item.created_by === "user" && ["pending", "delivering"].includes(item.status)).at(-1);
  if (!request) return "";
  const message = (view.value.messages || []).find((item) => item.id === request.message_id);
  // A goal wake-up is not a task of its own; the goal section already says what the host is pursuing.
  if (message?.source === "goal") return "";
  // Blank lines between paragraphs only waste the narrow rail (user 2026-11-25, #10825).
  return message ? message.text.trim().replace(/\n\s*\n+/g, "\n") : `#${request.message_id}`;
});
const task_expanded = computed({
  get: () => expanded_tasks.has(room.value.id),
  set: (expanded) => expanded ? expanded_tasks.add(room.value.id) : expanded_tasks.delete(room.value.id),
});
watch(() => room.value.id, () => { task_expanded.value = false; });

const member_speed_tier = member => bridge.participant_speed_tier(member.name, room.value, view.value.launch.room_models);

/**
 * Everything one speaking-order row shows or its menu offers, as one string, so a row re-renders only when it changes
 * rather than on every view publish (each of which rebuilds the menu items and avatar props).
 */
function member_rows({ name, state }) {
  const member = member_named(name);
  if (!member) return [];
  const models = model_menu(member);
  const profile = view.value.launch.room_models?.participants?.[member.name];
  const identity = bridge.identities[member.name];
  const key = JSON.stringify([room.value.id, member, state, discussion.value, member_tag(member), member_quota(view.value, member.name), member_setup(member), member_model(member),
    bridge.participant_session_hint(member.name, room.value, view.value.launch.room_models), bridge.display_name(member.name),
    room.value.descriptions?.[member.name], can_describe.value, external_declined.value.has(member.id), external_of(member) && Math.floor(clock.value / CLOCK_TICK_MS), in_workflow(member.name) && workflow.value.label, identity?.icon, identity?.initials, identity?.style,
    view.value.access, room.value.session?.status, view.value.launch.available, protection_of(member), member_speed_tier(member),
    profile?.service_tier, profile?.adapter, profile?.own_project, profile?.project_access, profile?.ask_on_exceed, can_select.value, models]);
  return [{ member, key, models }];
}

/**
 * The member's project files as a submenu, so the owner switches them from the rail without opening 成员与设置
 * (user 2026-11-26, #13173); the same rules as that page's switch decide whether it can change.
 */
function access_menu(member, batch = false) {
  const saved = view.value.launch.room_models?.room_id === room.value.id ? view.value.launch.room_models : null;
  const held = protection_of(member);
  const files = project_files(member, saved, view.value, held);
  // Overridden by the conservative mode: the entry stays, greyed, saying why, so nothing here seems to change it.
  if (held) return [{ label: t("项目权限：{state}", { state: files.text }), icon: "i-lucide-folder-lock", disabled: true }];
  if (!files.value) return batch ? [{ disabled: true, description: files.hint }] : [];
  const profile = saved.participants[member.name];
  const adapter = profile.adapter;
  return [{ label: t("项目权限"), icon: "i-lucide-folder-lock", disabled: !files.editable,
    ...(!files.editable && files.hint ? { description: files.hint } : {}),
    children: access_choices(adapter, bridge.full_only_hint?.(adapter), bridge.restricted_access_hint(profile)).map((option) => {
      // The observer seat holds only a read-only member that never asks for more; the website refuses raising it.
      const observer_locked = Boolean(member.observer && (option.base !== "read" || option.ask));
      const disabled = Boolean(option.disabled || observer_locked);
      const reason = observer_locked
        ? t("旁观席成员只能只读，撤下旁观席后再调高")
        : option.disabled && option.hint ? t(option.hint) : undefined;
      return {
        type: "checkbox", value: option.key, slot: "access", label: t(option.label), checked: access_choice_checked(option, files.value, files.ask), disabled,
        title: reason || (option.hint ? t(option.hint) : undefined),
        onSelect: () => batch ? bridge.set_member_access({ name: member.name, project_access: option.base, ask_on_exceed: option.ask })
          : !disabled && switch_access(member, files, option),
      };
    }) }];
}

/** Switch one member's project files and ask flag; the change applies from its next request and keeps its session. */
async function switch_access(member, files, option) {
  if (access_choice_checked(option, files.value, files.ask)) return;
  try {
    if (!await bridge.set_member_access({ name: member.name, project_access: option.base, ask_on_exceed: option.ask })) return;
    bridge.notify("info", t("{name} 已改为{access}，下次处理请求起生效。", { name: bridge.display_name(member.name), access: t(option.label) }));
  } catch (error) { bridge.notify("error", error.message); }
}

/** Load the shared catalog only when the row menu opens. */
function load_member_model_menu(member, open) {
  if (!open) return;
  const targets = selection.value?.has(member.name) ? selected_members.value : [member];
  for (const target of targets) load_model_catalog(target);
}
function load_model_catalog(member) {
  const { draft, typed, reason } = member_model_settings(member, view.value, bridge);
  if (!reason && !typed) bridge.load_launch_models(member.name, false, draft);
}

/** Keep both shortcuts in place when the current settings cannot be changed. */
function model_menu(member, batch = false) {
  const { draft, typed, reason } = member_model_settings(member, view.value, bridge);
  const state = !reason && bridge.launch_model_state(member.name, view.value.launch, draft);
  const items = batch && draft?.api_group ? api_model_choices(draft) : state?.items || [];
  const has_models = items.some(item => item.value !== "__default__" && !item.disabled);
  const unavailable = state?.loading ? t("正在读取软件模型列表…") : state?.error;
  const model_reason = reason || (!has_models && (unavailable || (typed
    ? t("在房间页输入模型 ID。") : t("尚未读取此软件的模型列表"))));
  const efforts = state ? member_efforts(draft, state) : [];
  const effort_reason = reason || (!efforts.length && (state?.effort_supported === false ? t("此软件不支持")
    : (unavailable || t("所选模型不支持"))));
  const save = next => batch
    ? bridge.set_member_model({ name: member.name, model: next.model, effort: next.effort, service_tier: next.service_tier })
    : save_member_model(bridge, member.name, next, view);
  return [
    choice_submenu(t("模型"), "i-lucide-cpu", model_reason, items, draft?.model || "__default__",
      value => save(pick_member_model(member.name, draft, value, view.value.launch, bridge))),
    choice_submenu(t("思考强度"), "i-lucide-brain", effort_reason, efforts, draft?.effort || "",
      effort => save({ ...draft, effort })),
    ...speed_menu(draft, state, reason || unavailable, save),
  ];
}

/**
 * 速度 below 思考强度 (#23634), only for software whose profile declares speed tiers, so other members get no greyed row;
 * its tiers are the ones the room page's switch offers.
 */
function speed_menu(draft, state, reason, save) {
  if (!adapter_profile(draft?.adapter)?.service_tiers?.length) return [];
  const items = (state?.service_tier_items || []).map(({ hint, ...item }) => item);
  return [choice_submenu(t("速度"), "i-lucide-gauge", reason || (!items.length && t("尚未读取此软件的模型列表")), items,
    draft.service_tier || "__default__", value => save({ ...draft, service_tier: value === "__default__" ? "" : value }))];
}

/** Build a project-access-style submenu with a single checked choice. */
function choice_submenu(label, icon, reason, items, current, select) {
  const children = [];
  for (const item of items) {
    if (item.separator) children.push({ type: "separator" });
    children.push({ type: "checkbox", value: item.value, label: item.label, checked: item.value === current,
      disabled: item.disabled, description: item.hint, onSelect: () => item.value !== current && select(item.value) });
  }
  return { label, icon, disabled: Boolean(reason), description: reason || undefined, children };
}

/** API menus offer known IDs from this source without querying the provider. */
function api_model_choices(draft) {
  const profiles = Object.values(view.value.launch.room_models.participants);
  const ids = profiles.filter(item => item.api_group === draft.api_group).map(item => item.model);
  return [...new Set([...(draft.suggested_models || []), ...ids.filter(Boolean)])].map(value => ({ label: value, value }));
}

async function save_batch(members, entries, label, model_setting) {
  const names = members.map(member => bridge.display_name(member.name));
  const room_id = room.value.id;
  const failures = [], pending = [];
  // All members share the same non-waiting configuration-edit lock on the runner.
  for (const [index, item] of entries.entries()) {
    if (room.value?.id !== room_id) return;
    if (item.checked) continue;
    try {
      if (!await item.onSelect()) {
        failures.push(names[index]);
        continue;
      }
      const models = view.value.launch.room_models;
      if (model_setting && models?.room_id === room_id && models.participants?.[members[index].name]?.model_pending === "window")
        pending.push(names[index]);
    } catch (error) {
      failures.push(t("{name}（{reason}）", { name: names[index], reason: error.message }));
    }
  }
  if (room.value?.id !== room_id) return;
  if (failures.length) bridge.notify("error", t("以下成员未能更新{setting}：{names}", { setting: label, names: failures.join(", ") }));
  else bridge.notify("info", t("已为 {count} 位成员设置{setting}", { count: members.length, setting: label }));
  if (pending.length) bridge.notify("warning", t("以下成员仍使用已打开窗口的模型：{names}", { names: pending.join(", ") }));
}

function batch_setting(members, menus, source_reason, fallback) {
  const first = fallback || menus.find(menu => menu?.label);
  const { label, icon } = first;
  const blocked = menus.find(menu => menu?.disabled);
  const description = source_reason || (blocked && (blocked.description || blocked.label)) ||
    (menus.some(menu => !menu?.children?.length) && t("部分所选成员不支持此选项"));
  if (description) return { label, icon, disabled: true, description };
  const children = shared_choices(menus, entries => save_batch(members, entries, label, !fallback));
  if (children.every(item => item.disabled)) return { label, icon, disabled: true, description: t("所选成员没有共同支持的选项") };
  return { label, icon, children };
}

const batch_menu = computed(() => {
  const members = selected_members.value;
  if (!members.length) return [];
  const drafts = members.map(member => member_model_settings(member, view.value, bridge).draft);
  const reason = same_model_source(drafts) ? "" : t("需使用同一软件，API 成员需使用同一配置");
  const models = members.map(member => model_menu(member, true));
  const settings = models[0].slice(0, 2).map((_, index) => batch_setting(members, models.map(menu => menu[index]), reason));
  if (models.some(menu => menu[2])) settings.push(batch_setting(members, models.map(menu => menu[2]), reason));
  settings.push(batch_setting(members, members.map(member => access_menu(member, true)[0]), "",
    { label: t("项目权限"), icon: "i-lucide-folder-lock" }));
  const presence = { disabled: presence_pending.value === selection.value };
  const all_away = members.every(member => member.status === "away");
  const away_item = all_away
    ? { disabled: true, description: t("所选成员已全部离开") }
    : presence;
  return [[{ type: "label", label: t("已选 {count} 位", { count: members.length }) }], settings,
    [...(handover_offered(view.value) ? [{ label: t("任务交接"), icon: "i-lucide-refresh-cw", disabled: Boolean(handover_blocked(view.value)),
      description: handover_blocked(view.value) || undefined, onSelect: () => open_handover(members) }] : []),
      { ...away_item, label: t("离开"), icon: "i-lucide-log-out", onSelect: () => change_selected_presence("away") },
      { ...presence, label: t("移除"), icon: "i-lucide-trash-2", color: "error", onSelect: () => { confirming_removal.value = true; } }]];
});

/**
 * The row's menu ("…", right-click, and a tap on the row on a touch screen), led by locating the latest speech: a click
 * on the row no longer does it (user 2026-11-25, #10558). A touch screen has no hover card, so the menu also carries
 * what only the card showed: the description, read-only on top (user 2026-11-25, #11353). The member's own prompt is
 * set in 成员与设置 with its model and access (user 2026-11-26, #13067). Groups (#23063): looking, this member's
 * settings, its place in the room (停止 first, so the rest stay put when it is idle), joining from another window
 * (folded into 手动接入 › for a local member; an external member keeps its entries flat), and removal alone at the bottom.
 */
function strip_disabled_descriptions(items) {
  return items.map((item) => {
    const children = item.children ? strip_disabled_descriptions(item.children) : undefined;
    if (!item.disabled) return children ? { ...item, children } : item;
    const { description, ...rest } = item;
    const title = rest.title || description || undefined;
    return { ...rest, ...(title ? { title } : {}), ...(children ? { children } : {}) };
  });
}

function member_menu(member, models) {
  if (selection.value?.has(member.name)) return batch_menu.value.map(strip_disabled_descriptions);
  const locate = { label: t("定位最新发言"), icon: "i-lucide-locate-fixed", onSelect: () => locate_member(member.name) };
  const select = { label: t("多选"), icon: "i-lucide-list-checks", onSelect: start_selection };
  const description = !can_hover && room.value.descriptions?.[member.name];
  const actions = member_actions(member, { view: view.value, act, describe,
    external: (target) => { external_member.value = target; external_reinvite.value = false; external_open.value = true; },
    revoke: (target) => { removing_member.value = target; },
    confirm_remove: (target) => { removing_member.value = target; },
    copy_link: async (target) => { if (await copy_seat_link(bridge, room.value.id, target.id)) bridge.notify("info", t("已复制邀请链接")); } }).flat();
  const rail = (group) => actions.filter((item) => item.rail === group);
  const join = rail("join");
  return [...(description ? [[{ type: "label", label: description, class: "pb-menu-description" }]] : []),
    [locate, ...(can_select.value ? [select] : [])],
    [...models, ...access_menu(member), ...rail("settings")],
    rail("place"),
    external_of(member) || !join.length ? join : [{ label: t("手动接入"), icon: "i-lucide-plug", children: join }],
    rail("removal")].filter((group) => group.length).map(strip_disabled_descriptions);
}

const inviting = ref(false);
// The external member whose dialog is open.
const external_member = ref(null), external_open = ref(false), external_reinvite = ref(false);
// Remaining times count down on the rail; a minute is fine-grained enough for "剩余 N 分钟".
const CLOCK_TICK_MS = 30_000;
const clock = ref(Date.now());
const clock_timer = setInterval(() => { clock.value = Date.now(); }, CLOCK_TICK_MS);
onBeforeUnmount(() => clearInterval(clock_timer));
/** External members whose latest request their computer turned down or let time out. */
const external_declined = computed(() => {
  const latest = new Map();
  for (const request of free.value.requests || []) latest.set(request.member_id, request);
  return new Set([...latest].filter(([, request]) => declined(request)).map(([id]) => id));
});
// The member whose description is open for editing; the scheduler and the host read it from the room.
const describing = ref(""), describing_saving = ref(false);
// Where the editor floats: beside the rail when there is room, else centred as a dialog.
const describing_anchor = ref(null);
const board = ref(null);
const can_describe = computed(() => Boolean(view.value.access?.can_manage));
const ANCHORED_WIDTH = 420, ANCHORED_HEIGHT = 560, ANCHOR_GAP = 8, ANCHOR_MARGIN = 16;

/** Open the name and description editor of one member. */
function describe(name) {
  describing_anchor.value = anchor_of(name);
  describing.value = name;
}

/** Where the editor floats for a member's row: left of the rail, level with the row; none in the drawer or a narrow window. */
function anchor_of(name) {
  const row = board.value?.querySelector(`[data-member="${CSS.escape(name)}"]`);
  if (!row || board.value.closest(".progress-drawer")) return null;
  const rail = board.value.getBoundingClientRect();
  if (rail.left - ANCHOR_GAP - ANCHOR_MARGIN < ANCHORED_WIDTH) return null;
  const top = Math.max(ANCHOR_MARGIN, Math.min(row.getBoundingClientRect().top - ANCHOR_MARGIN, window.innerHeight - ANCHORED_HEIGHT));
  return { top, right: window.innerWidth - rail.left + ANCHOR_GAP, width: ANCHORED_WIDTH };
}
watch(() => room.value.id, () => { inviting.value = false; describing.value = ""; });

/** Save one member's description in this room, and optionally as its platform's default for later rooms. */
async function save_description({ text, label, as_template }) {
  describing_saving.value = true;
  try {
    await bridge.describe_member(describing.value, text, label);
    if (as_template) bridge.save_description_template(describing.value, text);
    describing.value = "";
  } catch { /* The controller shows the error as a toast. */ }
  finally { describing_saving.value = false; }
}

/**
 * Pointing at a member's row floats its card left of the rail: who it is, how it takes part and its description, which
 * the rail has no line for (2026-11-21). Mouse only; it stays while the pointer moves into it, as the execution
 * timeline's detail card does, and a press on the row (rename, drag, menu) puts it away.
 */
const can_hover = typeof window !== "undefined" && window.matchMedia?.("(hover: hover) and (pointer: fine)").matches === true;
const CARD_WIDTH = 320, CARD_OPEN_MS = 120, CARD_CLOSE_MS = 200;
const card = ref(null), card_element = ref(null);
const card_member = computed(() => card.value && member_named(card.value.name));
let card_timer = 0;

/** Open the card beside a row after a short rest; with a card already open it follows the pointer at once. */
function card_enter(name, event) {
  if (!can_hover || describing.value) return;
  clearTimeout(card_timer);
  if (card.value?.name === name) return;
  const row = event.currentTarget;
  const show = async () => {
    const rail = board.value?.getBoundingClientRect();
    if (!rail || board.value.closest(".progress-drawer") || rail.left - ANCHOR_GAP - ANCHOR_MARGIN < CARD_WIDTH) return;
    const dpr = window.devicePixelRatio || 1;
    const snap = value => Math.round(value * dpr) / dpr;
    card.value = { name, top: snap(row.getBoundingClientRect().top), right: window.innerWidth - snap(rail.left - ANCHOR_GAP) };
    await nextTick();
    // Keep the whole card on screen.
    if (card.value?.name === name) card.value.top = snap(Math.max(ANCHOR_MARGIN, Math.min(card.value.top, window.innerHeight - (card_element.value?.offsetHeight || 0) - ANCHOR_MARGIN)));
  };
  if (card.value) show();
  else card_timer = setTimeout(show, CARD_OPEN_MS);
}
function card_leave() {
  clearTimeout(card_timer);
  card_timer = setTimeout(() => { card.value = null; }, CARD_CLOSE_MS);
}
function card_keep() { clearTimeout(card_timer); }
function card_close() {
  clearTimeout(card_timer);
  card.value = null;
}
function card_edit() {
  const { name } = card.value;
  card_close();
  describe(name);
}
// Chromium can send a final click on the row (including its "…" button) after a touch long press.
// The context trigger already opened its menu for that gesture.
function guard_context_click(event) {
  if (event.currentTarget.dataset.state !== "open") return;
  event.preventDefault();
  event.stopPropagation();
}
// The member whose row menu a tap opened on a touch screen.
const menu_open = ref("");
function toggle_member_menu(member, open) {
  menu_open.value = open ? member.name : "";
  load_member_model_menu(member, open);
}
/**
 * A tap on a member row opens the row's "…" menu on a touch screen, where there is no hover card; the separate tap card
 * was as wide as the phone and repeated the menu's actions (user 2026-11-25, #11349). With a mouse a click does
 * nothing, so a stray click never moves the reading position (user 2026-11-25, #10558).
 */
function tap_member(name) {
  if (can_hover || describing.value) return;
  const member = member_named(name);
  if (member) toggle_member_menu(member, true);
}
/** Jump the transcript to this member's latest speech or ongoing execution. */
function locate_member(name) {
  card_close();
  emit("locate", name);
}
function select_ended(name, event) {
  if (event.defaultPrevented || event.target.closest?.("button, a")) return;
  locate_member(name);
}
watch(() => room.value.id, () => { menu_open.value = ""; card_close(); });
onBeforeUnmount(card_close);

/** The host's timed check-in, when it set one. */
const checkin = computed(() => room.value.free?.host_checkin || null);

const starting = ref(false);
/** A discussion needs an AI host the local service wakes. */
const can_start = computed(() => Boolean(host.value && host.value.access === "runner") && view.value.launch.available);
watch(() => room.value.id, () => { starting.value = false; });

</script>

<template>
  <div ref="board" class="progress-board is-docked free-board">
    <header class="pb-header"><strong>{{ discussion ? t('讨论进度') : t('房间') }}</strong><span class="pb-mode"><USkeleton v-if="!read" class="inline-block h-3 w-16 align-middle" />{{ !read ? "" : host ? t('{value1} 主持', { value1: bridge.display_name(host.name) }) : t('无主持人') }}</span></header>
    <GuestPresence variant="rail" />
    <ProgressBoard v-if="discussion" />
    <section v-else class="pb-status" :class="`is-${status.tone}`" :aria-label="t('房间状态')">
      <div class="pb-status-line"><span class="pb-dot"></span>
        <UPopover :content="{ side: 'bottom', align: 'start', sideOffset: 6, collisionPadding: 12 }">
          <button type="button" class="pb-status-trigger" :title="status.detail || status.title"><strong role="status"><USkeleton v-if="!read" class="inline-block h-3 w-10 align-middle" />{{ status.title }}</strong><UIcon name="i-lucide-chevron-down" aria-hidden="true" /></button>
          <template #content>
            <div class="pb-status-popover">
              <p class="pb-popover-note">{{ status.detail || status.title }}</p>
              <UButton v-if="room.archived && view.access?.can_manage" :label="t('销毁房间')" icon="i-lucide-flame" size="xs" color="error" variant="soft" class="pb-destroy-room" @click="emit('manage', { room, action: 'delete' })" />
              <div v-if="rounds_meter" class="pb-meter pb-rounds" :class="{ 'is-warning': status.tone === 'warning' }" :title="t('主持人连续派活的轮数；到上限自动停下，可继续')">
                <div class="pb-meter-label"><span>{{ t('连续派活') }}</span><b>{{ rounds_meter.text }}</b></div>
                <div v-if="rounds_meter.ratio != null" class="pb-bar"><i :style="{ width: `${Math.round(rounds_meter.ratio * 100)}%` }"></i></div>
              </div>
              <div v-if="checkin" class="pb-checkin" :title="t('主持人给自己设的定时检查：房间空闲时也按间隔唤醒，每次用一轮，轮数用完自动关闭')">
                <span>{{ checkin.once
                  ? (checkin.cancel_on === 'any'
                    ? t('定时检查 · {value1} 秒后一次（有动态取消）· {value2}', { value1: checkin.seconds, value2: short_clock_time(checkin.due_at * 1000) })
                    : t('定时检查 · {value1} 秒后一次 · {value2}', { value1: checkin.seconds, value2: short_clock_time(checkin.due_at * 1000) }))
                  : t('定时检查 · 每 {value1} 分钟 · 下次 {value2}', { value1: checkin.minutes, value2: short_clock_time(checkin.due_at * 1000) }) }}</span>
                <UButton v-if="view.access?.can_manage" :label="t('关闭')" size="xs" color="neutral" variant="ghost" :loading="is_running('stop_host_checkin')" @click="act('stop_host_checkin')" />
              </div>
            </div>
          </template>
        </UPopover>
        <!-- Unread yet: whether this slot holds "全部停止" or "继续" is unknown, so it holds a placeholder (#16982). -->
        <USkeleton v-if="!read && view.access?.can_manage && !room.archived" class="pb-primary-slot rounded-md" aria-hidden="true" />
        <UDropdownMenu v-else-if="view.access?.can_manage && !room.archived && status.continue_chain" :items="continue_actions" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }">
          <UButton :label="t('继续')" icon="i-lucide-play" size="xs" color="success" variant="soft" class="pb-primary-slot pb-continue-chain" :title="status.detail" :loading="Boolean(continuing)" :disabled="Boolean(continuing)" />
        </UDropdownMenu>
        <UButton v-else-if="view.access?.can_manage && room.archived" :label="t('恢复')" icon="i-lucide-archive-restore" size="xs" color="primary" variant="soft" class="pb-primary-slot pb-restore-room" :title="t('恢复房间')"
          :loading="is_running('manage_channel')" @click="act('manage_channel', { id: room.id, action: 'restore' })" />
        <UButton v-else-if="view.access?.can_manage && !room.archived" :label="t('全部停止')" size="xs" color="error" variant="soft" class="pb-primary-slot pb-stop-all" :title="status.can_stop ? t('停止所有成员正在做的工作，并取消还没投递的请求；发新消息即重新开始') : status.title"
          :disabled="!status.can_stop" :loading="is_running('stop_room')" @click="act('stop_room')">
          <template #leading><span v-if="!is_running('stop_room')" class="pb-stop-glyph" aria-hidden="true"></span></template>
        </UButton>
      </div>
    </section>
    <section v-if="goal" class="pb-section pb-goal" aria-label="Goal">
      <h4>Goal</h4>
      <div class="pb-goal-status" :class="goal.status !== 'active' ? 'is-paused' : goal.phase === 'pending' ? 'is-warning' : 'is-success'"><span class="pb-dot"></span><span role="status">{{ goal_phase }}</span></div>
      <p class="pb-focus" :class="{ 'is-expanded': goal_expanded }">{{ goal.objective }}</p>
      <button v-if="goal.objective.length > GOAL_PREVIEW_LENGTH" type="button" class="pb-link" @click="goal_expanded = !goal_expanded">{{ goal_expanded ? t('收起') : t('展开') }}</button>
      <p class="pb-goal-usage">{{ goal_usage }}</p>
      <div v-if="view.access?.can_manage && !room.archived" class="pb-goal-actions">
        <UButton :label="goal.status === 'active' ? t('暂停') : t('继续')" :icon="goal.status === 'active' ? 'i-lucide-pause' : 'i-lucide-play'" size="xs" color="neutral" variant="outline" class="pb-action" :data-tone="goal.status === 'active' ? 'accent' : 'primary'"
          :title="goal.status === 'active' ? t('房间空闲时不再唤醒主持人，正在进行的工作不受影响') : t('继续推进，房间空闲时唤醒主持人')"
          :loading="is_running('goal_control')" @click="act('goal_control', goal.status === 'active' ? 'pause' : 'resume')" />
        <UButton :label="t('编辑')" icon="i-lucide-pencil" size="xs" color="neutral" variant="outline" class="pb-action" @click="goal_dialog = true" />
        <UButton :label="t('结束')" icon="i-lucide-square" size="xs" color="neutral" variant="outline" class="pb-action" data-tone="danger" :title="t('结束 Goal，主持人不再自动推进；正在进行的工作不受影响')"
          :loading="is_running('goal_control')" @click="act('goal_control', 'clear')" />
      </div>
      <p v-if="goal.status === 'active' && goal.phase !== 'doing' && goal.phase_note" class="pb-goal-usage">{{ goal.phase_note }}</p>
    </section>
    <section v-if="task && !discussion" class="pb-section" :aria-label="t('当前任务')">
      <h4>{{ t('当前任务') }}</h4>
      <p class="pb-focus" :class="{ 'is-expanded': task_expanded }">{{ task }}</p>
      <button v-if="task.length > TASK_PREVIEW_LENGTH" type="button" class="pb-link" @click="task_expanded = !task_expanded">{{ task_expanded ? t('收起') : t('展开') }}</button>
    </section>
    <!-- Only while a workflow is on: choosing one is rare, so it lives in 房间 → 协作设置 and the message box's "/" (#16856). -->
    <section v-if="workflow && !workflow_hidden" class="pb-section" :aria-label="t('房间工作流')">
      <h4 class="pb-workflow-heading">{{ t('工作流') }}<button v-if="can_pick_workflow" type="button" class="pb-link" :title="t('到工作流页新建、导入和修改')" @click="manage_workflows">{{ t('管理') }}</button></h4>
      <WorkflowControl :workflow="workflow" dismissible @dismiss="hide_workflow" />
    </section>
    <section class="pb-section" :aria-label="t('发言顺序')">
      <h4>{{ t('发言顺序') }}</h4>
      <SpeakingOrder ref="speaking_order" :away="away_names" :round="current_round" :selecting="Boolean(selection)" @enter="enter_order_member" @leave="card_leave" @press="card_close" @select="select_order_member">
        <template v-if="can_select && !selection && away_removable.length" #away-actions>
          <button type="button" class="pb-away-remove-all" :disabled="away_removing" :title="away_remove_title" @click.stop="confirming_away_removal = true">
            {{ away_remove_label }}
          </button>
        </template>
        <template #selection="{ memberName }">
          <span class="pb-member-check" :title="selection_blocked(member_named(memberName)) || undefined">
            <input type="checkbox" :checked="selection.has(memberName)" :disabled="presence_pending === selection || Boolean(selection_blocked(member_named(memberName)))"
              :aria-label="selection_blocked(member_named(memberName)) || bridge.display_name(memberName)" @click.stop="select_member_checkbox(memberName, $event)" />
          </span>
        </template>
        <template #default="{ item }">
          <div v-if="item.state === 'joining'" class="pb-member-context" aria-busy="true">
            <UAvatar :src="bridge.identities[item.name]?.icon" :text="bridge.identities[item.name]?.initials" :alt="item.name" size="xs" class="channel-avatar" :class="bridge.identities[item.name]?.style" />
            <div class="pb-member-body">
              <div class="pb-member-name">{{ bridge.display_name(item.name) }}</div>
              <USkeleton class="pb-member-setup-skeleton" />
              <div class="pb-member-status is-neutral"><span class="pb-dot"></span><span class="pb-member-status-text">{{ t('加入中') }}</span></div>
            </div>
            <UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" size="xs" class="pb-member-more" :aria-label="t('{value1} 的更多操作', { value1: item.name })" disabled />
          </div>
          <MemoBlock v-else v-for="{ member, key, models } in member_rows(item)" :key="member.id" :deps="[display_timezone(), key, menu_open === member.name, selection?.has(member.name) && batch_menu]">
            <!-- Right-click opens the same menu as "…" (user 2026-11-25, #10549). -->
            <template v-for="items in [member_menu(member, models)]" :key="member.id">
            <UContextMenu :items="items" :ui="{ content: 'channel-menu pb-member-menu' }" @update:open="load_member_model_menu(member, $event)"><div class="pb-member-context" @click.capture="guard_context_click">
            <UAvatar :src="bridge.identities[member.name]?.icon" :text="bridge.identities[member.name]?.initials" :alt="member.name" size="xs" class="channel-avatar" :class="bridge.identities[member.name]?.style" />
            <div class="pb-member-body" :data-member="member.name">
              <div class="pb-member-name"><MemberNameEdit :name="member.name" :editable="can_describe" /><UIcon v-if="member.role === 'host'" name="i-lucide-crown" :title="t('主持人')" /><UIcon v-else-if="member.observer" name="i-lucide-eye" class="pb-member-observer" :title="t('旁观席')" /><span v-if="is_persistent_member(member)" class="pb-effort-persistent" :title="t('持续推理（长任务耗时更长，消耗更多额度）')">{{ t('∞ 持续推理') }}</span><small translate="no" class="notranslate" :title="member_tag(member, false) || undefined">{{ member_tag(member) }}</small></div>
              <div v-if="member_setup(member) || in_workflow(member.name)" class="pb-member-model" :title="external_of(member) ? external_tag(member, clock, { full: true }) : bridge.participant_session_hint(member.name, room, view.launch.room_models)"><small v-if="in_workflow(member.name)" class="pb-workflow-member" :title="t('来自工作流「{value1}」', { value1: workflow.label })">{{ t('工作流') }}</small>{{ member_setup(member) }}</div>
              <div class="pb-member-status" :class="`is-${member_tone(member)}`"><span class="pb-dot"></span><span class="pb-member-status-text" :title="member.execution?.status === 'failed' ? member.execution.result : member.execution?.stale || member.held_until || protection_of(member)?.paused ? member_status(member, item.state) : undefined">{{ member_status(member, item.state) }}</span><span v-if="quota_state(member_quota(view, member.name))" class="pb-member-quota">{{ quota_state(member_quota(view, member.name)) }}</span><SpeedBadge v-if="member_speed_tier(member)" class="pb-speed-badge" :tier="member_speed_tier(member)" size="xs" /><ContextMeter :usage="member_usage(view, member.name)" :member="member" mode="row" class="pb-member-usage" /></div>
            </div>
            <UDropdownMenu :open="menu_open === member.name" @update:open="toggle_member_menu(member, $event)" :items="items" :content="{ align: 'end' }" :ui="{ content: 'channel-menu pb-member-menu' }"><UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" size="xs" class="pb-member-more" :aria-label="t('{value1} 的更多操作', { value1: member.name })" /><template #access-label="{ item }"><span class="block" :title="item.title">{{ item.label }}</span></template><template #access-description="{ item }"><span class="block" :title="item.title">{{ item.description }}</span></template></UDropdownMenu>
            </div><template #access-label="{ item }"><span class="block" :title="item.title">{{ item.label }}</span></template><template #access-description="{ item }"><span class="block" :title="item.title">{{ item.description }}</span></template></UContextMenu>
            </template>
          </MemoBlock>
        </template>
      </SpeakingOrder>
      <ul v-if="!read" class="pb-members pb-members-skeleton" aria-hidden="true">
        <li v-for="row in room.member_count ?? 1" :key="row" class="pb-member"><USkeleton class="size-6 rounded-full" />
          <div class="pb-member-body"><div class="pb-member-name"><USkeleton class="inline-block h-3 w-20 align-middle" /></div><div class="pb-member-model"><USkeleton class="inline-block h-2.5 w-24 align-middle" /></div><div class="pb-member-status"><USkeleton class="inline-block h-2.5 w-12 align-middle" /></div></div></li>
      </ul>
      <ul v-if="ended_externals.length" class="pb-ended-members" :aria-label="t('已离开的外部专家')">
        <li v-for="member in ended_externals" :key="member.id" class="pb-member is-away is-locatable" @click="select_ended(member.name, $event)">
          <UAvatar :src="bridge.identities[member.name]?.icon" :text="bridge.identities[member.name]?.initials" :alt="member.name" size="xs" class="channel-avatar" :class="bridge.identities[member.name]?.style" />
          <div class="pb-member-body">
            <div class="pb-member-name">{{ bridge.display_name(member.name) }}</div>
            <div class="pb-member-status is-neutral" :title="member.external?.ended_at ? short_clock_time(member.external.ended_at * 1000) : undefined"><span class="pb-dot"></span><span class="pb-member-status-text">{{ t("已离开：{reason}", { reason: ended_reason(member) }) }}</span></div>
          </div>
          <UButton v-if="!room.archived" icon="i-lucide-user-round-plus" color="neutral" variant="ghost" size="xs" class="pb-member-more" :aria-label="t('重新邀请 {name}', { name: bridge.display_name(member.name) })" :title="t('重新邀请')"
            @click="external_member = member; external_reinvite = true; external_open = true" />
        </li>
      </ul>
      <div v-if="selection" class="pb-presence-bar">
        <span aria-live="polite" :data-total="t('已选 {count} 位', { count: free.members.length })">{{ t('已选 {count} 位', { count: selected_members.length }) }}</span>
        <UButton :label="t('全选')" size="xs" color="neutral" variant="soft" :disabled="all_selected || presence_pending === selection" :title="all_selected ? t('已全选') : undefined" @click="select_all" />
        <UButton :label="t('取消')" size="xs" color="neutral" variant="ghost" @click="stop_selection" />
      </div>
      <UButton v-else-if="!room.archived" icon="i-lucide-plus" :label="t('邀请 AI 加入')" size="sm" color="neutral" variant="outline" class="pb-action pb-action-block pb-action-add" @click="invite_workflow_id = ''; inviting = true" />
      <HandoverDialog v-model:open="handing_over" :preselect="handover_preselect" />
      <ConfirmDialog v-model:open="confirming_removal" :title="t('移除所选成员？')" :description="t('所选成员将移出房间名单。')" :items="selected_members.map(member => bridge.display_name(member.name))"
        :confirm-label="t('移除')" danger @confirm="change_selected_presence('remove')" />
      <ConfirmDialog v-model:open="confirming_away_removal" :title="t('移除全部已离开成员？')" :description="t('以下已离开的成员将移出房间名单。')" :items="away_removable.map(member => bridge.display_name(member.name))"
        :confirm-label="t('移除')" danger @confirm="remove_away_members" />
      <ConfirmDialog :open="Boolean(removing_member)" :title="removal_title(removing_member)" :description="removal_description(removing_member)"
        :confirm-label="t('移除')" danger @update:open="(open) => { if (!open) removing_member = null; }"
        @confirm="confirm_member_removal" />
    </section>
    <section v-if="!room.archived && !discussion && !goal" class="pb-actions pb-start-actions" :aria-label="t('操作')">
      <div class="pb-start-pair">
        <UButton icon="i-lucide-messages-square" :label="t('开启讨论')" size="sm" color="neutral" variant="outline" class="pb-action pb-restart" :title="can_start ? t('由主持人推进成员轮流发言，到上限或结束时停止') : t('开启讨论或 Goal 需要一位由本机唤醒的 AI 主持人。')" :disabled="!can_start" @click="starting = true" />
        <UButton icon="i-lucide-target" :label="t('开启 Goal')" size="sm" color="neutral" variant="outline" class="pb-action pb-restart" :title="can_start ? t('主持人持续推进一个目标：房间空闲时自动接着做，直到完成、卡住或你结束') : t('开启讨论或 Goal 需要一位由本机唤醒的 AI 主持人。')" :disabled="!can_start" @click="goal_dialog = true" />
      </div>
    </section>
    <section v-if="has_history" class="pb-actions pb-history-actions" :aria-label="t('共识与讨论记录')"><UButton icon="i-lucide-history" :label="t('共识与讨论记录')" size="sm" color="neutral" variant="outline" class="pb-action pb-action-block" @click="emit('history')" /></section>
    <RoomDaemons />
    <LinkedRooms />
  <StartDiscussionDialog v-model:open="starting" />
  <StartGoalDialog v-model:open="goal_dialog" :edit="Boolean(goal)" :initial="goal" />
  <InviteDialog v-model:open="inviting" :workflow-id="invite_workflow_id" :description="t('新成员加入后不打断其他成员；选中成员可设置软件、模型、项目权限和要续接的已有会话。')" />
  <ExternalMemberDialog v-model:open="external_open" :member="external_member" :reinvite="external_reinvite" />
  <MemberDescriptionDialog :open="Boolean(describing)" :name="describing || ' '" :platform="describing ? bridge.default_name(bridge.platform_of(describing)) : ''" :default_label="describing ? bridge.default_name(describing) : ''"
    :text="room.descriptions?.[describing] || ''" :label="room.labels?.[describing] || ''" :template="describing ? bridge.description_template(describing) : ''" :saving="describing_saving" :anchor="describing_anchor"
    @update:open="(open) => { if (!open) describing = ''; }" @save="save_description" />
  <Teleport to="body">
    <Transition name="pb-card-pop">
      <aside v-if="card && card_member" ref="card_element" class="pb-member-card" :style="{ top: `${card.top}px`, right: `${card.right}px` }" :aria-label="t('{value1} 的成员卡片', { value1: bridge.display_name(card.name) })" @mouseenter="card_keep" @mouseleave="card_leave">
        <header class="pb-card-head">
          <UAvatar :src="bridge.identities[card.name]?.icon" :text="bridge.identities[card.name]?.initials" :alt="card.name" size="md" class="channel-avatar" :class="bridge.identities[card.name]?.style" />
          <div class="pb-card-title">
            <span class="pb-card-name"><strong>{{ bridge.display_name(card.name) }}</strong><em v-if="card_member.role === 'host'" class="is-host">{{ t('主持人') }}</em><em v-else-if="card_member.observer">{{ t('旁观席') }}</em><em v-if="in_workflow(card.name)">{{ t('工作流') }}</em></span>
            <small>{{ [member_tag(card_member, false), member_setup(card_member)].filter(Boolean).join(' · ') }}</small>
          </div>
        </header>
        <section class="pb-card-block">
          <h4>{{ t('描述') }}</h4>
          <p class="pb-card-text" :class="{ 'is-empty': !room.descriptions?.[card.name] }">{{ room.descriptions?.[card.name] || t('还没有描述') }}</p>
        </section>
        <div class="pb-card-actions">
          <button type="button" class="pb-card-chip" @click="locate_member(card.name)"><UIcon name="i-lucide-locate-fixed" />{{ t('定位最新发言') }}</button>
          <button v-if="can_describe && !room.archived" type="button" class="pb-card-chip" @click="card_edit"><UIcon name="i-lucide-user-pen" />{{ t('编辑名称与描述') }}</button>
        </div>
      </aside>
    </Transition>
  </Teleport>
  </div>
</template>

<style scoped>
.pb-members-skeleton :deep(.animate-pulse) {
  animation: none;
}
.pb-member-status .pb-speed-badge { height: 15px; margin-left: auto; }
.pb-member-status:has(.pb-speed-badge) :deep(.pb-member-usage) { margin-left: 0; }
.pb-member-context { display: contents; }
.pb-member-check { display: grid; place-items: center; align-self: center; width: 18px; height: 24px; }
.pb-member-check input { width: 14px; height: 14px; accent-color: var(--channel-accent, var(--ui-primary)); }
.pb-member-check input:disabled { opacity: .45; pointer-events: none; }
.pb-presence-bar > span { display: grid; font-variant-numeric: tabular-nums; }
.pb-presence-bar > span::after { content: attr(data-total); visibility: hidden; height: 0; }
.pb-presence-bar { display: flex; align-items: center; justify-content: flex-start; gap: 6px; min-height: 32px; margin-top: 8px; font-size: 12px; }
.pb-member.is-away { opacity: .6; }
.pb-away-remove-all { flex: none; margin: -2px -6px -2px 0; padding: 2px 6px; border: 0; border-radius: 4px; background: none; color: var(--ui-text-dimmed); font: inherit; line-height: 1.25; cursor: pointer; transition: color .12s ease, background-color .12s ease; }
.pb-away-remove-all:hover:not(:disabled), .pb-away-remove-all:focus-visible:not(:disabled) { color: var(--ui-error, #ef4444); background: color-mix(in srgb, var(--ui-error, #ef4444) 10%, transparent); }
.pb-away-remove-all:disabled { opacity: .5; cursor: default; }
.pb-member.is-locatable { cursor: pointer; }
/* The speaking order bleeds 8px past the section on each side (SpeakingOrder.vue); this list does the same so rows line up. */
.pb-ended-members { display: flex; flex-direction: column; gap: 6px; margin: 6px -8px 0; padding: 0; list-style: none; }
/* Same columns as a speaking-order row, with its empty place column, so avatars and names line up. */
.pb-ended-members .pb-member { grid-template-columns: 18px auto minmax(0, 1fr) auto; gap: 8px; min-height: 0; padding: 4px 8px; }
.pb-ended-members .pb-member::before { content: ""; }
.pb-ended-members .pb-member-body { min-width: 0; }
/* A member from another computer: a dashed ring marks it apart from this computer's own AIs. */
/* Laid out like the room status above it: the dot hangs at the edge, and everything else starts where the status text does. */
.pb-goal-status { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.pb-goal-status.is-paused { color: var(--ui-text-muted); }
.pb-goal > .pb-focus, .pb-goal > .pb-link { margin-left: 16px; }
.pb-workflow-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.pb-workflow-heading > .pb-link { margin-top: 0; font-size: 11px; line-height: 17px; font-weight: 400; letter-spacing: 0; }
.pb-goal-usage { margin: 4px 0 0 16px; color: var(--ui-text-muted); font-size: 11px; line-height: 17px; }
/* Same three equal columns as the discussion controls, so the row never wraps and pause/continue swap in place. */
.pb-goal-actions { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin: 8px 0 0 16px; }
.pb-goal-actions > * { min-width: 0; justify-content: center; }
.pb-goal-actions:lang(en) > * { padding-inline: 4px; gap: 4px; white-space: normal; overflow-wrap: anywhere; }
.pb-continue-chain { font-size: 12px; }
.pb-status-popover { display: grid; gap: 10px; width: min(19rem, calc(100vw - 24px)); max-height: 60dvh; overflow: auto; padding: 12px; }
.pb-popover-note { margin: 0; color: var(--ui-text-toned); font-size: 12px; line-height: 19px; overflow-wrap: anywhere; }
.pb-status-popover .pb-checkin { margin: 0; }
.pb-status-popover .pb-destroy-room { justify-self: start; }
.pb-status-popover .pb-rounds.is-warning .pb-bar > i { background: #e5a50a; }

.pb-workflow-member { color: var(--ui-text-muted); font-size: 10px; }
.pb-workflow-member:not(:last-child)::after { content: " · "; }
.pb-effort-persistent { flex: none; padding: 0 5px; border-radius: 999px; background: color-mix(in srgb, #f59e0b 18%, transparent); color: #92400e; font-size: 10px; font-weight: 600; line-height: 16px; white-space: nowrap; }
/* The member card: floats left of the rail beside the row pointed at, built like the execution timeline's detail card. */
.pb-member-card { position: fixed; z-index: 60; display: grid; gap: 14px; width: 320px; max-height: min(70vh, 480px); padding: 14px 16px 16px; overflow: auto;
  border: 1px solid var(--channel-edge-float, var(--ui-border-muted)); border-radius: 12px; background: var(--ui-bg-elevated); box-shadow: var(--channel-shadow-float, 0 12px 32px rgb(0 0 0 / .3));
  color: var(--ui-text); font-size: 13px; line-height: 21px; overscroll-behavior: contain; }
.pb-card-pop-enter-active { transition: opacity .12s ease-out, transform .12s ease-out; }
.pb-card-pop-leave-active { transition: opacity .1s ease-in; }
.pb-card-pop-enter-from { opacity: 0; transform: translateX(4px); }
.pb-card-pop-leave-to { opacity: 0; }
@media (prefers-reduced-motion: reduce) { .pb-card-pop-enter-active, .pb-card-pop-leave-active { transition: none; } }
.pb-card-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.pb-card-title { display: grid; flex: 1; gap: 1px; min-width: 0; }
.pb-card-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
.pb-card-name strong { overflow: hidden; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 650; line-height: 24px; text-overflow: ellipsis; white-space: nowrap; }
.pb-card-name em { flex: none; padding: 0 6px; border-radius: 4px; background: color-mix(in oklab, var(--ui-text) 6%, transparent); color: var(--ui-text-muted); font-size: 11px; font-style: normal; line-height: 18px; }
.pb-card-name em.is-host { background: color-mix(in oklab, var(--ui-warning, #f59e0b) 14%, transparent); color: var(--ui-warning, #f59e0b); }
.pb-card-title small { color: var(--ui-text-muted); font-size: 12px; line-height: 19px; overflow-wrap: anywhere; }
.pb-card-block { display: grid; gap: 8px; min-width: 0; }
.pb-card-block h4 { margin: 0; color: var(--ui-text-muted); font-size: 12px; font-weight: 600; line-height: 19px; letter-spacing: .02em; }
.pb-card-text { margin: 0; padding: 8px 12px; border-left: 2px solid color-mix(in oklab, var(--ui-text) 18%, transparent); border-radius: 0 6px 6px 0; background: color-mix(in oklab, var(--ui-text) 6%, transparent);
  color: var(--ui-text); font-size: 13px; line-height: 22px; white-space: pre-wrap; overflow-wrap: anywhere; }
.pb-card-text.is-empty { color: var(--ui-text-dimmed); }
.pb-card-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.pb-card-chip { display: inline-flex; align-items: center; justify-self: start; gap: 6px; height: 30px; padding: 0 12px; border: 1px solid var(--ui-border-muted); border-radius: 8px;
  background: color-mix(in oklab, var(--ui-text) 6%, transparent); color: var(--ui-text-highlighted); font-size: 12px; cursor: pointer; }
.pb-card-chip:hover { border-color: color-mix(in oklab, var(--ui-text) 14%, transparent); background: var(--channel-ghost-hover, color-mix(in oklab, var(--ui-text) 4%, transparent)); }
.pb-card-chip :deep(svg) { width: 14px; height: 14px; }
.pb-member-model { margin: 1px 0; color: var(--ui-text-muted); font-size: 11px; line-height: 15px; overflow-wrap: anywhere; }

</style>

<style>
.dark .pb-effort-persistent { background: color-mix(in srgb, #f59e0b 24%, transparent); color: #fcd34d; }
</style>
