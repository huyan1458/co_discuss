<script>
// Titles of the conversations picked on this page, by ID, so a card drawn again names its conversation instead of showing the ID.
const session_titles = new Map();
</script>

<script setup>
import { portrait_src as portrait_url } from "./expert-portraits.js";
import { t } from './i18n.js';
/** Show one participant instance and its actual software configuration boundary. */
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { motion, useSpring } from "motion-v";
import CardBackScroll from "./CardBackScroll.vue";
import CardPet from "./CardPet.vue";
import ModelEffortPicker from "./ModelEffortPicker.vue";
import SpeedBadge from "./SpeedBadge.vue";
import ApiSettings from "./ApiSettings.vue";
import MemberDescriptionDialog from "./MemberDescriptionDialog.vue";
import MemberTextDialog from "./MemberTextDialog.vue";
import SessionBrowser from "./SessionBrowser.vue";
import WorkflowExperts from "./WorkflowExperts.vue";
import { LEND_DURATIONS, SCOPES, WAKES, scope_label } from "./external-members.js";
import { profile_quota, quota_peak, quota_text, quota_title } from "./quota.js";
import { MAX_LABEL, access_choice_checked, access_choices, member_default_access } from "./member-actions.js";
import { PERSISTENT_EFFORT, adapter_profile, effective_service_tier, same_session_family } from "../runner/adapters/profiles.mjs";
import { EXPERT_PROMPT_PRESETS, MAX_EXPERT_PROMPT, READ_RULE, access_label as access_source, free_task_text } from "../runner/expert_prompts.mjs";
// The runner names the levels in Chinese; the page shows them in its own language.
const access_label = (level) => t(access_source(level));

const props = defineProps({
  name: { type: String, required: true },
  mode: { type: String, default: "" },
  // Delivery options this card offers: cli (woken by the local service) or manual; empty when fixed.
  choices: { type: Array, default: () => [] },
  status: { type: Object, required: true },
  host: Boolean,
  hostable: Boolean,
  // True where the form picks a host, so the card states whether this one may host.
  hosting: Boolean,
  // The project directory whose conversations the history window lists first; the form's own directory when not given.
  directory: { type: String, default: "" },
  // The workflow this card came from: its prompt is read from the workflow at each execution, so here it is read-only.
  workflow: { type: String, default: "" },
  // Imported presets start read-only until the user grants the requested level on that card.
  access_locked: Boolean,
  // Joining a room on another computer: software, start (new or resumed conversation; manual start is greyed, since
  // this computer's service wakes it), model, effort and prompt as usual; 本机权限 takes the project row's place and
  // 被点名时 follows it (`trust`). Description and presets do not apply. `confine_reason`: why the software cannot be
  // confined to room commands.
  joining: Boolean,
  confine_reason: { type: String, default: "" },
  // Project roots available in the enclosing form or room, for saving/updating project-scoped presets.
  projectRoots: { type: Array, default: () => [] },
  roomId: { type: String, default: "" },
  cwd: { type: String, default: "" },
  settingsOnly: Boolean,
});
// Joining only: `{ wake, confined }`, edited on the back like the card's other settings.
const trust = defineModel("trust", { type: Object, default: null });
// Library edits stay in this draft; no room profile, software default or saved expert preset is changed.
const preset = defineModel("preset", { type: Object, default: null });
// `replace`: the card's preset moved to another platform; the parent swaps this card for one from that preset.
const emit = defineEmits(["remove", "mode", "host", "replace", "platform"]);
const { view, bridge } = inject("discussion");
// Feel.words("smooth, crisp"): 2.615 Hz reads as a deliberate turn; ζ .96 avoids bounce.
// Unit mass: this is a button-controlled angular spring, with no drag-weight effect.
// Settle within 0.25° and below 8°/s: tight enough that the 1° perspective tilt is already gone when the 3D layer drops,
// without the default 0.5°, 2°/s ~0.45s tail.
const FLIP_SPRING = { mass: 1, stiffness: 270.0323764138049, damping: 31.550710806760762, restDelta: 0.25, restSpeed: 8 };
const BACK_ANGLE = 180;
const angle = useSpring(0, FLIP_SPRING);
const card = ref(null), front_button = ref(null), back_button = ref(null);
const back = ref(false), visible_back = ref(false);
// 3D only while turning: a face left in a 3D layer re-rasterizes its text on every edit and visibly wobbles.
const turning = ref(false);
const profile = computed(() => preset.value ? {
  ...view.value.launch.profiles[bridge.platform_of(props.name)],
  model: "", effort: "", service_tier: "", system_prompt: "", project_access: "read", ...preset.value,
} : view.value.launch.profiles[props.name] || {});
const member_label = computed(() => preset.value ? preset.value.label || bridge.default_name(props.name) : view.value && bridge.member_label(props.name));
const entry_items = computed(() => bridge.launch_clients[props.name] || []);
// Manual start needs a local AI session; a platform reachable only through its API cannot offer it.
// A hosted account runs members only the way the computer owner set them up: no manual start, no choice of software entry.
const restricted = computed(() => view.value.launch.projects_restricted === true);
const offered = computed(() => props.choices.filter((option) => option !== "manual" || !restricted.value && entry_items.value.some((item) => item.value !== "api")));
const automatic = computed(() => props.mode === "cli");
// Short labels for the front control; the 启动 row spells out what each one means.
const HISTORY = "history";
const ACCESS_LABELS = { cli: t('程序启动'), manual: t('手动启动'), [HISTORY]: t('历史会话') };
// Used only where the full words do not fit the 228px card (English, #35727); the tooltip and screen reader keep the full words.
const ACCESS_SHORT = { cli: t('自动'), manual: t('手动'), [HISTORY]: t('历史') };
const modes_row = ref(null), short_modes = ref(false);
let modes_observer = null;

/** Try the full words, and fall back to the short ones when any segment would cut its text; runs before paint. */
function fit_modes() {
  short_modes.value = false;
  nextTick(() => {
    short_modes.value = [...modes_row.value?.querySelectorAll("button") || []].some((button) => button.scrollWidth > button.clientWidth);
  });
}
watch(modes_row, (row) => {
  modes_observer?.disconnect();
  if (!row || typeof ResizeObserver === "undefined") return;
  modes_observer = new ResizeObserver(fit_modes);
  modes_observer.observe(row.closest(".expert-card") || row);
});
const MODE_TITLES = { cli: t('由程序新建一个空白会话'), manual: t('把启动指令交给你已打开的 AI 会话'), [HISTORY]: t('浏览这个软件的历史会话，选一个由程序续接') };
const api_mode = computed(() => !preset.value && automatic.value && profile.value.adapter === "api");
const api_check = ref({ state: "" });
// A previous check result no longer applies once any checked field changes.
watch(() => [profile.value.base_url, profile.value.api_protocol, profile.value.model, profile.value.api_key_ref], () => { api_check.value = { state: "" }; });

/** Send one tiny request through the local service with the current address, key, protocol and model. */
async function check_api() {
  api_check.value = { state: "loading" };
  try { await bridge.check_launch_api(props.name); api_check.value = { state: "ok" }; bridge.notify("info", t('检查通过：模型已响应')); }
  catch (failure) { api_check.value = { state: "error" }; bridge.notify("error", failure.message); }
}
// Without the local service here, the paired computer wakes the member with the software configured there.
const relay_client = computed(() => !view.value.launch.available && view.value.launch.relay?.clients[bridge.platform_of(props.name)]);
const entry_label = computed(() => entry_items.value.find((item) => item.value === (relay_client.value || profile.value.adapter))?.label
  || adapter_profile(relay_client.value || profile.value.adapter)?.label
  || (view.value.launch.relay && !view.value.launch.available ? t('电脑上未配置') : t('待选择 App / CLI')));
const manual = computed(() => props.mode === "manual");
// A manual card has nothing to configure, so the front states what testing showed about taking over a window that is already open.
const MANUAL_NOTES = {
  Codex: t('已实测：消息实时显示在已开窗口。'),
  Antigravity: t('已实测：App 会话实时显示；agy CLI 窗口需重启才显示后台发言。'),
  Claude: t('已实测：原窗口开着时消息实时送入；关闭后在后台续接同一会话。'),
};
const manual_note = computed(() => MANUAL_NOTES[bridge.platform_of(props.name)] || "");
const resuming = computed(() => Boolean(profile.value.session_id));
// A card woken by the local service may instead resume a conversation its software already holds, picked from a
// browsing window: offered where the card's entry (else another entry of its platform) can list its conversations.
const browsing = ref(false);
const browse_adapter = computed(() => {
  const own = relay_client.value || profile.value.adapter;
  if (adapter_profile(own)?.browse_sessions) return own;
  return relay_client.value ? "" : entry_items.value.find((item) => adapter_profile(item.value)?.browse_sessions)?.value || "";
});
const mode_options = computed(() => {
  // A member added from an expert preset is started by the service: its prompt and setup come from the preset (user 2026-11-25).
  const offered_modes = preset_origin_data.value ? offered.value.filter((option) => option !== "manual") : offered.value;
  const reachable = view.value.launch.available || Boolean(view.value.launch.relay);
  if (!offered_modes.includes("cli") || props.workflow || preset.value || !browse_adapter.value || !reachable) return offered_modes;
  return ["cli", HISTORY, ...offered_modes.filter((option) => option !== "cli")];
});
const current_mode = computed(() => props.mode === "cli" && resuming.value ? HISTORY : props.mode);
const browse_directory = computed(() => props.directory || profile.value.cwd || view.value.launch.workspace?.cwd || "");
const session_label = computed(() => session_titles.get(profile.value.session_id) || profile.value.session_id || "");

