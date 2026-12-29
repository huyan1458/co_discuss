<script setup>
import { icon_url } from "./icon-url.js";
import { short_clock_time } from "./timezone.js";
/**
 * Invite dialog shared by the room boards and workflow quick start: the new-room panel's full-screen picker (RosterPicker) in one step,
 * with the outside entries (external expert, external user, use code) under the roster; invites the picks one by one (#36076).
 */
import { computed, inject, onBeforeUnmount, ref, useId, watch } from "vue";
import { renderSVG } from "uqr";
import PlatformConfigDialog from "./PlatformConfigDialog.vue";
import RosterPicker from "./RosterPicker.vue";
import { access_unoffered, member_default_access, ordered_roster_platforms, reorder_roster_platforms, roster_platform_group } from "./member-actions.js";
import { HIRE_STEPS, LEVELS, READ_EXCLUDED, accept_hire_preview, copy_seat_link, external_of, full_text, hire_error, hire_preview_ready, hire_step, invite_relay, parse_hire_text, room_operations, runner_text, seat_options, time_ms } from "./external-members.js";
import { DEFAULT_DURATION_S, DEFAULT_LABEL, DURATIONS, MODES, SCOPES, guest_error, use_guest_state } from "./external-guests.js";
import { t } from "./i18n.js";
import { workflow_card_unavailable, workflow_key } from "./workflow-library.js";
import catalog from "../bundled/catalog.json";

const props = defineProps({ description: { type: String, default: () => t("新成员由程序按本机软件配置启动，或由你手动启动。") }, workflowId: { type: String, default: "" } });
const inviting = defineModel("open", { type: Boolean, default: false });
const { view, bridge, act, is_running } = inject("discussion");
const room = computed(() => view.value.room);
const record = (name) => (room.value.members || []).find((member) => member.name === name);
const COPY_FEEDBACK_MS = 2000;
const launch_copied = ref("");
let launch_copy_timer;
/** Show "已复制" on the member's copy button only after the clipboard write succeeds. */
async function copy_launch(name) {
  clearTimeout(launch_copy_timer);
  launch_copied.value = "";
  if (!await act("copy_member_launch_quiet", name)) return;
  launch_copied.value = name;
  launch_copy_timer = setTimeout(() => { launch_copied.value = ""; }, COPY_FEEDBACK_MS);
}
/** Copy a just-added external seat's invitation link, with the same feedback as a launch instruction. */
async function copy_seat(member_id) {
  clearTimeout(launch_copy_timer);
  launch_copied.value = "";
  if (!await copy_seat_link(bridge, room.value.id, member_id)) return;
  launch_copied.value = `seat:${member_id}`;
  launch_copy_timer = setTimeout(() => { launch_copied.value = ""; }, COPY_FEEDBACK_MS);
}
// Everyone picked for one invitation, one card per platform: [{ name, mode }].
const invite_picks = ref([]);
let invite_pick_seq = 0;
// External expert cards among the picks, each `{ id, draft }`; 邀请 adds their seats awaiting check-in, and the dialog
// then offers each seat's invitation link as it offers a manual member's launch instruction (user 2026-11-19, #5450).
const external_drafts = ref([]);
let external_seq = 0;
const room_directories = computed(() => {
  const models = view.value.launch.room_models;
  return models?.room_id === room.value?.id ? [models.project_directory, ...(models.extra_directories || [])].filter(Boolean) : [];
});
// An external user is one person in a browser, one per room: its entry adds a single card, and 邀请 makes its link,
// shown in the next step with its QR code as an external expert's link is.
const guest_card = ref(null);
const invited_guest = ref(null), adding_guest = ref(false), guest_qr = ref(false);
const guest = use_guest_state(bridge, () => room.value?.id);
const guest_occupied = computed(() => ["waiting", "active"].includes(guest.state.value?.phase));
// Borrowing a listed expert with a code (plan 官方外部专家租借 M3): one card at a time; 邀请 reserves, connects and waits
// for the check-in in one step, then the row shows the expert, its model and when the loan ends.
const hire_card = ref(null);
const hire_ready = computed(() => Boolean(hire_card.value?.draft.service && hire_card.value?.draft.code));
const hired = ref(null), adding_hire = ref(false);
// 邀请 first reads what the code borrows (no place held); a second press borrows. A pasted change asks the lender again.
const previewing = ref(false), hire_stage = ref("");
// The loan under way: the expert's name and the service host, known from the confirmed preview, so its row keeps its text.
const hiring = ref(null);
const HIRE_POLL_MS = 1200;
watch(() => [hire_card.value?.draft.service, hire_card.value?.draft.code], () => { if (hire_card.value?.preview) hire_card.value.preview = null; });
const hire_only = computed(() => Boolean(hire_card.value) && !invite_picks.value.length && !external_drafts.value.length && !guest_card.value);
const hire_submit = computed(() => hire_only.value && !props.workflowId && !invite_workflow.value);
const HIRE_LABELS = [{ key: "look", text: t("查看专家") }, { key: "again", text: t("重新查看") }, { key: "confirm", text: t("确认借用") }];
const hire_label = computed(() => hire_preview_ready(hire_card.value) ? "confirm" : hire_card.value?.preview?.full ? "again" : "look");
const hire_progress_text = computed(() => hire_step(hire_stage.value)
  ? t("第 {step}/{total} 步：{stage}…", { step: hire_step(hire_stage.value), total: HIRE_STEPS.length, stage: HIRE_STEPS[hire_step(hire_stage.value) - 1].label })
  : t("正在排队…"));
