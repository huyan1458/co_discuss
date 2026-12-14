<script setup>
/** Shared host rules and member prompts, with review history and older suggestions still accessible. */
import { computed, defineComponent, provide, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch, watchEffect } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import LimitPicker from "./LimitPicker.vue";
import RuleSuggestionCard, { is_card_rule } from "./RuleSuggestionCard.vue";
import ExperienceCandidates from "./ExperienceCandidates.vue";
import ExperienceMergeChanges from "./ExperienceMergeChanges.vue";
import ExperienceMembers from "./ExperienceMembers.vue";
import ExperienceBuiltin from "./ExperienceBuiltin.vue";
import HostStrategySettings from "./HostStrategySettings.vue";
import StrategyHistory from "./StrategyHistory.vue";
import { effective_host_model_rules, host_model_rule_id } from "../runner/adapters/profiles.mjs";
import { load_prompts, prompts, save_host_rule } from "./system-prompts-store.js";
import { use_workflow_library, workflow_key } from "./workflow-library.js";
import { experience_status, experience_with_admission } from "./experience-status.js";
import { moss_avatar } from "./moss.js";
import { t } from "./i18n.js";
import { calendar_day, display_timezone, format_clock_time, format_datetime, local_midnight } from "./timezone.js";

const emit = defineEmits(["source", "draft-opened"]);
const props = defineProps({ embedded: String, target: String, correcting: Boolean, restore: Object, initialRoom: String, fromCreate: Boolean });
const discussion = inject("discussion");
const { view, bridge } = discussion;
const embedded_mode = computed(() => ["workflows", "reviews"].includes(props.embedded) ? props.embedded : "");
const head_id = useId();
const page = ref(null);
const review_open = ref(false), review_busy = ref(null);
const at = ref("08:00"), time_edited = ref(false);
const confirmed = computed(() => view.value.launch.host_experience || { entries: [], suggestions: [] });
const history_open = ref(false);
const scope_room = ref(props.initialRoom || props.restore?.room_id || "");
// The shared owner snapshot is already scoped to this account and computer.
const strategy_rooms = ref(confirmed.value.strategy_rooms || []);
const cached_scope = id => confirmed.value.strategy_scope?.room_id === id && confirmed.value.strategy_revision ? confirmed.value : null;
const scope_data = ref(cached_scope(scope_room.value));
const selected_strategy = ref(null);
const scope_loading = ref(true);
const trial_action = ref("");
const trial_draft = ref(null);
let scope_request = 0;
onBeforeUnmount(() => { scope_request++; });
const scope_options = computed(() => {
  const rooms = new Map(strategy_rooms.value.map(room => [room.id, room.title]));
  if (scope_room.value && !rooms.has(scope_room.value)) rooms.set(scope_room.value, bridge.room_title(scope_room.value));
  return [...rooms].map(([value, label]) => ({ value, label }));
});
const trial_rooms = computed(() => review_rooms.value.map(room => ({ value: room.id, label: room.title })));
const scope_label = computed(() => scope_room.value ? scope_options.value.find(room => room.value === scope_room.value)?.label || bridge.room_title(scope_room.value) : t("默认配置"));
// One menu for the scope: defaults, rooms already trying rules, then rooms to start a trial in.
const scope_menu = computed(() => {
  const trying = new Set(scope_options.value.map(room => room.value));
  const others = trial_rooms.value.filter(room => !trying.has(room.value));
  const view_items = [{ label: t("查看范围"), type: "label" },
    ...[{ value: "", label: t("默认配置") }, ...scope_options.value].map(room => ({
      label: room.label, type: "checkbox", checked: scope_room.value === room.value, onSelect: () => select_scope(room.value) }))];
  if (!others.length) return [view_items];
  return [view_items, [{ label: t("在一间房试用"), type: "label" }, ...others.map(room => ({ label: room.label, onSelect: () => select_scope(room.value) }))]];
});
// Long rules show four lines until opened; only rules that actually overflow get the toggle.
const unfolded = ref({}), foldable = ref({});
function check_fold(element) {
  const id = element.dataset.rule;
  if (!id || unfolded.value[id]) return;
  const more = element.scrollHeight > element.clientHeight + 1;
  if (Boolean(foldable.value[id]) !== more) foldable.value[id] = more;
}
const fold_observer = typeof ResizeObserver === "function" ? new ResizeObserver(entries => entries.forEach(entry => check_fold(entry.target))) : null;
function fold_ref(element) {
  if (!element) return;
  fold_observer?.observe(element);
  check_fold(element);
}
onBeforeUnmount(() => fold_observer?.disconnect());
const room_scope = computed(() => scope_data.value?.strategy_scope);
const scope_changes = computed(() => room_scope.value?.changes || []);
const trial_conflict = computed(() => scope_changes.value.some(item => item.conflict));
const trial_stale = computed(() => trial_draft.value && trial_draft.value.revision !== scope_data.value?.strategy_revision);
const scope_note = computed(() => {
  if (!room_scope.value) return scope_loading.value ? t("正在读取…") : t("未能读取房间策略");
  return room_scope.value.trial ? t("本房间正在试用") : t("本房间沿用默认规则");
});
const strategy_text = computed(() => {
  const id = scope_room.value;
  if (!id) return props.fromCreate ? view.value.create_host_strategy || "" : "";
  const room = view.value.room?.id === id ? view.value.room : view.value.rooms.find(row => row.id === id);
  return view.value.host_strategy_pending?.[id] ?? room?.host_strategy ?? room_scope.value?.host_strategy ?? selected_strategy.value;
});

async function load_room_strategy(id, request) {
  try {
    const room = await bridge.request(`/api/rooms/${encodeURIComponent(id)}`);
    if (request === scope_request) selected_strategy.value = room.host_strategy || "";
  } catch (error) {
    if (request === scope_request) bridge.notify("error", error.message);
  }
}

/** Only a read of the selected scope may provide the revision for its next write. */
async function read_scope() {
  const request = ++scope_request;
  const room_id = scope_room.value;
  scope_loading.value = true;
  try {
    const snapshot = await bridge.manage_experience({ action: "strategy_list", room_id });
    if (request !== scope_request || !snapshot) return;
    if (snapshot.strategy_scope?.room_id !== room_id || !snapshot.strategy_revision) throw new Error(t("未能读取房间策略"));
    scope_data.value = snapshot;
    strategy_rooms.value = snapshot.strategy_rooms || [];
    unreachable.value = false;
    if (room_id && strategy_text.value === null) await load_room_strategy(room_id, request);
  } catch (error) {
    if (request !== scope_request) return;
    unreachable.value = true;
    bridge.notify("error", error.message);
  } finally {
    if (request === scope_request) scope_loading.value = false;
  }
}

const scope_locked = computed(() => Boolean(trial_action.value || trial_draft.value || draft.value || expiry_draft.value || rule_draft.value));
function select_scope(id) {
  if (scope_locked.value) return;
  scope_room.value = id;
  scope_data.value = cached_scope(id);
  selected_strategy.value = null;
  read_scope();
}

function edit_trial() {
  if (!room_scope.value || trial_action.value) return;
  trial_draft.value = {
    revision: scope_data.value.strategy_revision,
    entries: room_scope.value.entries.map(({ id, text, enabled, expires_at }) => ({ id, text, enabled, expires_at })),
  };
}

function add_trial_rule() {
  trial_draft.value.entries.push({ id: crypto.randomUUID(), text: "", enabled: true });
}

function use_default_rule(change) {
  const rows = trial_draft.value.entries;
  const index = rows.findIndex(row => row.id === change.id);
  if (index >= 0) rows.splice(index, 1);
  if (change.before) rows.splice(index < 0 ? rows.length : index, 0, { ...change.before });
}

/** Never silently retry a stale edit against a new baseline. */
async function write_trial(action) {
  const room_id = scope_room.value;
  if (!room_id || !room_scope.value || scope_loading.value || trial_action.value || trial_stale.value) return;
  if (action === "trial_promote" && trial_conflict.value) return;
  const input = { action, room_id, strategy_revision: scope_data.value.strategy_revision };
  if (action === "trial_save") input.entries = trial_draft.value.entries;
  trial_action.value = action;
  try {
    const saved = await bridge.manage_experience(input);
    if (!saved || room_id !== scope_room.value) return;
    trial_draft.value = null;
    if (saved.strategy_scope?.room_id === room_id && saved.strategy_revision) {
      scope_data.value = saved;
      strategy_rooms.value = saved.strategy_rooms || strategy_rooms.value;
    } else await read_scope();
  } catch (error) {
    bridge.notify("error", error.message);
    await read_scope();
  } finally { trial_action.value = ""; }
}

function close_history() {
  history_open.value = false;
  read_scope();
  load_prompts(bridge);
}
// The open editor: `{ id, text }`, id empty for a new rule. Only one at a time.
const draft = ref(null), pending = ref({});
const removing = ref(null);
// Only a failed first read with nothing cached says to connect the local service; the list itself comes from it.
const unreachable = ref(false);
const loading = computed(() => !unreachable.value && !view.value.launch.host_experience);
const available = computed(() => Boolean(view.value.launch.host_experience));
const unavailable_reason = computed(() => loading.value ? t("正在读取…") : t("连接本机服务后管理经验"));

const admissions = computed(() => confirmed.value.admissions || []);
const waiting_statuses = new Set(["checking", "awaiting_confirmation", "conflict", "failed"]);
const candidates = computed(() => confirmed.value.suggestions.filter(item =>
  item.stage !== "intent" && !item.merge_id && !item.decided_at && (item.kind === "workflow") === (embedded_mode.value === "workflows")));
const legacy = computed(() => candidates.value.filter(item => !is_card_rule(item)));
const merge_pending = computed(() => ["checking", "conflict", "failed"].includes(
  admissions.value.findLast(job => job.operation === "merge")?.status));
// Scope the shared batch controls to legacy rules or workflow drafts. Verified rules have individual cards.
const CandidateScope = defineComponent({
  setup(_, { slots }) {
    const filtered = computed(() => {
      const current = view.value;
      const host_experience = { ...confirmed.value, suggestions: legacy.value,
        admissions: embedded_mode.value ? [] : admissions.value };
      return { ...current, launch: { ...current.launch, host_experience } };
    });
    provide("discussion", { ...discussion, view: filtered });
    return () => slots.default();
  },
});
// Keep a receipt here until the owner leaves, including after a removal or an undo.
const cards = computed((previous = []) => {
  const rows = candidates.value.filter(is_card_rule);
  for (const old of previous) {
    if (rows.some(item => item.id === old.id)) continue;
    const receipt = confirmed.value.history?.find(item => item.id === old.id && is_card_rule(item));
    if (receipt) rows.push(receipt);
  }
  return rows;
});
const cards_by_rule = computed(() => {
  const ids = new Set(confirmed.value.entries.map(row => row.id));
  const groups = new Map();
  for (const item of cards.value) {
    const id = item.target || item.entry_id;
    const key = ids.has(id) ? id : "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...item, entries_revision: confirmed.value.entries_revision });
  }
  return groups;
});
// Keep the stored preference intact when a rule expires while this page is open.
const expiry_clock = ref(Date.now());
const DAY_MS = 86400000;
// Drafts omit the derived flag. Match the deadline too, so an extension replaces an old expiry.
const expired_deadlines = computed(() => new Map((room_scope.value?.entries || [])
  .filter(row => row.expired).map(row => [row.id, row.expires_at])));