/** Bind the picked conversation: the card is woken by the local service, through the entry that listed it. */
function resume_session(session) {
  session_titles.set(session.id, session.title);
  if (props.mode !== "cli") emit("mode", "cli");
  if (!relay_client.value && profile.value.adapter !== browse_adapter.value) bridge.write_launch(props.name, "adapter", browse_adapter.value);
  bridge.write_launch(props.name, "session_id", session.id);
}
// A conversation belongs to the software that holds it: another entry keeps it only when both share one session store.
watch(() => profile.value.adapter, (next, previous) => {
  if (previous && next && next !== previous && resuming.value && !same_session_family(next, previous)) bridge.write_launch(props.name, "session_id", null);
});
// Software paths and models typed here belong to this browser's computer, so a relayed member keeps the paired computer's settings.
// A workflow card does not turn over: its software, model, strength and access are set together in the workflow's
// 专家配置, and its description and prompt from the front.
const can_flip = computed(() => props.settingsOnly || !preset.value && automatic.value && entry_items.value.length > 0 && !(view.value.launch.relay && !view.value.launch.available));
const card_label = computed(() => preset.value ? t('编辑 {value1} 的卡片', { value1: props.name }) : t('配置 {value1} 的启动方式', { value1: props.name }));
const models = computed(() => bridge.launch_model_state(props.name, view.value.launch, profile.value, Boolean(preset.value)));
const configurable = computed(() => Boolean(preset.value || automatic.value && models.value.supported));
const speed_badge = computed(() => {
  if (!configurable.value || !adapter_profile(profile.value.adapter)?.service_tiers?.length) return "";
  const requested = profile.value.service_tier || models.value.defaults?.service_tier;
  // A tier the model does not offer runs at the fastest one it does (the runner lowers it the same way).
  const tier = models.value.speed_known ? effective_service_tier(requested, models.value.service_tiers) : requested;
  return tier === "priority" || tier === "ultrafast" ? tier : "";
});
const configuration_note = computed(() => {
  if (configurable.value && connection.value.length) return t('补齐上方连接后，可在这里选择模型与思考强度。');
  const facts = adapter_profile(profile.value.adapter);
  if (facts?.kind === "app") return t('模型与思考强度在 App 原聊天中选择，本页不覆盖 App 设置。');
  if (facts?.kind === "cli") return t('此软件未提供可读取的模型列表。');
  return t('先选择软件入口。支持启动参数的 CLI 可在这里设置模型与强度。');
});
const EFFORT_LABELS = { off: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra" };
// An empty choice shows what the software's own settings select; only when they say nothing does the software decide.
// agy's default effort belongs to its default model, so a chosen model keeps its own default instead.
const default_effort = computed(() => profile.value.adapter === "antigravity_cli" && profile.value.model ? "" : models.value.defaults?.effort);
const speed_fact = computed(() => {
  if (!models.value.service_tiers?.length) return [];
  const tier = profile.value.service_tier || models.value.defaults?.service_tier;
  const label = bridge.service_tier_label(tier);
  return label && (profile.value.service_tier || tier !== "default") ? [{ label: t("速度"), value: label }] : [];
});
const is_persistent_effort = computed(() => (profile.value.effort || default_effort.value) === PERSISTENT_EFFORT);
const effort_label = computed(() => {
  const value = profile.value.effort || default_effort.value;
  if (value === PERSISTENT_EFFORT) return t('∞ 持续推理');
  return value ? EFFORT_LABELS[value] || value : t('默认');
});
// The front lists the read-only configuration; strength appears only where this page sets it.
// Room speech and project files are separate: only woken CLIs and API members get a project choice from this page,
// Apps and manual sessions keep their own settings.
const sets_access = computed(() => Boolean(preset.value) || automatic.value && bridge.launch_can_set_access(props.name, view.value.launch));
const local_connection = computed(() => !preset.value && automatic.value && profile.value.adapter !== "api");
const full_only = computed(() => bridge.full_only_hint(profile.value.adapter));
const restricted_hint = computed(() => bridge.restricted_access_hint(profile.value));
// The level the card asks for (its own, else the member default) and the one it runs at: raised to the nearest its software offers.
const wanted_access = computed(() => profile.value.project_access || member_default_access(view.value.launch));
const access = computed(() => full_only.value ? "full" : bridge.supported_access(profile.value.adapter, wanted_access.value));
const ACCESS_ORDER = ["read", "write", "auto", "full"];
const raised = computed(() => ACCESS_ORDER.indexOf(access.value) > ACCESS_ORDER.indexOf(wanted_access.value) && ACCESS_ORDER.indexOf(wanted_access.value) >= 0);
// The front's 项目 row; a raised level is marked there (red at 全放开) and explained on hover, without adding a row.
const access_fact = (warn) => raised.value ? {
  label: t('项目'), value: t('{level} · 已自动提权', { level: access_label(access.value) }), tone: access.value === "full" ? "error" : "warn",
  title: t('本机这个软件不支持“{wanted}”，已自动提到它支持的“{level}”', { wanted: access_label(wanted_access.value), level: access_label(access.value) }),
} : { label: t('项目'), value: asks.value ? t('{level}·询问', { level: access_label(access.value) }) : access_label(access.value), ...(warn && access.value !== "read" ? { tone: "warn" } : {}) };
// The ask flag holds only for a level its software can ask at; a preset never keeps it.
const asks = computed(() => !preset.value && profile.value.ask_on_exceed === true && ["read", "write"].includes(access.value));
const host_fact = computed(() => t('不可（须本机唤醒）'));
// A workflow card naming software this computer has not set up (known once the library listed the platforms).
const platform_missing = computed(() => {
  const ready = view.value.launch.card_platforms || [];
  return Boolean(preset.value) && ready.length > 0 && !ready.includes(bridge.platform_of(props.name));
});
const quota = computed(() => profile_quota(view.value, profile.value));
// The front states only what is decided or an exception; placeholders such as "set in the original software" stay off it.
const facts = computed(() => preset.value ? [
  ...props.settingsOnly ? [{ label: t('软件'), value: entry_label.value }] : [],
  ...preset.value.needs_platform || platform_missing.value ? [{ label: t('平台'), value: t('本机未配置此软件'), tone: "warn" }] : [],
  models.value.unknown ? { label: t('模型'), value: t('本机没有 {value1}，不能调用；在背面改模型', { value1: profile.value.model }), tone: "warn" }
    : { label: t('模型'), value: profile.value.model || t('软件默认模型') },
  ...profile.value.effort ? [{ label: t('强度'), value: effort_label.value, ...(is_persistent_effort.value ? { tone: "persistent", title: t('持续推理（长任务耗时更长，消耗更多额度）') } : {}) }] : [],
  ...speed_fact.value,
  ...props.joining ? [] : [access_fact(true)],
] : [
  ...automatic.value ? [{ label: t('状态'), value: props.status.text, tone: props.status.tone }] : [],
  ...automatic.value && resuming.value ? [{ label: t('会话'), value: session_label.value }] : [],
  ...automatic.value ? [{ label: t('软件'), value: entry_label.value }] : [],
  // The account's usage limits as last read, so the software can be chosen by what it has left.
  ...automatic.value && quota.value ? [{ label: t('额度'), value: quota_text(quota.value), title: quota_title(quota.value), ...(quota_peak(quota.value)?.level ? { tone: quota_peak(quota.value).level } : {}) }] : [],
  ...configurable.value ? [models.value.unknown ? { label: t('模型'), value: t('本机没有 {value1}，不能调用；在背面改模型', { value1: profile.value.model }), tone: "warn" }
    : { label: t('模型'), value: profile.value.model || models.value.defaults?.model || t('软件默认模型') }] : [],
  ...configurable.value ? [{ label: t('强度'), value: effort_label.value, ...(is_persistent_effort.value ? { tone: "persistent", title: t('持续推理（长任务耗时更长，消耗更多额度）') } : {}) }] : [],
  ...configurable.value ? speed_fact.value : [],
  // A workflow card that may change files is pointed out before it joins.
  ...sets_access.value && !props.joining ? [access_fact(Boolean(props.workflow))] : [],
  // The crown already offers hosting and the badge names the host, so only the refusal needs a row.
  ...props.hosting && !props.host && !props.hostable ? [{ label: t('主持'), value: host_fact.value }] : [],
  ...props.joining && trust.value ? [{ label: t('本机权限'), value: scope_label(trust.value.confined), ...(trust.value.confined ? {} : { tone: "warn" }) }] : [],
  ...props.joining && trust.value?.duration ? [{ label: t('借出时间'), value: LEND_DURATIONS.find((option) => option.value === trust.value.duration)?.label }] : [],
]);
// The front keeps the facts in two places (room #35609): a corner badge for the first problem (red before amber), and one
// line on the paper strip for the rest; status and quota appear only as the badge, when something is wrong.
const alert = computed(() => facts.value.find((fact) => fact.tone === "error") || facts.value.find((fact) => fact.tone === "warn") || null);
const BADGE_ONLY = new Set([t('状态'), t('额度')]);
const summary = computed(() => manual.value ? [{ label: t('启动'), value: t('你来启动 · 会话自行注册后才算到场') }, ...manual_note.value ? [{ label: t('说明'), value: manual_note.value }] : []]
  : facts.value.filter((fact) => !BADGE_ONLY.has(fact.label)));
const persistent_fact = computed(() => !manual.value && summary.value.find((fact) => fact.tone === "persistent") || null);
const strip_facts = computed(() => persistent_fact.value ? summary.value.filter((fact) => fact.tone !== "persistent") : summary.value);
const summary_title = computed(() => [...facts.value.filter((fact) => BADGE_ONLY.has(fact.label)), ...summary.value]
  .map((fact) => `${fact.label}：${fact.title || fact.value}`).join("\n"));
// The card picture: a built-in card (`card-NN`) or an uploaded one; without it the platform's pet (room #35702).
const portrait = computed(() => preset.value ? preset.value.portrait || "" : view.value && bridge.portrait_draft(props.name));
const portrait_src = computed(() => portrait_url(portrait.value));
const PET_CHOICE = "pet";
const BUILTIN_CARDS = [t('主持人'), t('产品经理'), t('架构师'), t('前端工程师'), t('测试质检'), t('安全审查'), t('UI 设计师'), t('3D 设计师'), t('文案编辑'), t('技术调研'), t('数据顾问'), t('通用助手'), t('独立评审'), t('运维工程师'), t('运营策划'), t('算法研究员')]
  .map((label, index) => ({ label, value: `card-${String(index + 1).padStart(2, "0")}` }));
const uploaded_custom_portrait = ref("");
const preset_custom_portrait = computed(() => {
  if (preset.value?.custom_portrait) return preset.value.custom_portrait;
  if (preset.value?.portrait?.startsWith("data:")) return preset.value.portrait;
  const origin = preset_origin_data.value;
  if (!origin || !view.value) return "";
  const pool = origin.scope === "project"
    ? (card_room_id.value ? bridge.project_presets(card_room_id.value) : bridge.project_presets())
    : bridge.expert_presets();
  const matched = pool.find((item) => item.name === origin.name && (!origin.project_id || item.project_id === origin.project_id));
  return matched?.custom_portrait || (matched?.portrait?.startsWith("data:") ? matched.portrait : "") || "";
});
const custom_portrait = computed(() => {
  if (portrait.value.startsWith("data:")) return portrait.value;
  return uploaded_custom_portrait.value || preset_custom_portrait.value || "";
});
const portrait_items = computed(() => {
  const official = [{ type: "label", label: t('官方') }, { label: t('平台宠物'), value: PET_CHOICE }, ...BUILTIN_CARDS];
  if (!custom_portrait.value) return [official];
  return [official, [{ type: "label", label: t('专属') }, { label: t('专属形象'), value: custom_portrait.value }]];
});
const portrait_input = ref(null);
// Uploaded pictures are cut to the built-in cards' 3:4 size and kept inline with the preset, so they stay small.
const PORTRAIT_WIDTH = 512, PORTRAIT_HEIGHT = 683, MAX_PORTRAIT = 160000, PORTRAIT_QUALITIES = [0.85, 0.75, 0.6, 0.45];

/** Pick a built-in card or go back to the platform's pet. */
function choose_portrait(value) {
  bridge.write_portrait_draft(props.name, value === PET_CHOICE ? "" : value);
}

/** Cut an uploaded picture to 3:4 around its centre, encode it as WebP small enough to keep, and show it on the card. */
async function upload_portrait(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.max(PORTRAIT_WIDTH / bitmap.width, PORTRAIT_HEIGHT / bitmap.height);
    const canvas = Object.assign(document.createElement("canvas"), { width: PORTRAIT_WIDTH, height: PORTRAIT_HEIGHT });
    canvas.getContext("2d").drawImage(bitmap, (PORTRAIT_WIDTH - bitmap.width * scale) / 2, (PORTRAIT_HEIGHT - bitmap.height * scale) / 2, bitmap.width * scale, bitmap.height * scale);
    const encoded = PORTRAIT_QUALITIES.map((quality) => canvas.toDataURL("image/webp", quality)).find((url) => url.startsWith("data:image/webp") && url.length <= MAX_PORTRAIT);
    if (!encoded) throw new Error(t('图片压缩后仍超过 160 KB'));
    uploaded_custom_portrait.value = encoded;
    bridge.write_portrait_draft(props.name, encoded);
  } catch (failure) { bridge.notify("error", t('形象图未更换：{value1}', { value1: failure.message })); }
}
// Ask only for connection values that are missing; a field stays while the back is open so typing does not hide it.
const CONNECTION_FIELDS = { executable: { label: t('路径'), placeholder: t('可执行文件完整路径') },
  ipc_directory: { label: "IPC", placeholder: t('Sidecar IPC 目录') }, source_thread_id: { label: t('聊天'), placeholder: t('Codex App 来源聊天 ID') } };