// Instance names of just-invited manual members; the dialog then shows their start step.
const invited_manual = ref([]);
// Member ids of just-added external seats, listed beside the manual members in that step.
const invited_external = ref([]);
// External cards whose seats are being added: the dialog moves to that step at once, as for manual members, and each
// row turns into its seat when it exists (user 2026-11-19); a failure puts the unadded cards back.
const adding_seats = ref([]);
const seat_record = (id) => (room.value.members || []).find((member) => member.id === id);
const uid = useId();
const external_mode = ref("invite");
const external_default_draft = ref({ level: "read", directories: [] });
const guest_default_draft = ref({ label: DEFAULT_LABEL, duration_seconds: DEFAULT_DURATION_S, scope: "chat", private_chat: false, mode: "conservative" });
const hire_default_draft = ref({ text: "", service: "", code: "", level: "discuss", directories: [] });
const leaf_name = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const relay_info = computed(() => invite_relay(view.value.launch.invite_site));
const has_room_project = computed(() => {
  const models = view.value.launch.room_models;
  return models?.room_id !== room.value?.id || Boolean(models.project_directory);
});
function sync_external_draft(target, patch) {
  const level = patch.level ?? target.level ?? "read";
  const dirs = room_directories.value.filter(Boolean);
  target.level = level;
  target.directories = [...dirs];
}
function sync_guest_draft(target, patch) {
  Object.assign(target, patch);
  if (!has_room_project.value) target.scope = "chat";
}
function sync_hire_draft(target, patch) {
  if (Object.hasOwn(patch, "text")) {
    target.text = patch.text;
    Object.assign(target, parse_hire_text(patch.text));
  }
  if (Object.hasOwn(patch, "level")) target.level = patch.level;
  target.directories = [...room_directories.value.filter(Boolean)];
}
const external_total_count = computed(() => external_drafts.value.length + (hire_card.value ? 1 : 0));
const current_external_mode = (slot) => slot?.mode || external_mode.value;
const outside_entries = computed(() => [
  {
    key: "external",
    label: t("外部专家"),
    subtitle: external_mode.value === "hire" ? t("凭码借用") : t("待签到"),
    description: t("对方电脑上的 AI，只读本房间开放的内容"),
    icon: icon_url("/icons/external-expert.svg"),
    portrait: icon_url("/icons/external-expert-card.webp"),
    tone: "#a855f7",
    single: external_mode.value === "hire",
    disabled: false,
    tag: external_total_count.value ? t("已加入 ×{count}", { count: external_total_count.value }) : "",
  },
  {
    key: "guest",
    label: t("外部用户"),
    subtitle: guest_occupied.value ? t("已有外部用户在场") : t("待生成链接"),
    description: t("对方用浏览器打开链接，限时进入本房间直接和 AI 对话"),
    icon: icon_url("/icons/external-user.svg"),
    portrait: icon_url("/icons/external-user-card.webp"),
    tone: "#38bdf8",
    single: true,
    disabled: guest_occupied.value,
    tag: guest_card.value ? t("已加入") : "",
  },
]);
const outside_slots = computed(() => [
  ...external_drafts.value.map((item, idx) => ({
    key: `external-${item.id}`,
    entryKey: "external",
    mode: "invite",
    item,
    label: external_drafts.value.length > 1 ? `${t("外部专家")} ${idx + 1}` : t("外部专家"),
    icon: icon_url("/icons/external-expert.svg"),
    portrait: icon_url("/icons/external-expert-card.webp"),
    tone: "#a855f7",
  })),
  ...(hire_card.value ? [{
    key: "hire",
    entryKey: "external",
    mode: "hire",
    label: hire_card.value.preview?.expert?.name || t("借用专家"),
    icon: icon_url("/icons/external-expert.svg"),
    portrait: icon_url("/icons/external-expert-card.webp"),
    tone: "#a855f7",
    warn: Boolean(hire_card.value.preview?.full),
  }] : []),
  ...(guest_card.value ? [{
    key: "guest",
    entryKey: "guest",
    label: guest_card.value.draft.label || t("外部用户"),
    icon: icon_url("/icons/external-user.svg"),
    portrait: icon_url("/icons/external-user-card.webp"),
    tone: "#38bdf8",
    warn: guest_occupied.value,
  }] : []),
]);
const active_external_draft = (slot) => slot?.item ? slot.item.draft : external_default_draft.value;
const active_guest_draft = () => guest_card.value ? guest_card.value.draft : guest_default_draft.value;
const active_hire_draft = () => hire_card.value ? hire_card.value.draft : hire_default_draft.value;
const hire_host = (draft) => { try { return new URL(draft.service).host; } catch { return ""; } };
const hire_preview_of = () => hire_card.value?.preview || null;
const invited_any_seat = computed(() => (invited_guest.value || adding_guest.value || hired.value || adding_hire.value)
  && !invite_picks.value.length && !external_drafts.value.length && !guest_card.value && !hire_card.value);
const launch_lead = computed(() => {
  const manual = invited_manual.value.length, external = invited_external.value.length + adding_seats.value.length;
  if (!manual && !external && (hired.value || adding_hire.value)) return "";
  if (!manual && !external) return t("外部用户的邀请链接已生成，把链接或二维码发给对方；对方打开后进入房间，右栏显示在场卡，可随时断开。");
  if (manual && external) return t("成员已加入：手动成员把启动指令交给各自的 AI 会话，外部专家把邀请链接发给对方；注册或签到后才算到场。");
  if (external) return external > 1 ? t("{count} 个外部专家席位已加好，把邀请链接分别发给对方，对方签到后才算到场。", { count: external })
    : t("外部专家席位已加好，把邀请链接发给对方，对方签到后才算到场。");
  return manual > 1 ? t("{count} 位手动成员已加入，把启动指令交给各自的 AI 会话，注册后才算到场。", { count: manual })
    : t("手动成员已加入，把启动指令交给各自的 AI 会话，注册后才算到场。");
});
// Board errors from earlier actions stay out of the dialog until this invite is submitted.
const invite_tried = ref(false);
// Same official order as the new-room panel (user 2026-11-29, #16674).
const invite_choices = computed(() => ordered_roster_platforms(Object.keys(bridge.launch_clients), view.value.launch.create_preferences?.platform_order));
const invite_presets = computed(() => view.value && bridge.expert_presets());
const project_presets = computed(() => {
  if (bridge.project_presets) return view.value && room.value?.id ? bridge.project_presets(room.value.id) : [];
  const models = view.value.launch.room_models;
  return models?.room_id === room.value?.id ? models.project_experts || [] : [];
});
const taken_names = computed(() => (room.value.members || []).map((member) => member.name));
const invite_count = (platform) => taken_names.value.filter((name) => bridge.platform_of(name) === platform).length;
// Woken members join first so a manual member that has not registered yet never holds them up.
const ordered_picks = computed(() => [...invite_picks.value.filter((pick) => pick.mode !== "manual"), ...invite_picks.value.filter((pick) => pick.mode === "manual")]);
const pick_names = computed(() => invite_picks.value.map((pick) => pick.name));
const pick_modes = computed(() => Object.fromEntries(invite_picks.value.map((pick) => [pick.name, pick.mode])));
const pick_of = (name) => invite_picks.value.find((pick) => pick.name === name);
/** Same readiness rule as the create form: the card's settings must name a runnable entry. */
function invite_status(name) {
  const profile = view.value.launch.profiles[name] || {};
  const api = profile.adapter === "api";
  const ready = api ? Boolean(profile.base_url && profile.api_protocol && profile.api_key_ref && profile.model)
    : Boolean(profile.adapter && (profile.adapter === "antigravity" ? profile.ipc_directory : profile.executable));
  const unavailable = ready && view.value.launch.available && bridge.software_unavailable?.(profile) || "";
  if (unavailable) return { text: unavailable, tone: "warn" };
  if (ready && access_unoffered(profile, member_default_access(view.value.launch))) return { text: t("待选择项目权限"), tone: "warn" };
  return ready ? { text: api ? t("已配置 API") : t("已配置本机软件"), tone: "ready" } : { text: api ? t("待补齐 API 配置") : t("待补齐接入配置"), tone: "warn" };
}
// Woken picks need the local service and a runnable entry; manual ones need neither.
const needs_service = computed(() => invite_picks.value.some((pick) => pick.mode === "cli") && !view.value.launch.available
  || Boolean(guest_card.value || hire_card.value) && !view.value.launch.available && !view.value.launch.remote);
const invite_blocked = computed(() => submitting.value || (!invite_picks.value.length && !external_drafts.value.length && !guest_card.value && !hire_card.value && !invite_workflow.value?.existing.length && !Object.keys(invite_workflow.value?.members || {}).length && !invite_workflow.value?.unresolved_cards?.length)
  || Boolean(hire_card.value) && (!hire_ready.value || !view.value.launch.available && !view.value.launch.remote)
  || Boolean(guest_card.value) && (guest_occupied.value || !view.value.launch.available && !view.value.launch.remote)
  || invite_picks.value.some((pick) => pick.mode === "cli" && (!view.value.launch.available || invite_status(pick.name).tone === "warn")));
