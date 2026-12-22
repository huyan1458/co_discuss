<script setup>
import { compact_datetime } from "./timezone.js";
/** New-discussion form: the user states the topic in their own words; the AI host drafts goal, background and boundaries. */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { format_duration } from "./LimitPicker.vue";
import ApiRequestsField from "./ApiRequestsField.vue";
import AutoDestroyField from "./AutoDestroyField.vue";
import ChainRoundsField from "./ChainRoundsField.vue";
import DiscussionLimits from "./DiscussionLimits.vue";
import GoalConfig from "./GoalConfig.vue";
import ExtraDirectoriesField from "./ExtraDirectoriesField.vue";
import ProjectDirectoryField from "./ProjectDirectoryField.vue";
import RosterPicker from "./RosterPicker.vue";
import CardPet from "./CardPet.vue";
import { BUILTIN_HOST_STRATEGIES } from "../runner/expert_prompts.mjs";
import { normalize_host_permissions } from "../runner/host_permissions.mjs";
import SchedulerSettings from "./SchedulerSettings.vue";
import ImageService from "./ImageService.vue";
import VideoService from "./VideoService.vue";
import DesignService from "./DesignService.vue";
import WebSearchSettings, { search_key_configured } from "./WebSearchSettings.vue";
import HostWorkflowSwitch from "./HostWorkflowSwitch.vue";
import HostStrategySettings from "./HostStrategySettings.vue";
import WorkflowSelect from "./WorkflowSelect.vue";
import { picker_candidates } from "./workflow-categories.js";
import { use_workflow_library, workflow_card_unavailable, workflow_key } from "./workflow-library.js";
import PlatformConfigDialog from "./PlatformConfigDialog.vue";
import { access_unoffered, member_default_access, ordered_roster_platforms, reorder_roster_platforms, roster_platform_group } from "./member-actions.js";
import { download_expert, expert_files_from_folder, expert_files_from_md, expert_files_from_zip } from "./workflow-files.js";
import { t } from "./i18n.js";
import catalog from "../bundled/catalog.json";

const emit = defineEmits(["submit", "cancel"]);
const roster = ref(null), title_input = ref(null), title_missing = ref(false), preferences_open = ref(false);
// 1 选成员 (the full-screen member picker), 2 房间设置 (room #35873); the dialog's title switches between them.
const step = defineModel("step", { type: Number, default: 1 });
const { view, bridge, is_running, act } = inject("discussion");
const EXPERT_CONTAINER = "new-expert-modes";
const platforms = Object.keys(bridge.launch_clients);
// Keep the saved order for quick creation. The picker displays its platforms in two separate rows.
const experts = computed(() => ordered_roster_platforms(platforms, view.value.launch.create_preferences?.platform_order));
/** Save a dragged official or preset order, keeping items not shown in their relative order. */
function reorder_experts(order) {
  if (order[0]?.startsWith(PRESET_PREFIX)) {
    bridge.reorder_expert_presets?.(order.map((value) => `global:${value.slice(PRESET_PREFIX.length)}`));
    return;
  }
  if (order[0]?.startsWith(PROJECT_PRESET_PREFIX)) {
    bridge.reorder_expert_presets?.(order.map((value) => value.slice(PROJECT_PRESET_PREFIX.length)));
    return;
  }
  bridge.write_create_preferences({ platform_order: reorder_roster_platforms(experts.value, order) });
}
const field_id = (key) => `new-room-${key}`;
const value = (key) => view.value.fields[field_id(key)] ?? "";
const write = (key, next) => bridge.write_field(field_id(key), next);