const asked = ref([]);
const required_connection = () => {
  const adapter = profile.value.adapter;
  if (!local_connection.value || !adapter) return [];
  return (adapter === "antigravity" ? ["ipc_directory"] : adapter === "codex" ? ["executable", "source_thread_id"] : ["executable"])
    .filter(field => !profile.value[field]);
};
const connection = computed(() => !local_connection.value ? []
  : [...new Set([...asked.value, ...required_connection()])].map(field => ({ field, ...CONNECTION_FIELDS[field] })));

/** Restore focus only while the user is still waiting on this card. */
function focus_face() {
  nextTick(() => {
    if (document.activeElement === card.value) (visible_back.value ? back_button : front_button).value?.focus({ preventScroll: true });
  });
}

/** Expose the incoming face when the spring crosses the edge. */
function reveal(degrees) {
  const next = degrees >= BACK_ANGLE / 2;
  if (visible_back.value === next) return;
  visible_back.value = next;
  focus_face();
}
const stop_observing = angle.on("change", reveal);
// A rapid reversal can settle without ever crossing the edge.
const stop_settling = angle.on("animationComplete", () => {
  // At rest the card is drawn flat (no 3D transform), so a spring that stops a hair short of its target shows no tilt.
  turning.value = false;
  focus_face();
});

/** Retarget the same spring so a reversal carries its current angle and velocity. */
// Opening the back remembers this instance's settings so Cancel can restore them exactly.
let opened_with = null;

function flip(next) {
  if (next && !can_flip.value) return;
  card.value?.focus({ preventScroll: true });
  asked.value = next ? required_connection() : [];
  if (next && !back.value) { opened_with = { profile: JSON.parse(JSON.stringify(preset.value || profile.value)), mode: props.mode, trust: trust.value && { ...trust.value }, portrait: portrait.value }; }
  back.value = next;
}

/** Discard edits made since the back opened, then return to the front. */
function cancel() {
  if (opened_with) {
    if (preset.value) preset.value = opened_with.profile;
    else bridge.restore_launch_profile(props.name, opened_with.profile);
    if (opened_with.mode !== props.mode) emit("mode", opened_with.mode);
    if (opened_with.trust) trust.value = opened_with.trust;
    if (!preset.value && opened_with.portrait !== portrait.value) bridge.write_portrait_draft(props.name, opened_with.portrait);
    opened_with = null;
  }
  flip(false);
}

// The description says what this member is good at, for the scheduler and the host; any delivery mode may have one.
// Drafts live in the bridge, so reading the published view ties this to each update.
const description = computed(() => preset.value ? (preset.value.description || "").trim() : view.value && bridge.description_draft(props.name).trim());
const describing = ref(false);
const describe_title = computed(() => description.value ? t('编辑名称与描述：{value1}', { value1: description.value }) : t('编辑名称与描述'));

/** Keep the card's description for the room or invitation, and optionally as this platform's default. */
function save_description({ text, label, as_template }) {
  if (preset.value) {
    preset.value.description = text;
    if (label !== undefined) preset.value.label = label;
  } else {
    bridge.write_description_draft(props.name, text);
    if (label !== undefined) bridge.write_label_draft(props.name, label);
    if (as_template) bridge.save_description_template(props.name, text);
  }
  describing.value = false;
}

// Desktop only: double-clicking the name edits it in place. A single click on the name waits out the double-click
// window before flipping, so the card does not turn first; touch screens keep the plain tap.
const RENAME_CLICK_DELAY = 250;
const can_rename = !props.settingsOnly && !props.joining && typeof window !== "undefined" && window.matchMedia?.("(hover: hover) and (pointer: fine)").matches;
const renaming = ref(false), rename_draft = ref(""), rename_input = ref(null);
let name_click_timer = 0;

/** Hold a click on the name until it is known not to be the first half of a double-click. */
function click_name(event) {
  if (!can_rename) return;
  event.stopPropagation();
  clearTimeout(name_click_timer);
  name_click_timer = setTimeout(() => { if (can_flip.value) flip(true); }, RENAME_CLICK_DELAY);
}