const expired = row => row.expired === true || (row.expires_at != null &&
  (expired_deadlines.value.get(row.id) === row.expires_at || Date.parse(row.expires_at) <= expiry_clock.value));
const active_rule = row => row.enabled && !expired(row);
const enabled_count = computed(() => confirmed.value.entries.filter(active_rule).length);
watch([() => confirmed.value.entries, room_scope], ([entries, scope], previous, cleanup) => {
  const times = [...entries, ...(scope?.entries || [])].map(row => Date.parse(row.expires_at)).filter(Number.isFinite)
    .flatMap(time => [time, time - DAY_MS + 1]);
  let timer;
  function update_clock() {
    expiry_clock.value = Date.now();
    const next = Math.min(...times.filter(time => time > expiry_clock.value));
    if (Number.isFinite(next)) timer = setTimeout(update_clock, Math.min(next - expiry_clock.value, DAY_MS));
  }
  update_clock();
  cleanup(() => clearTimeout(timer));
}, { immediate: true });

const PRIMARY_TABS = ["host", "members"];
const tab = ref(props.restore?.tab === "members" ? "members" : "host");
const TAB_LABELS = { host: () => t("主持人"), members: () => t("成员") };
const TAB_NOTES = {
  host: () => t("已启用 {count} 条", { count: enabled_count.value }),
  members: () => t("已设置 {count} 段", { count: [prompts.value?.program, ...Object.values(prompts.value?.platforms || {})].filter(Boolean).length }),
};
const records_open = ref(Boolean(props.restore?.records_open));
const builtin_open = ref(false);
const in_use_hosts = ref(null);
function remember_hosts(options) {
  in_use_hosts.value = options.filter(item => item.role === "host" && item.in_use).map(item => item.model);
}
async function toggle_builtin(event) {
  builtin_open.value = event.target.open;
  if (!builtin_open.value || in_use_hosts.value) return;
  const scope = view.value.file_cache_scope;
  try {
    const result = await bridge.read_prompt_preview();
    if (scope === view.value.file_cache_scope && !in_use_hosts.value) remember_hosts(result.options || []);
  } catch (error) {
    if (scope === view.value.file_cache_scope) bridge.notify("error", error.message);
  }
}
// 记录 → 改动: merges that took effect or were undone, candidates tucked away after 7 days (grouped by moment), the
// owner's direct edits, and candidates a conflict left out. Newest first.
const why_line = item => item.why ? t("为什么：{text}", { text: item.why }) : "";
// A direct batch has no organized text. Use its own receipt even if MOSS was configured later.
function batch_title(job) {
  const count = job.candidate_ids?.length || 0;
  if (typeof job.after === "string") return t("MOSS 合并 · {count} 条 · 已生效", { count });
  return t("原样加入 · {count} 条 · 已生效", { count });
}
function undo_title(item) {
  const job = admissions.value.find(row => row.id === item.merge_id);
  if (!job) return t("已撤销这批建议");
  const count = job.candidate_ids?.length || 0;
  return typeof job.after === "string" ? t("MOSS 合并 · {count} 条 · 已撤销", { count }) : t("原样加入 · {count} 条 · 已撤销", { count });
}
const change_log = computed(() => {
  const rows = [];
  for (const job of admissions.value.filter(item => item.operation === "merge" && ["effective"].includes(item.status)))
    rows.push({ key: "merge:" + job.id, kind: "merge", at: job.decided_at || job.updated_at || job.applied_at, title: batch_title(job),
      job, lines: [] });
  const expired = new Map();
  for (const item of confirmed.value.history || []) {
    if (item.status === "merge_undone") rows.push({ key: "undo:" + (item.id || item.decided_at), kind: "undo", at: item.decided_at, title: undo_title(item), lines: [] });
    else if (item.status === "direct_edit" || (item.proposal_revision && ["accepted", "edited"].includes(item.status))) rows.push({ key: "edit:" + (item.id || item.decided_at), kind: "edit", at: item.decided_at, title: t("你改了“{text}”", { text: first_line(item.after || item.text || item.before || "").slice(0, 40) }),
      lines: [item.before != null ? t("改前：{text}", { text: item.before }) : "", item.after != null ? t("改后：{text}", { text: item.after }) : ""].filter(Boolean) });
    else if (item.status === "not_adopted") rows.push({ key: "na:" + item.id, kind: "na", at: item.decided_at, title: t("{text} · 没采纳", { text: first_line(item.text || item.before || "").slice(0, 40) }), lines: [item.text || item.before, why_line(item)].filter(Boolean) });
    else if (item.kind !== "workflow" && !item.merge_id && ["accepted", "edited", "dismissed", "undone"].includes(item.status)) {
      const status = item.status === "undone" ? t("已撤销本次规则改动") : experience_status(item.status);
      const body = item.text || item.before || "";
      rows.push({ key: "decision:" + item.id, at: item.decided_at, title: t("{status} · {text}", { status, text: first_line(body).slice(0, 40) }),
        lines: [body, why_line(item)].filter(Boolean) });
    } else if (item.status === "expired" && !item.entry_id) {
      const at = String(item.decided_at || "").slice(0, 16);
      if (!expired.has(at)) expired.set(at, { key: "exp:" + at, kind: "expired", at: item.decided_at, items: [], lines: [] });
      expired.get(at).items.push(item); expired.get(at).lines.push(...[item.text || item.before, why_line(item)].filter(Boolean));
    }
  }
  for (const row of expired.values()) rows.push({ ...row, title: t("7 天没处理，收起 {count} 条", { count: row.items.length }) });
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
});
const log_rows = computed(() => [...(confirmed.value.reviews || [])]
  .filter(row => reports.value.includes(row) === (embedded_mode.value === "reviews")).reverse()
  .map(row => ({ key: "review:" + row.source.room_id + ":" + row.source.message_id, row })));
async function undo_merge(job) {
  try { await bridge.manage_experience({ action: "undo-merge", id: job.id }); }
  catch (error) { bridge.notify("error", error.message); }
}
async function restore_candidates(items) {
  for (const item of items) {
    try { await bridge.manage_experience({ action: "restore-candidate", id: item.id }); }
    catch (error) { bridge.notify("error", error.message); return; }
  }
}
// Workflow suggestions already decided, newest first.
const workflow_history = computed(() => [...(confirmed.value.history || [])].filter(item => item.kind === "workflow" && item.decided_at)
  .sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at))));
// Host rules of the owner's own for one model (内置 → 另写一条); they show in the 主持人 tab under 按模型.
const model_rules = computed(() => effective_host_model_rules(prompts.value?.host_model_rules).filter(rule => rule.custom));
const rule_draft = ref(null);
function write_model_rule(model) {
  if (scope_room.value) {
    select_scope("");
    if (scope_room.value) return;
  }
  const id = host_model_rule_id(model);
  rule_draft.value = { id, model, text: prompts.value?.host_model_rules?.[id]?.text || "" };
  tab.value = "host";
  nextTick(() => document.getElementById("experience-" + id)?.scrollIntoView({ block: "center" }));
}
async function save_model_rule() {
  const { id, text } = rule_draft.value;
  rule_draft.value = null;
  if (text.trim()) await save_host_rule(bridge, id, prompts.value?.host_model_rules?.[id] ? { text: text.trim() } : { create: true, text: text.trim() });
}
function model_rule_menu(rule) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => { rule_draft.value = { id: rule.id, model: rule.model, text: rule.text }; } },
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", onSelect: () => save_host_rule(bridge, rule.id, null) }]];
}
// "n 次派活引用": opened in place, read from the computer once per rule.
const citations = ref({});
async function toggle_citations(row) {
  if (citations.value[row.id]) { delete citations.value[row.id]; return; }
  citations.value[row.id] = { rows: null };
  try { citations.value[row.id] = { rows: await bridge.read_experience_dispatches(row.id) }; }
  catch (error) { delete citations.value[row.id]; bridge.notify("error", error.message); }
}
if (!embedded_mode.value) load_prompts(bridge);
const learned = row => [row.source, ...(row.sources || [])].some(source => ["host", "moss"].includes(source?.kind));
const entry_groups = computed(() => {
  const entries = confirmed.value.entries;
  const enabled = entries.filter(active_rule);
  const sections = organized.value?.sections;
  if (sections) {
    const order = [sections.requirements, sections.delegation, sections.progress].flat();
    enabled.sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id));
  }
  const disabled = entries.filter(row => !active_rule(row));
  return [
    { key: "enabled", rows: enabled },
    ...(disabled.length ? [{ key: "disabled", rows: disabled }] : []),
  ];
});

// MOSS's daily review at the top: whether it is set up and on, when it ran last and what it found.
const moss_busy = computed(() => admissions.value.some(job => job.status === "checking"));
const moss_picture = computed(() => moss_avatar({}, moss_busy.value));
const moss_state = computed(() => !review.value.configured ? "unconfigured" : review.value.enabled ? "on" : "off");
const last_report = computed(() => reports.value.at(-1) || null);
// The latest scheduled run when it did not end in a report: handed to MOSS but not written back yet, skipped or failed.
const last_attempt = computed(() => {
  const result = review.value.last_result;
  return result && result.status !== "recorded" ? result : null;
});
// Short enough for one phone line; the full time is in the tooltip.
// A run skipped because nothing new happened since the last review is normal, not a failure (#25968).
const no_activity = result => result?.status === "skipped" && result.reason === "no_activity";
const attempt_warning = result => result && result.status !== "sent" && !no_activity(result);
function attempt_text(result) {
  const date = short_date(result.at || result.scheduled_for);
  if (result.status === "sent") return t("{date} 已交给 MOSS · 等结果", { date });
  if (no_activity(result)) return t("{date} 没有新活动，跳过", { date });
  const reason = result.reason === "delivery_error" ? t("没送到 MOSS") : result.reason === "missing_receipt" ? t("MOSS 没回应") : t("电脑没开");
  return t("{date} 没跑成 · {reason}", { date, reason });
}
// Dates in the display time zone, without the year when it is this year.
const year_field = value => calendar_day(value).slice(0, 4) === calendar_day(Date.now()).slice(0, 4) ? {} : { year: "numeric" };
const short_date = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit" }) : "";
const short_time = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "";
// The first sentence of a report, for one line under the status title.
const first_sentence = text => (first_line(text).match(/^.*?[。！？.!?](?=\s|$)|^.*$/) || [""])[0];
function setup_moss() { document.dispatchEvent(new Event("discuss:steward-setup")); }
const log_open = ref(props.restore?.log_open || {});