// The dock's line: what else this invitation carries besides the cards, or why it cannot go yet.
const dock_summary = computed(() => {
  if (needs_service.value) return t("邀请需要本机服务，请在运行 AI 的电脑打开本机网站。");
  if (submitting.value && !hire_card.value) return t("正在加入成员…");
  const parts = [
    invite_workflow.value && t("工作流「{name}」", { name: invite_workflow.value.label }),
    external_drafts.value.length && t("外部专家 ×{count}", { count: external_drafts.value.length }),
    guest_card.value && t("外部用户"),
    hire_card.value && t("使用码借用"),
    invite_picks.value.some((pick) => pick.mode === "manual") && invite_picks.value.some((pick) => pick.mode !== "manual") && t("手动接入的成员需要复制启动指令。"),
  ].filter(Boolean);
  return parts.join(" · ") || (invite_picks.value.length ? t("邀请后可在成员列表查看加入进度") : t("选择一位或多位 AI，同一 AI 可重复添加"));
});
// A fresh dialog starts with a clean choice; earlier notices belong to the board.
// The workflow whose cards this invitation adds: { id, label }; enabled once all its cards have joined.
const invite_workflow = ref(null);
const submitting = ref(false);
const loading = ref(false), failure = ref("");
let workflow_request = 0;
onBeforeUnmount(() => { workflow_request++; });
watch(inviting, async (open) => {
  workflow_request++;
  loading.value = false;
  failure.value = "";
  if (!open) return;
  // An administrator or paired device may have added a CLI since the room opened.
  bridge.check_launch_connection?.();
  invite_workflow.value = null;
  invite_picks.value = [];
  external_mode.value = "invite";
  external_drafts.value = [];
  guest_card.value = null;
  hire_card.value = null;
  hired.value = null;
  invited_guest.value = null;
  guest_qr.value = false;
  invite_tried.value = false;
  invited_manual.value = [];
  invited_external.value = [];
  adding_seats.value = [];
  if (props.workflowId) await choose_workflow(props.workflowId);
});
watch(() => room.value?.id, () => { inviting.value = false; invite_picks.value = []; });

/** Add a card for a platform under a free instance name, so each card keeps its own settings; one without local software starts on its API. */
function add_invite(platform) {
  bridge.default_launch_entry(platform);
  const name = bridge.new_instance(platform, new Set([...taken_names.value, ...pick_names.value]));
  bridge.clear_card_drafts(name);
  invite_picks.value = [...invite_picks.value, { id: ++invite_pick_seq, name, mode: "cli" }];
}

// The same roster as the new-room panel: platforms first, then global and project presets, advisors among them.
const PRESET_PREFIX = "preset:";
const PROJECT_PRESET_PREFIX = "project-preset:";
const project_preset = (value) => project_presets.value.find((item) => bridge.preset_key(item) === value.slice(PROJECT_PRESET_PREFIX.length));
const BUNDLED_EXPERTS = new Set((catalog.experts || []).map((item) => item.id));
const bundled = (name) => BUNDLED_EXPERTS.has(String(name).replace(/^[A-Za-z]+-/, ""));
/** One preset as a roster entry; an advisor is a preset with skills of its own, a bundled one cannot be overwritten. */
function preset_entry(key, preset, extra) {
  const platform = bridge.platform_of(preset.name);
  const disabled = Boolean(bridge.platform_disabled?.(platform));
  return { key, kind: bridge.preset_skilled(preset) ? "advisor" : "preset", group: "preset", name: preset.name, platform, label: preset.label || preset.name, preset,
    disabled, unconfigured: !disabled && !bridge.platform_configured(platform), bundled: bundled(preset.name), sortable: true, ...extra };
}
const roster_entries = computed(() => [
  ...invite_choices.value.map((name) => {
    const disabled = Boolean(bridge.platform_disabled?.(name));
    return { key: name, kind: "platform", group: roster_platform_group(name) === "api" ? "api" : "platform", name, platform: name, label: bridge.default_name(name), preset: null,
      disabled, unconfigured: !disabled && !bridge.platform_configured(name), sortable: true, tag: invite_count(name) ? t("已在场 {count} 位", { count: invite_count(name) }) : "" };
  }),
  ...invite_presets.value.map((preset) => preset_entry(PRESET_PREFIX + preset.name, preset, { removable: true })),
  ...project_presets.value.map((preset) => preset_entry(PROJECT_PRESET_PREFIX + bridge.preset_key(preset), preset, {
    tag: preset.project_name || (preset.readonly ? t("只读") : t("项目")), readonly: Boolean(preset.readonly), removable: !preset.readonly })),
]);
// A platform not set up yet stays grey in the roster; choosing it opens the setup instead of adding a member.
const configuring = ref("");
function configure_platform(value) {
  const name = value.startsWith(PROJECT_PRESET_PREFIX) ? project_preset(value)?.name
    : value.startsWith(PRESET_PREFIX) ? value.slice(PRESET_PREFIX.length) : value;
  if (name) configuring.value = bridge.platform_of(name);
}
/** Save a dragged order: platforms keep their own order, presets (global and project together) theirs. */
function reorder_roster(group, keys) {
  if (group !== "preset") return bridge.write_create_preferences({ platform_order: reorder_roster_platforms(invite_choices.value, keys) });
  bridge.reorder_expert_presets?.(keys.map((key) => key.startsWith(PRESET_PREFIX) ? `global:${key.slice(PRESET_PREFIX.length)}` : key.slice(PROJECT_PRESET_PREFIX.length)));
}
// A workflow's card joins only woken by the program; other picks may also be started by hand.
const roster_api = { add: (key) => add_library_item(key), remove: (name) => { invite_picks.value = invite_picks.value.filter((pick) => pick.name !== name); }, set_host: () => {},
  set_mode: (name, mode) => { const pick = pick_of(name); if (pick && !(pick.card && mode !== "cli")) pick.mode = mode; },
  change_platform: (name, platform) => { const pick = pick_of(name); if (pick) change_pick_platform(pick, platform); },
  replace: (name, preset) => { const pick = pick_of(name); if (pick) replace_invite_pick(pick, preset); },
  configure: configure_platform, remove_preset: (key) => remove_library_preset(key), reorder: reorder_roster,
  add_outside: (key) => add_outside(key),
  remove_outside: (slotKey) => remove_outside_slot(slotKey),
  access_choices: (name) => pick_of(name)?.card ? ["cli"] : ["cli", "manual"], status: invite_status };

/** Add the platform or preset a roster entry names. */
function add_library_item(value) {
  if (value.startsWith(PROJECT_PRESET_PREFIX)) {
    const preset = project_preset(value);
    if (preset) add_invite_preset(preset);
    return;
  }
  if (!value.startsWith(PRESET_PREFIX)) return add_invite(value);
  const preset = invite_presets.value.find((item) => item.name === value.slice(PRESET_PREFIX.length));
  if (preset) add_invite_preset(preset);
}
/** Add an outside entry (external expert invite / hire code / external user) into the dock and return its slot key. */
function add_outside(kind) {
  const dirs = [...room_directories.value.filter(Boolean)];
  if (kind === "guest") {
    if (!guest_card.value) {
      guest_card.value = { draft: { ...guest_default_draft.value, scope: has_room_project.value ? guest_default_draft.value.scope : "chat" } };
    }
    return "guest";
  }
  if (external_mode.value === "hire") {
    if (!hire_card.value) {
      hire_card.value = { draft: { ...hire_default_draft.value, ...parse_hire_text(hire_default_draft.value.text || ""), directories: dirs }, preview: null };
    }
    return "hire";
  }
  const id = ++external_seq;
  external_drafts.value = [...external_drafts.value, { id, draft: { level: external_default_draft.value.level || "read", directories: dirs } }];
  return `external-${id}`;
}
function remove_outside_slot(slotKey) {
  if (slotKey === "guest") { guest_card.value = null; return; }
  if (slotKey === "hire") { hire_card.value = null; return; }
  if (slotKey.startsWith("external-")) {
    const id = Number(slotKey.slice("external-".length));
    external_drafts.value = external_drafts.value.filter((entry) => entry.id !== id);
  }
}
function remove_library_preset(value) {
  if (!value.startsWith(PROJECT_PRESET_PREFIX)) return bridge.delete_expert_preset(value.slice(PRESET_PREFIX.length));
  const preset = project_preset(value);
  if (preset && !preset.readonly) return bridge.delete_expert_preset({
    name: preset.name, scope: "project", project_id: preset.project_id, room_id: room.value.id,
  });
}