/** Open the in-place name editor. */
function start_rename() {
  if (!can_rename) return;
  clearTimeout(name_click_timer);
  rename_draft.value = member_label.value;
  renaming.value = true;
  nextTick(() => { rename_input.value?.focus(); rename_input.value?.select(); });
}

/** Keep the typed name; an empty one or the default shows the default again. */
function finish_rename(save) {
  if (!renaming.value) return;
  renaming.value = false;
  if (!save) return;
  const text = rename_draft.value.trim();
  if (preset.value) preset.value.label = text;
  else bridge.write_label_draft(props.name, text === bridge.default_name(props.name) ? "" : text);
}

// A preset keeps this card's description, prompt, project access, model and effort under its name for later rooms.
// A card added from a saved writable preset updates that preset; any other card (or a read-only project preset) saves a new one.
const card_room_id = computed(() => props.roomId || (!props.hosting ? view.value.room?.id || "" : ""));
const card_cwd = computed(() => props.cwd || props.directory || (props.hosting ? view.value.launch.workspace?.cwd || "" : ""));
const writable_projects = computed(() => {
  const roots = props.projectRoots.length
    ? props.projectRoots
    : (props.hosting ? view.value.launch.create_project_roots : view.value.launch.room_models?.project_roots) || [];
  return roots.filter((root) => !root.readonly);
});
const preset_origin_data = computed(() => view.value ? bridge.preset_origin_info(props.name) : null);
const current_platform = computed(() => bridge.platform_of(props.name));
const platform_choices = computed(() => {
  if (!preset_origin_data.value || !view.value.launch.available || props.workflow || props.joining || props.settingsOnly) return [];
  return Object.keys(bridge.launch_clients)
    .filter(name => name === current_platform.value || bridge.platform_configured(name))
    .map(name => ({ value: name, label: bridge.default_name(name) }));
});
const own_preset = computed(() => Boolean(preset_origin_data.value && !preset_origin_data.value.readonly
  && bridge.platform_of(preset_origin_data.value.name) === current_platform.value)
  || (!preset_origin_data.value && view.value.launch.presets.some((item) => item.name === props.name)));
// An advisor: a member added from a saved global or project preset that keeps skills of its own.
const skills_preset_info = computed(() => {
  if (!view.value?.launch.available || props.settingsOnly || props.workflow || props.joining) return null;
  const origin = preset_origin_data.value;
  if (origin) {
    // Every saved preset opens it: one without skills gets its first there and becomes an advisor (user 2026-11-24).
    return {
      name: origin.name,
      scope: origin.scope || "global",
      project_id: origin.project_id || "",
      room_id: card_room_id.value,
      cwd: card_cwd.value,
      readonly: Boolean(origin.readonly),
      skilled: bridge.preset_skilled(origin),
      builtin_role: origin.builtin_role || "",
    };
  }
  if (view.value.launch.presets.some((item) => item.name === props.name)) {
    return { name: props.name, scope: "global", project_id: "", room_id: "", cwd: "", readonly: false, skilled: bridge.preset_skilled({ name: props.name, scope: "global" }) };
  }
  return null;
});
const advanced_open = ref(false);
// A card not added from its own preset is saved under a name the user gives; the platform prefix is only a suggestion.
const naming = ref(false), naming_draft = ref("");
const naming_scope = ref("global"), naming_project_id = ref("");
const saving_preset = ref(false);
const naming_text = computed(() => naming_draft.value.trim());
const naming_blank = computed(() => !naming_text.value || naming_text.value === `${bridge.default_name(bridge.platform_of(props.name))}-`);
const naming_pool = computed(() => {
  if (!view.value) return [];
  if (naming_scope.value === "project") {
    const list = card_room_id.value ? bridge.project_presets(card_room_id.value) : bridge.project_presets();
    return list.filter((item) => !naming_project_id.value || item.project_id === naming_project_id.value);
  }
  return bridge.expert_presets();
});
const naming_id = computed(() => view.value && !naming_blank.value ? bridge.preset_identity(props.name, naming_text.value, naming_pool.value) : "");
const naming_project_items = computed(() => writable_projects.value.map((root) => ({ label: root.name, value: root.id })));
const naming_note = computed(() => {
  if (!naming_id.value) return naming_scope.value === "project"
    ? t('预设名称会显示在“项目预设”行和房间里，可以不带平台前缀。')
    : t('预设名称会显示在“预设”行和房间里，可以不带平台前缀。');
  const existing = naming_pool.value.find((item) => item.name === naming_id.value);
  const id_note = naming_id.value === naming_text.value ? "" : t('成员 ID：{value1}', { value1: naming_id.value });
  return [id_note, existing ? t('将覆盖已有预设「{value1}」', { value1: existing.label || existing.name }) : ""].filter(Boolean).join(" · ") || t('预设名称即成员 ID');
});

/** Update the card's own preset in place; any other card asks for a name and target scope first. */
function save_preset() {
  if (saving_preset.value) return;
  if (own_preset.value) return store_preset();
  if (writable_projects.value.length) {
    naming_scope.value = "project";
    naming_project_id.value = writable_projects.value[0].id;
  } else {
    naming_scope.value = "global";
    naming_project_id.value = "";
  }
  // Suggest the first numbered name that no saved preset holds yet.
  const taken = new Set(naming_pool.value.map((item) => item.name));
  const platform = bridge.platform_of(props.name);
  let number = 1;
  const nickname = bridge.default_name(platform);
  while (taken.has(bridge.preset_identity(props.name, `${nickname}-${number}`, naming_pool.value))) number += 1;
  naming_draft.value = `${nickname}-${number}`;
  naming.value = true;
}

/** Save under the typed name and chosen scope, then close. */
async function save_named_preset() {
  if (naming_blank.value || saving_preset.value) return;
  if (await store_preset(naming_text.value, { scope: naming_scope.value, project_id: naming_scope.value === "project" ? naming_project_id.value : "" })) naming.value = false;
}

/** Keep saving visible and retain the named draft on failure. */
async function store_preset(label, target = {}) {
  saving_preset.value = true;
  try {
    const scope = target.scope || preset_origin_data.value?.scope || "global";
    const project_id = scope === "project" ? (target.project_id ?? preset_origin_data.value?.project_id ?? "") : "";
    return await bridge.save_expert_preset(props.name, label, {
      scope,
      ...(project_id ? { project_id } : {}),
      ...(card_room_id.value ? { room_id: card_room_id.value } : {}),
      ...(card_cwd.value ? { cwd: card_cwd.value } : {}),
    });
  }
  finally { saving_preset.value = false; }
}

// The expert prompt adds guidance for this member alone; its own text, even empty, replaces the software's preset.
const lending = computed(() => props.joining && props.settingsOnly);
const prompt_preset = computed(() => lending.value ? "" : EXPERT_PROMPT_PRESETS[profile.value.adapter] || "");
const prompt_own = computed(() => preset.value ? Boolean(preset.value.system_prompt?.trim()) : Object.hasOwn(profile.value, "system_prompt"));
const prompt_text = computed(() => (prompt_own.value ? profile.value.system_prompt : prompt_preset.value).trim());
// The back has no room for a row, so the heading carries an icon whose tooltip states the prompt's source and first line.
const prompt_title = computed(() => !prompt_text.value ? t('专属提示词：未设置，点击添加')
  : t('专属提示词（{value1}）：{value2}', { value1: prompt_own.value ? t('自定义') : t('软件预设'), value2: prompt_text.value.split("\n")[0] }));
const prompt_open = ref(false), prompt_draft = ref("");
const prompt_changed = computed(() => prompt_draft.value.trim() !== prompt_text.value);
// The dialog says live whether the text being typed still follows the preset, replaces it, or leaves this expert without one.
const prompt_note = computed(() => {
  const text = prompt_draft.value.trim();
  if (lending.value) return t('仅修改本次借出的专属提示词，不改动专家预设。');
  if (preset.value) return text ? t('保存到这张工作流卡片，Ctrl + Enter 保存') : t('留空使用软件预设');
  if (!text) return prompt_preset.value ? t('留空：这位专家不使用预设，也没有专属提示词') : t('留空表示不使用');
  if (text === prompt_preset.value.trim()) return t('与软件预设一致，预设更新时自动跟随');
  return prompt_preset.value ? t('已改写，不再跟随软件预设') : t('只发给这位专家，Ctrl + Enter 保存');
});
const prompt_source = computed(() => prompt_preset.value && prompt_draft.value.trim() !== prompt_preset.value.trim()
  ? { tag: t('软件预设'), text: prompt_preset.value, action: t('恢复预设') } : null);