// Every new room is a collaboration room; a discussion is only an optional way to push it forward, opened right away or later.
const discussing = computed(() => Boolean(view.value.create_discussion));
// A goal is the other way to push the room forward; it also needs a host the local service wakes.
const goal = computed(() => view.value.create_goal);
const driven = computed(() => discussing.value || Boolean(goal.value));
const goal_config = ref(null);
const selected = computed(() => view.value.experts[EXPERT_CONTAINER] || {});
// Cards in the library are types; each selected name is one instance, e.g. Claude and Claude-2.
// The view lists members in platform order; remember the order they were added in so a new card lands at the end.
const added_order = ref([]);
const chosen_names = computed(() => Object.keys(selected.value).filter((name) => selected.value[name]));
watch(chosen_names, (names) => {
  added_order.value = [...added_order.value.filter((name) => names.includes(name)), ...names.filter((name) => !added_order.value.includes(name))];
}, { immediate: true });
const selected_names = computed(() => [...chosen_names.value].sort((left, right) => added_order.value.indexOf(left) - added_order.value.indexOf(right)));
/** Instances already taken from one library card. */
const instance_count = (platform) => selected_names.value.filter((name) => bridge.platform_of(name) === platform).length;
const host = computed(() => value("host"));
// Members that submit their own answers can host; web members only read. The user is the client, never the host.
// A discussion's host is continued by the local service, so it cannot be a manual member.
const host_options = computed(() => selected_names.value.filter((name) => !driven.value || selected.value[name] !== "manual"));
const limit_picker = ref(null);
// A room needs the local service only for the members it wakes, smart scheduling or a discussion.
const woken_names = computed(() => selected_names.value.filter((name) => selected.value[name] === "cli"));
watch(chosen_names, names => {
  if (view.value.create_model_specialist && !names.includes(view.value.create_model_specialist))
    bridge.write_create_media({ model_specialist: "" });
});
// Smart scheduling alone also registers a room with the local service, even when every member is manual.
const automatic = computed(() => woken_names.value.length > 0 || scheduler_active.value || cwd_preset.value);
// Without the local service in this browser, the paired computer wakes members through the website.
const relay = computed(() => view.value.launch.available ? null : view.value.launch.relay);
const launchable = computed(() => view.value.launch.available || Boolean(relay.value));
// A project directory set before any member joins is remembered by the local service for members added later.
const cwd_preset = computed(() => view.value.launch.available ? Boolean(view.value.launch.workspace.cwd) : Boolean(relay.value && view.value.launch.workspace.local_project));
const launch_ready = (name) => {
  if (relay.value) return Boolean(relay.value.clients[bridge.platform_of(name)]);
  if (bridge.platform_disabled?.(name)) return false;
  const profile = view.value.launch.profiles[name] || {};
  if (profile.adapter === "api") return Boolean(profile.base_url && profile.api_protocol && profile.api_key_ref && profile.model);
  return Boolean(profile.adapter && (profile.adapter === "antigravity" ? profile.ipc_directory : profile.executable));
};
// A card whose level its software cannot run at waits for the owner's choice instead of being raised.
// The local service's check of the chosen entry and program; a path changed since is checked again at launch.
const software_blocked = (name) => bridge.software_unavailable?.(view.value.launch.profiles[name]) || "";
const restricted_blocked = (name) => {
  const profile = view.value.launch.profiles[name];
  const level = profile?.project_access || member_default_access(view.value.launch);
  return ["read", "write"].includes(level) ? (bridge.restricted_access_hint?.(profile) || "") : "";
};
const access_pending = (name) => Boolean(restricted_blocked(name)) || access_unoffered(view.value.launch.profiles[name], member_default_access(view.value.launch));
const launching = computed(() => automatic.value && launchable.value);
const room_ready = computed(() => selected_names.value.length > 0 && woken_names.value.every(launch_ready) && (!woken_names.value.length || launchable.value));
// Smart scheduling runs in the local service, so it is offered whenever the service is connected.
const scheduling = computed(() => view.value.launch.available);
const scheduler_active = computed(() => scheduling.value && Boolean(view.value.launch.scheduler?.enabled));
// Always shown; when it cannot run yet, say what is missing instead of hiding it.
const scheduling_blocker = computed(() => !view.value.launch.available ? t("连接本机服务后可开启") : "");
const capability_tabs = computed(() => [
  { id: "scheduler", label: t("智能调度"), active: scheduler_active.value, value: scheduler_active.value ? [view.value.launch.scheduler?.provider, view.value.launch.scheduler?.model].filter(Boolean).join(" · ") || t("已开启") : t("未开启") },
  { id: "search", label: t("联网搜索"), active: search_key_configured(view.value.launch.api_keys), value: search_key_configured(view.value.launch.api_keys) ? t("已配置") : t("未配置") },
  { id: "image", label: t("生图"), active: view.value.create_image_generation, value: view.value.create_image_generation ? t("已开启") : t("未开启") },
  { id: "video", label: t("生视频"), active: view.value.create_video_generation, value: view.value.create_video_generation ? t("已开启") : t("未开启") },
  { id: "model", label: t("生模型"), active: view.value.create_model_generation, value: view.value.create_model_generation ? t("已开启") : t("未开启") },
  { id: "design", label: t("品味模型"), active: design_configured.value, value: design_configured.value ? t("已配置") : t("未配置") },
]);
const design_configured = ref(false);
const local_capabilities = computed(() => view.value.launch.available || view.value.launch.remote);
// Multiple 可选项 rows may stay open at once; each row's existing settings panel toggles independently.
const open_options = ref(new Set());
const is_option_open = (id) => open_options.value.has(id);
const toggle_option = (id) => {
  const next = new Set(open_options.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  open_options.value = next;
};
const scheduler_unready = computed(() => {
  const scheduler = view.value.launch.scheduler || {};
  return scheduling.value && scheduler.enabled && !(scheduler.provider && scheduler.model && scheduler.api_key_ref);
});
const CONNECTION_POLL_MS = 3000;
const needs_connection = computed(() => automatic.value && !launchable.value);
let connection_timer = 0;
/** Why the create button is disabled, in the order the user can fix it. */
const blocker = computed(() => {
  if (workflow_reading.value) return t("正在读取工作流的成员卡片");
  if (workflow_missing.value.length) return t("工作流「{name}」需要 {names} 由本机唤醒；可重新选择或清除工作流", { name: chosen_workflow.value.label, names: workflow_missing.value.map((name) => bridge.member_label(name)).join(t("、")) });
  if (discussing.value && selected.value[host.value] !== "cli") return t("开启讨论需要先添加一位由本机唤醒的主持人");
  if (goal.value && selected.value[host.value] !== "cli") return t("开启 Goal 需要先添加一位由本机唤醒的主持人");
  if (needs_connection.value) return t("先连接本机服务，或把成员改为手动启动");
  if (driven.value && !launchable.value) return t("先连接本机服务");
  const unready = woken_names.value.filter((name) => !launch_ready(name));
  if (unready.length && relay.value) return t("在电脑「{computer}」上配置 {names}", { computer: relay.value.name, names: unready.join(t("、")) });
  if (unready.length) return t("补齐 {names} 的接入配置", { names: unready.join(t("、")) });
  const unavailable = relay.value ? "" : woken_names.value.find(software_blocked);
  if (unavailable) return t("{name} 不能启动：{reason}", { name: unavailable, reason: software_blocked(unavailable) });
  const unoffered = relay.value ? [] : woken_names.value.filter(access_pending);
  if (unoffered.length) return t("为 {names} 选择它支持的项目权限", { names: unoffered.join(t("、")) });
  return scheduler_unready.value ? t("补齐决策模型配置，或移出决策模型") : "";
});
// While a chosen workflow's cards are still being read, the form is not what it will be, so it cannot be submitted yet.
const submit_disabled = computed(() => !room_ready.value || Boolean(blocker.value) || scheduler_unready.value || is_running("create") || workflow_reading.value);

/** Keep the host inside the selected members that answer by themselves. */
function ensure_host() {
  if (host_options.value.includes(host.value)) return;
  const next = host_options.value[0] || "";
  // A host picked by the program is not the user's edit, so a newer default template may still refill the form.
  if (host.value !== next) bridge.write_field(field_id("host"), next, { user: false });
}
// Keep the host valid after async default-template refills or template switches that omit host.
watch([host_options, host], ensure_host);
onMounted(() => {
  ensure_host();
  // The user connects in another window, so detect it here instead of asking them to recheck.
  connection_timer = window.setInterval(() => { if (needs_connection.value && !document.hidden) act("check_launch_connection"); }, CONNECTION_POLL_MS);
});
onBeforeUnmount(() => window.clearInterval(connection_timer));

// After creation the room may stay free, open a discussion or open a goal: one choice, since they exclude each other.
const DRIVE_OPTIONS = [{ value: "free", label: t("不开启") }, { value: "discussion", label: t("开启讨论") }, { value: "goal", label: t("开启 Goal") }];
// Machine-wide room preferences: stored in the local service and never saved into or overwritten by room templates.
const HOST_ACCESS_OPTIONS = [{ value: "read", label: t("只读") }, { value: "write", label: t("可写") }, { value: "auto", label: t("自动") }, { value: "full", label: t("全放开") }];
const host_access = computed(() => view.value.launch.create_preferences?.host_project_access || "read");
const member_access = computed(() => view.value.launch.create_preferences?.member_project_access || "read");
const DRIVE_HINTS = {
  free: t("成员被点名时工作，做完就停下等你。讨论和 Goal 都可以建房后再开启。"),
  discussion: t("主持人安排成员轮流发言，到上限或结束时停止。"),
  goal: t("主持人持续推进一个目标，房间空闲时自动接着做，直到完成、卡住或你结束。"),
};
const drive = computed(() => discussing.value ? "discussion" : goal.value ? "goal" : "free");

/** Pick how the new room moves forward; both a discussion and a goal need a host the local service wakes. */
function choose_drive(value) {
  if (value === "goal") bridge.write_create_goal({});
  else if (value === "discussion") bridge.write_create_discussion(true);
  else { bridge.write_create_discussion(false); bridge.write_create_goal(null); }
  nextTick(ensure_host);
}

/** Each member chooses its delivery: woken by the local service, or started by hand. A web AI joins as a manual member. */
// Manual needs no local software, so any platform can be pasted into whichever AI the user runs by hand.
const access_choices = (name) => driven.value && name === host.value ? [] : ["cli", "manual"];

/** Store one selected expert's delivery, already prepared by its card, and keep the host valid. */
function set_expert_mode(name, mode) {
  bridge.write_expert(EXPERT_CONTAINER, name, mode);
  ensure_host();
}

/** Explain delivery separately from whether the launcher has software configured. */
function expert_status(name) {
  if (relay.value) return launch_ready(name) ? { text: t("由电脑「{computer}」唤醒", { computer: relay.value.name }), tone: "ready" } : { text: t("电脑上尚未配置此软件"), tone: "warn" };
  const api = view.value.launch.profiles[name]?.adapter === "api";
  if (launch_ready(name) && software_blocked(name)) return { text: software_blocked(name), tone: "warn" };
  if (launch_ready(name) && restricted_blocked(name)) return { text: restricted_blocked(name), tone: "warn" };
  if (launch_ready(name) && access_pending(name)) return { text: t("待选择项目权限"), tone: "warn" };
  return launch_ready(name) ? { text: api ? t("已配置 API") : t("已配置本机软件"), tone: "ready" } : { text: api ? t("待补齐 API 配置") : t("待补齐接入配置"), tone: "warn" };
}

// Presets follow the platforms, after a divider; each adds a named instance already set up for its job.
const PRESET_PREFIX = "preset:";
const PROJECT_PRESET_PREFIX = "project-preset:";
const project_presets = computed(() => (bridge.project_presets ? view.value && bridge.project_presets() : view.value.launch.project_presets) || []);
const project_roots = computed(() => view.value.launch.create_project_roots || []);
const writable_project_roots = computed(() => project_roots.value.filter((root) => !root.readonly));
const multi_project_roots = computed(() => project_roots.value.length > 1);
let project_presets_timer = 0;
watch(
  () => [
    view.value.launch.available,
    view.value.launch.workspace?.cwd || "",
    JSON.stringify(view.value.launch.workspace?.extra_directories || []),
    view.value.launch.workspace?.local_project || "",
  ],
  ([avail, cwd, extras_json, local_project]) => {
    window.clearTimeout(project_presets_timer);
    const trimmed = String(cwd || "").trim();
    if (!avail || (!trimmed && !local_project)) {
      bridge.clear_project_presets();
      return;
    }
    const extras = JSON.parse(extras_json || "[]").map((path) => String(path || "").trim()).filter(Boolean);
    const norm = (path) => String(path || "").replace(/[\\/]+$/, "").toLowerCase();
    const matched = (view.value.launch.projects || []).find((item) => item.path && trimmed && norm(item.path) === norm(trimmed));
    project_presets_timer = window.setTimeout(() => {
      bridge.load_project_presets({
        cwd: trimmed,
        extra_directories: extras,
        project_id: local_project || matched?.id || "",
      }).catch(() => {});
    }, 180);
  },
  { immediate: true },
);
onBeforeUnmount(() => window.clearTimeout(project_presets_timer));

// Experts in and out of the presets (2026-11-22): an import waits here while the user decides on a conflict.
const expert_inputs = { md: ref(null), zip: ref(null), folder: ref(null) };
const expert_import = ref(null);
const expert_import_target = ref({ scope: "global", project_id: "" });
function trigger_expert_import(kind, target) {
  expert_import_target.value = target || { scope: "global", project_id: "" };
  expert_inputs[kind].value?.click();
}
const expert_items = computed(() => {
  const roots = writable_project_roots.value;
  const import_groups = roots.length
    ? [
      [
        { type: "label", label: t("导入到当前项目（{name}）", { name: roots[0].name }) },
        { label: t("导入专家（.md）"), icon: "i-lucide-file-text", onSelect: () => trigger_expert_import("md", { scope: "project", project_id: roots[0].id }) },
        { label: t("导入专家（压缩包）"), icon: "i-lucide-file-archive", onSelect: () => trigger_expert_import("zip", { scope: "project", project_id: roots[0].id }) },
        { label: t("导入专家（文件夹）"), icon: "i-lucide-folder-input", onSelect: () => trigger_expert_import("folder", { scope: "project", project_id: roots[0].id }) },
      ],
      [
        { type: "label", label: t("导入到全局") },
        { label: t("导入专家（.md）"), icon: "i-lucide-file-text", onSelect: () => trigger_expert_import("md", { scope: "global", project_id: "" }) },
        { label: t("导入专家（压缩包）"), icon: "i-lucide-file-archive", onSelect: () => trigger_expert_import("zip", { scope: "global", project_id: "" }) },
        { label: t("导入专家（文件夹）"), icon: "i-lucide-folder-input", onSelect: () => trigger_expert_import("folder", { scope: "global", project_id: "" }) },
      ],
    ]
    : [[
      { label: t("导入专家（.md）"), icon: "i-lucide-file-text", onSelect: () => trigger_expert_import("md", { scope: "global", project_id: "" }) },
      { label: t("导入专家（压缩包）"), icon: "i-lucide-file-archive", onSelect: () => trigger_expert_import("zip", { scope: "global", project_id: "" }) },
      { label: t("导入专家（文件夹）"), icon: "i-lucide-folder-input", onSelect: () => trigger_expert_import("folder", { scope: "global", project_id: "" }) },
    ]];
  const project_exports = project_presets.value.map((preset) => ({
    label: t("导出「{value1}」（项目）", { value1: preset.label || preset.name }),
    icon: "i-lucide-download",
    onSelect: () => export_preset(preset),
  }));
  const global_exports = (view.value ? bridge.expert_presets() : []).map((preset) => ({
    label: t("导出「{value1}」", { value1: preset.label || preset.name }),
    icon: "i-lucide-download",
    onSelect: () => export_preset(preset),
  }));
  return [...import_groups, project_exports, global_exports].filter((group) => group.length);
});

async function export_preset(preset) {
  const is_project = preset?.scope === "project";
  const cwd = view.value.launch.workspace?.cwd || "";
  try {
    download_expert(await bridge.local_request("workflows", {
      action: "export-expert",
      preset: preset.name,
      scope: is_project ? "project" : "global",
      ...(is_project && preset.project_id ? { project_id: preset.project_id } : {}),
      ...(is_project && cwd ? { cwd } : {}),
    }));
  }
  catch (error) { bridge.notify("error", error.message); }
}

/** Read the chosen files, then import; a conflict stays open for the user to choose. */
async function read_expert(kind, event) {
  const list = [...event.target.files || []];
  event.target.value = "";
  if (!list.length) return;
  const target = expert_import_target.value;
  const cwd = view.value.launch.workspace?.cwd || "";
  try {
    const files = kind === "md" ? await expert_files_from_md(list[0]) : kind === "zip" ? await expert_files_from_zip(list[0]) : await expert_files_from_folder(list);
    await import_expert_files({
      files,
      scope: target.scope || "global",
      ...(target.scope === "project" && target.project_id ? { project_id: target.project_id } : {}),
      ...(target.scope === "project" && cwd ? { cwd } : {}),
      ...(target.scope === "project" && view.value.launch.workspace?.extra_directories?.length ? { extra_directories: view.value.launch.workspace.extra_directories } : {}),
    });
  } catch (error) { bridge.notify("error", error.message); }
}

async function import_expert_files(input) {
  try {
    const result = await bridge.import_expert(input);
    const notes = [t("已导入专家「{value1}」", { value1: result.preset.label || result.preset.name })];
    if (result.ignored?.length) notes.push(t("已忽略：{value1}", { value1: result.ignored.join("、") }));
    // Imported either way; until fixed, the preset's chip is greyed (software) or its card is marked (model).
    if (result.needs_platform) notes.push(t("本机未配置它的软件，点它的按钮去配置后才能加入"));
    else if (result.unknown_model) notes.push(t("本机这个软件没有模型 {value1}，加入后在卡片背面改成列表里的模型并“更新预设”", { value1: result.unknown_model }));
    bridge.notify(result.ignored?.length || result.needs_platform || result.unknown_model ? "warning" : "info", notes.join("；"));
    expert_import.value = result.knowledge === "kept" ? { input, kind: "knowledge", name: result.preset.name } : null;
  } catch (error) {
    if (error.code === "expert_preset_exists") expert_import.value = { input, kind: "preset", message: error.message };
    else { expert_import.value = null; bridge.notify("error", error.message); }
  }
}
// A platform not set up yet stays grey at the end of its row; its chip opens the setup instead of adding a member.
const configuring = ref("");
function configure_platform(value) {
  if (value.startsWith(PROJECT_PRESET_PREFIX)) {
    const preset = project_presets.value.find((item) => bridge.preset_key(item) === value.slice(PROJECT_PRESET_PREFIX.length));
    configuring.value = bridge.platform_of(preset?.name || value.split(":").at(-1));
    return;
  }
  configuring.value = bridge.platform_of(value.startsWith(PRESET_PREFIX) ? value.slice(PRESET_PREFIX.length) : value);
}
/** Remove a global or project preset from the add row. */
function remove_preset(value) {
  if (value.startsWith(PROJECT_PRESET_PREFIX)) {
    const key = value.slice(PROJECT_PRESET_PREFIX.length);
    const preset = project_presets.value.find((item) => bridge.preset_key(item) === key);
    if (!preset) return;
    bridge.delete_expert_preset({
      name: preset.name,
      id: preset.id,
      scope: "project",
      project_id: preset.project_id,
      cwd: view.value.launch.workspace?.cwd || "",
      label: preset.label || preset.name,
    });
    return;
  }
  bridge.delete_expert_preset(value.slice(PRESET_PREFIX.length));
}

// The picker's roster (room #35958): platforms, then global and project presets in their saved order, advisors among them.
const BUNDLED_EXPERTS = new Set((catalog.experts || []).map((item) => item.id));
// A saved preset is named platform-id (Claude-khazix); the bundled ones keep their catalog id after the platform.
const bundled = (name) => BUNDLED_EXPERTS.has(String(name).replace(/^[A-Za-z]+-/, ""));
const roster_entries = computed(() => [
  ...experts.value.map((name) => {
    const disabled = Boolean(bridge.platform_disabled?.(name));
    return { key: name, kind: "platform", group: roster_platform_group(name) === "api" ? "api" : "platform", name, platform: name, label: bridge.default_name(name), preset: null,
      disabled, unconfigured: !disabled && !bridge.platform_configured(name), sortable: true };
  }),
  ...(view.value ? bridge.expert_presets() : []).map((preset) => preset_entry(PRESET_PREFIX + preset.name, preset, { removable: true })),
  ...project_presets.value.map((preset) => preset_entry(PROJECT_PRESET_PREFIX + bridge.preset_key(preset), preset, {
    tag: multi_project_roots.value && preset.project_name ? preset.project_name : preset.readonly ? t("只读") : t("项目"), readonly: Boolean(preset.readonly), removable: !preset.readonly })),
]);
/** One preset as a roster entry; an advisor is a preset with skills of its own, a bundled one cannot be overwritten. */
function preset_entry(key, preset, extra) {
  const platform = bridge.platform_of(preset.name);
  const disabled = Boolean(bridge.platform_disabled?.(platform));
  return { key, kind: bridge.preset_skilled(preset) ? "advisor" : "preset", group: "preset", name: preset.name, platform, label: preset.label || preset.name, preset,
    disabled, unconfigured: !disabled && !bridge.platform_configured(platform), bundled: bundled(preset.name), sortable: true, ...extra };
}
/** Save a dragged order: platforms keep their own order, presets (global and project together) theirs. */
function reorder_roster(group, keys) {
  if (group !== "preset") return reorder_experts(keys);
  bridge.reorder_expert_presets?.(keys.map((key) => key.startsWith(PRESET_PREFIX) ? `global:${key.slice(PRESET_PREFIX.length)}` : key.slice(PROJECT_PRESET_PREFIX.length)));
}
const roster_api = { add: (key) => add_expert(key), remove: (name) => remove_expert(name), set_host: (name) => write("host", name), set_mode: (name, mode) => set_expert_mode(name, mode),
  change_platform: (name, platform) => change_expert_platform(name, platform), replace: (name, preset) => replace_expert(name, preset), configure: (key) => configure_platform(key),
  remove_preset: (key) => remove_preset(key), reorder: reorder_roster, access_choices: (name) => access_choices(name), status: (name) => expert_status(name) };

/** Admit one library role, woken by the local service until its card says otherwise; a preset adds its own named instance. */
function add_expert(name) {
  if (!selected_names.value.length) nextTick(apply_host_access);
  if (name.startsWith(PROJECT_PRESET_PREFIX)) {
    const key = name.slice(PROJECT_PRESET_PREFIX.length);
    const preset = project_presets.value.find((item) => bridge.preset_key(item) === key);
    if (preset) bridge.add_preset(EXPERT_CONTAINER, preset, "cli");
    return ensure_host();
  }
  if (name.startsWith(PRESET_PREFIX)) {
    const preset = bridge.expert_presets().find((item) => item.name === name.slice(PRESET_PREFIX.length));
    if (preset) bridge.add_preset(EXPERT_CONTAINER, preset, "cli");
    return ensure_host();
  }
  if (!bridge.launch_clients[name]) return;
  bridge.default_launch_entry(name);
  // A card already in use adds another instance with its own session, model and effort.
  if (instance_count(name)) bridge.add_instance(EXPERT_CONTAINER, name, "cli");
  else {
    bridge.clear_card_drafts(name);
    set_expert_mode(name, "cli");
  }
  ensure_host();
}

/**
 * The first member of a new room asks for the 房间偏好 host access instead of the member default, unless its card already
 * asks for more; a level its software lacks is raised where shown and sent, and the card says so.
 */
function apply_host_access() {
  const level = view.value.launch.create_preferences?.host_project_access || "read";
  const [name] = selected_names.value;
  if (!name || !bridge.launch_can_set_access(name, view.value.launch)) return;
  const profile = view.value.launch.profiles[name] || {};
  if ((profile.project_access || "read") !== "read") return;
  if (level !== (profile.project_access || member_default_access(view.value.launch))) bridge.write_launch(name, "project_access", level);
}

/** A preset moved to another platform: take the old card out and add one from the moved preset, keeping the host. */
function replace_expert(name, preset_name) {
  const hosted = host.value === name;
  remove_expert(name);
  add_expert(PRESET_PREFIX + preset_name);
  const added = selected_names.value.find((item) => bridge.preset_origin(item) === preset_name);
  if (hosted && added) write("host", added);
}

/** Change only this draft member, leaving its position and host role intact. */
function change_expert_platform(name, platform) {
  const replacement = bridge.switch_preset_platform(name, platform, selected_names.value);
  if (!replacement) return;
  const hosted = host.value === name;
  added_order.value = added_order.value.map(item => item === name ? replacement : item);
  bridge.write_expert(EXPERT_CONTAINER, replacement, selected.value[name]);
  bridge.write_expert(EXPERT_CONTAINER, name, "");
  if (hosted) write("host", replacement);
  ensure_host();
}

/** Remove a role, repair the host and return keyboard focus to the library entry. */
function remove_expert(name) {
  set_expert_mode(name, "");
  // A member the workflow added that the user removes is no longer the workflow's to take back: added again by hand
  // under the same name, it is the user's, and clearing or switching the workflow keeps it.
  const current = chosen_workflow.value;
  if (current?.auto?.includes(name)) bridge.write_create_workflow({ ...current, auto: current.auto.filter((item) => item !== name) });
}

/** Apply the button's readiness checks to every submission, then settle any unfinished wheel gesture. */
function submit(options) {
  if (submit_disabled.value) return;
  // The topic and a goal's objective are filled in by typing: point at the first one missing instead of a disabled button.
  if (missing.value.length) {
    if (!value("title").trim()) {
      title_missing.value = false;
      nextTick(() => { title_missing.value = true; title_input.value?.focus(); });
    } else {
      step.value = 2;
      nextTick(() => goal_config.value?.$el?.querySelector?.("textarea")?.focus());
    }
    return;
  }
  limit_picker.value?.settle();
  goal_config.value?.settle();
  emit("submit", options?.auto_archive ? options : undefined);
}

// Quick creation (user 2026-11-28, #16256): fill a title, add the first official expert if none, create right away;
// the room then archives itself after a day without messages, and every message restarts that day.
const QUICK_ARCHIVE_DAYS = 1;
/** Fill what quick creation can, then create, or say what still blocks it. */
async function quick_create() {
  let added = "";
  if (!selected_names.value.length) {
    // The same readiness the create button checks, so the chosen expert can actually start (also through a paired computer).
    added = experts.value.find((item) => bridge.launch_clients[item] && (bridge.default_launch_entry(item), bridge.launch_ready(item)) && (relay.value || !software_blocked(item))) || "";
    if (!added) return bridge.notify("error", t("还没有可直接唤醒的 AI：请先配置本机 AI 的接入"));
    add_expert(added);
    await nextTick();
  }
  if (submit_disabled.value) {
    // Leave the form as the user had it, so trying again picks afresh.
    if (added) remove_expert(added);
    return bridge.notify("warning", blocker.value ? t("还差：{reason}", { reason: blocker.value }) : t("暂时无法创建"));
  }
  if (!value("title").trim()) {
    write("title", t("快速房间 {time}", { time: compact_datetime(Date.now()) }));
    await nextTick();
  }
  submit({ auto_archive: QUICK_ARCHIVE_DAYS });
}

// The workflow the room starts with (#24780): choosing one adds a member per card beside the ones the user picked, and a
// project workflow also chooses its project; switching or clearing takes back only what the last choice added. The room
// is created with the binding in the same launch, so its first wake already follows the workflow.
const workflow_library = use_workflow_library();
const chosen_workflow = computed(() => view.value.create_workflow || null);
const workflow_open = ref(false), workflow_reading = ref(false), workflow_listed = ref(Boolean(workflow_library.all_list.value));
let workflow_request = 0;
const workflow_candidates = computed(() => picker_candidates(workflow_library.all_list.value
  ? [...workflow_library.all_project.value, ...workflow_library.all_global.value] : workflow_library.global_workflows.value));
// Cards whose member was removed or switched to manual: the launch could not bind them, so creating waits.
const workflow_missing = computed(() => chosen_workflow.value ? Object.values(chosen_workflow.value.members).filter((name) => selected.value[name] !== "cli") : []);
// A project workflow's own `project_id` comes from its folder's path; the list also gives `saved_project_id`, the saved
// project (as this computer and a paired device list it) that folder is, and only that chooses the project here.
const workflow_project = (target) => target.saved_project_id
  ? ((relay.value ? relay.value.projects : view.value.launch.projects) || []).find((project) => project.id === target.saved_project_id) : null;
const same_path = (left, right) => String(left || "").replace(/[\\/]+$/, "").toLowerCase() === String(right || "").replace(/[\\/]+$/, "").toLowerCase();
watch(workflow_open, (open) => {
  if (open) workflow_library.load_all()?.finally?.(() => { workflow_listed.value = true; });
});

/** Take back the members the last chosen workflow added that are still in the form, and forget the workflow. */
function drop_workflow() {
  for (const name of chosen_workflow.value?.auto || []) if (selected.value[name]) set_expert_mode(name, "");
  bridge.write_create_workflow(null);
}

/** A choice still being read is dropped: its late result must not reach the form. */
function cancel_workflow_read() {
  workflow_request++;
  workflow_reading.value = false;
}
onBeforeUnmount(cancel_workflow_read);

/** Clear the workflow (the "×", or its project directory changed): a choice still being read is dropped too. */
function clear_workflow() {
  cancel_workflow_read();
  drop_workflow();
}

/** Choose a workflow: read its cards, put its project in place, add one member per card (and a host if there is none). */
async function choose_workflow(target) {
  workflow_open.value = false;
  if (chosen_workflow.value && workflow_key(chosen_workflow.value) === workflow_key(target)) { cancel_workflow_read(); return; }
  const request = ++workflow_request;
  workflow_reading.value = true;
  let workflow;
  try { workflow = await bridge.local_request("workflows", { action: "get", id: target.id, scope: target.scope || "global", ...(target.scope === "project" ? { project_id: target.project_id } : {}) }); }
  catch (error) { if (request === workflow_request) bridge.notify("error", error.message); return; }
  finally { if (request === workflow_request) workflow_reading.value = false; }
  if (request !== workflow_request) return;
  const project = target.scope === "project" ? workflow_project(target) : null;
  if (target.scope === "project" && !project) {
    bridge.notify("error", t("找不到工作流「{name}」所属的项目，请先在项目目录里添加该项目", { name: workflow.label || target.id }));
    return;
  }
  drop_workflow();
  if (project) relay.value ? bridge.write_launch("workspace", "local_project", project.id) : bridge.write_launch("workspace", "cwd", project.path);
  const auto = [];
  // The host organizes the workflow, so a form without members first gets the same host quick creation would add.
  if (!selected_names.value.length) {
    const host_name = experts.value.find((item) => bridge.launch_clients[item] && (bridge.default_launch_entry(item), bridge.launch_ready(item)) && (relay.value || !software_blocked(item)));
    if (host_name) { add_expert(host_name); auto.push(host_name); }
  }
  const listed = workflow_candidates.value.find((item) => workflow_key(item) === workflow_key(target));
  const unavailable_list = target.unavailable || listed?.unavailable || [];
  const members = {}, unresolved_cards = [];
  for (const agent of workflow.agents || []) {
    const skipped = workflow_card_unavailable(agent, unavailable_list, view.value, bridge, relay.value);
    if (skipped) { unresolved_cards.push(skipped); continue; }
    const name = bridge.add_preset(EXPERT_CONTAINER, bridge.workflow_preset(agent), "cli");
    members[agent.card] = name;
    auto.push(name);
  }
  if (unresolved_cards.length) {
    bridge.notify("warning", t("已跳过不可用的工作流卡片：{cards}，建房后将交由主持人处理", { cards: unresolved_cards.map((item) => item.label || item.card).join(t("、")) }));
  }
  bridge.write_create_workflow({ scope: target.scope || "global", id: target.id, label: workflow.label || target.label || target.id,
    ...(project ? { project_id: target.project_id, saved_project_id: project.id, project_name: project.name } : {}),
    members, ...(unresolved_cards.length ? { unresolved_cards } : {}), auto });
  nextTick(ensure_host);
  return true;
}

/** Select only after the current template's roster has rendered. */
async function select_template_tail(seq) {
  await nextTick();
  const last = selected_names.value.at(-1);
  if (last && seq === view.value.room_template_applied_seq) roster.value?.select_member(last);
}

// When a room template is applied or switched, keep its member order and select the last added member.
watch(() => view.value.room_template_applied_seq, (seq) => {
  cancel_workflow_read();
  added_order.value = [...chosen_names.value];
  select_template_tail(seq);
});
// A template that keeps a workflow (#35146) brings it back: chosen as by hand, so its cards add their members. One that is
// gone or switched off is not applied silently; the panel says so and the room starts without it.
watch(() => view.value.create_template_workflow, async (pending) => {
  if (!pending) return;
  const seq = view.value.room_template_applied_seq;
  const request = workflow_request;
  bridge.clear_create_template_workflow();
  await workflow_library.load_all();
  if (seq !== view.value.room_template_applied_seq || request !== workflow_request) return;
  const target = workflow_candidates.value.find((item) => workflow_key(item) === workflow_key(pending));
  if (!target) return bridge.notify("warning", t("模板里的工作流「{name}」找不到或已停用，没有带出", { name: pending.label || pending.id }));
  if (await choose_workflow(target)) select_template_tail(seq);
}, { immediate: true });

// 新建房间并启用 from the 工作流 page hands its workflow over once the panel is open.
watch(workflow_library.create_start, (target) => {
  if (!target) return;
  workflow_library.create_start.value = null;
  choose_workflow(target);
}, { immediate: true });
// A project workflow belongs to its project: choosing another directory (or none) drops it, and says why.
watch(() => [view.value.launch.workspace?.cwd || "", view.value.launch.workspace?.local_project || ""], ([cwd, local_project]) => {
  const current = chosen_workflow.value;
  if (current?.scope !== "project") return;
  const project = workflow_project(current);
  if (project && (relay.value ? local_project === project.id : same_path(cwd, project.path))) return;
  clear_workflow();
  bridge.notify("warning", t("已清除工作流「{name}」：它属于项目「{project}」，项目目录已更换", { name: current.label, project: current.project_name || current.project_id }));
});

/**
 * Create requests whose result never came back (the computer missed them or did not answer in time), kept in this browser.
 * Listed here rather than among the rooms (user #35777): retry replays the same request (no second room), view opens the
 * room when one is known, remove drops only the record. The request still in flight shows as the room being created.
 */
const recoveries = computed(() => view.value.launch.recoveries.filter((item) => item.id !== view.value.creating_room?.submission_id));
// Only the record being retried is locked; removing one is immediate, so other records stay usable.
const recovery_busy = (id) => view.value.directory_pending.includes(`launch-${id}`);
async function retry_recovery(id) {
  await act("resume_launch", id);
  // A replay that went through removes its record and opens the room.
  if (!view.value.launch.recoveries.some((item) => item.id === id)) emit("cancel");
}
function view_recovery(room_id) {
  act("room", room_id);
  emit("cancel");
}

/** What still stops creation, shown at the dock's left in step 2. */
const missing = computed(() => [value("title").trim() ? "" : t("话题名称"), goal.value && !goal.value.objective.trim() ? t("Goal 目标") : ""].filter(Boolean));
// The dock's line in step 2, the same on a phone: the fields still to fill, then whatever else blocks creation.
const dock_summary = computed(() => {
  const reasons = [...missing.value, blocker.value].filter(Boolean);
  if (step.value === 2 && reasons.length) return t("还差：{reason}", { reason: reasons.join(t("；")) });
  return blocker.value ? t("还差：{reason}", { reason: blocker.value }) : summary.value;
});

// 03 可选项: a row is marked changed when it differs from the room template the form came from (#35996).
const baseline = computed(() => {
  const templates = view.value.launch.room_templates || [];
  return templates.find((item) => item.id === (view.value.active_room_template_id || view.value.launch.default_room_template_id)) || null;
});
const changed = computed(() => {
  const base = baseline.value;
  if (!base) return {};
  return {
    scheduler: Boolean(view.value.launch.scheduler?.enabled) !== Boolean(base.scheduler?.enabled),
    image: Boolean(view.value.create_image_generation) !== Boolean(base.image_generation),
    video: Boolean(view.value.create_video_generation) !== Boolean(base.video_generation),
    model: Boolean(view.value.create_model_generation) !== Boolean(base.model_generation),
    strategy: String(view.value.create_host_strategy || "").trim() !== String(base.host_strategy || "").trim(),
    permissions: host_permissions_key(view.value.create_host_workflows, view.value.create_host_permissions) !== host_permissions_key(base.host_workflows, base.host_permissions),
    chain: base.chain_rounds !== undefined && view.value.create_chain_rounds !== base.chain_rounds,
    api: base.api_max_requests !== undefined && view.value.create_api_max_requests !== base.api_max_requests,
    destroy: Boolean(view.value.create_auto_destroy),
  };
});
/** The switch, the ticked items and the room limit, so unticking one item counts as a change (#36047). */
function host_permissions_key(enabled, permissions) {
  if (!enabled) return "off";
  const { items, room_limit } = normalize_host_permissions(permissions, true);
  return JSON.stringify([[...items].sort(), room_limit]);
}
const changed_count = computed(() => Object.values(changed.value).filter(Boolean).length);
const STRATEGY_LABELS = { balanced: t("均衡"), fast: t("求快"), deep: t("深入"), frugal: t("省 Token") };
const strategy_label = computed(() => {
  const text = String(view.value.create_host_strategy || "").trim();
  const builtin = BUILTIN_HOST_STRATEGIES.find((item) => String(item.text || "").trim() === text);
  if (builtin) return STRATEGY_LABELS[builtin.id] || builtin.label;
  return (view.value.host_strategies || []).find((item) => String(item?.text || "").trim() === text)?.name || t("已自定义");
});

// The room preview: the host's card first and larger, then the others fanned so any number fits the column.
const FAN_WIDTH = 500, FAN_HOST = 132, FAN_PHONE_WIDTH = 300, FAN_PHONE_HOST = 96;
const fan_members = computed(() => [host.value, ...selected_names.value.filter((name) => name !== host.value)].filter((name) => selected.value[name]));
const fan_style = computed(() => {
  const gaps = Math.max(1, fan_members.value.length - 1);
  return { "--ov": `${Math.max(18, Math.min(70, Math.round((FAN_WIDTH - FAN_HOST) / gaps)))}px`, "--ov-phone": `${Math.max(12, Math.min(44, Math.round((FAN_PHONE_WIDTH - FAN_PHONE_HOST) / gaps)))}px` };
});
const fan_picture = (name) => { const portrait = bridge.portrait_draft?.(name); return !portrait ? "" : portrait.startsWith("data:") ? portrait : `/icons/${portrait}.webp`; };
const fan_identity = (name) => bridge.identities[bridge.platform_of(name)] || bridge.identities[name] || {};
const access_text = (name) => ({ read: t("只读"), write: t("可写"), auto: t("自动"), full: t("全放开") }[view.value.launch.profiles[name]?.project_access || "read"] || "");
/** Back to 选成员 with this member chosen. */
function revisit(name) {
  step.value = 1;
  nextTick(() => roster.value?.select_member(name));
}
// Members a chosen workflow brought in: marked on the preview cards and listed under its selector.
const workflow_members = computed(() => new Set(chosen_workflow.value ? Object.values(chosen_workflow.value.members) : []));
const workflow_names = computed(() => [...workflow_members.value].map((name) => bridge.member_label(name)).join(t("、")));
// The create button reads the same in both tabs.
const create_label = computed(() => discussing.value ? t("创建并开启讨论") : goal.value ? t("创建并开启 Goal") : automatic.value ? t("创建") : t("创建协作房间"));
const preview_rows = computed(() => {
  const names = selected_names.value;
  const softwares = new Set(names.map((name) => bridge.platform_of(name))).size;
  const reading = names.filter((name) => selected.value[name] === "cli" && (view.value.launch.profiles[name]?.project_access || "read") === "read").length;
  const host_model = view.value.launch.profiles[host.value]?.model;
  const rounds = Number(value("limit-max_rounds")), minutes = Number(value("limit-max_minutes"));
  const after = discussing.value ? [t("开启讨论"), rounds ? t("最多 {count} 轮", { count: rounds }) : t("不限轮次"), minutes ? t("最长 {time}", { time: format_duration(minutes) }) : t("不限时长")].join(" · ")
    : goal.value ? [t("开启 Goal"), goal.value.max_continues ? t("最多续跑 {count} 轮", { count: goal.value.max_continues }) : t("不限轮次"), goal.value.max_minutes ? t("最长 {time}", { time: format_duration(goal.value.max_minutes) }) : t("不限时长")].join(" · ")
    : t("不开启，被点名时工作");
  return [
    { key: "host", label: t("主持"), text: host.value ? [bridge.member_label(host.value), host_model].filter(Boolean).join(" · ") : t("未指定") },
    { key: "members", label: t("成员"), text: t("{count} 位 · {softwares} 家软件 · {reading} 位只读", { count: names.length, softwares, reading }) },
    { key: "workflow", label: t("工作流"), text: chosen_workflow.value?.label || t("不使用") },
    { key: "after", label: t("创建后"), text: after },
    { key: "dir", label: t("目录"), text: view.value.launch.workspace?.cwd || t("草稿目录"), mono: Boolean(view.value.launch.workspace?.cwd) },
    { key: "abilities", label: t("能力"), text: capability_tabs.value.filter((tab) => tab.active).map((tab) => tab.label).join(t("、")) || t("无") },
  ];
});
watch(() => value("title"), (text) => { if (text.trim()) title_missing.value = false; });

const summary = computed(() => {
  const names = Object.keys(selected.value);
  const parts = [chosen_workflow.value ? t("工作流「{name}」", { name: chosen_workflow.value.label }) : t("协作房间"), names.length ? t("{count} 位 AI", { count: names.length }) : t("暂无成员"), host.value ? t("{name} 主持", { name: bridge.member_label(host.value) }) : t("暂无主持人")];
  if (discussing.value) {
    const rounds = value("limit-max_rounds"), minutes = value("limit-max_minutes");
    parts.push(t("开启讨论"), [rounds && Number(rounds) ? t("{count} 轮", { count: rounds }) : t("不限轮次"), minutes && Number(minutes) ? format_duration(Number(minutes)) : t("不限时长")].join(" / "));
  }
  if (goal.value) parts.push(t("开启 Goal"));
  return parts.join(" · ");
});
</script>

<template>
  <div class="create-discussion" :class="`is-step-${step}`">
    <div v-if="recoveries.length || needs_connection" class="create-notices">
      <section v-if="recoveries.length" class="create-recoveries" :aria-label="t('未确认的新建请求')">
        <div v-for="item in recoveries" :key="item.id" class="create-recovery">
          <UIcon name="i-lucide-circle-alert" class="create-recovery-icon" aria-hidden="true" />
          <div class="create-recovery-text"><strong>{{ item.title }}</strong><small :title="item.error">{{ item.error || t("结果未确认，原请求已保存在此浏览器") }}</small></div>
          <div class="create-recovery-actions">
            <UButton :label="t('重试')" size="xs" color="neutral" variant="soft" :disabled="recovery_busy(item.id)" @click="retry_recovery(item.id)" />
            <UButton v-if="item.room_id" :label="t('查看房间')" size="xs" color="neutral" variant="ghost" @click="view_recovery(item.room_id)" />
            <UButton :label="t('移除')" size="xs" color="neutral" variant="ghost" :title="t('只移除这条记录，不删除房间')" :disabled="recovery_busy(item.id)" @click="act('discard_launch', item.id)" />
          </div>
        </div>
      </section>
      <div v-if="needs_connection" class="create-connect" role="status">
        <p><UIcon name="i-lucide-plug-zap" />{{ t("本机服务未连接，连接后才能唤醒本机 AI。在运行 AI 的电脑上执行下面的命令并完成网页授权，连上后自动检测。") }}</p>
        <div class="create-connect-command"><code>{{ view.launch.connect_command }}</code><UButton icon="i-lucide-copy" :aria-label="t('复制本机连接命令')" variant="ghost" color="neutral" @click="act('copy', view.launch.connect_command)" /></div>
      </div>
    </div>
    <!-- The topic sits in the dialog's header for both steps (#35996); the header only holds the place. -->
    <Teleport defer to="#create-title-slot">
      <input ref="title_input" class="create-title" :class="{ 'is-missing': title_missing }" :value="value('title')" maxlength="80" autocomplete="off" spellcheck="false"
        :placeholder="t('这次要一起做什么？')" :aria-label="t('话题名称')" :aria-invalid="title_missing" @input="write('title', $event.target.value)" />
      <!-- Two side-by-side tabs with numbered visual anchors on desktop; the room can be created from either (#37854). -->
      <span class="create-steps" role="tablist" :aria-label="t('新建房间')">
        <template v-for="(label, index) in [t('成员'), t('房间设置')]" :key="label">
          <i v-if="index > 0" class="create-step-line" aria-hidden="true" />
          <button type="button" role="tab" :aria-selected="step === index + 1" :class="{ 'is-current': step === index + 1 }" @click="step = index + 1"><b>{{ index + 1 }}</b><span>{{ label }}</span></button>
        </template>
      </span>
    </Teleport>
    <RosterPicker ref="roster" class="create-roster" :step="step" :entries="roster_entries" :members="selected_names" :modes="selected" :host="host" :host-options="host_options" :api="roster_api"
      :summary="dock_summary" :warn="step === 2 && dock_summary !== summary">
      <template #tools>
        <PlatformConfigDialog v-model="configuring" />
        <div class="create-expert-io">
          <UDropdownMenu :items="expert_items" :ui="{ content: 'channel-menu' }"><UButton :label="t('导入导出专家')" icon="i-lucide-arrow-down-up" size="xs" color="neutral" variant="ghost" /></UDropdownMenu>
          <input :ref="expert_inputs.md" type="file" accept=".md,text/markdown" hidden @change="read_expert('md', $event)" />
          <input :ref="expert_inputs.zip" type="file" accept=".zip,application/zip" hidden @change="read_expert('zip', $event)" />
          <input :ref="expert_inputs.folder" type="file" webkitdirectory hidden @change="read_expert('folder', $event)" />
          <div v-if="expert_import" class="create-expert-conflict" role="alert">
            <span>{{ expert_import.kind === 'preset' ? expert_import.message : t('本机已有这位专家的知识库，已保留本机的') }}</span>
            <UButton v-if="expert_import.kind === 'preset'" :label="t('覆盖')" size="xs" color="error" variant="soft" @click="import_expert_files({ ...expert_import.input, overwrite_preset: true })" />
            <UButton v-else :label="t('用导入的替换（原来的会备份）')" size="xs" color="warning" variant="soft" @click="import_expert_files({ ...expert_import.input, overwrite_preset: true, replace_knowledge: true })" />
            <UButton :label="expert_import.kind === 'preset' ? t('取消') : t('保留本机的')" size="xs" color="neutral" variant="ghost" @click="expert_import = null" />
          </div>
        </div>
      </template>
      <template #actions>
        <!-- No 取消 and no "← 成员" here: the header's ✕ closes the panel and the tabs switch pages (room #37344). Both tabs show
             快速创建 and the create button. -->
        <UButton class="create-quick" icon="i-lucide-zap" :label="t('快速创建')" :aria-label="t('快速创建')" color="warning" variant="soft" :title="t('自动填房间名、加入第一位官方专家并直接创建；房间 1 天没有新消息就自动存档')" :disabled="is_running('create')" @click="quick_create" />
        <template v-if="step === 1">
          <UButton class="channel-primary-button create-submit" :icon="launching ? 'i-lucide-play' : 'i-lucide-plus'" :label="create_label" :disabled="submit_disabled" :loading="is_running('create')" @click="submit()" />
        </template>
        <template v-else>
          <UButton type="submit" form="create-discussion-form" class="channel-primary-button create-submit" :icon="launching ? 'i-lucide-play' : 'i-lucide-plus'" :label="create_label" :disabled="submit_disabled" :loading="is_running('create')" />
        </template>
      </template>
      <template #setup>
        <div class="create-setup">
          <form id="create-discussion-form" v-keep-reading class="create-sx" @submit.prevent="submit">
            <section class="create-block">
              <h5><i>01</i>{{ t("工作流") }}<small>{{ t("可选") }}</small></h5>
              <div class="create-workflow">
                <span id="create-workflow-label" class="sr-only">{{ t("工作流") }}</span>
                <WorkflowSelect v-model:open="workflow_open" :selected="chosen_workflow" :items="workflow_candidates" :listed="workflow_listed" :disabled="!launchable" :reading="workflow_reading"
                  labelledby="create-workflow-label" :title="!launchable ? t('连接本机服务后可选工作流') : chosen_workflow ? t('工作流「{name}」：已按卡片带入成员', { name: chosen_workflow.label }) : t('选一个工作流，按它的卡片带入成员，创建时一并启用')" @pick="choose_workflow" />
                <UButton v-if="chosen_workflow || workflow_reading" icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('清除工作流')" :title="t('清除工作流：撤下它带入的成员，你自己加的保留')" @click="clear_workflow" />
              </div>
              <p class="create-fine">{{ chosen_workflow ? t("已带入：{names}。清除或更换工作流时只收回它带入的成员。", { names: workflow_names }) : t("选一套工作流会带入它的成员卡片，项目工作流同时带入项目目录；右侧预览随即更新。") }}</p>
            </section>

            <section class="create-block">
              <h5><i>02</i>{{ t("项目目录") }}<small>{{ t("可选") }}</small></h5>
              <ProjectDirectoryField :disabled="!launchable">
                <template v-if="view.launch.available && view.launch.workspace.extra_directories?.length" #actions><span class="create-project-spacer" aria-hidden="true" /></template>
              </ProjectDirectoryField>
              <ExtraDirectoriesField v-if="view.launch.available && view.launch.workspace.cwd" class="create-extra-directories" :model-value="view.launch.workspace.extra_directories || []"
                @update:model-value="bridge.write_launch('workspace', 'extra_directories', $event.length ? $event : undefined)" />
              <p class="create-fine">{{ view.launch.available ? t("本机唤醒的成员在此目录读写文件；不选则使用草稿空间，为这个房间单独建一个文件夹。") : relay ? t("由电脑「{computer}」唤醒的成员在所选项目中读写文件；不选则各用软件默认目录。", { computer: relay.name }) : t("连接本机服务后可指定：本机唤醒的成员将在此目录读写文件。") }}</p>
            </section>

            <section class="create-block">
              <h5><i>03</i>{{ t("创建后") }}</h5>
              <div class="create-drives" role="radiogroup" :aria-label="t('创建后的推进方式')">
                <button v-for="option in DRIVE_OPTIONS" :key="option.value" type="button" role="radio" :aria-checked="drive === option.value" @click="choose_drive(option.value)">
                  <b>{{ option.label }}</b><span>{{ DRIVE_HINTS[option.value] }}</span>
                </button>
              </div>
              <div v-if="discussing" class="create-drive-more">
                <UTextarea :model-value="value('goal')" :maxlength="1000" :rows="3" autoresize :maxrows="10" :aria-label="t('讨论目标')" :placeholder="t('写下问题、背景和顾虑，主持人据此推进。')" class="w-full" @update:model-value="write('goal', $event)" />
                <DiscussionLimits ref="limit_picker" :rounds="Number(value('limit-max_rounds'))" :minutes="Number(value('limit-max_minutes'))" :named_followup="Boolean(view.named_followup)"
                  @update:rounds="write('limit-max_rounds', String($event))" @update:minutes="write('limit-max_minutes', String($event))" @update:named_followup="bridge.write_named_followup($event)" />
              </div>
              <GoalConfig v-if="goal" ref="goal_config" class="create-drive-more" :objective="goal.objective" :continues="goal.max_continues" :minutes="goal.max_minutes" :idle="goal.idle_seconds ?? 120"
                @update:objective="bridge.write_create_goal({ objective: $event })" @update:continues="bridge.write_create_goal({ max_continues: $event })" @update:minutes="bridge.write_create_goal({ max_minutes: $event })" @update:idle="bridge.write_create_goal({ idle_seconds: $event })" />
            </section>

            <section class="create-block">
              <h5><i>04</i>{{ t("可选项") }}<small>{{ changed_count ? t("{count} 项已改 · 其余默认", { count: changed_count }) : t("全部默认") }}</small></h5>
              <div class="create-opts">
                <p class="create-subhead">{{ t("能力") }}</p>
                <template v-for="tab in capability_tabs" :key="tab.id">
                  <button type="button" class="create-opt" :aria-expanded="is_option_open(tab.id)" @click="toggle_option(tab.id)">
                    <span>{{ tab.label }}<i v-if="changed[tab.id]" class="create-changed" :title="t('已改')" /></span>
                    <em :class="{ 'is-on': tab.active }">{{ tab.value }}</em>
                    <UIcon name="i-lucide-chevron-down" class="create-opt-chevron" />
                  </button>
                  <div v-show="is_option_open(tab.id)" class="create-opt-panel">
                    <SchedulerSettings v-if="tab.id === 'scheduler'" :free="true" :blocker="scheduling_blocker" />
                    <ImageService v-else-if="tab.id === 'image'" :enabled="view.create_image_generation" :disabled="!local_capabilities"
                      :mode="view.create_image_mode" @update:enabled="bridge.write_create_image_generation" @update:mode="bridge.write_create_media({ image_mode: $event })" />
                    <VideoService v-else-if="tab.id === 'video'" :enabled="view.create_video_generation" :disabled="!local_capabilities" @update:enabled="bridge.write_create_media({ video_generation: $event })" />
                    <ImageService v-else-if="tab.id === 'model'" model-service :enabled="view.create_model_generation" :disabled="!local_capabilities"
                      :specialist="view.create_model_specialist" :specialist-options="selected_names.map(name => ({ value: name, label: bridge.display_name(name) }))"
                      @update:specialist="bridge.write_create_media({ model_specialist: $event })" @update:enabled="bridge.write_create_media({ model_generation: $event })" />
                    <DesignService v-else-if="tab.id === 'design'" :disabled="!local_capabilities" @configured="design_configured = $event" />
                    <WebSearchSettings v-else-if="tab.id === 'search'" :disabled="!local_capabilities" />
                  </div>
                </template>
                <p class="create-subhead">{{ t("主持与上限") }}</p>
                <button type="button" class="create-opt" :aria-expanded="is_option_open('strategy')" @click="toggle_option('strategy')">
                  <span>{{ t("主持策略") }}<i v-if="changed.strategy" class="create-changed" :title="t('已改')" /></span><em>{{ strategy_label }}</em><UIcon name="i-lucide-chevron-down" class="create-opt-chevron" />
                </button>
                <div v-show="is_option_open('strategy')" class="create-opt-panel">
                  <HostStrategySettings loose :model-value="view.create_host_strategy || ''" @update:model-value="bridge.write_create_host_strategy?.($event)" @manage="bridge.open_strategy_manager('')" />
                </div>
                <template v-if="view.launch.available || view.launch.remote">
                  <button type="button" class="create-opt" :aria-expanded="is_option_open('permissions')" @click="toggle_option('permissions')">
                    <span>{{ t("主持人完整权限") }}<i v-if="changed.permissions" class="create-changed" :title="t('已改')" /></span><em :class="{ 'is-on': view.create_host_workflows }">{{ view.create_host_workflows ? t("已开启") : t("未开启") }}</em><UIcon name="i-lucide-chevron-down" class="create-opt-chevron" />
                  </button>
                  <div v-show="is_option_open('permissions')" class="create-opt-panel">
                    <HostWorkflowSwitch :model-value="Boolean(view.create_host_workflows)" :permissions="view.create_host_permissions" @update:model-value="bridge.write_create_host_workflows($event)" />
                  </div>
                </template>
                <div class="create-opt is-inline"><span>{{ t("连续派活上限") }}<i v-if="changed.chain" class="create-changed" :title="t('已改')" /></span>
                  <ChainRoundsField no-help class="create-opt-field" :model-value="view.create_chain_rounds" @update:model-value="bridge.write_create_chain_rounds($event)" /></div>
                <div v-if="view.launch.available || view.launch.remote" class="create-opt is-inline"><span>{{ t("API 请求上限") }}<i v-if="changed.api" class="create-changed" :title="t('已改')" /></span>
                  <ApiRequestsField class="create-opt-field" :model-value="view.create_api_max_requests" @update:model-value="bridge.write_create_api_max_requests($event)" /></div>
                <div class="create-opt is-inline"><span>{{ t("自动销毁") }}<i v-if="changed.destroy" class="create-changed" :title="t('已改')" /></span>
                  <AutoDestroyField class="create-opt-field" :model-value="view.create_auto_destroy" @update:model-value="bridge.write_create_auto_destroy($event)" /></div>
              </div>
              <p class="create-fine">{{ t("建房后都可以在房间页修改。主持人与成员的默认权限属于本机设置：") }}<button type="button" @click="preferences_open = true">{{ t("本机房间偏好") }} ↗</button></p>
            </section>
          </form>

          <aside class="create-preview" :aria-label="t('房间预览')">
            <p class="create-eyebrow">ROOM · {{ t("房间预览") }}</p>
            <h4 class="create-preview-title" :class="{ 'is-empty': !value('title').trim() }">{{ value("title").trim() || t("未命名房间") }}</h4>
            <div v-if="fan_members.length" class="create-fan" :style="fan_style">
              <button v-for="(name, index) in fan_members" :key="name" type="button" class="create-fan-card" :class="{ 'is-host': name === host }"
                :style="{ '--i': index, '--r': index ? `${((index % 2 ? 1 : -1) * (1.5 + index % 3)).toFixed(1)}deg` : '0deg' }"
                :title="[bridge.member_label(name), view.launch.profiles[name]?.model, access_text(name)].filter(Boolean).join(' · ')" :aria-label="t('回到选成员并选中 {name}', { name: bridge.member_label(name) })" @click="revisit(name)">
                <img v-if="fan_picture(name)" :src="fan_picture(name)" alt="" draggable="false" />
                <CardPet v-else :platform="bridge.platform_of(name)" :icon="fan_identity(name).icon" :host="name === host" pace="roster" />
                <i class="create-fan-vignette" /><b>{{ bridge.member_label(name) }}</b><em v-if="name === host">{{ t("主持") }}</em><u v-if="workflow_members.has(name)">{{ t("工作流") }}</u>
              </button>
            </div>
            <p v-else class="create-fine">{{ t("还没有成员。快速创建会自动加入第一位官方专家。") }}</p>
            <dl class="create-sum">
              <div v-for="row in preview_rows" :key="row.key"><dt>{{ row.label }}</dt><dd :class="{ 'is-mono': row.mono }">{{ row.text }}</dd></div>
            </dl>
          </aside>
        </div>
      </template>
    </RosterPicker>
    <UModal v-model:open="preferences_open" :title="t('本机房间偏好')" :ui="{ content: 'channel-dialog' }">
      <template #body>
          <div class="create-preferences">
            <p class="create-preferences-note">{{ t("保存在本机，修改即时生效，不随房间模板保存或覆盖。") }}</p>
            <div class="create-preference-item">
              <span id="create-host-access-label" class="create-preference-title">{{ t("主持人默认权限") }}</span>
              <div class="expert-card-modes create-host-access" :class="{ 'is-locked': !view.launch.available }" role="radiogroup" aria-labelledby="create-host-access-label">
                <button v-for="option in HOST_ACCESS_OPTIONS" :key="option.value" type="button" role="radio" :disabled="!view.launch.available" :aria-checked="host_access === option.value" @click="bridge.write_create_preferences({ host_project_access: option.value })">{{ option.label }}</button>
              </div>
              <small class="create-preference-help">{{ view.launch.available ? t("新建房间时主持人的项目权限；软件不支持时自动提到它支持的最近一档。") : t("连接本机服务后可设置。") }}</small>
            </div>
            <div class="create-preference-item">
              <span id="create-member-access-label" class="create-preference-title">{{ t("普通专家默认权限") }}</span>
              <div class="expert-card-modes create-host-access" :class="{ 'is-locked': !view.launch.available }" role="radiogroup" aria-labelledby="create-member-access-label">
                <button v-for="option in HOST_ACCESS_OPTIONS" :key="option.value" type="button" role="radio" :disabled="!view.launch.available" :aria-checked="member_access === option.value" @click="bridge.write_create_preferences({ member_project_access: option.value })">{{ option.label }}</button>
              </div>
              <small class="create-preference-help">{{ view.launch.available ? t("新建房间和邀请时其他成员的项目权限，卡片或预设自带的除外；软件不支持时自动提到它支持的最近一档。") : t("连接本机服务后可设置。") }}</small>
            </div>
            <div class="create-preference-item">
              <ChainRoundsField no-help :title="t('关联房间互传上限')" :name="t('关联房间互传条数')" :unlimited-label="t('关联房间互传条数不限')" :unit="t('条')" :disabled="!view.launch.available" :model-value="view.create_relay_rounds ?? 0" @update:model-value="bridge.write_create_relay_rounds($event)" />
              <small class="create-preference-help">{{ view.launch.available ? t("本机所有关联房间共用，修改立即生效；你在任一房间发言后重新计数。") : t("连接本机服务后可设置。") }}</small>
            </div>
          </div>
      </template>
    </UModal>
  </div>
</template>

<style scoped>
/* Size the buttons, not their labels, so the icon stays beside the text in every mode. */
.create-discussion :is(.create-quick, .create-submit) {
  width: var(--create-action-width, 148px); height: 40px; justify-content: center; gap: 7px; padding: 0 10px;
  border-radius: 8px; font-size: 13px; font-weight: 600; line-height: 18px; white-space: nowrap;
}
.create-discussion .create-quick {
  --quick-accent: light-dark(#9a5d00, #f3b94e);
  color: var(--quick-accent);
  background: color-mix(in srgb, var(--quick-accent) 14%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--quick-accent) 40%, transparent);
}
.create-discussion .create-quick:hover:not(:disabled) {
  background: color-mix(in srgb, var(--quick-accent) 22%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--quick-accent) 58%, transparent);
}
.create-discussion:lang(en) { --create-action-width: 164px; }
.create-discussion :deep(.roster-dock-actions) { margin-inline-end: 8px; }
.create-discussion :deep(.roster-dock-actions [data-slot="leadingIcon"]) { width: 16px; height: 16px; }
.create-workflow { display: flex; align-items: center; gap: 10px; min-width: 0; color: var(--ui-text-dimmed); font-size: 12px; }
.create-workflow > span { flex-shrink: 0; }
.create-expert-io { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 4px; }
.create-expert-conflict { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; color: var(--ui-text-muted); }
.create-discussion { display: flex; flex: 1; flex-direction: column; min-height: 0; height: 100%; }
.create-roster { flex: 1; min-height: 0; }
.create-notices { display: flex; flex: none; flex-direction: column; gap: 6px; padding: 10px 24px 0; }
.create-notices .create-connect { margin-bottom: 0; }
.create-roster :deep(.create-workflow) { flex: 1 1 260px; }
/* The topic and steps, teleported into the dialog header (#35996). */
.create-title { flex: 0 1 420px; min-width: 0; height: 38px; padding: 0 12px; border: 0; border-radius: 8px 8px 0 0; outline: 0; background: transparent; color: var(--ui-text-highlighted); font-size: 17px; font-weight: 700; box-shadow: inset 0 -1.5px 0 var(--ui-border); transition: box-shadow .15s, background .15s; }
.create-title::placeholder { color: var(--ui-text-dimmed); font-weight: 500; }
.create-title:hover, .create-title:focus { background: var(--ui-bg-elevated); }
.create-title:focus { border-radius: 8px; box-shadow: inset 0 0 0 1.5px var(--ui-border-accented); }
.create-title.is-missing { border-radius: 8px; box-shadow: inset 0 0 0 1.5px var(--ui-error); animation: create-nudge .32s; }
@keyframes create-nudge { 25% { transform: translateX(-5px); } 60% { transform: translateX(4px); } }
.create-steps { display: inline-flex; flex: none; align-items: center; gap: 6px; color: var(--ui-text-muted); font-size: 13.5px; font-weight: 500; }
.create-steps button { display: inline-flex; align-items: center; gap: 8px; padding: 5px 10px; border-radius: 9px; color: var(--ui-text-muted); transition: color .15s, background .15s; }
.create-steps button:hover { color: var(--ui-text-highlighted); background: color-mix(in srgb, var(--ui-bg-elevated) 80%, transparent); }
.create-steps b { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--ui-border-accented); color: var(--ui-text-muted); font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; }
.create-steps .create-step-line { width: 28px; height: 1px; background: var(--ui-border); flex: none; }
.create-steps .is-current { color: var(--ui-text-highlighted); font-weight: 600; }
.create-steps .is-current b { background: var(--ui-text-highlighted); color: var(--ui-bg); box-shadow: none; }
.create-block .create-workflow { min-height: 44px; }
.create-block .create-workflow > :deep(.workflow-select-trigger) { flex: 1; min-width: 0; height: 44px; }