/** A preset moved to another platform: drop the old pick and add one from the moved preset. */
function replace_invite_pick(pick, preset_name) {
  invite_picks.value = invite_picks.value.filter((item) => item !== pick);
  add_library_item(PRESET_PREFIX + preset_name);
}

/** Change the draft seat without saving a change to the library preset. */
function change_pick_platform(pick, platform) {
  const name = bridge.switch_preset_platform(pick.name, platform, [...taken_names.value, ...pick_names.value]);
  if (name) pick.name = name;
}

/** Add a preset's card under a name no member or other pick holds, set up from the preset. */
function add_invite_preset(preset) {
  const name = bridge.unique_instance(preset.name, new Set([...taken_names.value, ...pick_names.value]));
  bridge.apply_expert_preset(name, preset);
  invite_picks.value = [...invite_picks.value, { id: ++invite_pick_seq, name, mode: "cli", preset: true }];
}

/** `{ scope, project_id?, id }` from a workflow key; a bare ID is a global workflow. */
function workflow_target(key) {
  if (key.startsWith("project:")) {
    const [, project_id = "", ...rest] = key.split(":");
    return { scope: "project", project_id, id: rest.join(":") };
  }
  return { scope: "global", id: key.startsWith("global:") ? key.slice("global:".length) : key };
}

/** Replace the workflow picks; reuse its still-present members and ask before recalling anyone who left. */
async function choose_workflow(id) {
  if (submitting.value) return;
  if (!id) { invite_picks.value = invite_picks.value.filter(pick => !pick.card); invite_workflow.value = null; return; }
  const request = ++workflow_request;
  loading.value = true;
  failure.value = "";
  // `id` is a workflow key (`global:<id>` or `project:<project_id>:<id>`), so a project workflow and a global one with
  // the same ID are never confused; the project is looked up among this room's.
  const target = workflow_target(id);
  let workflow;
  try { workflow = await bridge.local_request("workflows", { action: "get", ...target, ...(target.scope === "project" ? { room_id: room.value.id } : {}) }); }
  catch (error) { if (request === workflow_request) failure.value = error.message; return; }
  finally { if (request === workflow_request) loading.value = false; }
  if (request !== workflow_request) return;
  invite_picks.value = invite_picks.value.filter(pick => !pick.card);
  const binding = view.value.launch.room_models?.workflow;
  const same = binding?.id === target.id && (binding.scope || "global") === target.scope && (target.scope !== "project" || binding.project_id === target.project_id);
  const relay = view.value.launch.available ? null : view.value.launch.relay;
  const all_workflows = [
    ...(view.value.launch.room_models?.project_workflows || []).map((item) => ({ scope: "project", ...item })),
    ...(view.value.launch.project_workflows || []).map((item) => ({ scope: "project", ...item })),
    ...(view.value.launch.workflows || []).map((item) => ({ scope: "global", ...item })),
  ];
  const listed = all_workflows.find((item) => workflow_key(item) === workflow_key(target));
  const unavailable_list = listed?.unavailable || [];
  const existing = [], unresolved_cards = [];
  for (const agent of workflow.agents || []) {
    const current = record(same ? binding.members?.[agent.card] : "");
    const skipped = workflow_card_unavailable(agent, unavailable_list, view.value, bridge, relay);
    if (current?.status === "active") { existing.push({ ...current, card: agent.card }); continue; }
    if (current?.status === "away" && !skipped) { existing.push({ ...current, card: agent.card }); continue; }
    if (skipped) { unresolved_cards.push(skipped); continue; }
    add_invite_preset(bridge.workflow_preset(agent));
    invite_picks.value.at(-1).card = agent.card;
  }
  invite_workflow.value = { ...target, label: workflow.label || target.id, existing, members: {}, unresolved_cards };
  if (unresolved_cards.length) {
    bridge.notify("warning", t("已跳过不可用的工作流卡片：{cards}，启用后将交由主持人处理", { cards: unresolved_cards.map((item) => item.label || item.card).join(t("、")) }));
  }
}

/** Keep manual instructions and external links independent of runner admission. */
async function invite() {
  if (invite_blocked.value) return;
  submitting.value = true;
  try { await submit_invitation(); }
  finally { submitting.value = false; }
}

/** Keep admitted card names only in this dialog's draft, so a partial retry cannot leak into another invitation. */
async function submit_invitation() {
  invite_tried.value = true;
  const manual_names = [];
  const workflow = invite_workflow.value;
  for (const member of workflow?.existing || []) {
    if (record(member.name)?.status === "away" && !await act("change_member", { member_id: member.id, name: member.name, action: "rejoin" })) return;
    workflow.members[member.card] = member.name;
  }
  const runners = ordered_picks.value.filter(pick => pick.mode !== "manual");
  if (runners.length) {
    const admitted = {};
    const picks = runners.map(({ name }) => {
      const profile = view.value.launch.profiles[name] || {};
      return { name, project_access: profile.project_access || member_default_access(view.value.launch), session_id: profile.session_id || undefined };
    });
    const pending = act("invite_batch", { picks, admitted });
    if (workflow) {
      await pending;
      if (workflow !== invite_workflow.value || !inviting.value) return;
      for (const pick of runners) if (pick.card && admitted[pick.name]) workflow.members[pick.card] = admitted[pick.name];
    }
    invite_picks.value = invite_picks.value.filter(pick => pick.mode === "manual" || (workflow && !admitted[pick.name]));
    for (const pick of picks) if (pick.session_id && (!workflow || admitted[pick.name])) bridge.write_launch(pick.name, "session_id", null);
    if (!workflow && !invite_picks.value.length && !external_drafts.value.length && !guest_card.value && !hire_card.value) {
      inviting.value = false;
      return;
    }
  }
  let invited_any = Boolean(workflow && runners.length) || invite_picks.value.some(pick => pick.mode === "manual");
  for (const pick of invite_picks.value.filter(item => item.mode === "manual")) {
    const profile = view.value.launch.profiles[pick.name] || {};
    if (!await act("invite_member", { name: pick.name, access: "manual",
      project_access: profile.project_access || member_default_access(view.value.launch), refresh: false })) break;
    manual_names.push(pick.name);
    invite_picks.value = invite_picks.value.filter((item) => item !== pick);
  }
  invited_manual.value = [...invited_manual.value, ...manual_names];
  if (external_drafts.value.length && !invite_picks.value.length) invited_any = await add_external_seats() || invited_any;
  if (guest_card.value && !invite_picks.value.length && !external_drafts.value.length) await add_guest();
  if (hire_card.value && !invite_picks.value.length && !external_drafts.value.length && !guest_card.value) {
    if (!hire_preview_ready(hire_card.value)) { await preview_hire(); return await refresh_after(invited_any); }
    invited_any = await add_hire() || invited_any;
  }
  // The workflow is bound once all its runnable cards joined; skipped unavailable cards travel in unresolved_cards for the host.
  if (workflow && (Object.keys(workflow.members).length || workflow.unresolved_cards?.length) && !invite_picks.value.some((pick) => pick.card)) {
    if (!await act("enable_room_workflow", { id: workflow.id, scope: workflow.scope, ...(workflow.project_id ? { project_id: workflow.project_id } : {}), members: workflow.members, ...(workflow.unresolved_cards?.length ? { unresolved_cards: workflow.unresolved_cards } : {}) })) return await refresh_after(invited_any);
    invite_workflow.value = null;
  }
  // Manual members and external experts both show pending banners inside the room (and on the right sidebar),
  // so close straight into the room unless a failed pick stays for retry or a guest/hire still needs its link or progress shown.
  if (!invite_picks.value.length && !external_drafts.value.length && !guest_card.value && !invited_guest.value && !hire_card.value && !hired.value) inviting.value = false;
  await refresh_after(invited_any);
}