// What the runner adds for this member, built by the runner's own function so the dialog never drifts from what is sent;
// values known only at delivery are placeholders. A model API expert runs as Pi and gets the same text.
const prompt_fixed = computed(() => {
  if (preset.value || props.joining) return null;
  const adapter = profile.value.adapter;
  if (!adapter) return null;
  // The local service runs on this computer, so its command name and the Windows read rule follow this browser's system.
  const windows = /Windows/.test(navigator.userAgent);
  const cli = windows ? adapter_profile(adapter)?.windows_command || "codiscuss.cmd" : "codiscuss";
  const read_rule = !windows ? "" : adapter === "codex_cli" ? READ_RULE : `（本机装有 rg 时附加）${READ_RULE}`;
  const { prompt, instructions } = free_task_text({ name: props.name, role: props.host ? "host" : "member", discussion: false, localize: t,
    profile: { ...profile.value, cwd: view.value.launch.workspace?.cwd || profile.value.cwd }, cli, room: "{房间}",
    messages: "#{消息编号}", read_after: "{已读编号}", execution_id: "{执行编号}", task_path: "{任务文件}",
    // Software that takes the credential from its environment (access_env) needs no file named on each command.
    access_file: adapter_profile(adapter)?.capabilities.access_env ? "" : "{凭据文件}", read_rule });
  return { summary: t("程序固定附加的说明（只读）"), sections: [
    // The heading goes out only when there is an expert prompt to follow it, so it is described, not shown as sent text.
    { label: t('每次唤醒随消息发送；“设置 → 系统提示词”与专属提示词合成一段，会话开始时写入系统提示词，软件不支持时附在该会话的第一次任务后'), text: prompt },
    { label: t("任务文件中的说明（由 AI 读取）"), text: instructions },
    { label: t("说明"), text: t("以上是房间未开讨论时的版本；开启讨论后改用讨论版说明。{…} 为每次执行时才确定的值。") },
  ] };
});

/** Edit in a dialog: the back has no room for a long text. */
function open_prompt() {
  prompt_draft.value = prompt_text.value;
  prompt_open.value = true;
}

/** Text equal to the preset is stored as following it, so later preset updates still reach this member. */
function save_prompt() {
  const text = prompt_draft.value.trim();
  write_setting("system_prompt", preset.value ? text : text === prompt_preset.value.trim() ? null : text);
  prompt_open.value = false;
}

/** Write either a library draft or this room's launch profile, never both. */
function write_setting(field, value) {
  if (preset.value) preset.value[field] = value;
  else bridge.write_launch(props.name, field, value);
}
/** A project level with its ask flag; a preset keeps only the level (plan 权限模型重构 §4.5). */
function choose_access(option) {
  write_setting("project_access", option.base);
  if (!preset.value) write_setting("ask_on_exceed", option.ask);
}

/** A model change clears the old model's effort override in a portable card. */
function write_model(value) {
  if (!preset.value) return bridge.write_launch_model(props.name, value);
  write_setting("model", value === "__default__" ? "" : value);
  write_setting("effort", "");
  if (profile.value.service_tier && models.value.speed_known && !models.value.service_tiers?.includes(profile.value.service_tier)) write_setting("service_tier", "");
}

/** Read a catalog with this card's effective profile without saving it to room settings. */
function load_models(force = false) {
  return bridge.load_launch_models(props.name, force, profile.value);
}

/** Restore the CLI defaults for this participant only. */
function reset_model() {
  write_setting("model", "");
  write_setting("effort", "");
  if (profile.value.service_tier) write_setting("service_tier", "");
}

/** Switch this card's delivery; every dialog showing the card shares this one rule. */
function choose_mode(option) {
  // The history window binds a conversation only when one is picked; closing it leaves the card as it was.
  if (option === "manual" && props.joining) return;
  if (option === HISTORY) { browsing.value = true; return; }
  if (resuming.value) bridge.write_launch(props.name, "session_id", null);
  if (option === "cli") bridge.default_launch_entry(props.name);
  // A manual card carries no description, not even a preset's; the room's member menu can add one later.
  if (option === "manual") bridge.write_description_draft(props.name, "");
  emit("mode", option);
}