/* Step 2, 房间设置: three settings sections on the left, the room preview on the right (#35996). */
.create-setup { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); height: 100%; min-height: 0; }
.create-sx { min-height: 0; overflow: auto; padding: 30px 44px 30px 56px; scrollbar-width: thin; }
.create-block { max-width: 680px; margin: 0 0 30px; }
.create-block h5 { display: flex; align-items: baseline; gap: 10px; margin: 0 0 12px; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 700; }
.create-block h5 i, .create-block h5 small { color: var(--ui-text-dimmed); font-size: 11px; font-style: normal; font-weight: 500; letter-spacing: .08em; font-variant-numeric: tabular-nums; }
.create-block h5 small { margin-left: auto; }
.create-fine { margin: 8px 0 0; color: var(--ui-text-dimmed); font-size: 12px; line-height: 1.6; }
.create-fine button { color: var(--ui-text-toned); text-decoration: underline; text-underline-offset: 3px; }
.create-drives { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.create-drives button { display: flex; flex-direction: column; justify-content: flex-start; padding: 12px 14px; border-radius: 12px; text-align: left; background: color-mix(in srgb, var(--ui-bg-elevated) 70%, transparent); box-shadow: inset 0 0 0 1px var(--ui-border-muted); transition: box-shadow .15s, transform .15s; }
.create-drives button:hover { transform: translateY(-1px); }
.create-drives b { display: block; margin-bottom: 4px; color: var(--ui-text-highlighted); font-size: 13.5px; }
.create-drives span { display: block; color: var(--ui-text-muted); font-size: 11.5px; line-height: 1.5; }
.create-drives button[aria-checked="true"] { background: color-mix(in srgb, var(--ui-text-highlighted) 7%, var(--ui-bg-elevated)); box-shadow: inset 0 0 0 1.5px var(--ui-text-highlighted); }
.create-drive-more { display: grid; gap: 10px; margin-top: 12px; }
.create-opts { display: flex; flex-direction: column; }
.create-subhead { margin: 14px 0 0; color: var(--ui-text-dimmed); font-size: 10.5px; letter-spacing: .18em; }
.create-subhead:first-child { margin-top: 0; }
.create-opt { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 46px; border-bottom: 1px solid var(--ui-border-muted); color: var(--ui-text); font-size: 13px; text-align: left; }
.create-opt > span:first-child { display: flex; flex: 1; align-items: center; gap: 7px; min-width: 0; }
.create-opt em { min-width: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12.5px; font-style: normal; white-space: nowrap; text-overflow: ellipsis; }
.create-opt em.is-on { color: var(--ui-text-highlighted); }
.create-opt-chevron { flex: none; width: 15px; height: 15px; color: var(--ui-text-dimmed); transition: transform .15s; }
.create-opt[aria-expanded="true"] .create-opt-chevron { transform: rotate(180deg); }
.create-opt:not(.is-inline):hover > span:first-child { color: var(--ui-text-highlighted); }
.create-opt-field { flex: none; }
.create-opt-field :deep(.limit-field-help) { display: none; }
.create-changed { width: 5px; height: 5px; border-radius: 50%; background: light-dark(#c27c00, #e0b44a); }
.create-opt-panel { padding: 12px 0 14px; border-bottom: 1px solid var(--ui-border-muted); }
.create-opt-panel > :deep(div) { padding-top: 0; border-top: 0; }
.create-preview { display: flex; flex-direction: column; min-height: 0; overflow: auto; padding: 34px 44px 30px 40px; border-left: 1px solid var(--ui-border-muted); background: color-mix(in srgb, var(--ui-bg-elevated) 55%, transparent); scrollbar-width: thin; }
.create-eyebrow { margin: 0; color: var(--ui-text-dimmed); font-size: 10.5px; letter-spacing: .18em; }
.create-preview-title { margin: 10px 0 0; color: var(--ui-text-highlighted); font-size: 34px; font-weight: 800; line-height: 1.15; overflow-wrap: anywhere; }
.create-preview-title.is-empty { color: var(--ui-text-dimmed); font-weight: 600; }
.create-fan { display: flex; align-items: flex-end; height: 206px; margin: 26px 0 8px; padding-left: 4px; }
.create-fan-card { position: relative; flex: none; width: 96px; aspect-ratio: 3 / 4; margin-left: calc(var(--ov) - 96px); overflow: hidden; border-radius: 10px; background: #14151a; transform: rotate(var(--r)); transform-origin: 50% 100%; z-index: calc(20 - var(--i)); box-shadow: 0 14px 26px -12px rgba(0, 0, 0, .7), 0 0 0 1px rgba(255, 255, 255, .12); transition: transform .2s cubic-bezier(.2, .9, .3, 1); animation: create-deal .5s cubic-bezier(.2, .9, .3, 1) both; animation-delay: calc(var(--i) * .045s); }
.create-fan-card:first-child { margin-left: 0; }
.create-fan-card.is-host { width: 132px; z-index: 30; box-shadow: 0 18px 34px -12px rgba(0, 0, 0, .75), 0 0 0 2px light-dark(#a67a1c, #ecc66b), 0 0 28px -6px light-dark(#a67a1c, #ecc66b); }
.create-fan-card:hover, .create-fan-card:focus-visible { transform: translateY(-12px) rotate(0deg); z-index: 40; }
.create-fan-card img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 12%; }
.create-fan-vignette { position: absolute; inset: 0; background: linear-gradient(transparent 55%, rgba(5, 6, 9, .9)); pointer-events: none; }
.create-fan-card b { position: absolute; right: 8px; bottom: 7px; left: 8px; overflow: hidden; color: #fff; font-size: 11.5px; font-weight: 650; text-align: left; white-space: nowrap; text-overflow: ellipsis; }
.create-fan-card:not(.is-host) b { opacity: 0; transition: opacity .15s; }
.create-fan-card:hover b, .create-fan-card:focus-visible b { opacity: 1; }
.create-fan-card.is-host b { bottom: 9px; font-size: 13.5px; }
.create-fan-card u { position: absolute; top: 6px; right: 6px; padding: 2px 5px; border-radius: 5px; background: rgba(8, 9, 12, .6); color: #fff; font-size: 9.5px; font-weight: 600; text-decoration: none; }
.create-fan-card em { position: absolute; top: 8px; left: 8px; padding: 2px 6px; border-radius: 5px; background: light-dark(#a67a1c, #ecc66b); color: #2a1c00; font-size: 10px; font-style: normal; font-weight: 600; }
@keyframes create-deal { from { opacity: 0; transform: translate(40px, 18px) rotate(10deg); } }
.create-sum { display: grid; margin: 22px 0 0; border-top: 1px solid var(--ui-border-muted); }
.create-sum div { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 12px; padding: 11px 0; border-bottom: 1px solid var(--ui-border-muted); font-size: 13px; }
.create-sum:lang(en) div { grid-template-columns: 96px minmax(0, 1fr); }
.create-sum dt { color: var(--ui-text-dimmed); font-size: 11px; line-height: 1.7; letter-spacing: .1em; }
.create-sum dd { margin: 0; color: var(--ui-text); overflow-wrap: anywhere; }
.create-sum dd.is-mono { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12.5px; }
@media (prefers-reduced-motion: reduce) { .create-fan-card, .create-title.is-missing { animation: none; } }
.create-recoveries { display: flex; flex-direction: column; gap: 6px; }
.create-recovery { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: var(--ui-bg-muted); font-size: 13px; }
.create-recovery-icon { flex: none; width: 15px; height: 15px; color: var(--ui-warning); }
.create-recovery-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.create-recovery-text strong, .create-recovery-text small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.create-recovery-text small { color: var(--ui-text-muted); font-size: 12px; }
.create-recovery-actions { flex: none; display: flex; gap: 2px; }
.create-project-spacer { flex-shrink: 0; width: 24px; }
.create-extra-directories { margin-top: 6px; }
/* Machine-wide room defaults, opened from 可选项 in their own dialog: they sit outside templates (#35996). */
.create-preferences { display: flex; flex-direction: column; gap: 14px; padding: 14px 16px; border: 1px solid var(--ui-border-muted); border-radius: 10px; background: color-mix(in srgb, var(--ui-bg-elevated) 35%, transparent); }
.create-preferences-note { margin: 0; color: var(--ui-text-dimmed); font-size: 11px; line-height: 1.5; }
/* Title over help on the left; the control on the right sits on the help's line, not between the two (user #35155). */
.create-preference-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "title control" "help control"; align-items: end; gap: 4px 12px; }
.create-preference-item + .create-preference-item { padding-top: 12px; border-top: 1px solid var(--ui-border-muted); }
.create-preference-item :deep(.limit-field), .create-preference-item :deep(.limit-field-row) { display: contents; }
.create-preference-title, .create-preference-item :deep(.limit-field-title) { grid-area: title; color: var(--ui-text); font-size: 13px; }
.create-preference-item > .create-host-access, .create-preference-item :deep(.limit-field-controls) { grid-area: control; align-self: end; }
.create-preference-help { grid-area: help; }
.create-host-access { width: 280px; max-width: 100%; }
.create-host-access.is-locked { opacity: 0.5; }
.create-host-access button { padding: 0 8px; white-space: nowrap; }
.create-preference-help { color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.create-connect { display: flex; flex-direction: column; gap: 10px; max-height: 30dvh; overflow: auto; margin-bottom: 8px; padding: 12px; border: 1px solid color-mix(in srgb, #e0b44a 45%, transparent); border-radius: 8px; background: color-mix(in srgb, #e0b44a 8%, transparent); font-size: 12px; }
.create-connect p { display: flex; align-items: flex-start; gap: 8px; margin: 0; color: var(--ui-text-toned); line-height: 1.6; }
.create-connect p > [class*="icon"] { flex-shrink: 0; width: 14px; height: 14px; margin-top: 3px; color: light-dark(#9a6700, #e0b44a); }
.create-connect-command { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 6px; background: var(--ui-bg-elevated); }
.create-connect-command code { flex: 1; min-width: 0; overflow-wrap: anywhere; }

@media (max-width: 600px) {
  .create-extra-directories { margin-top: 2px; }
  .create-preferences { padding: 12px; gap: 10px; }
  .create-preference-item + .create-preference-item { padding-top: 10px; }
  .create-preference-item { grid-template-columns: minmax(0, 1fr); grid-template-areas: "title" "control" "help"; }
  .create-host-access { width: 100%; }
}
@media (max-width: 860px) {
  .create-notices { padding: 8px 12px 0; }
  .create-title { width: 100%; height: 34px; padding: 0 8px; font-size: 15px; }
  .create-steps { grid-column: 1 / -1; gap: 4px; padding: 3px; border-radius: 10px; background: color-mix(in srgb, var(--ui-bg-elevated) 70%, transparent); font-size: 14px; }
  .create-steps .create-step-line, .create-steps b { display: none; }
  .create-steps button { flex: 1; justify-content: center; min-height: 34px; padding: 4px; border-radius: 8px; color: var(--ui-text-dimmed); font-weight: 400; }
  .create-steps .is-current { color: var(--ui-text-highlighted); background: var(--ui-bg-accented); box-shadow: inset 0 0 0 1px var(--ui-border-muted); font-weight: 600; }
  /* Step 2 on a phone: one column, the preview after the settings. */
  .create-setup { display: block; overflow: auto; }
  .create-sx { overflow: visible; padding: 18px 16px 6px; }
  .create-block { margin-bottom: 24px; }
  .create-drives { grid-template-columns: minmax(0, 1fr); }
  .create-drives button:not([aria-checked="true"]) span { display: none; }
  .create-preview { overflow: visible; padding: 20px 16px 26px; border-top: 1px solid var(--ui-border-muted); border-left: 0; }
  .create-preview-title { font-size: 24px; }
  .create-fan { height: 150px; margin-top: 18px; }
  .create-fan-card { width: 70px; margin-left: calc(var(--ov-phone) - 70px); }
  .create-fan-card.is-host { width: 96px; }
  .create-discussion :deep(.roster-dock-actions) { margin-inline-end: 0; }
  .create-discussion .create-quick { width: 40px; padding: 0; }
  .create-quick :deep([data-slot="label"]) { display: none; }
}
</style>