/** Add each external expert's seat in turn; stop at the first failure and keep the rest. True once any was added. */
async function add_external_seats() {
  const queue = [...external_drafts.value];
  let added = false;
  external_mode.value = "invite";
  external_drafts.value = [];
  adding_seats.value = queue;
  for (const [index, item] of queue.entries()) {
    try {
      const seat = await room_operations(bridge).create_invite(room.value.id, seat_options(item.draft, room_directories.value));
      invited_external.value = [...invited_external.value, seat.member_id];
      adding_seats.value = queue.slice(index + 1);
      added = true;
    } catch (error) {
      bridge.notify("error", runner_text(error.message));
      external_drafts.value = queue.slice(index);
      break;
    }
  }
  adding_seats.value = [];
  return added;
}

/** Make the external user's link; on failure the card stays for a retry and the reason is told. */
async function add_guest() {
  const card = guest_card.value;
  guest_card.value = null;
  adding_guest.value = true;
  try {
    const result = await guest.operations.value.invite(card.draft);
    // Without a bound online site the link cannot exist.
    if (!result?.url) throw new Error(result?.reason_text || result?.reason || t("未生成链接：电脑需先绑定线上站点（设置 → 远程访问）"));
    invited_guest.value = { ...result, label: card.draft.label, svg: renderSVG(result.url, { border: 1 }) };
  } catch (error) {
    bridge.notify("error", guest_error(error));
    guest_card.value = card;
  } finally { adding_guest.value = false; }
}
async function copy_guest() {
  clearTimeout(launch_copy_timer);
  launch_copied.value = "";
  if (!await bridge.execute("copy", invited_guest.value.url)) return;
  launch_copied.value = "guest";
  launch_copy_timer = setTimeout(() => { launch_copied.value = ""; }, COPY_FEEDBACK_MS);
}

/** Ask the lender what the pasted code borrows: expert, model, minutes, and whether it is full now. */
async function preview_hire() {
  const card = hire_card.value, asked = { card, service: card.draft.service, code: card.draft.code };
  previewing.value = true;
  try {
    const result = await room_operations(bridge).hire_preview(room.value.id, { service: asked.service, code: asked.code });
    // A late answer for another card, link or code is dropped: the card asks again (#34519).
    const accepted = accept_hire_preview(hire_card.value, asked, result);
    if (accepted) card.preview = accepted;
  }
  catch (error) { if (hire_card.value === card) bridge.notify("error", hire_error(error)); }
  finally { previewing.value = false; }
}
const random_hex = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** Borrow the expert the pasted code names; on failure the card stays for a retry and the reason is told. True once it joined. */
async function add_hire() {
  const card = hire_card.value;
  hire_card.value = null;
  adding_hire.value = true;
  hire_stage.value = "";
  const { service, code } = card.draft, room_id = room.value.id, hire_id = random_hex(), operations = room_operations(bridge);
  hiring.value = { name: card.preview?.expert?.name || "", host: new URL(service).host };
  // Read the stage of this loan while it runs; a stage never moves back.
  let polling = true;
  (async () => {
    while (polling) {
      await new Promise((resolve) => setTimeout(resolve, HIRE_POLL_MS));
      if (!polling) return;
      try {
        const { stage } = await operations.hire_progress(room_id, { service, hire_id });
        if (polling && hire_step(stage) > hire_step(hire_stage.value)) hire_stage.value = stage;
      } catch { /* The loan itself reports failures. */ }
    }
  })();
  try {
    const result = await operations.hire(room_id, { service, code, hire_id, ...seat_options(card.draft, room_directories.value) });
    hired.value = { ...result, service_host: hiring.value.host };
    return true;
  } catch (error) {
    bridge.notify("error", hire_error(error));
    hire_card.value = { ...card, preview: null };
    return false;
  } finally { polling = false; adding_hire.value = false; }
}

/** Invitations skip the per-member reload; the room is read once after the batch, also when it stopped part way. */
async function refresh_after(invited_any) {
  if (invited_any) await act("refresh");
}
</script>