/** Keep the delivery choices usable as one keyboard radio group. */
function choose_capability(event) {
  const keys = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
  if (!(event.key in keys) && !["Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const options = mode_options.value, index = options.indexOf(current_mode.value);
  const next = event.key === "Home" ? options[0] : event.key === "End" ? options.at(-1) : options[(index + keys[event.key] + options.length) % options.length];
  choose_mode(next);
  event.currentTarget.querySelector(`[data-mode="${next}"]`)?.focus();
}

/** Escape dismisses the innermost layer first: dropdown, card back, then surrounding dialog. */
function escape(event) {
  // Portaled dropdowns handle Escape at document level. Let the active layer receive the event.
  if (!back.value || document.querySelector(OPEN_DROPDOWN_SELECTOR)) return;
  event.stopPropagation();
  event.preventDefault();
  cancel();
}

// Dropdowns of the back's selects render outside the card, so they count as inside.
const FLOATING_SELECTOR = "[role='listbox'], [role='menu'], [data-reka-popper-content-wrapper]";

const OPEN_DROPDOWN_SELECTOR = "[role='listbox'][data-state='open'], [role='menu'][data-state='open']";

/** Clicking anywhere outside the open back keeps its edits and returns to the front; a click that only dismisses an open dropdown does not. */
function close_on_outside(event) {
  if (prompt_open.value || describing.value || naming.value || browsing.value || card.value?.contains(event.target) || event.target.closest?.(FLOATING_SELECTOR)) return;
  if (document.querySelector(OPEN_DROPDOWN_SELECTOR)) return;
  flip(false);
}
watch(back, (open) => {
  if (open) document.addEventListener("pointerdown", close_on_outside, true);
  else document.removeEventListener("pointerdown", close_on_outside, true);
});

watch(back, (next) => {
  const target = next ? BACK_ANGLE : 0;
  turning.value = document.documentElement.dataset.motion !== "off";
  if (turning.value) angle.set(target);
  else angle.jump(target);
});
// Prefetch as soon as the card can use a catalog, so flipping does not wait on a slow CLI query.
watch(() => [configurable.value, view.value.launch.available, profile.value.adapter],
  ([enabled, available]) => { if (enabled && available) load_models(); }, { immediate: true });
// A different set of start choices may no longer fit (or fit again) in the same width.
watch(() => mode_options.value.join(), () => nextTick(fit_modes));
onBeforeUnmount(() => { document.removeEventListener("pointerdown", close_on_outside, true); stop_observing(); stop_settling(); angle.stop(); modes_observer?.disconnect(); });
</script>

<template>
  <div ref="card" class="expert-card" :class="{ 'is-configurable': configurable, 'is-host': host, 'is-static': !automatic, 'is-manual': manual, 'is-joining': joining, 'is-turning': turning }"
    :data-identity="bridge.identities[name]?.style" :data-face="visible_back ? 'back' : 'front'" tabindex="-1" @keydown.esc="escape">
    <motion.div class="expert-card-turn" :style="{ rotateY: angle }">
      <div class="expert-card-face expert-card-front" :inert="visible_back" :aria-hidden="visible_back">
        <!-- One skeleton for every state (room #35702): the picture or pet fills the art, the name and description sit on its
             shaded foot beside the start switch, the badge takes the top-left corner and the facts one line on the paper. -->
        <component :is="can_flip ? 'button' : 'div'" ref="front_button" :type="can_flip ? 'button' : undefined" class="expert-card-open" :class="{ 'is-static': !can_flip }"
          :aria-label="can_flip ? card_label : undefined" :title="can_flip ? t('点击翻面设置') : undefined" @click="flip(true)">
          <span class="expert-card-art">
            <img v-if="portrait_src" class="expert-card-portrait" :src="portrait_src" alt="" draggable="false" />
            <CardPet v-else :platform="bridge.platform_of(name)" :icon="bridge.identities[name]?.icon" :host="host" />
            <span class="expert-card-shade" aria-hidden="true" />
            <span class="expert-card-caption">
              <span class="expert-card-names" :class="{ 'is-renaming': renaming }">
                <UAvatar :src="bridge.identities[name]?.icon" :text="bridge.identities[name]?.initials" :alt="name" size="3xs" class="channel-avatar expert-card-avatar" :class="bridge.identities[name]?.style" />
                <strong :title="can_rename ? t('双击改名') : undefined" @click="click_name" @dblclick.stop="start_rename">{{ manual ? t('{value1}（手动）', { value1: member_label }) : member_label }}</strong><span v-if="host && !hostable" class="expert-card-badge">{{ t('主持') }}</span><SpeedBadge v-if="speed_badge" class="expert-speed-badge" :tier="speed_badge" size="xs" />
              </span>
              <small :class="{ 'is-empty': !description }" :title="description">{{ description || (preset ? t('还没有描述') : '') }}</small>
            </span>
          </span>
          <span class="expert-card-strip" :title="summary_title">
            <span class="expert-card-strip-text"><template v-for="(fact, index) in strip_facts" :key="fact.label">{{ index ? " · " : "" }}<span :class="fact.tone ? `is-${fact.tone}` : ''">{{ fact.value }}</span></template></span>
            <span v-if="persistent_fact" class="expert-card-persistent" :title="persistent_fact.title">{{ persistent_fact.value }}</span>
            <span v-if="can_flip" class="expert-card-flip is-open"><UIcon name="i-lucide-settings-2" /><span>{{ t('设置') }}</span></span>
          </span>
          <span v-if="alert" class="expert-card-alert" :class="`is-${alert.tone}`" :title="`${alert.label}：${alert.title || alert.value}`"><UIcon name="i-lucide-triangle-alert" /><span>{{ alert.value }}</span></span>
        </component>
        <div v-if="mode_options.length > 1" ref="modes_row" class="expert-card-modes expert-card-front-modes" :class="{ 'is-dense': mode_options.length > 2 }" role="radiogroup" :aria-label="t('{value1} 启动方式', { value1: name })" @keydown="choose_capability">
          <button v-for="option in mode_options" :key="option" type="button" :title="joining && option === 'manual' ? t('加入另一台电脑的房间时由本机服务唤醒，不能手动启动') : short_modes ? t('{mode}：{hint}', { mode: ACCESS_LABELS[option], hint: MODE_TITLES[option] }) : MODE_TITLES[option]"
            :aria-label="short_modes ? ACCESS_LABELS[option] : undefined" role="radio" :aria-checked="current_mode === option" :tabindex="current_mode === option ? 0 : -1" :data-mode="option" :disabled="joining && option === 'manual'" @click="choose_mode(option)">{{ short_modes ? ACCESS_SHORT[option] : ACCESS_LABELS[option] }}</button>
        </div>
        <!-- Outside the front button, so typing in it neither flips the card nor presses the button. -->
        <input v-if="renaming" ref="rename_input" v-model="rename_draft" class="expert-card-rename" :maxlength="MAX_LABEL" :placeholder="bridge.default_name(name)"
          :aria-label="t('{value1} 的显示名称', { value1: name })" @keydown.enter.prevent="finish_rename(true)" @keydown.esc.stop.prevent="finish_rename(false)" @blur="finish_rename(true)" />
        <span v-if="!settingsOnly" class="expert-card-tools">
          <!-- A card with a back keeps the description beside the prompt there; one without a back has only the front. A manual card has none, as its settings live in the user's own session. -->
          <button v-if="!can_flip && !manual" type="button" :class="{ 'is-set': description }" :aria-label="t('编辑 {value1} 的名称与描述', { value1: name })" :title="describe_title" @click="describing = true"><UIcon name="i-lucide-user-pen" /></button>
          <button v-if="preset" type="button" :class="{ 'is-set': prompt_text }" :title="prompt_title" :aria-label="t('编辑 {value1} 的专属提示词', { value1: name })" @click="open_prompt"><UIcon name="i-lucide-scroll-text" /></button>
          <button v-if="hostable" type="button" class="expert-card-host" :aria-pressed="host" :aria-label="host ? t('{value1} 是主持人', { value1: name }) : t('设 {value1} 为主持人', { value1: name })" :title="host ? t('主持人') : t('设为主持人')" @click="emit('host')"><UIcon name="i-lucide-crown" /></button>
          <button v-if="!joining" type="button" :aria-label="t('移出 {value1}', { value1: name })" :title="t('移出')" @click="emit('remove')"><UIcon name="i-lucide-x" /></button>
        </span>
        <span v-else-if="$slots['settings-actions']" class="expert-card-tools"><slot name="settings-actions" /></span>
      </div>
      <div v-if="can_flip" class="expert-card-face expert-card-back" :inert="!visible_back" :aria-hidden="!visible_back">
        <CardBackScroll>
        <div class="expert-card-heading"><strong><span class="expert-card-heading-name" :title="member_label">{{ member_label }}</span><span v-if="member_label !== name" class="expert-card-heading-id" :title="name">{{ name }}</span><span class="expert-card-heading-caption">{{ t('设置') }}</span></strong>
          <span v-if="!settingsOnly || lending" class="expert-card-heading-tools">
          <button v-if="!joining" type="button" class="expert-card-back-tool" :class="{ 'is-set': description }" :aria-label="t('编辑 {value1} 的名称与描述', { value1: name })" :title="describe_title" @click="describing = true"><UIcon name="i-lucide-user-pen" /></button>
          <button v-if="lending || (preset || profile.adapter) && !joining" type="button" class="expert-card-back-tool" :class="{ 'is-set': prompt_text, 'is-own': prompt_own && prompt_text }" :title="prompt_title" :aria-label="t('编辑 {value1} 的专属提示词', { value1: lending ? member_label : name })" @click="open_prompt"><UIcon name="i-lucide-scroll-text" /></button>
          <button v-if="skills_preset_info" type="button" class="expert-card-back-tool" :aria-label="t('{value1} 的高级配置', { value1: name })" :title="skills_preset_info.skilled ? t('高级配置：这位顾问的技能') : t('高级配置：给这位专家添加技能，带技能的预设就是顾问')" @click="advanced_open = true"><UIcon name="i-lucide-settings-2" /></button>
          <UButton v-if="api_mode" icon="i-lucide-zap" :aria-label="t('检查 {value1} 的 API 配置', { value1: name })" :title="t('检查配置：发送一次极短请求，核对地址、密钥、协议与模型')" size="xs" :color="api_check.state === 'ok' ? 'success' : api_check.state === 'error' ? 'error' : 'neutral'" variant="ghost" :loading="api_check.state === 'loading'" :disabled="!profile.api_key_ref || !profile.model || !view.launch.available" @click="check_api" /></span></div>
        <div v-if="platform_choices.length" class="expert-card-field">
          <span>{{ t('平台') }}</span><USelect :model-value="current_platform" :items="platform_choices" :aria-label="t('平台')" size="xs" class="w-full" @update:model-value="emit('platform', $event)" />
        </div>
        <div v-if="!preset && !joining" class="expert-card-field expert-card-portrait-field">
          <span>{{ t('形象') }}</span>
          <span class="expert-card-portrait-pick">
            <USelect :model-value="portrait || PET_CHOICE" :items="portrait_items" :aria-label="t('{value1} 的卡面形象', { value1: name })" size="xs" class="w-full" @update:model-value="choose_portrait" />
            <button type="button" class="expert-card-back-tool" :aria-label="t('上传 {value1} 的形象图', { value1: name })" :title="t('上传图片作为卡面：按 3:4 居中裁切，压缩后随预设保存')" @click="portrait_input?.click()"><UIcon name="i-lucide-image-up" /></button>
            <input ref="portrait_input" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="upload_portrait" />
          </span>
        </div>
        <div v-if="!preset && automatic && !restricted && entry_items.length > 1" class="expert-card-field">
          <span>{{ t('接入') }}</span><USelect :model-value="profile.adapter || ''" :items="entry_items" :placeholder="t('选择 CLI / App')" :aria-label="t('{value1} 软件入口', { value1: name })" size="xs" class="w-full" @update:model-value="bridge.write_launch(name, 'adapter', $event)" />
        </div>
        <div v-for="item in restricted ? [] : connection" :key="item.field" class="expert-card-field">
          <span>{{ item.label }}</span><UInput :model-value="profile[item.field] || ''" :placeholder="item.placeholder" :aria-label="`${name} ${item.placeholder}`" size="xs" class="w-full" @update:model-value="bridge.write_launch(name, item.field, $event)" />
        </div>
        <template v-if="joining && trust">
          <div class="expert-card-field">
            <span :title="t('你的 AI 在这台电脑上能做什么：只用共议命令在对方房间里发言，或像平时一样读写本机文件、联网。')">{{ t('本机权限') }}</span>
            <div class="expert-card-modes" role="radiogroup" :aria-label="t('本机权限')">
              <button v-for="option in SCOPES" :key="String(option.value)" type="button" role="radio" :aria-checked="trust.confined === option.value"
                :disabled="option.value && Boolean(confine_reason)" :title="option.value && confine_reason ? confine_reason : undefined" @click="trust = { ...trust, confined: option.value }">{{ option.label }}</button>
            </div>
          </div>
          <p v-if="!trust.confined" class="expert-card-warning">{{ t("可读本机文件、联网；对方房间的内容可能诱导它这样做。") }}</p>
          <div class="expert-card-field">
            <span>{{ t('被点名时') }}</span>
            <div class="expert-card-modes" role="radiogroup" :aria-label="t('被点名时')">
              <button v-for="option in WAKES" :key="option.value" type="button" role="radio" :aria-checked="trust.wake === option.value" @click="trust = { ...trust, wake: option.value }">{{ option.label }}</button>
            </div>
          </div>
          <div v-if="trust.duration" class="expert-card-field">
            <span :title="t('借出多久由你决定，最长 3 天；加入后可在外部房间里续期或改短。')">{{ t('借出时间') }}</span>
            <div class="expert-card-modes" role="radiogroup" :aria-label="t('借出时间')">
              <button v-for="option in LEND_DURATIONS" :key="option.value" type="button" role="radio" :aria-checked="trust.duration === option.value" @click="trust = { ...trust, duration: option.value }">{{ option.label }}</button>
            </div>
          </div>
        </template>
        <div v-if="sets_access && !joining" class="expert-card-field">
          <span>{{ t('项目') }}</span>
          <div class="expert-card-modes expert-card-project-modes" role="radiogroup" :aria-label="t('{value1} 的项目文件权限', { value1: name })">
            <button v-for="option in access_choices(profile.adapter, full_only, restricted_hint, { ask: !preset })" :key="option.key" type="button" role="radio" :title="option.hint ? t(option.hint) : undefined"
              :disabled="access_locked || option.disabled && !option.explain_on_click" :aria-disabled="option.disabled || access_locked"
              :aria-checked="access_choice_checked(option, access, !preset && profile.ask_on_exceed)" @click="option.explain_on_click ? bridge.notify('info', option.hint) : choose_access(option)">{{ t(option.label) }}</button>
          </div>
        </div>
        <ApiSettings v-if="api_mode" :name="name" effort />
        <template v-else-if="configurable && !connection.length">
          <ModelEffortPicker :name="name" :profile="profile" :portable="Boolean(preset)" compact-speed @model="write_model" @effort="write_setting('effort', $event)" @service-tier="write_setting('service_tier', $event)" @reset="reset_model" />
        </template>
        <p v-else class="expert-card-note"><UIcon name="i-lucide-monitor" />{{ configuration_note }}</p>
        </CardBackScroll>
        <span class="expert-card-flip-actions">
          <template v-if="view.launch.available && !workflow && !preset && !joining">
            <button type="button" class="expert-card-flip is-cancel" :disabled="saving_preset" :aria-label="t('{value1}预设「{value2}」', { value1: own_preset ? t('更新') : t('存为'), value2: own_preset ? bridge.preset_origin(name) || name : name })" :title="t('存下描述、提示词、项目权限、模型与强度，之后在“预设”行一键加入')" @click="save_preset">{{ saving_preset ? t('保存中…') : own_preset ? t('更新预设') : t('存为预设') }}</button>
          </template>
          <button type="button" class="expert-card-flip is-cancel" :aria-label="t('放弃 {value1} 的修改', { value1: name })" @click="cancel">{{ t('取消') }}</button>
          <button ref="back_button" type="button" class="expert-card-flip is-done" :aria-label="t('保存并返回 {value1} 角色卡片', { value1: name })" @click="flip(false)"><UIcon name="i-lucide-check" />{{ t('完成') }}</button>
        </span>
      </div>
    </motion.div>
    <SessionBrowser v-if="browse_adapter" v-model:open="browsing" :name="name" :adapter="browse_adapter" :directory="browse_directory" :selected="profile.session_id || ''" @pick="resume_session" />
    <MemberDescriptionDialog v-model:open="describing" :name="name" :platform="preset ? '' : bridge.default_name(bridge.platform_of(name))" :default_label="bridge.default_name(name)" :text="description" :label="preset ? preset.label || '' : bridge.label_draft(name)" :template="preset ? '' : bridge.description_template(name)" @save="save_description" />
    <MemberTextDialog v-model:open="prompt_open" v-model:draft="prompt_draft" :title="t('{value1} 的专属提示词', { value1: lending ? member_label : name })"
      :description="workflow ? t('来自工作流「{value1}」，每次执行时按工作流里的这张卡片发送；请在“工作流”一行点“编辑”修改，修改会作用于所有启用它的房间。', { value1: workflow }) : t('只发给这位专家，补充它的做法与偏好；不改变权限和技能规则。')" :label="t('{value1} 的专属提示词', { value1: lending ? member_label : name })"
      :placeholder="t('例如：回答先给结论，控制在三段以内。')" :max="MAX_EXPERT_PROMPT" :rows="8" :readonly="Boolean(workflow)"
      :note="workflow ? t('只读') : prompt_note" :source="prompt_source" :fixed="prompt_fixed" :changed="prompt_changed" @save="save_prompt">
    </MemberTextDialog>
    <WorkflowExperts v-if="skills_preset_info" v-model:open="advanced_open" :preset="{ ...skills_preset_info, label: member_label }" @replace="emit('replace', $event)" />
    <UModal :content="{ onInteractOutside: (event) => event.preventDefault() }" v-model:open="naming" :title="t('存为专家预设')" :description="t('存下描述、提示词、项目权限、模型与强度，之后在“预设”或“项目预设”行一键加入。')" :ui="{ content: 'glass-panel studio-modal expert-naming-modal', body: 'dialog-body' }">
      <template #body>
        <form class="expert-card-naming" @submit.prevent="save_named_preset">
          <div v-if="writable_projects.length" class="expert-card-naming-scope">
            <span>{{ t('保存位置') }}</span>
            <div class="expert-card-modes" role="radiogroup" :aria-label="t('预设保存位置')">
              <button type="button" role="radio" :aria-checked="naming_scope === 'global'" @click="naming_scope = 'global'">{{ t('全局') }}</button>
              <button type="button" role="radio" :aria-checked="naming_scope === 'project'" @click="naming_scope = 'project'; if (!naming_project_id) naming_project_id = writable_projects[0].id">{{ t('项目') }}</button>
            </div>
          </div>
          <USelect v-if="naming_scope === 'project' && writable_projects.length > 1" v-model="naming_project_id" :items="naming_project_items" :aria-label="t('目标项目')" size="sm" class="w-full" />
          <UInput v-model="naming_draft" :maxlength="32" autofocus class="w-full" :aria-label="t('预设名称')" :placeholder="t('预设名称，如 评审官')" />
          <p>{{ naming_note }}</p>
          <div class="expert-card-naming-actions">
            <UButton :label="t('取消')" color="neutral" variant="ghost" @click="naming = false" />
            <UButton type="submit" :label="t('保存')" class="channel-primary-button" :disabled="naming_blank" :loading="saving_preset" />
          </div>
        </form>
      </template>
    </UModal>
  </div>
</template>

<style scoped>
.expert-card { min-width: 0; outline: none; container-type: inline-size; }
.expert-card.is-turning { perspective: 900px; }
/* Both faces keep one size; long settings scroll inside the back while its actions stay in place.
   Perspective makes the turn read as a flip rather than a squeeze; the faces stay flat, and
   the hidden one is switched by data-face at 90°, where the card is edge-on. */
/* A collectible card (room #35702): 3:4, about 220px wide, its art inside a warm paper border. */
.expert-card-turn { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); height: calc(100cqi * 4 / 3); }
.expert-card-face { grid-area: 1 / 1; min-width: 0; min-height: 0; border: 1px solid var(--channel-edge-control, var(--ui-border)); border-radius: 10px; background: color-mix(in srgb, var(--ui-bg-elevated) 45%, var(--ui-bg)); box-shadow: var(--channel-shadow-control); }
.expert-card[data-face="front"] .expert-card-back, .expert-card[data-face="back"] .expert-card-front { visibility: hidden; }
.expert-card-front { position: relative; display: flex; flex-direction: column; --paper: light-dark(#f7f2e8, #e6dfd1); --paper-ink: #4a4438; --foil: #b9c0cc;
  border-color: light-dark(#e2d9c6, #cbc1ad); background: var(--paper); box-shadow: 0 10px 22px -14px rgba(0, 0, 0, .55), 0 1px 3px rgba(0, 0, 0, .16); }
.expert-card.is-host .expert-card-front { --foil: #c9a35a; }
.expert-card-back { position: relative; display: flex; flex-direction: column; gap: 4px; padding: 10px 12px 8px; }
.expert-card.is-turning .expert-card-back { transform: rotateY(180deg); }
/* At rest the card lies flat: both rotations cancel out, and dropping them keeps text out of a 3D layer. */
.expert-card:not(.is-turning) .expert-card-turn { transform: none !important; }
.expert-card:hover .expert-card-back { border-color: var(--ui-border-accented); }
.expert-card:hover .expert-card-front { border-color: light-dark(#cfc3aa, #b5aa93); }
.expert-card-open { display: flex; flex: 1; flex-direction: column; gap: 0; width: 100%; min-width: 0; min-height: 0; padding: 7px 7px 0; text-align: left; border-radius: inherit; outline: none; }
.expert-card-open.is-static { cursor: default; }
.expert-card-open:focus-visible .expert-card-art { outline: 2px solid var(--channel-accent); outline-offset: 1px; }
/* The art: picture or pet, a foil line on its edge (gold for the host, silver otherwise), shaded at the foot for the name. */
.expert-card-art { position: relative; flex: 1; min-height: 0; overflow: hidden; border-radius: 6px; background: #17181c; }
.expert-card-art::after { content: ""; position: absolute; inset: 0; z-index: 2; border-radius: inherit; box-shadow: inset 0 0 0 1.5px var(--foil), inset 0 0 0 2.5px color-mix(in srgb, var(--foil) 30%, transparent); pointer-events: none; }
.expert-card-portrait { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 12%; user-select: none; }
.expert-card-shade { position: absolute; inset: auto 0 0; height: 62%; background: linear-gradient(to bottom, transparent, rgba(8, 8, 12, .62) 42%, rgba(8, 8, 12, .9)); pointer-events: none; }
/* Name and description stand above the start switch's row; the row's place is kept on cards without one. */
.expert-card-caption { position: absolute; left: 9px; right: 9px; bottom: 42px; display: grid; gap: 2px; min-width: 0; }
.expert-card-names { display: flex; align-items: center; gap: 6px; min-width: 0; }
.expert-card-names.is-renaming > strong { visibility: hidden; }
.expert-card-avatar { flex-shrink: 0; width: 16px; height: 16px; font-size: 7px; }
.expert-card-names strong { overflow: hidden; color: #fff; font-size: 14px; font-weight: 650; line-height: 20px; white-space: nowrap; text-overflow: ellipsis; text-shadow: 0 1px 2px rgba(0, 0, 0, .5); }
/* Two lines of description, always reserved, the full text on hover and in the dialog. */
.expert-card-caption > small { display: -webkit-box; height: 32px; overflow: hidden; color: rgba(255, 255, 255, .76); font-size: 11px; line-height: 16px; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
.expert-card-caption > small.is-empty { color: rgba(255, 255, 255, .45); }
/* Laid over the name: clear of the avatar on the left. */
.expert-card-rename { position: absolute; left: 38px; right: 16px; bottom: 104px; z-index: 4; height: 24px; padding: 0 6px; border: 1px solid var(--channel-accent); border-radius: 5px;
  background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; outline: none; }
.expert-card-badge { flex-shrink: 0; padding: 0 5px; border-radius: 4px; background: rgba(224, 180, 74, .22); color: #f2c45c; font-size: 10px; font-weight: 500; line-height: 16px; }
/* The paper strip: the facts on one line, the way to the settings at its end. */
.expert-card-strip { display: flex; flex-shrink: 0; align-items: center; gap: 4px; min-width: 0; height: 30px; padding: 0 2px; color: var(--paper-ink); font-size: 11px; line-height: 16px; }
.expert-card-strip-text { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.expert-card-strip-text > .is-warn { color: #a5650a; }
.expert-card-strip-text > .is-error { color: #c4322f; }
/* The card front strip stays light paper in both themes, so keep deep amber ink for >= 4.5:1 contrast. */
.expert-card-persistent { flex-shrink: 0; padding: 0 5px; border-radius: 999px; background: color-mix(in srgb, #f59e0b 20%, transparent); color: #92400e; font-size: 10px; font-weight: 600; line-height: 16px; white-space: nowrap; }
.expert-card-flip { position: absolute; right: 8px; bottom: 8px; display: inline-flex; align-items: center; gap: 4px; min-height: 22px; padding: 2px 6px; border-radius: 4px; color: var(--ui-text-dimmed); font-size: 11px; line-height: 16px; }
.expert-card-flip :deep(.iconify) { flex-shrink: 0; width: 12px; height: 12px; }
.expert-card-flip.is-done { color: var(--channel-accent); }
.expert-card-flip.is-done:hover, .expert-card-flip.is-cancel:hover { background: var(--ui-bg-accented); }
.expert-card-flip-actions { display: flex; flex-shrink: 0; justify-content: flex-end; gap: 2px; margin-right: -4px; }
.expert-card-flip-actions > .expert-card-flip { position: static; }
.expert-card-flip.is-cancel:hover { color: var(--ui-text-highlighted); }
.expert-card-flip.is-open { position: static; flex-shrink: 0; min-height: 22px; margin-left: 6px; padding: 0 6px; border-radius: 4px; color: #6b6352; font-weight: 500; }
.expert-card-flip.is-open :deep(.iconify) { color: #6b6352; }
.expert-card-open:hover .expert-card-flip.is-open { background: rgba(74, 68, 56, .1); color: #2b2720; }
/* The start switch on the art's shaded foot. */
.expert-card-front-modes { position: absolute; left: 16px; right: 16px; bottom: 38px; z-index: 3; width: auto; max-width: max-content; background: rgba(12, 12, 16, .55); backdrop-filter: blur(6px); }
.expert-card-front-modes button { flex: 1 1 auto; min-width: 0; padding: 0 7px; overflow: hidden; color: rgba(255, 255, 255, .72); white-space: nowrap; text-overflow: ellipsis; }
.expert-card-front-modes button[aria-checked="true"] { background: rgba(255, 255, 255, .9); color: #1d1b17; }
.expert-card-front-modes.is-dense button { padding: 0 5px; }
:lang(en) .expert-card-front-modes.is-dense button { padding: 0 4px; }
/* The first problem, at the art's top-left corner; the strip's tooltip lists every fact. */
.expert-card-alert { position: absolute; top: 15px; left: 15px; z-index: 3; display: inline-flex; align-items: center; gap: 4px; max-width: calc(100% - 92px); min-height: 22px; padding: 0 7px;
  border-radius: 999px; background: rgba(16, 14, 12, .72); backdrop-filter: blur(6px); font-size: 10.5px; line-height: 16px; white-space: nowrap; }
.expert-card-alert > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.expert-card-alert.is-warn { color: #f5b14c; }
.expert-card-alert.is-error { color: #ff8a80; }
.expert-card-alert :deep(.iconify) { flex-shrink: 0; width: 12px; height: 12px; }
.expert-card-tools { position: absolute; top: 13px; right: 13px; z-index: 3; display: flex; gap: 3px; }
.expert-card-tools > button { display: grid; place-items: center; width: 24px; height: 24px; border-radius: 999px; background: rgba(12, 12, 16, .45); backdrop-filter: blur(6px); color: rgba(255, 255, 255, .62); }
.expert-card-tools > button > span { width: 13px; height: 13px; }
.expert-card-tools > button:hover { background: rgba(12, 12, 16, .75); color: #fff; }
.expert-card-tools > .expert-card-host[aria-pressed="true"] { color: #f2b33d; }
.expert-card-tools > .is-set { color: rgba(255, 255, 255, .85); }
.expert-card-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 20px; }
.expert-card-heading strong { display: flex; align-items: baseline; gap: 6px; min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 12px; font-weight: 600; line-height: 16px; white-space: nowrap; }
.expert-card-heading-name, .expert-card-heading-id { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.expert-card-heading-name:has(+ .expert-card-heading-id) { flex-shrink: 0; max-width: 55%; }
.expert-card-heading-id, .expert-card-heading-caption { font-size: 10px; font-weight: 400; line-height: 14px; color: var(--ui-text-muted); }
.expert-card-heading-caption { flex: none; }
.expert-card :deep(.expert-card-field) { display: grid; grid-template-columns: 26px minmax(0, 1fr); align-items: center; gap: 8px; color: var(--ui-text-dimmed); font-size: 11px; line-height: 16px; }
.expert-card-back:lang(en) :deep(.expert-card-field) { grid-template-columns: 3.5em minmax(0, 1fr); }
.expert-card :deep(.expert-card-modes button) { line-height: 16px; }
@container (min-width: 248px) {
  .expert-card-project-modes > button { white-space: nowrap; }
}
.expert-card :deep(.expert-card-catalog) { display: flex; align-items: center; gap: 8px; margin: -6px 0 0 34px; color: var(--ui-text-dimmed); font-size: 10px; line-height: 16px; overflow-wrap: anywhere; }
.expert-card :deep(.expert-card-catalog > span) { flex: 1; }
.expert-card :deep(.expert-card-catalog > button) { flex-shrink: 0; color: var(--channel-accent); }
.expert-card :deep(.expert-card-defaults) { position: absolute; left: 8px; bottom: 8px; display: inline-flex; align-items: center; min-height: 22px; padding: 2px 4px; border-radius: 4px; color: var(--ui-text-muted); font-size: 11px; line-height: 16px; }
.expert-card :deep(.expert-card-defaults:hover:not(:disabled)) { color: var(--channel-accent); }
.expert-card :deep(.expert-card-defaults:disabled) { opacity: .4; }
/* Same shape as the front's tools: dimmed when unset, brighter once set; a prompt the user wrote is accented. */
.expert-card-heading-tools { display: flex; flex-shrink: 0; align-items: center; gap: 2px; margin: -2px 0; }
.expert-card-back-tool { display: grid; place-items: center; width: 24px; height: 24px; border-radius: 5px; color: var(--ui-text-dimmed); }
.expert-card-back-tool > span { width: 13px; height: 13px; }
.expert-card-back-tool.is-set { color: var(--ui-text-muted); }
.expert-card-back-tool.is-own { color: var(--channel-accent); }
.expert-card-back-tool:hover { background: var(--ui-bg-accented); color: var(--ui-text-highlighted); }
.expert-card-portrait-pick { display: flex; align-items: center; gap: 2px; min-width: 0; }
.expert-card-naming { display: grid; gap: 8px; }
.expert-card-naming-scope { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; color: var(--ui-text-muted); }
.expert-card-naming-scope .expert-card-modes { flex-shrink: 0; }
.expert-card-naming-scope .expert-card-modes button { flex: none; padding: 0 8px; white-space: nowrap; }
.expert-card-naming > p { margin: -2px 0 0; color: var(--ui-text-dimmed); font-size: 11px; }
.expert-card-naming-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 6px; }
.expert-card :deep(.expert-card-note) { display: flex; gap: 6px; margin: 0; color: var(--ui-text-muted); font-size: 11px; line-height: 19px; }
/* Joining: four-character labels (本机权限, 被点名时) on both faces. */
.expert-card.is-joining :deep(.expert-card-field) { grid-template-columns: 4.5em minmax(0, 1fr); }
.expert-card.is-joining :deep(.expert-card-catalog) { margin-left: calc(4.5em + 8px); }
.expert-card-warning { margin: -4px 0 0 calc(4.5em + 8px); color: var(--ui-warning, #e0a33a); font-size: 11px; line-height: 1.5; }
/* A manual card is set by the user's own AI session, not this page: a dashed frame and a system-given name. */
.expert-card.is-manual .expert-card-face { border-style: dashed; }
/* The icon centers on the note's first line (11px × 1.7) and stays there when the text wraps. */
.expert-card :deep(.expert-card-note > .iconify) { flex-shrink: 0; width: 13px; height: 13px; margin-top: 3px; }
/* If the available viewport itself is narrow, the back's reset link joins the flow. */
@container (max-width: 220px) {
  .expert-card :deep(.expert-card-defaults) { position: static; align-self: flex-start; margin-left: -4px; }
}
</style>