const room_name = room_id => bridge.room_title?.(room_id) || room_id;
function source_label(source) {
  if (source?.kind === "moss") return t("MOSS 排查");
  if (source?.kind !== "host") return t("你写的");
  return t("主持人复盘 · 来自「{room}」#{id}", { room: room_name(source.room_id), id: source.message_id });
}
const usage_label = row => row.uses ? t("{count} 次派活引用", { count: row.uses }) : "";
function row_menu(row) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => start(row) },
    { label: t("期限"), icon: "i-lucide-calendar-clock", onSelect: () => start_expiry(row) },
    ...(review.value.configured ? [{ label: t("和 MOSS 聊这条"), icon: "i-lucide-message-circle", onSelect: () => bridge.chat_with_moss(row) }] : []),
    ...(!row.distilled ? [{ label: t("沉淀"), icon: "i-lucide-gem", onSelect: () => change("distill", row.id) }] : []),
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", onSelect: () => { removing.value = row; } }]];
}
const entry_sources = row => row.distilled ? [] : (row.sources || [row.source]).filter(source => source?.room_id && source.message_id);
const active_draft = row => admissions.value.some(job => job.target === row.id && waiting_statuses.has(job.status));
const organized = computed(() => {
  const { organized, entries_revision } = confirmed.value;
  if (confirmed.value.entries.some(row => row.enabled && expired(row))) return null;
  return organized?.text && !organized.stale && organized.entries_revision === entries_revision ? organized : null;
});
// Where a review led: how many of its suggestions ended in each state.
function log_result(row) {
  const items = report_items(row);
  if (!items.length) return row.source.cited === "scheduled" ? t("没有建议") : "";
  const counts = {};
  for (const item of items) counts[experience_status(item.status)] = (counts[experience_status(item.status)] || 0) + 1;
  return Object.entries(counts).map(([label, count]) => count > 1 ? t("{label} {count}", { label, count }) : label).join(" · ");
}

// Coming from a dispatch card, a room's intent line, MOSS's review or the review history: scroll the
// rule or suggestion to the middle and mark it briefly; 这条不对 opens it for editing.
const highlighted = ref("");
const target_element = id => page.value?.querySelector("#experience-" + CSS.escape(id));
async function focus_id(id) {
  if (!id) return;
  if (!embedded_mode.value) tab.value = "host";
  await nextTick();
  const element = target_element(id);
  if (!element) return;
  element.scrollIntoView({ block: "center" });
  if (embedded_mode.value === "workflows") element.focus({ preventScroll: true });
  highlighted.value = id;
  setTimeout(() => { if (highlighted.value === id) highlighted.value = ""; }, 2000);
}
const focus_target = () => focus_id(props.target);
// Marks a rule in place for two seconds without scrolling (after applying a suggestion here).
function mark(id) {
  highlighted.value = id;
  setTimeout(() => { if (highlighted.value === id) highlighted.value = ""; }, 2000);
}
watch(() => props.target, focus_target);

// MOSS's daily reviews: the conclusion it recorded, and the suggestions it pushed that day (claimed by the program).
const reports = computed(() => (confirmed.value.reviews || []).filter(row => row.source?.kind === "moss" && row.source?.cited === "scheduled"));
const report_items = row => [...(confirmed.value.suggestions || []), ...(confirmed.value.history || [])]
  .filter(item => item.review_id === row.source.message_id && (item.stage || "product") !== "intent")
  .map(item => experience_with_admission(item, admissions.value));
/** The review window and sample totals the program recorded, shown in the display time zone. */
const report_scope = row => {
  const { from, to, samples } = row?.source || {};
  if (!from || !to) return "";
  const range = t("{from} 至 {to}", { from: short_time(from), to: short_time(to) });
  return samples ? t("{range} · 任务链 {chains} · 派活 {messages}", { range, chains: samples.chains, messages: samples.messages }) : range;
};
async function toggle_report(row) {
  const id = row.source.message_id;
  log_open.value[id] = !log_open.value[id];
  if (!log_open.value[id] || (confirmed.value.seen_reviews || []).includes(id)) return;
  try { await bridge.manage_experience({ action: "seen", reviews: [id] }); }
  catch (error) { bridge.notify("error", error.message); }
}
const first_line = text => String(text || "").split("\n").find(line => line.trim()) || "";
// 期限 on a rule: a date ends the rule after that day (display time zone); clearing it makes the rule long-term.
// Applied at once without a MOSS check: it changes when the rule stops, not what it says.
const expiry_draft = ref(null);
// The rule ends after its last day in the display time zone; no day means long-term.
function day_expiry(day) {
  if (!day) return null;
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  return new Date(local_midnight(next)).toISOString();
}
function start_expiry(row) {
  expiry_draft.value = { id: row.id, day: row.expires_at ? calendar_day(Date.parse(row.expires_at) - 1) : calendar_day(Date.now() + 7 * 86400000) };
}
async function save_expiry(id, day) {
  expiry_draft.value = null;
  try { await bridge.manage_experience({ action: "expiry", id, expires_at: day_expiry(day) }); }
  catch (error) { bridge.notify("error", error.message); }
}
const expiry_soon = value => Date.parse(value) - expiry_clock.value < DAY_MS;
function expiry_label(value) {
  const remaining = Date.parse(value) - expiry_clock.value;
  return remaining < DAY_MS ? t("剩余不足一天") : t("还剩 {count} 天", { count: Math.ceil(remaining / DAY_MS) });
}
const workflows = use_workflow_library();
const requested_draft = ref("");
// select() may wait for the owner to discard changes. A saved key alone can also mean a pending or failed read.
watchEffect(() => {
  const key = requested_draft.value;
  if (!key || workflows.leaving.value) return;
  const selected = workflows.page_open.value && !workflows.overview.value && workflows.saved_key.value === key;
  if (selected && !workflows.draft.value && workflows.loading.value) return;
  requested_draft.value = "";
  if (selected && workflows.draft.value) emit("draft-opened");
});
function open_draft(item) {
  if (!item.workflow) return bridge.notify("warning", t("这条建议没有附上工作流草稿。"));
  const target = { id: item.workflow, scope: "global" };
  workflows.select(target);
  requested_draft.value = workflow_key(target);
}

const sources_open = ref({});
let refreshing;
function refresh() {
  refreshing ??= bridge.manage_experience()
    .then(() => { unreachable.value = false; })
    .catch((error) => { unreachable.value = true; if (!available.value) bridge.notify("error", error.message); })
    .finally(() => { refreshing = null; });
  return refreshing;
}
const log_expandable = row => row.source.cited === "scheduled" && report_items(row).length > 0;
let candidate_opened = { ...props.restore?.candidate_opened };
function remember_candidates(opened) { candidate_opened = { ...opened }; }
function follow_source(source) {
  emit("source", source, { scroll: page.value.scrollTop, tab: tab.value, room_id: scope_room.value,
    records_open: records_open.value, log_open: { ...log_open.value }, candidate_opened });
}
onMounted(async () => {
  if (embedded_mode.value) {
    const pending_refresh = refresh();
    if (!available.value || (props.target && !props.restore && !target_element(props.target))) {
      await pending_refresh;
      await nextTick();
    }
  }
  if (!page.value) return;
  if (props.restore) page.value.scrollTop = props.restore.scroll;
  if (embedded_mode.value) {
    if (!props.restore) focus_target();
    return;
  }
  focus_target();
  await read_scope();
  const target = confirmed.value.entries.find(row => row.id === props.target);
  const suggestion = candidates.value.some(item => item.id === props.target);
  if (props.target && !target && !suggestion) bridge.notify("info", t("这条经验已删除。"));
  else if (props.correcting && target) start(target);
  else focus_target();
});

const review = computed(() => confirmed.value.review || { configured: false, enabled: false, at: "08:00" });
// What MOSS looks at and what it may suggest. Each change shows at once and saves alone; a failure puts back only that field.
const REVIEW_LENSES = [
  { key: "friction", label: t("介入多的"), hint: t("停止、撤回、改派、👎多的房间") },
  { key: "smooth", label: t("做得好的"), hint: t("一次派活就完成、你点了 👍 或直接采纳的房间") },
  { key: "costly", label: t("花得多的"), hint: t("额度或耗时最高的任务") },
  { key: "used_rules", label: t("用过经验的"), hint: t("派活时引用过经验的房间，看经验见效没有") },
];
const REVIEW_KINDS = [
  { key: "rule", label: t("经验"), hint: t("提出给主持人的经验") },
  { key: "workflow", label: t("工作流"), hint: t("重复三次以上的做法，起草成工作流") },
];
const ROOM_LISTS = [
  { field: "pinned_rooms", label: t("指定的房间"), hint: t("下次复盘一定看，看过就清掉") },
  { field: "exclude_rooms", label: t("不看的房间"), hint: t("复盘时跳过这些房间") },
];
const review_patch = ref({}), run_pending = ref(false);
const review_view = computed(() => ({ kinds: { rule: true, workflow: true }, lenses: ["friction", "smooth"], exclude_rooms: [], pinned_rooms: [],
  ...Object.fromEntries(["kinds", "lenses", "exclude_rooms", "pinned_rooms"].filter(key => review.value[key]).map(key => [key, review.value[key]])), ...review_patch.value }));