<template>
  <UModal :content="{ onInteractOutside: (event) => event.preventDefault() }" v-model:open="inviting" :title="t('邀请成员')" :description="description" :ui="{ content: 'glass-panel studio-modal pb-invite-modal', body: 'dialog-body' }">
    <template #body>
      <!-- Reading a workflow, its failure and the start step after inviting take the picker's place; the bar below keeps its height. -->
      <div v-if="loading || failure || invited_any_seat" class="pb-invite-state">
        <div class="pb-invite-state-body">
          <div v-if="loading" class="pb-invite" role="status" :aria-label="t('正在读取工作流成员')"><USkeleton v-for="card in 2" :key="card" class="pb-invite-skeleton w-full" /></div>
          <div v-else-if="failure" class="pb-invite" role="status"><p>{{ failure }}</p><UButton :label="t('重试')" icon="i-lucide-refresh-cw" color="neutral" variant="soft" class="self-start" @click="choose_workflow(workflowId)" /></div>
        <div v-else class="pb-invite" :aria-label="t('启动新成员')">
          <p v-if="launch_lead" class="pb-invite-lead">{{ launch_lead }}</p>
          <!-- A loan's lead keeps one height from queued to joined: both sentences share one cell, the other hidden. -->
          <p v-else class="pb-invite-lead pb-lead-stack">
            <span :class="{ 'is-hidden': !adding_hire }">{{ t("正在借用：留位、连接上架方电脑、等专家签到，最多约一分半钟。") }}</span>
            <span :class="{ 'is-hidden': adding_hire }">{{ t("专家已进房，到期自动退出；可以随时在成员菜单里移除。") }}</span>
          </p>
          <ul class="pb-invite-launches">
            <li v-for="name in invited_manual" :key="name">
              <UAvatar :src="bridge.identities[bridge.platform_of(name)]?.icon" :text="bridge.identities[bridge.platform_of(name)]?.initials" :alt="name" size="xs" class="channel-avatar" :class="bridge.identities[bridge.platform_of(name)]?.style" />
              <strong>{{ bridge.display_name(name) }}</strong>
              <small :class="{ 'is-registered': record(name)?.registered_at }">{{ record(name)?.registered_at ? t('已注册') : t('待注册') }}</small>
              <UButton :icon="launch_copied === name ? 'i-lucide-check' : 'i-lucide-rocket'" :label="launch_copied === name ? t('已复制') : t('复制启动指令')" size="sm" :color="launch_copied === name ? 'success' : 'primary'" variant="soft" class="pb-launch-button" :loading="is_running('copy_member_launch_quiet')" @click="copy_launch(name)" />
            </li>
            <li v-for="id in invited_external" :key="`seat-${id}`">
              <UAvatar :src="icon_url('/icons/external-expert.svg')" :alt="t('外部专家')" size="xs" class="channel-avatar external" />
              <strong>{{ seat_record(id) ? bridge.display_name(seat_record(id).name) : t('外部专家') }}</strong>
              <small :class="{ 'is-registered': seat_record(id) && !external_of(seat_record(id)).pending }">{{ seat_record(id) && !external_of(seat_record(id)).pending ? t('已签到') : t('待签到') }}</small>
              <UButton :icon="launch_copied === `seat:${id}` ? 'i-lucide-check' : 'i-lucide-link'" :label="launch_copied === `seat:${id}` ? t('已复制') : t('复制邀请链接')" size="sm" :color="launch_copied === `seat:${id}` ? 'success' : 'primary'" variant="soft" class="pb-launch-button" @click="copy_seat(id)" />
            </li>
            <li v-if="invited_guest || adding_guest" :role="adding_guest ? 'status' : undefined">
              <UAvatar :src="icon_url('/icons/external-user.svg')" :alt="t('外部用户')" size="xs" class="channel-avatar external" />
              <strong>{{ invited_guest?.label || t('外部用户') }}</strong>
              <small>{{ adding_guest ? t('正在生成链接…') : t('待打开') }}</small>
              <UButton v-if="invited_guest" icon="i-lucide-qr-code" :label="guest_qr ? t('收起二维码') : t('二维码')" size="sm" color="neutral" variant="ghost" @click="guest_qr = !guest_qr" />
              <UButton :icon="launch_copied === 'guest' ? 'i-lucide-check' : 'i-lucide-link'" :label="launch_copied === 'guest' ? t('已复制') : t('复制邀请链接')" size="sm" :color="launch_copied === 'guest' ? 'success' : 'primary'" variant="soft" class="pb-launch-button" :loading="adding_guest" :disabled="!invited_guest" @click="copy_guest" />
            </li>
            <!-- eslint-disable-next-line vue/no-v-html -- an SVG this page rendered from the computer's own link -->
            <li v-if="invited_guest && guest_qr" class="pb-invite-qr" role="img" :aria-label="t('邀请二维码')" v-html="invited_guest.svg" />
            <li v-for="item in adding_seats" :key="`adding-${item.id}`" role="status">
              <UAvatar :src="icon_url('/icons/external-expert.svg')" :alt="t('外部专家')" size="xs" class="channel-avatar external" />
              <strong>{{ t('外部专家') }}</strong>
              <small>{{ t('正在添加席位…') }}</small>
              <UButton icon="i-lucide-link" :label="t('复制邀请链接')" size="sm" color="primary" variant="soft" class="pb-launch-button" loading disabled />
            </li>
            <li v-if="hired || adding_hire" class="pb-invite-hire" :role="adding_hire ? 'status' : undefined">
              <UAvatar :src="icon_url('/icons/external-expert.svg')" :alt="t('外部专家')" size="xs" class="channel-avatar external" />
              <span class="pb-invite-hire-main">
                <strong>{{ hired?.expert?.name || hiring?.name || t('外部专家') }}</strong>
                <small :class="{ 'is-registered': hired }">{{ adding_hire ? hire_progress_text : [hired.expert?.model, t('{time} 到期', { time: short_clock_time(time_ms(hired.expires_at)) })].filter(Boolean).join(' · ') }}</small>
              </span>
              <UButton v-if="adding_hire" icon="i-lucide-loader" :label="t('借用中')" size="sm" color="primary" variant="soft" class="pb-launch-button" loading disabled />
              <UBadge v-else color="success" variant="soft" class="pb-launch-button">{{ t("已签到") }}</UBadge>
            </li>
          </ul>
          <p v-if="hiring && (hired || adding_hire)" class="fine-print">{{ t("服务来自 {host}；专家和外部成员一样只看你开放的内容，改动需要你应用。", { host: hiring.host }) }}</p>
          <p v-if="invited_manual.length" class="fine-print">{{ t("指令含该成员的凭证，只交给对应的会话；关闭后仍可在参与者列表中复制。") }}</p>
          <p v-if="invited_guest" class="fine-print">{{ t("{time} 前打开有效，只能用一次，绑定第一个打开的浏览器。对方进入后右栏显示在场卡，可随时断开。", { time: short_clock_time(invited_guest.invite_expires_at) }) }}</p>
          <p v-if="invited_external.length || adding_seats.length" class="fine-print">{{ t("邀请链接只发给要邀请的人；关闭后仍可在输入框上方或成员菜单的“邀请详情”里复制。") }}</p>
        </div>
        </div>
        <footer class="pb-invite-footer">
          <UButton v-if="invited_any_seat" :label="t('完成')" class="channel-primary-button pb-invite-submit" @click="inviting = false" />
        </footer>
      </div>
      <RosterPicker v-else class="pb-invite-roster" hostless :entries="roster_entries" :members="pick_names" :modes="pick_modes" :api="roster_api" :summary="dock_summary" :warn="needs_service"
        :outside-entries="outside_entries" :outside-slots="outside_slots">
        <template #tools>
          <PlatformConfigDialog v-model="configuring" />
          <div v-if="invite_workflow" class="pb-invite-workflow">
            <p class="fine-print">{{ t("工作流「{name}」：卡片成员已加入阵容，全部加入后启用。", { name: invite_workflow.label }) }}</p>
            <p v-for="member in invite_workflow.existing" :key="member.card" class="fine-print">{{ bridge.display_name(member.name) }}{{ t('：') }}{{ record(member.name)?.status === 'away' ? t('确认后请回，保留原会话') : t('已在场，沿用原成员') }}</p>
            <p v-if="invite_workflow.unresolved_cards?.length" class="fine-print">{{ t("已跳过不可用的卡片：{cards}，启用后将交由主持人处理", { cards: invite_workflow.unresolved_cards.map((item) => item.label || item.card).join(t("、")) }) }}</p>
          </div>
        </template>
        <template #outside-stage="{ entry, slot }">
          <!-- 外部专家：发链接邀请 / 凭码借用 -->
          <div v-if="entry.key === 'external'" class="member-config pb-outside-config">
            <div class="pb-outside-stack">
              <div class="pb-outside-pane" :class="{ 'is-hidden': current_external_mode(slot) !== 'invite' }" :aria-hidden="current_external_mode(slot) !== 'invite'" :inert="current_external_mode(slot) !== 'invite'">
                <div class="member-config-row">
                  <span :id="`${uid}-ext-level`" :title="t('对方能看到')">{{ t("开放") }}</span>
                  <div class="expert-card-modes" role="radiogroup" :aria-labelledby="`${uid}-ext-level`">
                    <button v-for="option in LEVELS" :key="option.value" type="button" role="radio" :title="option.description"
                      :aria-checked="active_external_draft(slot).level === option.value"
                      @click="sync_external_draft(active_external_draft(slot), { level: option.value })">{{ option.label }}</button>
                  </div>
                </div>
                <p class="pb-outside-hint">{{ LEVELS.find((option) => option.value === active_external_draft(slot).level)?.description }}</p>
                <template v-if="active_external_draft(slot).level === 'read'">
                  <div v-if="room_directories.length" class="member-config-row is-tall">
                    <span>{{ t("目录") }}</span>
                    <ul class="pb-outside-dirs"><li v-for="path in room_directories" :key="path" :title="path">{{ leaf_name(path) }}</li></ul>
                  </div>
                  <p v-if="room_directories.length" class="pb-outside-hint">{{ READ_EXCLUDED }}</p>
                  <p v-else class="pb-outside-hint">{{ t("还没有选项目目录，只能选“房间消息”。") }}</p>
                </template>
                <div v-if="relay_info" class="member-config-row">
                  <span>{{ t("中转") }}</span>
                  <span class="pb-outside-val">{{ relay_info.value }}</span>
                </div>
                <p class="roster-warning pb-outside-warn" role="note"><UIcon name="i-lucide-triangle-alert" />{{ active_external_draft(slot).level === 'read' ? t("项目内容会发给对方模型服务商") : t("消息会发给对方模型服务商") }}</p>
              </div>
              <div class="pb-outside-pane" :class="{ 'is-hidden': current_external_mode(slot) !== 'hire' }" :aria-hidden="current_external_mode(slot) !== 'hire'" :inert="current_external_mode(slot) !== 'hire'">
                <label class="member-config-row is-tall">
                  <span :title="t('服务链接和使用码，可以是一整串，也可以分开粘贴')">{{ t("粘贴") }}</span>
                  <UTextarea :model-value="active_hire_draft().text" size="sm" :rows="3" autoresize :maxrows="4" :placeholder="t('服务链接和使用码')"
                    @update:model-value="(val) => sync_hire_draft(active_hire_draft(), { text: val })" />
                </label>
                <p v-if="active_hire_draft().text.trim() && !(active_hire_draft().service && active_hire_draft().code)" class="pb-outside-hint is-warn">
                  {{ !active_hire_draft().service ? t("没找到服务链接") : t("没找到使用码") }}
                </p>
                <div class="member-config-row">
                  <span :id="`${uid}-hire-level`" :title="t('对方能看到')">{{ t("开放") }}</span>
                  <div class="expert-card-modes" role="radiogroup" :aria-labelledby="`${uid}-hire-level`">
                    <button v-for="option in LEVELS" :key="option.value" type="button" role="radio" :title="option.description"
                      :aria-checked="active_hire_draft().level === option.value"
                      @click="sync_hire_draft(active_hire_draft(), { level: option.value })">{{ option.label }}</button>
                  </div>
                </div>
                <p v-if="active_hire_draft().level === 'read'" class="pb-outside-hint">{{ room_directories.length ? READ_EXCLUDED : t("还没有选项目目录，只能选“房间消息”。") }}</p>
                <div v-if="hire_preview_of()" class="pb-outside-preview">
                  <div v-if="hire_preview_of().full" class="pb-outside-val is-danger">{{ full_text(hire_preview_of().retry_after_sec) }}</div>
                  <template v-else>
                    <div class="member-config-row"><span>{{ t("专家") }}</span><span class="pb-outside-val">{{ hire_preview_of().expert.name || "—" }}</span></div>
                    <div class="member-config-row"><span>{{ t("模型") }}</span><span class="pb-outside-val">{{ hire_preview_of().expert.model || "—" }}</span></div>
                    <div class="member-config-row"><span>{{ t("时长") }}</span><span class="pb-outside-val">{{ t("{count} 分钟", { count: hire_preview_of().expert.minutes }) }}</span></div>
                  </template>
                </div>
                <div v-if="hire_host(active_hire_draft())" class="member-config-row">
                  <span>{{ t("服务") }}</span>
                  <span class="pb-outside-val">{{ hire_host(active_hire_draft()) }}</span>
                </div>
                <p class="roster-warning pb-outside-warn" role="note"><UIcon name="i-lucide-triangle-alert" />{{ t("专家在上架方电脑上运行，消息会发给它") }}</p>
                <p class="pb-outside-hint">{{ t("即使只记录风险，专家名、提问、回答及提案内容（含相关标识和路径）也可能发送给判别模型。") }}</p>
              </div>
            </div>
            <div v-if="!slot" class="member-config-row">
              <span :id="`${uid}-ext-method`">{{ t("方式") }}</span>
              <div class="expert-card-modes" role="radiogroup" :aria-labelledby="`${uid}-ext-method`">
                <button type="button" role="radio" :aria-checked="external_mode === 'invite'" @click="external_mode = 'invite'">{{ t("发链接邀请") }}</button>
                <button type="button" role="radio" :aria-checked="external_mode === 'hire'" @click="external_mode = 'hire'">{{ t("凭码借用") }}</button>
              </div>
            </div>
          </div>

          <!-- 外部用户 -->
          <div v-else-if="entry.key === 'guest'" class="member-config pb-outside-config">
            <label class="member-config-row">
              <span :title="t('房间里这样称呼对方；对方进入前可以改。')">{{ t("称呼") }}</span>
              <UInput :model-value="active_guest_draft().label" size="sm" :maxlength="40" :placeholder="DEFAULT_LABEL"
                @update:model-value="(val) => sync_guest_draft(active_guest_draft(), { label: val })" />
            </label>
            <div class="member-config-row">
              <span :id="`${uid}-guest-dur`" :title="t('从对方进入房间起算，在场期间可以延长，最长 24 小时。')">{{ t("限时") }}</span>
              <div class="expert-card-modes" role="radiogroup" :aria-labelledby="`${uid}-guest-dur`">
                <button v-for="option in DURATIONS" :key="option.value" type="button" role="radio"
                  :aria-checked="active_guest_draft().duration_seconds === option.value"
                  @click="sync_guest_draft(active_guest_draft(), { duration_seconds: option.value })">{{ option.label }}</button>
              </div>
            </div>
            <div class="member-config-row">
              <span :id="`${uid}-guest-scope`" :title="t('对方能看到')">{{ t("查看") }}</span>
              <div class="expert-card-modes" role="radiogroup" :aria-labelledby="`${uid}-guest-scope`">
                <button v-for="option in SCOPES" :key="option.value" type="button" role="radio"
                  :aria-checked="active_guest_draft().scope === option.value"
                  :disabled="option.value === 'project' && !has_room_project"
                  :title="option.value === 'project' && !has_room_project ? t('本房间还没有项目目录，只能选“仅聊天”。') : option.description"
                  @click="sync_guest_draft(active_guest_draft(), { scope: option.value })">{{ option.label }}</button>
              </div>
            </div>
            <div class="member-config-row">
              <span>{{ t("私聊") }}</span>
              <UCheckbox :model-value="active_guest_draft().private_chat" size="sm" :label="t('开放（只读）')"
                @update:model-value="(val) => sync_guest_draft(active_guest_draft(), { private_chat: Boolean(val) })" />
            </div>
            <div class="member-config-row">
              <span :id="`${uid}-guest-mode`">{{ t("保护") }}</span>
              <div class="expert-card-modes" role="radiogroup" :aria-labelledby="`${uid}-guest-mode`">
                <button v-for="option in MODES" :key="option.value" type="button" role="radio"
                  :aria-checked="active_guest_draft().mode === option.value"
                  :title="option.description"
                  @click="sync_guest_draft(active_guest_draft(), { mode: option.value })">{{ option.label }}</button>
              </div>
            </div>
            <div v-if="relay_info" class="member-config-row">
              <span>{{ t("中转") }}</span>
              <span class="pb-outside-val">{{ relay_info.value }}</span>
            </div>
            <p class="roster-warning pb-outside-warn" role="note"><UIcon name="i-lucide-triangle-alert" />{{ active_guest_draft().mode === 'trust' ? t("信任档不限制 AI，对方可能诱导越权") : t("对方可点名任何成员、看全部历史") }}</p>
          </div>
        </template>
        <template #actions>
          <UButton icon="i-lucide-user-plus" :label="workflowId || invite_workflow ? t('确认成员并启用工作流') : invite_picks.length > 1 ? t('邀请 {count} 位', { count: invite_picks.length }) : t('邀请')" class="channel-primary-button pb-invite-submit" :class="{ 'pb-hire-submit': hire_submit }" :title="needs_service ? dock_summary : undefined" :disabled="invite_blocked" :loading="submitting" @click="invite">
            <!-- Borrowing: the three labels share one cell, so the button keeps the widest one's width in both languages (#34536). -->
            <template v-if="hire_submit" #default>
              <span class="pb-hire-labels"><span v-for="item in HIRE_LABELS" :key="item.key" :class="{ 'is-hidden': item.key !== hire_label }" :aria-hidden="item.key !== hire_label">{{ item.text }}</span></span>
            </template>
          </UButton>
        </template>
      </RosterPicker>
    </template>
  </UModal>
</template>

<style scoped>
.pb-invite-roster { flex: 1; min-height: 0; }
.pb-invite-state { display: grid; flex: 1; grid-template-rows: minmax(0, 1fr) auto; min-height: 0; }
.pb-invite-state-body { min-height: 0; overflow: auto; padding: 28px; }
.pb-invite { display: flex; flex-direction: column; gap: 14px; max-width: 760px; margin: 0 auto; }
.pb-invite-skeleton { height: 64px; }
.pb-invite-lead { margin: 0; color: var(--ui-text-toned); font-size: 13px; }
.pb-invite-launches { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.pb-invite-launches li { display: flex; align-items: center; gap: 8px; padding: 12px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: color-mix(in srgb, var(--ui-bg-elevated) 45%, var(--ui-bg)); }
.pb-invite-launches strong { min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.pb-invite-launches small { padding: 1px 8px; border-radius: 999px; color: var(--ui-warning, #e0a33a); background: color-mix(in srgb, var(--ui-warning, #e0a33a) 14%, transparent); font-size: 11px; }
.pb-invite-launches small.is-registered { color: var(--ui-success, #3fb27f); background: color-mix(in srgb, var(--ui-success, #3fb27f) 14%, transparent); }
/* The external user link's QR code: a white plate in both themes so phone cameras read it (as on the invite card). */
.pb-invite-launches li.pb-invite-qr { justify-content: center; padding: 10px; }
.pb-invite-qr :deep(svg) { display: block; width: 160px; height: 160px; padding: 6px; border-radius: 8px; background: #fff; }
.pb-invite-launches li > .pb-launch-button { margin-left: auto; min-width: 112px; justify-content: center; }
.pb-invite-launches:lang(en) li { flex-wrap: wrap; }
.pb-invite-launches:lang(en) .pb-launch-button { max-inline-size: 100%; white-space: normal; }
.pb-invite-launches .channel-avatar { flex-shrink: 0; width: 22px; height: 22px; font-size: 9px; }
/* A loan's row: the name over its stage or end, so neither is cut on a phone; the same height in every state. */
.pb-invite-launches li.pb-invite-hire { flex-wrap: nowrap; }
.pb-invite-hire-main { display: grid; flex: 1; gap: 4px; justify-items: start; min-width: 0; }
.pb-invite-hire-main > small { max-inline-size: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.pb-invite-launches li.pb-invite-hire > .pb-launch-button { flex-shrink: 0; min-height: 32px; white-space: nowrap; }
.pb-lead-stack { display: grid; }
.pb-lead-stack > span { grid-area: 1 / 1; }
.pb-lead-stack > .is-hidden { visibility: hidden; }
.pb-invite .fine-print { margin: -6px 0 0; }
/* The same bar height as the picker's dock, so 完成 sits where 邀请 was. */
.pb-invite-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; height: 107px; padding: 0 28px; border-top: 1px solid var(--ui-border-muted); }
/* 邀请 / 邀请 3 位 / 确认借用 keep one width, so the button does not move as cards are added. */
.pb-invite-submit { min-width: 120px; justify-content: center; }
/* The borrowing button: its labels stacked in one cell, the hidden ones keeping the width. */
.pb-hire-submit { justify-content: center; }
.pb-hire-labels { display: inline-grid; }
.pb-hire-labels > span { grid-area: 1 / 1; text-align: center; white-space: nowrap; }
.pb-hire-labels > .is-hidden { visibility: hidden; }
.pb-invite-workflow { display: grid; flex-basis: 100%; gap: 4px; }
.pb-invite-workflow .fine-print { margin: 0; }
.pb-outside-config { display: grid; gap: 10px; min-width: 0; color: var(--ui-text-muted); font-size: 12px; }
.pb-outside-stack { display: grid; min-width: 0; }
.pb-outside-pane { grid-area: 1 / 1; display: grid; align-content: start; gap: 10px; min-width: 0; }
.pb-outside-pane.is-hidden { visibility: hidden; pointer-events: none; }
.pb-outside-config .member-config-row { display: grid; grid-template-columns: 40px minmax(0, 1fr); align-items: center; gap: 10px; min-width: 0; }
.pb-outside-config .member-config-row.is-tall { align-items: start; }
.pb-outside-config .member-config-row.is-tall > span:first-child { padding-top: 6px; }
.pb-outside-config .member-config-row > span:first-child { color: var(--ui-text-dimmed); font-size: 12px; }
.pb-outside-config :deep(.expert-card-modes) { min-width: 0; }
.pb-outside-config :deep(.expert-card-modes button) { flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.pb-outside-hint { margin: -4px 0 0 50px; color: var(--ui-text-dimmed); font-size: 11.5px; line-height: 1.5; }
.pb-outside-hint.is-warn { color: light-dark(#a96a0c, #f3b94e); }
.pb-outside-dirs { display: flex; flex-direction: column; gap: 2px; min-width: 0; margin: 0; padding: 0; list-style: none; color: var(--ui-text-toned); font-size: 12px; }
.pb-outside-dirs li { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.pb-outside-val { color: var(--ui-text-toned); font-size: 12px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.pb-outside-val.is-danger { color: var(--ui-error); white-space: normal; }
.pb-outside-preview { display: grid; gap: 6px; padding-top: 8px; border-top: 1px solid var(--ui-border-muted); }
.pb-outside-warn { display: flex; align-items: flex-start; gap: 6px; margin: 2px 0 0; color: light-dark(#a96a0c, #f3b94e); font-size: 12px; line-height: 1.45; }
.pb-outside-warn .iconify { flex-shrink: 0; width: 13px; height: 13px; margin-top: 2px; }
@media (max-width: 860px) {
  .pb-invite-state-body { padding: 16px 14px; }
  .pb-invite-footer { height: auto; min-height: 82px; padding: 10px 12px max(10px, env(safe-area-inset-bottom)); background: var(--ui-bg-elevated); }
}
</style>