const review_rooms = computed(() => (view.value.rooms || []).filter(room => !room.system_kind && !room.archived));
async function save_review_fields(fields) {
  review_patch.value = { ...review_patch.value, ...fields };
  try { await bridge.manage_experience({ action: "review", mode: "set", ...fields }); }
  catch (error) { bridge.notify("error", error.message); }
  finally {
    review_patch.value = Object.fromEntries(Object.entries(review_patch.value).filter(([key, value]) => fields[key] !== value));
  }
}
const save_review_field = (field, value) => save_review_fields({ [field]: value });
const toggle_lens = (key, on) => save_review_field("lenses", on ? [...review_view.value.lenses, key] : review_view.value.lenses.filter(item => item !== key));
const toggle_kind = (key, on) => save_review_field("kinds", { ...review_view.value.kinds, [key]: on });
// A room is either skipped or pinned for the next review, never both: choosing one takes it out of the other in the same write.
function toggle_room(field, id, on) {
  const other = field === "exclude_rooms" ? "pinned_rooms" : "exclude_rooms";
  const fields = { [field]: on ? [...review_view.value[field], id] : review_view.value[field].filter(item => item !== id) };
  if (on && review_view.value[other].includes(id)) fields[other] = review_view.value[other].filter(item => item !== id);
  save_review_fields(fields);
}
const room_lists = ref({});
async function run_review() {
  run_pending.value = true;
  try { await bridge.manage_experience({ action: "review", mode: "run" }); bridge.notify("info", t("已交给 MOSS，复盘完成后结果会出现在这里。")); }
  catch (error) { bridge.notify("error", error.message); }
  finally { setTimeout(() => { run_pending.value = false; }, 3000); }
}
// The time wheel edits "HH:MM" directly, the same wheel as a discussion's time limit.
function pick_time(time) { if (time === at.value) return; at.value = time; time_edited.value = true; }
// The time row is a big clock that opens the wheel in place; closing it saves once (nothing is saved while turning).
const time_open = ref(false), time_picker = ref(null);
function toggle_time() {
  if (!time_open.value) { time_open.value = true; return; }
  time_picker.value?.settle();
  time_open.value = false;
  if (time_edited.value && at.value !== review_at.value) save_review(true);
}
watch(review_open, open => { if (!open && time_open.value) toggle_time(); });
// The schedule is saved with the display time zone; showing it via next_run keeps it right after the display zone changes.
const review_at = computed(() => review.value.next_run ? format_clock_time(review.value.next_run, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : review.value.at);
function open_review() { time_edited.value = false; at.value = review_at.value; review_open.value = true; refresh(); }
watch(review_at, (time) => { if (!time_edited.value) at.value = time; });
async function save_review(enabled) {
  review_busy.value = enabled;
  try {
    await bridge.manage_experience({ action: "review", mode: enabled ? "on" : "off", at: at.value, timezone: display_timezone() });
    time_edited.value = false;
    at.value = review_at.value;
  }
  catch (error) {
    // Only this setting goes back; the reason shows in the corner.
    time_edited.value = false;
    at.value = review_at.value;
    bridge.notify("error", error.message);
  }
  finally { review_busy.value = null; }
}
const unseen = computed(() => embedded_mode.value === "reviews" || (!embedded_mode.value && (tab.value !== "host" || scope_room.value))
  ? [] : candidates.value.filter(item => !item.seen).map(item => item.id));
watch(() => unseen.value.join(","), async ids => {
  if (!ids) return;
  try { await bridge.manage_experience({ action: "seen", ids: ids.split(",") }); }
  catch (error) { bridge.notify("error", error.message); }
}, { immediate: true });

async function change(action, id, fields = {}) {
  const key = id || "new";
  if (pending.value[key]) return;
  pending.value[key] = true;
  const original = draft.value;
  if (action === "add" || action === "edit") draft.value = null;
  try {
    const snapshot = await bridge.manage_experience({ action, id, ...fields });
    // The rule that came into force from a suggestion is marked briefly in the list below.
    const settled = snapshot?.admissions?.find(row => row.id === id && ["effective", "unreviewed"].includes(row.status));
    if (settled) mark(settled.proposal?.merge_into || settled.entry_id);
  } catch (error) {
    if ((action === "add" || action === "edit") && !draft.value) draft.value = original;
    bridge.notify("error", error.message);
  } finally { delete pending.value[key]; }
}
function confirm_remove() {
  const row = removing.value;
  removing.value = null;
  if (row) change("remove", row.id);
}
// 添加 opens its own dialog; the time limit is picked at its bottom and saved with the rule in one write.
const adding = ref(null);
const add_open = computed({ get: () => Boolean(adding.value), set: value => { if (!value) adding.value = null; } });
const ADD_LIMITS = [{ days: 0, label: () => t("长期") }, { days: 1, label: () => t("1 天") }, { days: 7, label: () => t("1 周") }, { days: 30, label: () => t("1 个月") }];
const limit_day = days => days ? calendar_day(Date.now() + (days - 1) * 86400000) : "";
async function save_new() {
  const { text, day } = adding.value;
  adding.value = null;
  pending.value.new = true;
  try { await bridge.manage_experience({ action: "add", text, ...(day ? { expires_at: day_expiry(day) } : {}) }); }
  catch (error) {
    adding.value = { text, day };
    bridge.notify("error", error.message);
  } finally { delete pending.value.new; }
}
async function start(row) {
  if (!row) {
    adding.value ||= { text: "", day: "" };
    return;
  }
  if (draft.value && draft.value.text.trim() && draft.value.id !== row?.id) {
    bridge.notify("warning", t("请先保存或取消正在编辑的经验。"));
    return;
  }
  draft.value = { id: row?.id || "", text: row?.text || "" };
  await nextTick();
  const field = page.value?.querySelector(".experience-editor textarea");
  field?.scrollIntoView({ block: "nearest" });
  field?.focus();
}
function save() {
  const { id, text } = draft.value;
  return change(id ? "edit" : "add", id || undefined, { text });
}
</script>

<template>
  <section ref="page" class="experience-page" :aria-label="embedded_mode === 'workflows' ? t('工作流建议') : embedded_mode === 'reviews' ? t('每日复盘') : t('经验')">
      <nav v-if="!embedded_mode" class="experience-nav" :aria-label="t('经验')">
        <button v-for="name in PRIMARY_TABS" :key="name" type="button" class="experience-nav-item" :aria-current="tab === name ? 'page' : undefined" @click="tab = name">{{ TAB_LABELS[name]() }}</button>
        <button type="button" class="experience-nav-item experience-history" @click="history_open = true"><UIcon name="i-lucide-history" />{{ t("版本历史") }}</button>
      </nav>
      <StrategyHistory v-if="history_open" @close="close_history" />
      <div class="experience-main">
      <header v-if="!embedded_mode" class="experience-head">
        <div class="experience-head-text">
          <UDropdownMenu v-if="tab === 'host'" :items="scope_menu" :disabled="scope_locked" :content="{ align: 'start', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
            <UButton :label="scope_label" trailing-icon="i-lucide-chevron-down" size="sm" color="neutral" variant="soft" class="experience-scope-button"
              :disabled="scope_locked" :aria-label="t('查看范围')" :title="scope_label" />
          </UDropdownMenu>
          <span class="experience-head-note">{{ tab === 'host' && scope_room ? scope_note : available ? TAB_NOTES[tab]() : unavailable_reason }}</span>
        </div>
        <div :id="head_id" class="experience-head-action">
          <UButton v-if="tab === 'host' && !scope_room" icon="i-lucide-plus" :label="t('添加')" size="sm" class="channel-primary-button" :disabled="!available" @click="start()" />
          <UButton v-else-if="tab === 'host' && !trial_draft" icon="i-lucide-pencil" :label="t('编辑试用规则')" size="sm" :disabled="!room_scope || !!trial_action" @click="edit_trial" />
          <UButton v-else-if="tab === 'host'" icon="i-lucide-plus" :label="t('添加')" size="sm" :disabled="!!trial_action" @click="add_trial_rule" />
        </div>
      </header>
      <p v-if="embedded_mode && unreachable && !available" class="experience-meta">{{ unavailable_reason }}</p>
      <div v-else-if="loading || (!embedded_mode && tab === 'host' && scope_room && !room_scope && scope_loading)" class="experience-section" role="status" :aria-label="t('正在读取…')">
        <USkeleton class="h-12 w-full" />
        <USkeleton class="h-4 w-24" />
        <USkeleton class="h-9 w-full" />
      </div>
      <template v-else-if="available">
      <!-- ① MOSS's daily review: set up or not, on or off, when it ran last and what it found. -->
      <section v-if="embedded_mode === 'reviews'" class="experience-card experience-status" :class="`is-${moss_state}`" :aria-label="t('每日复盘')">
        <button type="button" class="experience-moss" :title="moss_picture.title" @click="moss_state === 'unconfigured' ? setup_moss() : bridge.open_steward()">
          <img :src="moss_picture.src" alt="" class="experience-moss-avatar" />
          <i class="experience-moss-dot" :class="moss_state === 'unconfigured' ? 'is-off' : moss_busy ? 'is-busy' : attempt_warning(last_attempt) ? 'is-warning' : 'is-idle'" />
        </button>
        <div class="experience-status-text">
          <button type="button" class="experience-status-title" @click="moss_state === 'unconfigured' ? setup_moss() : bridge.open_steward()">
            {{ moss_state === "unconfigured" ? t("还没有配置 MOSS") : moss_state === "off" ? t("MOSS · 每日复盘未开启") : t("MOSS · 每日复盘") }}
          </button>
          <p class="experience-status-detail" :class="{ 'is-split': moss_state === 'on' && (last_attempt || last_report) }">
            <template v-if="moss_state === 'unconfigured'">{{ t("配置 MOSS 后可以开启每日复盘。") }}</template>
            <template v-else-if="moss_state === 'off'">{{ t("开启后，MOSS 每天复盘你介入较多的房间，报告显示在这里。") }}</template>
            <template v-else-if="last_attempt">
              <span class="experience-status-when">{{ t("每天 {time}", { time: review_at }) }}</span><span class="experience-status-sep"> · </span>
              <span class="experience-status-last" :class="{ 'is-warning': attempt_warning(last_attempt) }" :title="no_activity(last_attempt) && last_attempt.activity ? t('新任务链 {chains} 条，介入 {interventions} 次，不到唤醒门槛', { chains: last_attempt.activity.new_chains, interventions: last_attempt.activity.interventions }) : short_time(last_attempt.at || last_attempt.scheduled_for)">{{ attempt_text(last_attempt) }}</span>
            </template>
            <template v-else-if="last_report">
              <span class="experience-status-when">{{ t("每天 {time}", { time: review_at }) }}</span><span class="experience-status-sep"> · </span>
              <button type="button" class="experience-status-last" @click="follow_source(last_report.source)">{{ t("上次 {when} · {result}", { when: short_time(last_report.created_at), result: first_sentence(last_report.text) }) }}</button>
            </template>
            <template v-else>{{ t("每天 {time} · 还没有复盘过", { time: review_at }) }}</template>
          </p>
        </div>
        <div class="experience-status-tools">
          <UButton v-if="moss_state === 'unconfigured'" size="sm" variant="soft" :label="t('配置 MOSS')" @click="setup_moss" />
          <template v-else>
            <UButton v-if="moss_state === 'off'" size="sm" variant="soft" :label="t('开启')" @click="open_review" />
            <UButton size="sm" :variant="moss_state === 'off' ? 'ghost' : 'soft'" :color="moss_state === 'off' ? 'neutral' : undefined" class="experience-chat"
              :class="{ 'is-secondary': moss_state === 'off' }" :label="t('和 MOSS 聊')" @click="bridge.open_steward()" />
            <UButton v-if="moss_state === 'on'" icon="i-lucide-message-circle" size="sm" variant="soft" class="experience-chat-icon"
              :aria-label="t('和 MOSS 聊')" :title="t('和 MOSS 聊')" @click="bridge.open_steward()" />
            <UButton icon="i-lucide-settings" size="sm" color="neutral" variant="ghost" :aria-label="t('每日复盘设置')" :title="t('每日复盘设置')" @click="open_review" />
          </template>
        </div>
      </section>

      <CandidateScope v-if="embedded_mode === 'workflows'">
        <ExperienceCandidates workflows-only :initial-opened="candidate_opened" @opened-change="remember_candidates" @source="follow_source" @draft="open_draft" />
      </CandidateScope>
      <ExperienceMembers v-if="!embedded_mode && tab === 'members'" :head-target="'#' + head_id" @options="remember_hosts" />
      <template v-else-if="!embedded_mode">
        <template v-if="scope_room">
          <UButton v-if="!room_scope && !scope_loading" variant="outline" :label="t('重试')" @click="read_scope" />
          <section v-if="room_scope" class="experience-section">
            <div v-if="trial_draft" class="experience-group">
              <div v-for="(row, index) in trial_draft.entries" :key="row.id" class="experience-row">
                <textarea v-model="row.text" class="experience-field experience-row-main" rows="3" maxlength="4000" :disabled="!!trial_action" :aria-label="t('经验正文')" />
                <div class="experience-row-tools">
                  <span v-if="expired(row)" class="experience-tag is-warning">{{ t("已到期") }}</span>
                  <USwitch v-else v-model="row.enabled" size="sm" :disabled="!!trial_action" :aria-label="row.enabled ? t('停用这条经验') : t('启用这条经验')" />
                  <UButton icon="i-lucide-trash-2" color="neutral" variant="ghost" size="xs" :aria-label="t('删除这条经验')" :disabled="!!trial_action" @click="trial_draft.entries.splice(index, 1)" />
                </div>
              </div>
              <p v-if="trial_stale" class="experience-meta">{{ t("规则已变更。取消编辑后，请对照最新规则重新修改。") }}</p>
              <div class="strategy-actions">
                <UButton :label="t('取消')" variant="ghost" color="neutral" :disabled="!!trial_action" @click="trial_draft = null" />
                <UButton :label="t('保存试用')" :loading="trial_action === 'trial_save'" :disabled="scope_loading || trial_stale || trial_draft.entries.some(row => !row.text.trim())" @click="write_trial('trial_save')" />
              </div>
            </div>
            <template v-else>
              <ul v-if="room_scope.entries.length" class="experience-group">
                <li v-for="row in room_scope.entries" :key="row.id" class="experience-row" :class="{ 'is-off': !active_rule(row) }">
                  <div class="experience-row-main">
                    <p :ref="fold_ref" :data-rule="row.id" class="experience-text" :class="{ 'is-folded': !unfolded[row.id] }">{{ row.text }}</p>
                    <button v-if="foldable[row.id]" type="button" class="experience-link" :aria-expanded="Boolean(unfolded[row.id])" @click="unfolded[row.id] = !unfolded[row.id]">{{ unfolded[row.id] ? t("收起") : t("展开全文") }}</button>
                    <small v-if="row.expires_at" class="experience-meta">{{ short_time(row.expires_at) }}</small>
                  </div>
                  <span v-if="expired(row)" class="experience-tag is-warning">{{ t("已到期") }}</span>
                  <span v-else-if="!row.enabled" class="experience-tag">{{ t("已停用") }}</span>
                  <span v-else-if="scope_changes.some(item => item.id === row.id)" class="experience-tag is-accent">{{ t("试用中") }}</span>
                </li>
              </ul>
              <p v-else class="experience-meta">{{ t("还没有启用的通用规则") }}</p>
            </template>
            <template v-if="room_scope.trial">
              <h2 class="experience-group-title">{{ t("与默认配置的差异") }}</h2>
              <div v-for="item in scope_changes" :key="item.id" class="experience-group strategy-diff">
                <strong v-if="item.conflict">{{ t("默认规则也已修改，请先解决冲突。") }}</strong>
                <div v-for="side in ['before', 'after']" :key="side">
                  <small>{{ side === 'before' ? t("默认配置") : t("本房间试用") }}</small>
                  <p class="experience-text">{{ item[side]?.text ?? t("无此规则") }}</p>
                  <span v-if="item[side] && expired(item[side])" class="experience-tag is-warning">{{ t("已到期") }}</span>
                  <span v-else-if="item[side] && !item[side].enabled" class="experience-tag">{{ t("已停用") }}</span>
                  <span v-if="item[side]?.expires_at" class="experience-tag">{{ short_time(item[side].expires_at) }}</span>
                </div>
                <UButton v-if="trial_draft" size="xs" color="neutral" variant="outline" :label="t('此项沿用默认')" :disabled="!!trial_action || trial_stale" @click="use_default_rule(item)" />
              </div>
              <div v-if="!trial_draft" class="strategy-actions">
                <UButton :label="t('结束试用')" color="neutral" variant="outline" :loading="trial_action === 'trial_end'" :disabled="scope_loading || !!trial_action" @click="write_trial('trial_end')" />
                <UButton :label="t('设为默认')" :disabled="trial_conflict || scope_loading || !!trial_action || !scope_changes.length" :loading="trial_action === 'trial_promote'" @click="write_trial('trial_promote')" />
              </div>
            </template>
          </section>
        </template>
        <template v-else>
        <RuleSuggestionCard v-for="item in cards_by_rule.get('')" :id="'experience-' + item.id" :key="item.id" :item="item" management />
        <CandidateScope v-if="legacy.length || merge_pending">
          <ExperienceCandidates :initial-opened="candidate_opened" @opened-change="remember_candidates" @source="follow_source" />
        </CandidateScope>
        <section v-if="organized && !organized.sections" class="experience-section">
          <h2 class="experience-group-title">{{ t("主持人读到的") }}</h2>
          <p class="experience-group experience-text">{{ organized.text }}</p>
        </section>
        <section v-for="group in entry_groups" :key="group.key" class="experience-section">
          <h2 v-if="group.key === 'disabled'" class="experience-group-title">{{ t("已停用") }}</h2>
          <div v-if="!group.rows.length" class="experience-group experience-empty-card is-first">
            <strong>{{ t("还没有启用的通用规则") }}</strong>
            <p>{{ t("添加一条规则，告诉主持人如何分工、选择模型或安排额度。") }}</p>
          </div>
          <ul v-if="group.rows.length" class="experience-group">
            <template v-for="row in group.rows" :key="row.id">
            <li :id="'experience-' + row.id" class="experience-row" :class="{ 'is-off': !active_rule(row), 'is-highlighted': highlighted === row.id }" tabindex="-1">
              <form v-if="draft && draft.id === row.id" class="experience-editor" @submit.prevent="save">
                <label>{{ t("经验正文") }}<textarea v-model="draft.text" class="experience-field" rows="4" maxlength="4000" required /></label>
                <div class="experience-actions"><UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!draft.text.trim() || pending[row.id]" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="draft = null" /></div>
              </form>
              <template v-else>
                <div class="experience-row-main">
                  <p :ref="fold_ref" :data-rule="row.id" class="experience-text" :class="{ 'is-folded': !unfolded[row.id] }">{{ row.text }}</p>
                  <button v-if="foldable[row.id]" type="button" class="experience-link" :aria-expanded="Boolean(unfolded[row.id])" @click="unfolded[row.id] = !unfolded[row.id]">{{ unfolded[row.id] ? t("收起") : t("展开全文") }}</button>
                  <p class="experience-meta">
                    <button v-if="entry_sources(row).length" type="button" class="experience-link" :aria-expanded="Boolean(sources_open[row.id])" @click="sources_open[row.id] = !sources_open[row.id]">{{ t('出处 {count} 处', { count: entry_sources(row).length }) }}</button>
                    <span v-else-if="!row.distilled && learned(row)">{{ source_label(row.source) }}</span>
                    <span>{{ entry_sources(row).length || (!row.distilled && learned(row)) ? " · " : "" }}{{ short_date(row.updated_at) }}</span>
                    <template v-if="usage_label(row)"> · <button type="button" class="experience-link" :aria-expanded="Boolean(citations[row.id])" @click="toggle_citations(row)">{{ usage_label(row) }}</button></template>
                    <span v-if="expired(row)" class="experience-tag is-warning" :title="row.expires_at ? short_time(row.expires_at) : undefined">{{ t("已到期") }}</span>
                    <span v-else-if="row.expires_at" class="experience-tag" :class="{ 'is-warning': expiry_soon(row.expires_at) }" :title="short_time(row.expires_at)">{{ expiry_label(row.expires_at) }}</span>
                    <span v-if="row.unreviewed" class="experience-tag">{{ t("未经整理") }}</span>
                    <span v-if="row.user_modified && learned(row)" class="experience-tag">{{ t("你改过") }}</span>
                  </p>
                  <form v-if="expiry_draft?.id === row.id" class="experience-expiry" @submit.prevent="save_expiry(row.id, expiry_draft.day)">
                    <input v-model="expiry_draft.day" type="date" class="experience-field" :min="calendar_day(Date.now())" :aria-label="t('期限')" required />
                    <UButton type="submit" size="xs" variant="soft" :label="t('保存')" />
                    <UButton v-if="row.expires_at" size="xs" color="neutral" variant="ghost" :label="t('改成长期')" @click="save_expiry(row.id, '')" />
                    <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" @click="expiry_draft = null" />
                  </form>
                  <ul v-if="citations[row.id]" class="experience-sources">
                    <li v-if="!citations[row.id].rows" class="experience-meta">{{ t("读取中…") }}</li>
                    <li v-for="item in citations[row.id].rows || []" :key="item.room_id + ':' + item.message_id">
                      <button type="button" class="experience-link" @click="follow_source(item)">{{ t("{room} #{id}", { room: item.room_title || room_name(item.room_id), id: item.message_id }) }} · {{ short_time(item.created_at) }}</button>
                    </li>
                  </ul>
                  <ul v-if="sources_open[row.id] && entry_sources(row).length" class="experience-sources">
                    <li v-for="from in entry_sources(row)" :key="from.room_id + ':' + from.message_id" class="experience-source-row">
                      <button type="button" class="experience-link" @click="follow_source(from)">{{ t("{room} #{id}", { room: room_name(from.room_id), id: from.message_id }) }}</button>
                      <span v-if="from.excerpt" class="experience-source-excerpt">{{ from.excerpt }}</span>
                      <UButton size="xs" color="neutral" variant="ghost" :label="t('撤掉')" :title="t('撤掉这处依据')" :disabled="pending[row.id] || active_draft(row)" @click="change('revoke-source', row.id, { room_id: from.room_id, message_id: from.message_id })" />
                    </li>
                  </ul>
                </div>
                <div class="experience-row-tools">
                  <USwitch :model-value="active_rule(row)" size="sm" :disabled="expired(row) || pending[row.id] || active_draft(row)" :title="expired(row) ? t('已到期') : active_draft(row) ? t('这条经验已有待入库的修改。') : undefined" :aria-label="active_rule(row) ? t('停用这条经验') : t('启用这条经验')" @update:model-value="change($event ? 'enable' : 'disable', row.id)" />
                  <UDropdownMenu :items="row_menu(row)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                    <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[row.id] || active_draft(row)" :aria-label="t('更多操作')" :title="active_draft(row) ? t('这条经验已有待入库的修改。') : t('更多操作')" />
                  </UDropdownMenu>
                </div>
              </template>
            </li>
            <li v-for="item in cards_by_rule.get(row.id)" :key="item.id" class="experience-log-row">
              <RuleSuggestionCard :id="'experience-' + item.id" :item="item" management />
            </li>
            </template>
          </ul>
        </section>
        </template>
        <section class="experience-section">
          <h2 class="experience-group-title">{{ t("主持策略") }}</h2>
          <HostStrategySettings v-if="strategy_text !== null" :key="scope_room" management :model-value="strategy_text" />
          <UButton v-else-if="room_scope && !scope_loading" :label="t('重试')" variant="outline" @click="read_scope" />
        </section>
        <section v-if="!scope_room && (model_rules.length || (rule_draft && !model_rules.some(rule => rule.id === rule_draft.id)))" class="experience-section">
          <h2 class="experience-group-title">{{ t("按模型") }}</h2>
          <ul class="experience-group">
            <li v-if="rule_draft && !model_rules.some(rule => rule.id === rule_draft.id)" :id="'experience-' + rule_draft.id" class="experience-row">
              <form class="experience-editor" @submit.prevent="save_model_rule">
                <label>{{ t("{model} 主持时", { model: rule_draft.model }) }}<textarea v-model="rule_draft.text" class="experience-field" rows="3" maxlength="4000" required /></label>
                <div class="experience-actions"><UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!rule_draft.text.trim()" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="rule_draft = null" /></div>
              </form>
            </li>
            <li v-for="rule in model_rules" :id="'experience-' + rule.id" :key="rule.id" class="experience-row" :class="{ 'is-off': !rule.enabled, 'is-highlighted': highlighted === rule.id }" tabindex="-1">
              <form v-if="rule_draft?.id === rule.id" class="experience-editor" @submit.prevent="save_model_rule">
                <textarea v-model="rule_draft.text" class="experience-field" rows="3" maxlength="4000" required :aria-label="rule.model" />
                <div class="experience-actions"><UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="!rule_draft.text.trim()" /><UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="rule_draft = null" /></div>
              </form>
              <template v-else>
                <div class="experience-row-main">
                  <p class="experience-text">{{ rule.text }}</p>
                  <p class="experience-tags"><span class="experience-tag">{{ t("{model} 主持时", { model: rule.model }) }}</span></p>
                </div>
                <div class="experience-row-tools">
                  <USwitch :model-value="rule.enabled" size="sm" :aria-label="rule.model" @update:model-value="save_host_rule(bridge, rule.id, { enabled: $event })" />
                  <UDropdownMenu :items="model_rule_menu(rule)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                    <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('更多操作')" :title="t('更多操作')" />
                  </UDropdownMenu>
                </div>
              </template>
            </li>
          </ul>
        </section>
        <details v-if="!scope_room" class="experience-fold" @toggle="toggle_builtin">
          <summary>{{ t("内置") }}</summary>
          <ExperienceBuiltin v-if="builtin_open" :in-use="in_use_hosts || []" @write="write_model_rule" />
        </details>
      </template>

      <details v-if="!embedded_mode && tab === 'host' && !scope_room" class="experience-fold" :open="records_open" @toggle="records_open = $event.target.open">
        <summary>{{ t("旧记录") }}</summary>
        <section v-if="records_open" class="experience-section">
        <h2 v-if="change_log.length" class="experience-group-title">{{ t("改动") }}</h2>
        <ul v-if="change_log.length" class="experience-group">
          <li v-for="row in change_log" :key="row.key" class="experience-log-row">
            <div class="experience-log-line">
              <button type="button" class="experience-log-main" @click="log_open[row.key] = !log_open[row.key]">
                <span class="experience-log-text">{{ row.title }}</span>
                <span class="experience-tags"><span class="experience-tag">{{ short_time(row.at) }}</span></span>
              </button>
              <UButton v-if="row.job?.can_undo" size="xs" color="neutral" variant="ghost" :label="t('撤销')" :title="t('整批退回，这几条回到列表')" @click="undo_merge(row.job)" />
              <UButton v-if="row.kind === 'expired'" size="xs" color="neutral" variant="ghost" :label="t('放回')" @click="restore_candidates(row.items)" />
            </div>
            <ExperienceMergeChanges v-if="log_open[row.key] && row.job" :job="row.job" />
            <ul v-else-if="log_open[row.key]" class="experience-sources">
              <li v-for="(line, index) in row.lines" :key="index" class="experience-meta">{{ line }}</li>
            </ul>
          </li>
        </ul>
          <p v-if="!change_log.length && !log_rows.length" class="experience-meta">{{ t("暂无记录") }}</p>
          <ul v-if="log_rows.length" class="experience-group">
            <li v-for="{ key, row } in log_rows" :key="key" class="experience-log-row">
              <button type="button" class="experience-log-main" @click="follow_source(row.source)">
                <span class="experience-log-text">{{ first_line(row.text) }}</span>
                <span class="experience-meta">{{ short_time(row.created_at) }} · {{ row.source.kind === "host" ? room_name(row.source.room_id) : t("你") }}</span>
              </button>
            </li>
          </ul>
        </section>
      </details>
      <section v-if="embedded_mode === 'reviews'" class="experience-section">
        <p v-if="!log_rows.length" class="experience-group experience-empty-card">{{ t("还没有复盘记录。") }}</p>
        <ul v-else class="experience-group">
          <li v-for="item in log_rows" :key="item.key" class="experience-log-row">
              <div class="experience-log-line">
                <!-- Rows that expand toggle on a click; jumping away is the explicit entry at the end of the list, so a stray click never leaves the page. -->
                <button type="button" class="experience-log-main" :aria-expanded="log_expandable(item.row) ? Boolean(log_open[item.row.source.message_id]) : undefined"
                  @click="log_expandable(item.row) ? toggle_report(item.row) : follow_source(item.row.source)">
                  <span class="experience-log-text">{{ first_line(item.row.text) }}</span>
                  <span class="experience-tags">
                    <span class="experience-tag">{{ item.row.source.kind === "moss" ? t("MOSS 每日复盘") : item.row.source.kind === "host" ? room_name(item.row.source.room_id) : t("你") }}</span>
                    <span class="experience-tag">{{ short_time(item.row.created_at) }}</span>
                    <span v-if="report_scope(item.row)" class="experience-tag">{{ report_scope(item.row) }}</span>
                    <span v-if="log_result(item.row)" class="experience-tag is-result">{{ log_result(item.row) }}</span>
                  </span>
                </button>
                <!-- A plain button wearing the same arrow as the other rows, so every row's arrow sits in one column. -->
                <button v-if="log_expandable(item.row)" type="button" class="experience-history-toggle"
                  :aria-expanded="Boolean(log_open[item.row.source.message_id])" :aria-label="t('展开')" @click="toggle_report(item.row)">
                  <UIcon :name="log_open[item.row.source.message_id] ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="experience-history-arrow" />
                </button>
                <UIcon v-else name="i-lucide-chevron-right" class="experience-history-arrow" />
              </div>
              <ul v-if="log_open[item.row.source.message_id]" class="experience-sources">
                <li v-for="entry in report_items(item.row)" :key="entry.id">
                  <div class="experience-history-item">
                    <UIcon :name="entry.kind === 'workflow' ? 'i-lucide-workflow' : 'i-lucide-lightbulb'" :class="entry.kind === 'workflow' ? 'is-workflow' : 'is-rule'" />
                    <span class="experience-history-text">{{ entry.situation || entry.text || entry.before }}</span>
                    <span class="experience-tag" :class="`is-${entry.status || 'pending'}`">{{ experience_status(entry.status) }}</span>
                  </div>
                </li>
                <li>
                  <button type="button" class="experience-history-item" @click="follow_source(item.row.source)">
                    <UIcon name="i-lucide-arrow-up-right" />
                    <span class="experience-history-text">{{ t("查看复盘原文") }}</span>
                  </button>
                </li>
              </ul>
          </li>
        </ul>
      </section>

      <section v-if="embedded_mode === 'workflows' && workflow_history.length" class="experience-section">
        <h2 class="experience-group-title">{{ t("已处理") }}</h2>
        <ul class="experience-group">
          <li v-for="item in workflow_history" :id="'experience-' + item.id" :key="item.id" class="experience-log-row" tabindex="-1">
            <div class="experience-log-line">
              <span class="experience-log-main">
                <span class="experience-log-text">{{ item.text }}</span>
                <span class="experience-tags"><span class="experience-tag" :class="`is-${item.status}`">{{ experience_status(item.status) }}</span><span class="experience-tag">{{ short_date(item.decided_at) }}</span></span>
              </span>
            </div>
          </li>
        </ul>
      </section>

      </template>
      </div>
    <USlideover v-if="embedded_mode === 'reviews'" v-model:open="review_open" :title="t('每日复盘')">
      <template #body>
        <div class="review-settings" :class="{ 'is-off': !review.configured || !(review_busy ?? review.enabled), 'is-unconfigured': !review.configured }">
          <div class="review-group">
            <div v-if="review.configured" class="review-row">
              <span>{{ t("每日复盘") }}</span>
              <USwitch :model-value="review_busy ?? review.enabled" :disabled="review_busy !== null" :aria-label="t('每日复盘')" @update:model-value="save_review" />
            </div>
            <div v-else class="review-row">
              <span>{{ t("先配置 MOSS") }}</span>
              <UButton size="sm" variant="soft" :label="t('配置')" @click="setup_moss" />
            </div>
          </div>
          <h3 class="review-group-title review-dim">{{ t("何时") }}</h3>
          <div class="review-group review-dim">
            <div class="review-row">
              <span>{{ t("时间") }}</span>
              <button type="button" class="review-time" :class="{ 'is-open': time_open }" :aria-expanded="time_open" @click="toggle_time">{{ at || review_at }}</button>
            </div>
            <div v-if="time_open" class="review-wheel">
              <LimitPicker ref="time_picker" inline :clock="at || '08:00'" :clock-label="t('时间')" @update:clock="pick_time" />
            </div>
          </div>
          <p class="review-foot review-dim">{{ display_timezone() }}<template v-if="last_report"> · {{ t("上次 {when}", { when: short_time(last_report.created_at) }) }}</template></p>
          <h3 class="review-group-title review-ready">{{ t("看什么") }}</h3>
          <div class="review-group review-ready">
            <div v-for="lens in REVIEW_LENSES" :key="lens.key" class="review-row" :title="lens.hint">
              <span>{{ lens.label }}</span>
              <USwitch :model-value="review_view.lenses.includes(lens.key)" :aria-label="lens.label"
                :disabled="review_view.lenses.length === 1 && review_view.lenses.includes(lens.key)" @update:model-value="toggle_lens(lens.key, $event)" />
            </div>
            <template v-for="list in ROOM_LISTS" :key="list.field">
              <div class="review-row">
                <span>{{ list.label }}</span>
                <button type="button" class="review-value" :aria-expanded="Boolean(room_lists[list.field])" :title="list.hint" @click="room_lists[list.field] = !room_lists[list.field]">
                  {{ t("{count} 个", { count: review_view[list.field].length }) }}<UIcon name="i-lucide-chevron-right" :class="{ 'is-open': room_lists[list.field] }" />
                </button>
              </div>
              <ul v-if="room_lists[list.field]" class="review-rooms">
                <li v-if="!review_rooms.length" class="experience-meta">{{ t("还没有房间。") }}</li>
                <li v-for="room in review_rooms" :key="room.id">
                  <UCheckbox :model-value="review_view[list.field].includes(room.id)" :label="room.title || room.id" @update:model-value="toggle_room(list.field, room.id, $event)" />
                </li>
              </ul>
            </template>
          </div>
          <h3 class="review-group-title review-ready">{{ t("提什么") }}</h3>
          <div class="review-group review-ready">
            <div v-for="kind in REVIEW_KINDS" :key="kind.key" class="review-row" :title="kind.hint">
              <span>{{ kind.label }}</span>
              <USwitch :model-value="review_view.kinds[kind.key]" :aria-label="kind.label"
                :disabled="review_view.kinds[kind.key] && Object.values(review_view.kinds).filter(Boolean).length === 1" @update:model-value="toggle_kind(kind.key, $event)" />
            </div>
          </div>
          <div class="review-group review-ready">
            <button type="button" class="review-row review-run" :disabled="run_pending" :title="t('现在跑一次，不占今天的定时')" @click="run_review">{{ run_pending ? t("已交给 MOSS") : t("立即复盘") }}</button>
          </div>
        </div>
      </template>
    </USlideover>
    <UModal v-if="!embedded_mode" v-model:open="add_open" :title="t('添加经验')" :ui="{ content: 'glass-panel studio-modal experience-add-modal', body: 'dialog-body' }">
      <template #body>
        <form v-if="adding" id="experience-add-form" class="experience-editor" @submit.prevent="save_new">
          <label>{{ t("经验正文") }}<textarea v-model="adding.text" class="experience-field" rows="6" maxlength="4000" required autofocus /></label>
          <div class="experience-add-limit" role="group" :aria-label="t('期限')">
            <span>{{ t("期限") }}</span>
            <UButton v-for="limit in ADD_LIMITS" :key="limit.days" size="xs" :color="adding.day === limit_day(limit.days) ? 'primary' : 'neutral'"
              :variant="adding.day === limit_day(limit.days) ? 'soft' : 'ghost'" :aria-pressed="adding.day === limit_day(limit.days)" :label="limit.label()" @click="adding.day = limit_day(limit.days)" />
            <input v-model="adding.day" type="date" class="experience-field" :min="calendar_day(Date.now())" :aria-label="t('期限')" />
          </div>
        </form>
      </template>
      <template #footer>
        <UButton color="neutral" variant="ghost" :label="t('取消')" @click="adding = null" />
        <UButton type="submit" form="experience-add-form" :label="t('保存')" :disabled="!adding?.text.trim() || pending.new" />
      </template>
    </UModal>
    <ConfirmDialog v-if="!embedded_mode" :open="Boolean(removing)" :title="t('删除这条经验')" :confirm-label="t('删除')" danger
      :description="removing?.id === 'host' ? t('这是原主持人提示词全文，删除后无法恢复。') : [...String(removing?.text || '')].slice(0, 60).join('')"
      @update:open="value => { if (!value) removing = null; }" @confirm="confirm_remove" />
  </section>
</template>

<style>
/* Not scoped: the page's tab components (成员, 内置) share these experience-/review- classes. */
/* The page scrolls itself like 工作流; rules are paragraphs, so the column stays at 880px to keep lines readable. */
.experience-page { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; align-content: start; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; padding: 24px max(28px, calc((100% - 880px) / 2)) 40px; overflow-wrap: anywhere; }
.experience-page { gap: 14px; }
.experience-main { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; align-content: start; min-width: 0; }
.experience-nav { display: flex; align-items: center; gap: 4px; padding-bottom: 8px; border-bottom: 1px solid var(--ui-border-muted); }
.experience-history { margin-inline-start: auto; }
.strategy-actions { display: flex; align-items: center; gap: 8px; }
.strategy-actions { flex-wrap: wrap; justify-content: flex-end; padding: 10px 12px; }
.experience-group.strategy-diff { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; padding: 12px; }
.strategy-diff small { color: var(--ui-text-muted); }
.strategy-diff strong, .experience-group > .experience-meta { grid-column: 1 / -1; color: var(--ui-warning); font-size: 13px; }
.experience-count { padding: 0 8px; border-radius: 999px; background: color-mix(in srgb, var(--channel-accent) 16%, transparent); color: var(--channel-accent); font-size: 12px; line-height: 18px; }
.experience-fold > summary { cursor: pointer; font-size: 14px; font-weight: 600; padding: 8px 0; }
.experience-fold[open] > summary { margin-bottom: 6px; }
.experience-nav-item { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 6px 12px; border-radius: 8px; color: var(--ui-text-muted); font-size: 14px; white-space: nowrap; }
@media (hover: hover) { .experience-nav-item:hover { background: color-mix(in srgb, var(--ui-text) 5%, transparent); } }
.experience-nav-item[aria-current="page"] { background: color-mix(in srgb, var(--channel-accent) 12%, transparent); color: var(--ui-text-highlighted); font-weight: 600; }
/* One toolbar row for both tabs: scope and count on the left, the single add action on the right; same height either way. */
.experience-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 32px; }
.experience-head-text { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; }
.experience-scope-button { flex-shrink: 1; min-width: 0; max-width: 240px; }
.experience-scope-button :is(span, [class*="label"]) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.experience-head-note { min-width: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.experience-head-action { display: flex; flex-shrink: 0; align-items: center; gap: 8px; }
.experience-none { padding: 4px 2px; }
.experience-select-menu { width: max-content; min-width: var(--reka-select-trigger-width); max-width: calc(100vw - 32px); }
.experience-select-menu .experience-select-label { white-space: normal; }
@media (max-width: 640px) {
  .experience-group.strategy-diff { grid-template-columns: minmax(0, 1fr); }
  .experience-nav-item { padding-inline: 8px; }
}
.experience-card { border: 1px solid var(--ui-border-muted); border-radius: 12px; }
.experience-status { display: flex; align-items: center; gap: 12px; padding: 12px 14px; background: color-mix(in srgb, var(--channel-accent) 7%, transparent); }
.experience-status.is-unconfigured { background: color-mix(in srgb, var(--ui-text) 5%, transparent); }
.experience-moss { position: relative; flex-shrink: 0; width: 36px; height: 36px; }
.experience-moss-avatar { width: 36px; height: 36px; border-radius: 50%; object-fit: cover; }
.experience-moss-dot { position: absolute; right: -1px; bottom: -1px; width: 10px; height: 10px; border: 2px solid var(--ui-bg); border-radius: 50%; background: var(--ui-success); }
.experience-moss-dot.is-off { background: var(--ui-text-dimmed); }
.experience-moss-dot.is-busy { background: var(--channel-accent); animation: experience-breathe 1.6s ease-in-out infinite; }
.review-settings { display: grid; gap: 8px; }
.review-group { overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.review-group + .review-group-title { margin-top: 8px; }
.review-group-title { margin: 8px 14px 0; color: var(--ui-text-dimmed); font-size: 12px; font-weight: 400; }
.review-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 0 14px; font-size: 14px; }
.review-row + .review-row { border-top: 1px solid var(--ui-border-muted); }
.review-time { padding: 2px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-highlighted); font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.4; }
.review-time.is-open { color: var(--channel-accent); }
.review-wheel { padding: 0 14px 10px; border-top: 1px solid var(--ui-border-muted); }
.review-foot { margin: 0 14px; color: var(--ui-text-dimmed); font-size: 12px; }
.review-settings.is-off .review-dim, .review-settings.is-unconfigured .review-ready { opacity: .4; pointer-events: none; }
.review-value { display: inline-flex; align-items: center; gap: 4px; color: var(--ui-text-muted); font-size: 14px; }
.review-value .is-open { transform: rotate(90deg); }
.review-rooms { display: grid; gap: 6px; max-height: 240px; margin: 0; padding: 10px 14px; overflow-y: auto; border-top: 1px solid var(--ui-border-muted); list-style: none; }
.review-run { justify-content: center; width: 100%; color: var(--channel-accent); font-weight: 600; }
.review-run:disabled { color: var(--ui-text-muted); }
.experience-moss-dot.is-warning { background: var(--ui-warning); }
@keyframes experience-breathe { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .experience-moss-dot.is-busy { animation: none; } }
.experience-status-text { flex: 1; display: grid; gap: 2px; min-width: 0; justify-items: start; }
.experience-status-title { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; text-align: left; }
.experience-status-detail { display: -webkit-box; max-width: 100%; margin: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 1.5; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
/* Two lines at most, and always room for two on a phone, so the card and the tabs below keep their place whatever it says. */
.experience-chat-icon { display: none; }
@media (max-width: 640px) {
  .experience-status-detail { height: 3em; }
  .experience-status-detail.is-split { display: block; }
  .experience-status-detail.is-split > * { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .experience-status-detail > .experience-status-sep { display: none; }
  .experience-status-tools .experience-chat { display: none; }
  .experience-chat-icon { display: inline-flex; }
}
.experience-empty-card.is-first { display: grid; justify-items: center; gap: 6px; padding: 36px 20px; text-align: center; }
.experience-empty-card.is-first strong { color: var(--ui-text-highlighted); font-size: 14px; }
.experience-empty-card.is-first p { margin: 0 0 8px; }
.experience-panel .experience-organized :is(h1, h2, h3, h4, h5, h6) { margin: 14px 0 4px; font-size: 13px; font-weight: 600; }
.experience-panel .experience-organized > :first-child { margin-top: 0; }
.experience-organized .experience-anchor { display: inline-flex; min-width: 18px; height: 16px; padding: 0 4px; justify-content: center; align-items: center; border-radius: 4px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-muted); font-size: 11px; line-height: 1; vertical-align: 1px; }
@media (hover: hover) { .experience-organized .experience-anchor:hover { color: var(--ui-text-highlighted); background: color-mix(in srgb, var(--ui-text) 14%, transparent); } }
.experience-status-last { color: inherit; text-align: left; }
.experience-status-last.is-warning { color: var(--ui-warning); }
@media (hover: hover) { .experience-status-title:hover, .experience-status-last:hover { text-decoration: underline; text-underline-offset: 2px; } }
.experience-status-tools { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
.experience-expiry { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.experience-expiry .experience-field { width: auto; padding: 2px 8px; font-size: 13px; }
.experience-group.experience-merge { display: grid; gap: 8px; padding: 12px 14px; }
.experience-merge.is-conflict, .experience-merge.is-failed { border-color: color-mix(in srgb, var(--ui-warning) 55%, transparent); }
.experience-merge.is-conflict .experience-merge-head, .experience-merge.is-failed .experience-merge-head { color: var(--ui-warning); }
.experience-merge.is-effective .experience-merge-head > [class*="icon"] { color: var(--ui-success); }
.experience-merge-head { display: flex; align-items: flex-start; gap: 10px; }
.experience-merge-head > [class*="icon"] { flex-shrink: 0; width: 16px; height: 16px; margin-top: 2px; }
.experience-merge-title { flex: 1; display: grid; gap: 2px; min-width: 0; text-align: left; }
.experience-merge-title strong { color: var(--ui-text-highlighted); font-size: 14px; }
.experience-merge-title small { color: var(--ui-text-muted); font-size: 12px; }
.experience-merge-body { display: grid; gap: 4px; padding-left: 26px; }
.experience-merge-body > small { color: var(--ui-text-dimmed); font-size: 11px; margin-top: 4px; }
.experience-merge-line { margin: 0; font-size: 13px; line-height: 1.6; }
.experience-merge-body > .experience-link { justify-self: start; margin-top: 4px; }
.experience-merge-full { display: grid; gap: 8px; margin-top: 6px; }
.experience-merge-full small { color: var(--ui-text-dimmed); font-size: 11px; }
.experience-merge-actions { justify-content: flex-end; }
.experience-conflict { display: grid; gap: 6px; }
.experience-conflict > p { margin: 0; }
.experience-conflict-text { display: grid; gap: 2px; padding: 8px 10px; border: 1px solid var(--ui-border-muted); border-radius: 8px; font-size: 13px; line-height: 1.6; white-space: pre-wrap; }
.experience-conflict-text > small { color: var(--ui-text-dimmed); font-size: 11px; }
.experience-conflict-side { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 8px; padding: 8px 10px; border: 1px solid var(--ui-border-muted); border-radius: 8px; cursor: pointer; }
.experience-conflict-side > small { grid-column: 2; }
.experience-conflict-side.is-chosen { border-color: var(--channel-accent); background: color-mix(in srgb, var(--channel-accent) 8%, transparent); }
/* Flex, not grid: iOS Safari sizes a grid row from the one-line title as if it wrapped, leaving tall blank bands (#26051). */
.experience-pending.experience-candidate { display: flex; align-items: flex-start; gap: 10px; }
.experience-candidate > .experience-kind { flex-shrink: 0; }
.experience-candidate > .experience-pending-main { display: flex; flex: 1; flex-direction: column; gap: 6px; min-width: 0; }
.experience-candidate .experience-admission-line { width: 100%; min-width: 0; }
.experience-candidate.is-chosen { background: color-mix(in srgb, var(--channel-accent) 5%, transparent); }
.experience-candidate .is-chosen { font-weight: 600; }
.experience-submit-bar { position: sticky; bottom: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: var(--ui-bg); box-shadow: 0 -4px 16px #0003; }
.experience-submit-bar > span { color: var(--ui-text-toned); font-size: 13px; }
.experience-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 34px; }
.experience-toolbar-note { color: var(--ui-text-dimmed); font-size: 12px; }
.experience-tab-count { margin-left: 4px; color: var(--ui-text-dimmed); font-size: 12px; }
.experience-organized.is-folded { display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; }
.experience-fixed-head { justify-content: space-between; width: 100%; color: var(--ui-text-muted); font-size: 13px; text-align: left; }
.experience-fixed-chevron { flex-shrink: 0; transition: transform .15s; }
.experience-fixed-chevron.is-up { transform: rotate(180deg); }
.experience-fixed-note { text-align: left; }
.experience-tabs { display: flex; gap: 2px; padding: 2px; border-radius: 9px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); }
.experience-tabs > button { flex: 1; height: 30px; overflow: hidden; border-radius: 7px; color: var(--ui-text-muted); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.experience-tabs > button { min-inline-size: max-content; }
.experience-tabs > button:nth-child(2) { min-inline-size: 5em; }
.experience-tabs > button[aria-selected="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); box-shadow: 0 1px 3px rgb(0 0 0 / .2); }
.experience-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; }
.experience-empty-card { padding: 20px 14px; color: var(--ui-text-muted); font-size: 13px; text-align: center; }
.experience-panel { display: grid; gap: 8px; padding: 14px; }
.experience-panel-title { margin: 0; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; }
.experience-panel .experience-organized { line-height: 1.7; }
.experience-log-row { display: grid; gap: 6px; padding: 10px 14px; }
.experience-log-row + .experience-log-row { border-top: 1px solid var(--ui-border-muted); }
.experience-log-line { display: flex; align-items: center; gap: 8px; }
.experience-log-main { flex: 1; display: grid; gap: 4px; min-width: 0; text-align: left; }
.experience-log-text { overflow: hidden; font-size: 14px; text-overflow: ellipsis; white-space: nowrap; }
.experience-source-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.experience-source-excerpt { flex: 1; min-width: 0; color: var(--ui-text-toned); font-size: 12px; }
@media (max-width: 640px) {
  .experience-source-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; width: 100%; }
  .experience-source-row > * { justify-self: start; }
  .experience-source-row > button:last-child { justify-self: end; }
  .experience-source-row > .experience-source-excerpt { grid-column: 1 / -1; grid-row: 2; }
}
.experience-tag.is-error { color: var(--ui-error); }
.experience-admission.is-checking .experience-admission-line { opacity: .6; }
.experience-empty { margin: 0; padding: 48px 0; color: var(--ui-text-muted); font-size: 14px; text-align: center; }
.experience-section { display: grid; gap: 8px; }
.experience-group-title { margin: 0; color: var(--ui-text-muted); font-size: 12px; font-weight: 600; }
.experience-group { margin: 0; padding: 0; list-style: none; overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.experience-row { display: flex; align-items: flex-start; gap: 12px; padding: 12px 14px; border-left: 3px solid transparent; transition: border-color .3s; }
.experience-row + .experience-row { border-top: 1px solid var(--ui-border-muted); }
.experience-row.is-highlighted { border-left-color: var(--channel-accent); }
.experience-row.is-off .experience-text { opacity: .5; }
.experience-row-main { flex: 1; min-width: 0; display: grid; gap: 4px; justify-items: start; }
.experience-row-tools { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
.experience-text { margin: 0; white-space: pre-wrap; color: var(--ui-text); font-size: 14px; line-height: 1.6; }
.experience-text.is-folded { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.experience-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 4px; margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.experience-link { color: var(--ui-text-muted); font-size: 12px; text-decoration: underline; text-underline-offset: 2px; }
@media (hover: hover) { .experience-link:hover { color: var(--ui-text-highlighted); } }
.experience-sources { display: grid; gap: 4px; justify-self: stretch; margin: 0; padding: 0 0 0 4px; list-style: none; }
.experience-history-row { display: grid; gap: 6px; }
.experience-report-text { flex-basis: 100%; margin: 4px 0 0; }
/* 待你确认 (#23659): one container per source like the rule groups below; each suggestion one line until opened. */
.experience-waiting { gap: 16px; margin-bottom: 8px; }
.experience-waiting-heading { display: flex; align-items: center; gap: 8px; margin: 0; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; }
.experience-history-item { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 28px; padding: 2px 6px; border-radius: 6px; text-align: left; }
@media (hover: hover) { .experience-history-item:hover { background: color-mix(in srgb, var(--ui-text) 6%, transparent); } }
.experience-history-text { flex: 1; min-width: 0; overflow: hidden; font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.experience-history-item .is-rule { color: var(--channel-accent); }
.experience-history-item .is-workflow { color: var(--ui-success); }
.experience-history-arrow { color: var(--ui-text-muted); }
.experience-history-toggle { display: flex; align-self: stretch; align-items: center; }
.experience-tag.is-accepted, .experience-tag.is-edited { color: var(--ui-success); }
.experience-waiting-group { border-radius: 12px; }
.experience-waiting-head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 6px 10px; padding: 10px 16px; }
.experience-waiting-head.is-moss { background: color-mix(in srgb, var(--channel-accent) 7%, transparent); }
.experience-waiting-icon { flex-shrink: 0; margin-top: 2px; color: var(--ui-text-muted); }
.experience-waiting-head.is-moss .experience-waiting-icon { color: var(--channel-accent); }
.experience-waiting-title { flex: 1; display: grid; gap: 2px; min-width: 0; }
.experience-waiting-title strong { flex-shrink: 0; font-size: 13px; font-weight: 600; }
.experience-waiting-scope { margin-left: 8px; color: var(--ui-text-muted); font-size: 12px; font-weight: 400; }
.experience-waiting-summary { display: -webkit-box; min-width: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 1.5; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.experience-waiting-none { margin: 0; padding: 12px 16px; border-top: 1px solid var(--ui-border-muted); color: var(--ui-text-muted); font-size: 13px; }
.experience-pending { display: grid; grid-template-columns: 20px 24px minmax(0, 1fr) auto; align-items: start; gap: 10px; padding: 12px 16px; border-top: 1px solid var(--ui-border-muted); border-left: 3px solid transparent; transition: border-color .3s; }
.experience-pending.is-highlighted { border-left-color: var(--channel-accent); }
.experience-candidate:focus, .experience-log-row[tabindex]:focus { outline: 2px solid var(--channel-accent); outline-offset: -2px; }
.experience-pending-check { padding-top: 2px; opacity: .45; transition: opacity .12s; }
.experience-pending:hover .experience-pending-check, .experience-pending.is-selected .experience-pending-check { opacity: 1; }
@media (hover: none) { .experience-pending-check { opacity: 1; } }
.experience-kind { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; font-size: 14px; }
.experience-kind.is-rule { background: color-mix(in srgb, var(--channel-accent) 14%, transparent); color: var(--channel-accent); }
.experience-kind.is-workflow { background: color-mix(in srgb, var(--ui-success) 14%, transparent); color: var(--ui-success); }
.experience-pending-main { display: grid; gap: 6px; min-width: 0; }
.experience-pending-text { color: var(--ui-text); font-size: 14px; line-height: 1.6; text-align: left; white-space: pre-wrap; }
.experience-pending.is-refining .experience-pending-text { opacity: .55; }
.experience-added { border-radius: 3px; background: color-mix(in srgb, var(--channel-accent) 24%, transparent); }
.experience-removed { border-radius: 3px; background: color-mix(in srgb, var(--ui-error) 14%, transparent); text-decoration: line-through; }
.experience-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.experience-tag { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-muted); font-size: 12px; line-height: 18px; }
.experience-tag.is-link { cursor: pointer; }
@media (hover: hover) { .experience-tag.is-link:hover { color: var(--ui-text-highlighted); } }
.experience-tag.is-busy, .experience-tag.is-accent { background: color-mix(in srgb, var(--channel-accent) 14%, transparent); color: var(--channel-accent); }
.experience-tag.is-warning { color: var(--ui-warning); }
.experience-tag.is-effective { color: var(--ui-success); }
.experience-admission { grid-template-columns: 24px minmax(0, 1fr); }
.experience-admission-line { position: relative; display: block; overflow: hidden; padding-right: 20px; text-align: left; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 1.6; }
.experience-admission-chevron { position: absolute; inset: 4px 0 auto auto; color: var(--ui-text-muted); }
.experience-admission-line > .is-up { transform: rotate(180deg); }
.experience-draft-text { color: var(--ui-text-muted); font-size: 12px; }
.experience-draft-text summary { cursor: pointer; }
.experience-draft-text > .experience-organized { margin-top: 6px; }
.experience-organized { font-size: 14px; overflow-wrap: anywhere; }
.experience-organized-fallback { margin-top: 12px; padding-left: 18px; list-style: disc; }
.experience-pending-detail { display: grid; gap: 4px; padding-top: 4px; }
.experience-pending-detail > small { color: var(--ui-text-dimmed); font-size: 11px; }
.experience-pending-detail > p { margin: 0 0 6px; font-size: 13px; line-height: 1.6; white-space: pre-wrap; }
.experience-detail-grid { grid-template-columns: max-content minmax(0, 1fr); align-items: start; gap: 6px 10px; }
.experience-detail-grid > .experience-detail-title { color: var(--ui-text-toned); font-size: 12px; font-weight: 600; line-height: 21px; white-space: nowrap; }
.experience-detail-body { display: grid; gap: 2px; min-width: 0; }
.experience-detail-body > p { margin: 0; font-size: 13px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.experience-detail-body > p > small { margin-right: 6px; color: var(--ui-text-dimmed); font-size: 11px; }
.experience-detail-grid > .experience-sources { padding: 0; gap: 2px; }
.experience-candidate-source { display: grid; min-width: 0; }
.experience-candidate-source > .experience-link { justify-self: start; line-height: 21px; }
@media (max-width: 640px) {
  .experience-detail-grid { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  .experience-detail-grid > .experience-detail-title:not(:first-child) { margin-top: 6px; }
}
.experience-candidate-excerpt { overflow: hidden; color: var(--ui-text-dimmed); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.experience-pending-tools { display: flex; align-items: center; gap: 2px; }
.experience-admission-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 28px; }
.experience-admission-foot > .experience-tags { min-width: 0; }
.experience-admission-line { -webkit-tap-highlight-color: transparent; }
.experience-waiting-title.is-toggle { text-align: left; -webkit-tap-highlight-color: transparent; }
.experience-waiting-title strong { display: inline-flex; align-items: center; gap: 4px; }
.experience-waiting-chevron { width: 14px; height: 14px; color: var(--ui-text-muted); transition: transform .15s; }
.experience-waiting-chevron.is-up { transform: rotate(180deg); }
.experience-waiting-source { align-self: flex-start; }
.experience-placeholder { visibility: hidden; }
.experience-quote { padding-left: 8px; border-left: 2px solid var(--ui-border-accented); color: var(--ui-text-toned); }
.experience-previous { color: var(--ui-text-muted); }
.experience-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.experience-editor { flex: 1; display: grid; gap: 10px; }
.experience-add-limit { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; color: var(--ui-text-muted); font-size: 12px; }
.experience-add-limit > span { margin-right: 4px; }
.experience-add-limit .experience-field { width: auto; margin-left: auto; padding: 2px 8px; font-size: 13px; }
.experience-editor label { display: grid; gap: 4px; color: var(--ui-text-muted); font-size: 12px; }
.experience-field { width: 100%; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg); color: var(--ui-text); font-size: 14px; line-height: 1.6; resize: vertical; }
.experience-field:focus { outline: 2px solid var(--channel-accent); outline-offset: -1px; }
@media (max-width: 640px) {
  .experience-status-tools .is-secondary { display: none; }
  .experience-status-tools > button { white-space: nowrap; }
  .experience-page { padding: 16px 14px 32px; }
  .experience-pending { grid-template-columns: 20px 24px minmax(0, 1fr); }
  .experience-pending-tools { grid-column: 3; }
  .experience-admission { grid-template-columns: 24px minmax(0, 1fr); }
  .experience-main-action { min-height: 30px; padding-inline: 12px; }
}
</style>
