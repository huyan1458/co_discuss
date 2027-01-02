<script setup>
/**
 * Step 1 of the new-room panel, 选成员 (room #35873–#35971): a full-screen picker with the roster of platforms and
 * presets on the left, the chosen entry's 3:4 card, name, description and live configuration on the right, its save
 * bar at the top right and the joined members in the dock below. Every entry's 档案 (its prompt, and an advisor's
 * sources and skills, edited in place) moves the information to the left and takes the right column. On a phone the card sits above the roster and its settings open
 * as the card's back in the middle of the screen.
 *
 * Props: `entries` (roster entries built by CreateDiscussion: `{ key, kind, group, name, platform, label, description,
 * portrait, preset, unconfigured, removable, readonly, bundled, tag }`), `members` (joined names in added order),
 * `modes` (name → cli/manual), `host`, `hostOptions`, `api` (the form's own actions: add, remove, set_host, set_mode,
 * change_platform, replace, configure, remove_preset, reorder, access_choices, status), `summary` (the dock's line),
 * `hostless` (邀请成员: no 主持 button), `outsideEntries` (optional 外部 group entries shown in the roster),
 * `outsideSlots` (joined outside picks shown in the dock: `[{ key, entryKey, label, icon, tone, warn? }]`).
 * Slots: `tools` (import/export under the roster), `actions` (the footer's buttons),
 * `outside-stage` (`{ entry, slot, add, remove }`: right-stage configuration for a selected outside entry/slot).
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import CardPet from "./CardPet.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import MemberConfig from "./MemberConfig.vue";
import MemberDossier from "./MemberDossier.vue";
import { asks_on_exceed, member_default_access, MAX_LABEL } from "./member-actions.js";
import { profile_quota, quota_peak, quota_title } from "./quota.js";
import { EXPERT_PROMPT_PRESETS } from "../runner/expert_prompts.mjs";
import { PERSISTENT_EFFORT, adapter_capabilities, adapter_profile, platform_pet } from "../runner/adapters/profiles.mjs";
import { builtin_cards, encode_portrait, portrait_src } from "./expert-portraits.js";
import { t } from "./i18n.js";

const props = defineProps({
  entries: { type: Array, required: true }, members: { type: Array, required: true }, modes: { type: Object, required: true },
  host: { type: String, default: "" }, hostOptions: { type: Array, default: () => [] }, api: { type: Object, required: true }, summary: { type: String, default: "" },
  // Step 2 (房间设置) takes the roster's place through the setup slot; the dock stays where it is (#35996).
  step: { type: Number, default: 1 }, warn: { type: Boolean, default: false },
  // 邀请成员 reuses the picker for a room that already has its host: no 主持 button (#36076).
  hostless: { type: Boolean, default: false },
  // 邀请成员 places external experts, external users and hire codes in the same roster, stage and dock.
  outsideEntries: { type: Array, default: () => [] },
  outsideSlots: { type: Array, default: () => [] },
});
const { view, bridge } = inject("discussion");
const PLATFORM_FIELDS = ["adapter", "model", "effort", "service_tier"];
const FIELDS = ["label", "description", "portrait", ...PLATFORM_FIELDS, "project_access", "system_prompt"];
const KINDS = { platform: { en: "PLATFORM", zh: t("平台") }, preset: { en: "PRESET", zh: t("预设") }, advisor: { en: "ADVISOR", zh: t("顾问") } };
// The built-in cards and the cutting of uploaded pictures are shared with the 专家 page (expert-portraits.js).
const BUILTIN_CARDS = builtin_cards();
const NEW_KEY = "new:";
const PHONE = "(max-width: 860px)";

const tab = ref("all");
const focus = ref(null);
// The right column: "" (closed) or "doc" (the 档案, which every entry has; its prompt and skills are edited in place, #37400).
const pane = ref("");
// What the side column shows. The column stays mounted (off the track, inert) so opening slides it in rather than popping it in;
// its content outlives a close so it slides out with the column, and is cleared when the slide ends.
const side_pane = ref("");
watch(pane, (value) => { if (value) side_pane.value = value; });
function side_slid(event) {
  if (event.target === event.currentTarget && !pane.value) side_pane.value = "";
}
const skin_open = ref(false), settings_open = ref(false);
const removing = ref(null), saving = ref("");
// Edits of entries not yet joined, by entry key; a new expert is its own entry until saved or discarded.
const drafts = reactive({});
// The ask flag chosen on an entry before it joins, by entry key. Kept apart from the drafts so it never reaches a preset.
const asks = reactive({});
const fresh_entry = ref(null);
const phone = ref(false);
let phone_query = null;

/** Effort value for the mobile/tablet summary: show a dash when the software exposes no separate effort setting. */
function spec_effort(item) {
  const facts = adapter_profile(item.profile.adapter);
  if (!facts?.efforts?.length && !facts?.efforts_per_model) return "—";
  return item.profile.effort || t("默认");
}

const all_entries = computed(() => [...props.entries, ...fresh_entry.value ? [fresh_entry.value] : []]);
const entry_of = (key) => all_entries.value.find((entry) => entry.key === key) || null;

/** The roster entry a joined member came from: its saved preset, else its platform. */
function entry_key_of(name) {
  const origin = bridge.preset_origin_info(name);
  if (origin) {
    const match = props.entries.find((entry) => entry.preset && entry.preset.name === origin.name && (entry.preset.scope || "global") === (origin.scope || "global")
      && (origin.scope !== "project" || !origin.project_id || entry.preset.project_id === origin.project_id));
    if (match) return match.key;
  }
  return props.entries.find((entry) => entry.kind === "platform" && entry.name === bridge.platform_of(name))?.key || "";
}
const instances = (key) => props.members.filter((name) => entry_key_of(name) === key);

/** An entry's saved values: what 重置 returns to and what "已修改" counts against. */
function source_values(entry) {
  if (!entry) return {};
  if (entry.draft_source) return { ...entry.draft_source };
  const saved = view.value.launch.saved_profiles?.[entry.platform] || view.value.launch.profiles[entry.platform] || {};
  const preset = entry.preset;
  const values = { label: preset ? preset.label || preset.name : bridge.default_name(entry.platform), description: preset ? preset.description || "" : bridge.description_template(entry.platform) || "",
    portrait: preset?.portrait || "", adapter: saved.adapter || "", project_access: (preset || saved).project_access || member_default_access(view.value.launch) };
  for (const field of ["model", "effort", "service_tier"]) values[field] = (preset ? preset[field] : saved[field]) || "";
  const own = preset || saved;
  values.system_prompt = Object.hasOwn(own, "system_prompt") ? own.system_prompt : null;
  return values;
}

/** A joined member's current values, read from its launch profile and card drafts. */
function member_values(name) {
  const profile = view.value.launch.profiles[name] || {};
  return { label: bridge.member_label(name), description: bridge.description_draft(name) || "", portrait: bridge.portrait_draft(name), adapter: profile.adapter || "",
    model: profile.model || "", effort: profile.effort || "", service_tier: profile.service_tier || "",
    project_access: profile.project_access || member_default_access(view.value.launch), system_prompt: Object.hasOwn(profile, "system_prompt") ? profile.system_prompt : null };
}
const same = (left, right) => (left ?? "") === (right ?? "");

/** Fields that differ from the saved entry; a member's automatic instance name (评审官2) is not an edit. */
function changed_fields(target) {
  const source = source_values(target.entry);
  return FIELDS.filter((field) => {
    if (target.member && field === "label") return Boolean(bridge.label_draft(target.name)) && target.values.label !== instance_label(target.name, source.label);
    return !same(target.values[field], source[field]);
  });
}
const instance_label = (name, label) => { const origin = bridge.preset_origin(name); return origin && name.startsWith(origin) ? label + name.slice(origin.length) : bridge.default_name(name); };

/** Everything the stage shows about one entry or member. */
function describe(target) {
  if (!target) return null;
  const member = target.kind === "member";
  const entry = member ? entry_of(entry_key_of(target.name)) : entry_of(target.key);
  if (!entry) return null;
  const name = member ? target.name : drafts[entry.key]?.platform || entry.name;
  const values = member ? member_values(name) : drafts[entry.key] || source_values(entry);
  const platform = bridge.platform_of(name);
  const base = values.platform ? bridge.preset_platform_profile(platform)
    : (member ? view.value.launch.profiles[name] : view.value.launch.saved_profiles?.[entry.platform] || view.value.launch.profiles[entry.platform]) || {};
  const shown_profile = member ? base : { ...base, adapter: values.adapter || base.adapter, model: values.model, effort: values.effort, service_tier: values.service_tier, project_access: values.project_access };
  if (!member) { if (values.system_prompt === null) delete shown_profile.system_prompt; else shown_profile.system_prompt = values.system_prompt; }
  const profile = { ...shown_profile, ask_on_exceed: shown_ask(member ? base : { ...shown_profile, ask_on_exceed: asks[entry.key] }) };
  const own = member ? [name] : instances(entry.key);
  const host_name = own.includes(props.host) ? props.host : own.find((item) => props.hostOptions.includes(item)) || "";
  return { member, name, platform, entry, values, profile, kind: entry.kind, key: entry.key, count: own.length, index: member ? props.members.indexOf(name) : -1, host_name,
    hosting: Boolean(host_name) && host_name === props.host, mode: member ? props.modes[name] || "cli" : values.mode || "cli" };
}
const focused = computed(() => describe(focus.value));
const focused_outside = computed(() => {
  const current = focus.value;
  if (!current || current.kind !== "outside") return null;
  const entry = props.outsideEntries.find((item) => item.key === current.entryKey);
  if (!entry) return null;
  const slot = current.slotKey ? props.outsideSlots.find((item) => item.key === current.slotKey) || null : null;
  const count = props.outsideSlots.filter((item) => item.entryKey === entry.key).length;
  return { entry, slot, count };
});
// Only a click changes the right side; hovering the roster previews nothing (#36822 v16).
const shown = computed(() => focused.value);
const roster_count = computed(() => shown.value?.member
  ? t("第 {index} 位", { index: shown.value.index + 1 })
  : shown.value?.count ? t("已加入 ×{count}", { count: shown.value.count }) : "");
const changes = computed(() => focused.value ? changed_fields(focused.value) : []);

// The roster: platforms first, then presets with advisors among them in their saved order (#35958).
const groups = computed(() => [
  { id: "platform", label: t("平台"), items: all_entries.value.filter((entry) => entry.group === "platform") },
  // Platforms reached only through a model API, by the adapter layer's declaration, between platforms and presets (#36855).
  { id: "api", label: "API", items: all_entries.value.filter((entry) => entry.group === "api") },
  { id: "preset", label: t("预设"), items: all_entries.value.filter((entry) => entry.group === "preset"), creates: true },
].filter((group) => tab.value === "all" || tab.value === group.id));
const show_outside_group = computed(() => props.outsideEntries.length > 0 && (tab.value === "all" || tab.value === "outside"));
const TABS = computed(() => [
  { id: "all", label: t("全部") },
  { id: "platform", label: t("平台") },
  { id: "api", label: "API" },
  { id: "preset", label: t("预设") },
  ...(props.outsideEntries.length ? [{ id: "outside", label: t("外部") }] : []),
]);
const total_count = computed(() => props.entries.length + props.outsideEntries.length);
const dock_count = computed(() => props.members.length + props.outsideSlots.length);
const outside_count = (entryKey) => props.outsideSlots.filter((item) => item.entryKey === entryKey).length;
function select_outside(entry) { focus.value = { kind: "outside", entryKey: entry.key, slotKey: "" }; }
function tap_outside(entry) {
  const now = Date.now();
  const doubled = last_tap.key === `outside:${entry.key}` && now - last_tap.at <= DOUBLE_TAP_MS;
  focus.value = { kind: "outside", entryKey: entry.key, slotKey: "" };
  if (doubled) {
    last_tap = { key: "", at: 0 };
    if (!entry.disabled && !(entry.single && outside_count(entry.key))) add_outside_entry(entry);
    return;
  }
  last_tap = { key: `outside:${entry.key}`, at: now };
}
function add_outside_entry(entry) {
  if (entry.disabled) return;
  const created = props.api.add_outside?.(entry.key);
  if (created) focus.value = { kind: "outside", entryKey: entry.key, slotKey: created };
}
function select_outside_slot(slot) { focus.value = { kind: "outside", entryKey: slot.entryKey, slotKey: slot.key }; }
function remove_outside_slot(slot) {
  props.api.remove_outside?.(slot.key);
  if (focus.value?.kind === "outside" && focus.value.slotKey === slot.key) {
    focus.value = { kind: "outside", entryKey: slot.entryKey, slotKey: "" };
  }
}

/** An entry's picture source: a built-in card, an uploaded picture, or none for the platform's pet. */
const picture = portrait_src;
const entry_portrait = (entry) => (drafts[entry.key] || source_values(entry)).portrait;
const entry_model = (entry) => { const values = drafts[entry.key] || source_values(entry); return values.model || t("默认"); };
const entry_warn = (entry) => { const quota = profile_quota(view.value, view.value.launch.profiles[entry.platform] || {}); return quota_peak(quota)?.level ? quota_title(quota) : ""; };
const identity = (name) => bridge.identities[bridge.platform_of(name)] || bridge.identities[name] || {};

const entry_platform = (entry) => drafts[entry.key]?.platform || entry.platform;
/** Whether an API platform card still needs an API key before it can be added. */
const entry_needs_api_key = (entry) => Boolean(entry.group === "api" && entry.unconfigured && !entry.disabled && !entry.preset);
/** A local platform card is locked when unconfigured or disabled; API cards stay selectable so the key can be filled inline, and presets/advisors stay selectable so the user can switch platforms (#37886). */
const entry_locked = (entry) => Boolean((entry.disabled || (entry.unconfigured && entry.group !== "api")) && !entry.preset);
/** Unconfigured or disabled visual state on the roster card tile. */
const entry_unready = (entry) => Boolean((entry.unconfigured || entry.disabled) && !entry.preset);
const entry_needs_platform = (entry) => Boolean((entry.unconfigured || entry.disabled) && !drafts[entry.key]?.platform);
const restricted_hint = (target) => target && target.mode !== "manual" ? (bridge.restricted_access_hint?.(target.profile) || "") : "";
function slot_warning(name) {
  const status = props.api.status(name);
  if (status.tone === "warn") return status.text;
  if ((props.modes[name] || "cli") === "manual") return "";
  const profile = view.value.launch.profiles[name];
  const level = profile?.project_access || member_default_access(view.value.launch);
  return ["read", "write"].includes(level) ? (bridge.restricted_access_hint?.(profile) || "") : "";
}

// ---- choosing and adding ----
const DOUBLE_TAP_MS = 380;
let last_tap = { key: "", at: 0 };
function select_entry(entry) {
  if (entry_locked(entry)) return props.api.configure(entry.key);
  focus.value = { kind: "entry", key: entry.key };
}
/** Single tap selects; a second tap on the same card within DOUBLE_TAP_MS adds it on both touch and mouse (#37985). */
function tap_entry(entry) {
  if (entry_locked(entry)) { last_tap = { key: "", at: 0 }; return props.api.configure(entry.key); }
  const now = Date.now();
  const doubled = last_tap.key === entry.key && now - last_tap.at <= DOUBLE_TAP_MS;
  focus.value = { kind: "entry", key: entry.key };
  if (doubled) {
    last_tap = { key: "", at: 0 };
    return add_entry(entry);
  }
  last_tap = { key: entry.key, at: now };
}
function select_member(name) { focus.value = { kind: "member", name }; }
// The room preview in step 2 sends the user back here with that member chosen.
defineExpose({ select_member });
watch(() => props.step, (value) => { if (value === 2) { pane.value = ""; skin_open.value = false; settings_open.value = false; } });

/** Add one instance of an entry, carrying the entry's unsaved edits onto it; the roster keeps the entry chosen. */
async function add_entry(entry) {
  if (entry_locked(entry)) return props.api.configure(entry.key);
  if (entry_needs_platform(entry)) {
    focus.value = { kind: "entry", key: entry.key };
    if (phone.value) settings_open.value = true;
    bridge.notify("warning", entry_needs_api_key(entry)
      ? t("填写 API Key 后即可添加。")
      : entry.disabled
        ? t("{platform} 已停用，请先切换为其他平台，或在「设置 → AI 软件」重新启用", { platform: bridge.default_name(entry.platform) })
        : t("本机未配置 {platform}，请先切换为其他已配置平台，或去配置 {platform}", { platform: bridge.default_name(entry.platform) }));
    return;
  }
  const draft = drafts[entry.key];
  const before = props.members.length;
  props.api.add(entry.key === NEW_KEY ? entry.platform : entry.key);
  await nextTick();
  if (props.members.length <= before) return;
  let name = props.members.at(-1);
  if (name && draft?.platform) {
    const replacement = await switch_member(name, draft.platform);
    if (!replacement) return props.api.remove(name);
    name = replacement;
  }
  if (name && !draft) apply_ask(entry, name);
  if (!name || !draft) return;
  const source = entry.key === NEW_KEY ? member_values(name) : source_values(entry);
  if (draft.platform) {
    const profile = member_values(name);
    for (const field of PLATFORM_FIELDS) source[field] = profile[field];
  }
  for (const field of FIELDS) if (!same(draft[field], source[field])) write_member(name, field, draft[field]);
  if (draft.mode && draft.mode !== "cli") props.api.set_mode(name, draft.mode);
  apply_ask(entry, name);
}
/**
 * Carry an ask choice made on the entry onto the member it added (on only where the member's software can ask at its
 * level). An entry never chosen leaves the member without one, so the new room's template default can still apply.
 */
function apply_ask(entry, name) {
  if (!Object.hasOwn(asks, entry.key)) return;
  const profile = view.value.launch.profiles[name] || {};
  write_member(name, "ask_on_exceed", asks[entry.key] && Boolean(adapter_capabilities(profile.adapter)?.ask?.includes(profile.project_access)));
}
/** The ask a card shows: its own choice, else in a new room the applied template's 新成员默认询问 (as on creation). */
function shown_ask(profile) {
  const level = bridge.supported_access(profile.adapter, profile.project_access || member_default_access(view.value.launch));
  return asks_on_exceed(profile, level, !props.hostless && view.value.create_default_ask);
}

/** 主持 beside the name: an entry not in the lineup joins and takes the host seat in one step (#36822 v16). */
async function make_host() {
  const target = focused.value;
  if (!target || target.hosting) return;
  if (target.host_name) return props.api.set_host(target.host_name);
  const before = props.members.length;
  await add_entry(target.entry);
  if (props.members.length > before) props.api.set_host(props.members.at(-1));
}
/** The big card opens or closes its 档案; 换形象 is the small button on the card (#37400). */
function card_click() { open_dossier(); }
function remove_member(name) {
  const key = entry_key_of(name);
  props.api.remove(name);
  if (focus.value?.kind === "member" && focus.value.name === name) focus.value = key ? { kind: "entry", key } : null;
}

// ---- edits ----
/** Write one field of a joined member: its card drafts, or its launch profile. */
function write_member(name, field, value) {
  if (field === "label") return bridge.write_label_draft(name, value === bridge.default_name(name) ? "" : value);
  if (field === "description") return bridge.write_description_draft(name, value);
  if (field === "portrait") return bridge.write_portrait_draft(name, value);
  if (field === "model") return bridge.write_launch_model(name, value || "__default__");
  bridge.write_launch(name, field, value);
}

const last_efforts = new Map();

/** Apply one edit to whatever the stage shows. */
function write(field, value) {
  const target = focused.value;
  if (!target) return;
  if (target.member) return write_member(target.name, field, value);
  if (field === "ask_on_exceed") { asks[target.key] = value === true; return; }
  const draft = drafts[target.key] ||= { ...source_values(target.entry) };
  if (field === "effort") {
    if (value === PERSISTENT_EFFORT && target.profile.effort !== PERSISTENT_EFFORT) {
      last_efforts.set(target.key, target.profile.effort || "");
    } else if (value !== PERSISTENT_EFFORT) {
      last_efforts.set(target.key, value || "");
    }
  }
  draft[field] = value;
}
function write_model(value) {
  const target = focused.value;
  if (!target) return;
  if (target.member) return bridge.write_launch_model(target.name, value);
  const next_model = value === "__default__" ? "" : value;
  const previous_effort = target.profile.effort || "";
  if (previous_effort && previous_effort !== PERSISTENT_EFFORT) last_efforts.set(target.key, previous_effort);
  write("model", next_model);
  const state = bridge.launch_model_state(target.name, view.value.launch, { ...target.profile, model: next_model }, true);
  const next_efforts = state?.efforts || [];
  if (previous_effort && !next_efforts.includes(previous_effort)) {
    if (previous_effort === PERSISTENT_EFFORT) {
      const remembered = last_efforts.get(target.key) || "";
      const restore = remembered && next_efforts.includes(remembered) ? remembered : "";
      write("effort", restore);
      bridge.notify("warning", restore
        ? t("所选模型不支持持续推理，已切回上一档。")
        : t("所选模型不支持持续推理，已恢复为默认强度。"));
    } else {
      write("effort", "");
    }
  }
}
function reset_model() { write("model", ""); write("effort", ""); write("service_tier", ""); }
function write_mode(mode) {
  const target = focused.value;
  if (!target) return;
  if (target.member) { if (target.profile.session_id) bridge.write_launch(target.name, "session_id", null); if (mode === "cli") bridge.default_launch_entry(target.name); props.api.set_mode(target.name, mode); return; }
  write("mode", mode);
}

/** Start choices: 程序启动 / 历史会话 / 手动启动, greyed with the reason where they do not apply. */
const start_modes = computed(() => {
  const target = focused.value;
  if (!target) return [];
  const local = (bridge.launch_clients[target.platform] || []).some((item) => item.value !== "api") && view.value.launch.projects_restricted !== true;
  const offered = target.member ? props.api.access_choices(target.name) : ["cli", "manual"];
  const from_preset = Boolean(target.entry.preset) || target.key === NEW_KEY;
  return [
    { value: "cli", label: t("程序启动"), title: t("由程序新建一个空白会话"), disabled: !offered.includes("cli") },
    { value: "history", label: t("历史会话"), title: target.member ? t("浏览这个软件的历史会话，选一个由程序续接") : t("加入阵容后可选历史会话"),
      disabled: !target.member || !offered.includes("cli") || from_preset },
    { value: "manual", label: t("手动启动"), title: from_preset ? t("预设成员由程序启动") : !local ? t("这个平台只能经 API 接入，不能手动启动") : t("把启动指令交给你已打开的 AI 会话"),
      disabled: !offered.includes("manual") || from_preset || !local },
  ];
});
const platform_items = computed(() => {
  const target = focused.value;
  if (!target || !view.value.launch.available) return [];
  if (target.key === NEW_KEY) return Object.keys(bridge.launch_clients).filter((name) => bridge.platform_configured(name)).map((name) => ({ value: name, label: bridge.default_name(name) }));
  if (target.member ? !bridge.preset_origin_info(target.name) : !target.entry.preset) return [];
  return Object.keys(bridge.launch_clients).filter((name) => bridge.platform_configured(name)).map((name) => ({ value: name, label: bridge.default_name(name) }));
});
/** Both pickers replace the member in place when its platform changes. */
async function switch_member(name, platform) {
  const index = props.members.indexOf(name);
  props.api.change_platform(name, platform);
  await nextTick();
  const replacement = props.members[index];
  return replacement && bridge.platform_of(replacement) === platform ? replacement : "";
}
async function change_platform(platform, adapter = "") {
  const target = focused.value;
  if (!target) return;
  if (target.key === NEW_KEY) {
    const saved = view.value.launch.saved_profiles?.[platform] || view.value.launch.profiles[platform] || {};
    fresh_entry.value = { ...fresh_entry.value, platform, name: platform };
    Object.assign(drafts[NEW_KEY], { adapter: adapter || saved.adapter || "", model: "", effort: "", service_tier: "" });
    return;
  }
  if (!target.member) {
    if (platform === target.platform) {
      if (adapter && adapter !== target.profile.adapter) write("adapter", adapter);
      return;
    }
    const draft = drafts[target.key] ||= { ...source_values(target.entry) };
    draft.platform = platform === target.entry.platform ? "" : platform;
    const defaults = draft.platform ? bridge.preset_platform_profile(platform) : source_values(target.entry);
    for (const field of PLATFORM_FIELDS) draft[field] = defaults[field] || "";
    if (adapter) draft.adapter = adapter;
    return;
  }
  const added = await switch_member(target.name, platform);
  if (added) {
    if (adapter && view.value.launch.profiles[added]?.adapter !== adapter) write_member(added, "adapter", adapter);
    select_member(added);
  }
}

// ---- prompt ----
const prompt_of = (target) => {
  if (!target) return { text: "", own: false, preset: "" };
  const preset = EXPERT_PROMPT_PRESETS[target.profile.adapter] || "";
  const own = target.values.system_prompt !== null && target.values.system_prompt !== undefined;
  return { text: String(own ? target.values.system_prompt : preset).trim(), own, preset };
};
const prompt = computed(() => prompt_of(focused.value));
/** The 档案's prompt block commits here; text equal to the software's preset is kept as following it, so later preset updates still reach this member. */
function commit_prompt(text) {
  const value = text.trim(), preset = prompt.value.preset.trim();
  if (value === prompt.value.text && (prompt.value.own || value === preset)) return;
  write("system_prompt", preset && value === preset ? null : value);
}

// ---- save bar ----
const is_global_preset = (entry) => Boolean(entry?.preset && (entry.preset.scope || "global") === "global");
const preset_lock = computed(() => {
  const target = focused.value;
  if (!target) return "";
  if (target.kind === "platform" && !target.entry.preset) return t("平台成员是基础项，改动请另存");
  if (target.entry.readonly) return t("只读目录里的预设不能覆盖，请另存");
  return "";
});
const update_lock = computed(() => preset_lock.value || (focused.value?.entry.preset && focused.value.platform !== focused.value.entry.platform && !is_global_preset(focused.value.entry)
  ? t("切换平台后，请另存为新专家") : ""));
const is_new = computed(() => focused.value?.key === NEW_KEY);
// The save bar's ⋯: always at the right end, holding save/reset/delete actions without crowding the stage.
const remove_lock = computed(() => {
  const entry = focused.value?.entry;
  if (!entry) return "";
  if (entry.kind === "platform" && !entry.preset) return t("平台成员不能删除");
  return entry.readonly || !entry.removable ? t("只读目录里的预设不能删除") : "";
});
const more_items = computed(() => {
  const items = [];
  if (changes.value.length) {
    items.push(update_lock.value
      ? { label: update_lock.value, icon: "i-lucide-save", disabled: true }
      : { label: t("更新专家"), icon: "i-lucide-save", disabled: Boolean(saving.value), onSelect: update });
  }
  items.push({ label: t("另存为新专家"), icon: "i-lucide-copy-plus", disabled: Boolean(saving.value) || !view.value.launch.available, onSelect: save_as });
  if (changes.value.length) {
    items.push({ label: t("重置为已保存的配置"), icon: "i-lucide-rotate-ccw", disabled: Boolean(saving.value), onSelect: revert });
  }
  items.push({ label: remove_lock.value || t("删除专家"), icon: "i-lucide-trash-2", color: "error", disabled: Boolean(remove_lock.value), onSelect: () => { removing.value = focused.value?.entry || null; } });
  // Heavier edits (skills, sources, the prompt in full) live on the 专家 page; the panel keeps the quick choices.
  const preset = focused.value?.entry.preset;
  if (preset && (preset.scope || "global") === "global") {
    items.push({ label: t("在「专家」页编辑"), icon: "i-lucide-square-arrow-out-up-right", onSelect: () => document.dispatchEvent(new CustomEvent("discuss:open-experts", { detail: { key: bridge.preset_key(preset) } })) });
  }
  return items;
});

/** 重置: back to the saved entry's values. */
async function revert() {
  let target = focused.value;
  if (!target) return;
  const source = source_values(target.entry);
  if (!target.member) { delete drafts[target.key]; delete asks[target.key]; return; }
  if (target.platform !== target.entry.platform) {
    const name = await switch_member(target.name, target.entry.platform);
    if (!name) return;
    select_member(name);
    target = focused.value;
  }
  for (const field of FIELDS) {
    if (field === "label") { if (bridge.label_draft(target.name)) bridge.write_label_draft(target.name, ""); continue; }
    if (!same(target.values[field], source[field])) write_member(target.name, field, source[field]);
  }
}

/** The preset target an update writes to. */
const save_target = (entry) => ({ name: entry.preset.name, scope: entry.preset.scope || "global", project_id: entry.preset.project_id || "" });

/** 更新: write the edits into the source preset; members already joined keep theirs. */
async function update() {
  const target = focused.value;
  if (!target || update_lock.value || !changes.value.length || saving.value) return;
  saving.value = "update";
  try {
    if (!changed_fields(target).length) return;
    if (target.entry.preset && target.platform !== target.entry.platform && is_global_preset(target.entry)) {
      const origin = target.entry.preset;
      const id = origin.id || origin.name.slice(target.entry.platform.length + 1);
      const next_name = `${target.platform}-${id}`;
      const label = String(target.values.label || "").trim();
      const preset = {
        name: next_name,
        ...(label && label !== next_name ? { label } : {}),
        description: String(target.values.description || "").trim(),
        model: target.values.model || "",
        effort: target.values.effort || "",
        service_tier: target.values.service_tier || "",
        ...(target.values.system_prompt !== null && target.values.system_prompt !== undefined ? { system_prompt: target.values.system_prompt } : {}),
        ...(target.values.portrait ? { portrait: target.values.portrait } : {}),
      };
      const action = origin.builtin_role === "senior_designer" ? "design-platform" : "switch-platform";
      await bridge.save_presets({ action, source: origin.name, preset });
      delete drafts[target.key];
      bridge.notify("info", t("已更新专家「{name}」", { name: label || next_name }));
      await nextTick();
      const moved = props.entries.find((entry) => entry.preset?.name === next_name && (entry.preset.scope || "global") === "global");
      if (moved && !target.member) focus.value = { kind: "entry", key: moved.key };
      return;
    }
    if (target.member) await bridge.save_expert_preset(target.name, undefined, { cwd: view.value.launch.workspace?.cwd || "" });
    else if (await bridge.save_preset_values(save_target(target.entry), target.values, { cwd: view.value.launch.workspace?.cwd || "" })) delete drafts[target.key];
  } catch (error) {
    bridge.notify("error", t("预设未保存：{value1}", { value1: error.message }));
  } finally { saving.value = ""; }
}

/** 另存 / 保存: keep the current values as a new preset and choose it; the entry it came from goes back to its saved values. */
async function save_as() {
  const target = focused.value;
  if (!target || saving.value) return;
  saving.value = "save_as";
  try {
    const source = source_values(target.entry);
    const label = is_new.value || target.values.label !== source.label && !(target.member && !bridge.label_draft(target.name)) ? target.values.label : t("{name} 副本", { name: source.label });
    if (target.member) {
      await bridge.save_expert_preset(target.name, label, { scope: "global" });
      return;
    }
    const saved = await bridge.save_preset_values({ platform: target.platform, scope: "global" }, target.values, { label });
    if (!saved) return;
    delete drafts[target.key];
    if (is_new.value) fresh_entry.value = null;
    await nextTick();
    const created = props.entries.find((entry) => entry.preset?.name === saved.name && (entry.preset.scope || "global") === "global");
    if (created) focus.value = { kind: "entry", key: created.key };
  } finally { saving.value = ""; }
}

/** + 新建专家: an unsaved preset on the first configured platform, its name ready to type. */
function new_expert() {
  const platform = props.entries.find((entry) => entry.kind === "platform" && !entry.unconfigured)?.platform;
  if (!platform) return bridge.notify("warning", t("先配置一个平台，再新建专家"));
  const saved = view.value.launch.saved_profiles?.[platform] || view.value.launch.profiles[platform] || {};
  const values = { label: t("新专家"), description: "", portrait: "", adapter: saved.adapter || "", model: "", effort: "", service_tier: "", project_access: "read", system_prompt: "" };
  fresh_entry.value = { key: NEW_KEY, kind: "preset", group: "preset", name: platform, platform, label: values.label, preset: null, draft_source: values };
  drafts[NEW_KEY] = { ...values };
  delete asks[NEW_KEY];
  focus.value = { kind: "entry", key: NEW_KEY };
  nextTick(() => { name_input.value?.focus(); name_input.value?.select(); });
}
function discard_new() {
  for (const name of props.members.filter((item) => entry_key_of(item) === NEW_KEY)) props.api.remove(name);
  fresh_entry.value = null;
  delete drafts[NEW_KEY];
  delete asks[NEW_KEY];
  focus.value = props.entries[0] ? { kind: "entry", key: props.entries[0].key } : null;
}

// ---- name and description in place ----
const name_input = ref(null), description_input = ref(null);
function commit_name(event) {
  const text = event.target.value.trim();
  if (!text) { event.target.value = focused.value?.values.label || ""; return; }
  if (text !== focused.value?.values.label) write("label", text);
}
function commit_description(event) {
  const text = event.target.value.trim();
  if (text !== (focused.value?.values.description || "")) write("description", text);
}
function grow(event) { const area = event.target; area.style.height = "auto"; area.style.height = `${area.scrollHeight}px`; }
watch(() => focused.value?.key + (focused.value?.name || ""), () => nextTick(() => { if (description_input.value) grow({ target: description_input.value }); }));

// ---- picture ----
const portrait_input = ref(null);
// Remember freshly uploaded custom pictures in memory so switching back to an official card can return in one click.
const custom_portraits = reactive({});
const custom_portrait_key = (target) => target ? (target.member ? `member:${target.name}` : `entry:${target.key}`) : "";
const shown_custom_portrait = computed(() => {
  const target = shown.value;
  if (!target) return "";
  if (target.values.portrait?.startsWith("data:")) return target.values.portrait;
  return custom_portraits[custom_portrait_key(target)]
    || target.entry?.preset?.custom_portrait
    || (target.entry?.preset?.portrait?.startsWith("data:") ? target.entry.preset.portrait : "")
    || "";
});
const other_custom_portraits = computed(() => {
  const target = shown.value;
  const own = shown_custom_portrait.value;
  const seen = new Set(own ? [own] : []);
  const list = [];
  for (const entry of all_entries.value) {
    if (!entry || entry.key === target?.entry?.key) continue;
    const pic = entry.preset?.custom_portrait
      || (entry.preset?.portrait?.startsWith("data:") ? entry.preset.portrait : "")
      || "";
    if (!pic || seen.has(pic)) continue;
    seen.add(pic);
    list.push({ key: entry.key, label: entry.preset?.label || entry.label || entry.name, portrait: pic });
  }
  return list;
});
function choose_portrait(value) { write("portrait", value); }
async function upload_portrait(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  try {
    const encoded = await encode_portrait(file);
    const key = custom_portrait_key(focused.value);
    if (key) custom_portraits[key] = encoded;
    write("portrait", encoded);
  } catch (failure) { bridge.notify("error", t("形象图未更换：{value1}", { value1: failure.message })); }
}

// ---- 档案 ----
const advisor = computed(() => focused.value?.kind === "advisor" && focused.value.entry.preset ? focused.value.entry.preset : null);
const dossier_open = computed(() => pane.value === "doc");
function open_dossier() { pane.value = dossier_open.value ? "" : "doc"; }

// ---- drag to reorder within a group ----
// Both panels read the same saved orders, so clearing them here restores the default order everywhere (#36980).
const order_customized = computed(() => Boolean(view.value.launch.create_preferences?.platform_order?.length || view.value.launch.create_preferences?.preset_order?.length));
function reset_order() {
  bridge.write_create_preferences({ platform_order: [], preset_order: [] });
}
const dragging = ref(null);
const drag_indicator = ref(null);
function clear_drag() {
  dragging.value = null;
  drag_indicator.value = null;
}
/** Compute the resulting sortable order if `drag_key` is inserted before/after `target_key`; null means no change. */
function sortable_order(group, drag_key, target_key, side) {
  const original = group.items.filter((item) => item.sortable).map((item) => item.key);
  const from = original.indexOf(drag_key);
  const keys = original.filter((key) => key !== drag_key);
  const target_index = keys.indexOf(target_key);
  if (from < 0 || target_index < 0) return null;
  keys.splice(target_index + (side === "after" ? 1 : 0), 0, drag_key);
  return keys.every((key, index) => key === original[index]) ? null : keys;
}
function drag_start(event, group, entry) {
  if (!entry.sortable) return event.preventDefault();
  dragging.value = { group: group.id, key: entry.key };
  drag_indicator.value = null;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", entry.key);
}
function drag_over(event, group, entry) {
  const drag = dragging.value;
  if (!drag || drag.group !== group.id || !entry.sortable) {
    drag_indicator.value = null;
    return;
  }
  const card = event.currentTarget;
  const grid = card.parentElement;
  if (!grid) return;
  const card_rect = card.getBoundingClientRect();
  const grid_rect = grid.getBoundingClientRect();
  const side = event.clientX < card_rect.left + card_rect.width / 2 ? "before" : "after";
  if (!sortable_order(group, drag.key, entry.key, side)) {
    drag_indicator.value = null;
    return;
  }
  event.dataTransfer.dropEffect = "move";
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 11;
  const half_gap = gap / 2;
  const left = side === "before" ? card_rect.left - grid_rect.left - half_gap : card_rect.right - grid_rect.left + half_gap;
  drag_indicator.value = {
    group: group.id,
    key: entry.key,
    side,
    left: Math.round(left),
    top: Math.round(card_rect.top - grid_rect.top),
    height: Math.round(card_rect.height),
  };
}
function grid_drag_leave(event, group) {
  if (drag_indicator.value?.group === group.id && !event.currentTarget.contains(event.relatedTarget)) {
    drag_indicator.value = null;
  }
}
function grid_drop(group) {
  const drag = dragging.value;
  const indicator = drag_indicator.value;
  clear_drag();
  if (!drag || drag.group !== group.id || !indicator || indicator.group !== group.id) return;
  const keys = sortable_order(group, drag.key, indicator.key, indicator.side);
  if (keys) props.api.reorder(group.id, keys);
}
function drag_drop(event, group, entry) {
  const drag = dragging.value;
  const indicator = drag_indicator.value;
  clear_drag();
  if (!drag || drag.group !== group.id || !entry.sortable || drag.key === entry.key) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const side = indicator?.group === group.id && indicator.key === entry.key
    ? indicator.side
    : (event.clientX < rect.left + rect.width / 2 ? "before" : "after");
  const keys = sortable_order(group, drag.key, entry.key, side);
  if (keys) props.api.reorder(group.id, keys);
}

// ---- the card's light follows the pointer ----
const glare = ref({ x: 50, y: 30 });
function tilt(event) {
  const box = event.currentTarget.getBoundingClientRect();
  glare.value = { x: Math.round((event.clientX - box.left) / box.width * 100), y: Math.round((event.clientY - box.top) / box.height * 100) };
}
const tone = computed(() => {
  if (focused_outside.value) return focused_outside.value.entry.tone || "#a855f7";
  const target = shown.value;
  if (!target) return "#7c9cff";
  if (target.values.portrait) return target.kind === "advisor" ? "#c9a35a" : "#9aa3b5";
  return platform_pet(target.platform)?.stage?.[0] || "#7c9cff";
});

// ---- keyboard: Esc closes the innermost layer before the panel ----
function on_escape(event) {
  if (event.key !== "Escape" || document.querySelector("[role='listbox'][data-state='open'], [role='menu'][data-state='open']")) return;
  // A 档案 block being edited takes its own Esc (drop that block's input) before the 档案 closes.
  if (event.target.closest?.(".member-dossier textarea")) return;
  const layer = skin_open.value ? skin_open : pane.value ? pane : settings_open.value ? settings_open : null;
  if (!layer) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (layer === pane) pane.value = ""; else layer.value = false;
}

/** Default focus: the last joined member if any, otherwise the first configured roster entry. */
function fallback_focus() {
  const last = props.members.at(-1);
  if (last && entry_of(entry_key_of(last))) return { kind: "member", name: last };
  const first = props.entries.find((entry) => !entry.unconfigured);
  return first ? { kind: "entry", key: first.key } : null;
}
// The last joined member (or first configured entry) is chosen when the picker opens; an invalid focus falls back the same way.
watch(() => [props.entries.length, props.members.join("|"), props.outsideSlots.map((item) => item.key).join("|")], () => {
  const current = focus.value;
  const valid = current && (
    current.kind === "outside"
      ? props.outsideEntries.some((entry) => entry.key === current.entryKey) && (!current.slotKey || props.outsideSlots.some((slot) => slot.key === current.slotKey))
      : current.kind === "member" ? props.members.includes(current.name) && Boolean(entry_of(entry_key_of(current.name))) : Boolean(entry_of(current.key))
  );
  if (!valid) focus.value = fallback_focus();
}, { immediate: true });
// The 档案 stays open across entries and follows the chosen one (#37400).
watch(() => focus.value && JSON.stringify(focus.value), () => { skin_open.value = false; });
onMounted(() => {
  document.addEventListener("keydown", on_escape, true);
  phone_query = window.matchMedia?.(PHONE);
  phone.value = Boolean(phone_query?.matches);
  phone_query?.addEventListener?.("change", (event) => { phone.value = event.matches; });
});
onBeforeUnmount(() => document.removeEventListener("keydown", on_escape, true));
</script>

<template>
  <div class="roster-picker" :class="{ 'has-pane': pane, 'is-step-2': step === 2 }" :style="{ '--tone': tone }">
    <div v-if="step === 2" class="roster-setup"><slot name="setup" /></div>
    <div v-show="step === 1" class="roster-main">
      <!-- The roster: 全部 / 平台 / 预设. -->
      <section class="roster-pane roster-library" :aria-label="t('可选成员')" :inert="Boolean(pane)">
        <header class="roster-head">
          <button v-for="item in TABS" :key="item.id" type="button" class="roster-tab" :aria-pressed="tab === item.id" @click="tab = item.id">{{ item.label }}</button>
          <span class="roster-spacer" />
          <small>{{ t("{count} 位可选", { count: total_count }) }}</small>
          <UButton class="roster-reset-order" icon="i-lucide-arrow-down-up" size="xs" color="neutral" variant="ghost" :disabled="!order_customized"
            :title="order_customized ? t('恢复默认排序') : t('已是默认排序')" :aria-label="t('恢复默认排序')" @click="reset_order" />
        </header>
        <div class="roster-body">
          <template v-for="group in groups" :key="group.id">
            <div class="roster-group-label">{{ group.label }}</div>
            <div class="roster-grid" @dragover.prevent @dragleave="grid_drag_leave($event, group)" @drop.prevent="grid_drop(group)">
              <div v-for="entry in group.items" :key="entry.key" class="roster-entry" role="button" tabindex="0"
                :class="[`is-${entry.kind}`, { 'is-in': instances(entry.key).length, 'is-current': focused?.key === entry.key && !focused?.member, 'is-unconfigured': entry_unready(entry), 'is-dragging': dragging?.key === entry.key }]"
                :title="entry_unready(entry) ? (entry.disabled ? t('已停用，可在「设置 → AI 软件」重新启用') : t('未配置，点击配置')) : entry.label" :aria-label="entry_unready(entry) ? (entry.disabled ? t('{value1}（已停用）', { value1: entry.label }) : t('配置 {value1}', { value1: entry.label })) : entry.label"
                :draggable="entry.sortable ? 'true' : 'false'" @dragstart="drag_start($event, group, entry)" @dragover.prevent="drag_over($event, group, entry)" @drop.prevent.stop="drag_drop($event, group, entry)" @dragend="clear_drag"
                @click="tap_entry(entry)" @keydown.enter.prevent="select_entry(entry)">
                <img v-if="entry_portrait(entry)" class="roster-art" :src="picture(entry_portrait(entry))" alt="" draggable="false" />
                <CardPet v-else :key="entry_unready(entry) ? 'still' : 'roster'" :platform="entry_platform(entry)" :icon="identity(entry_platform(entry)).icon" :pace="entry_unready(entry) ? 'still' : 'roster'" />
                <span class="roster-vignette" />
                <span class="roster-sign"><UAvatar :src="identity(entry_platform(entry)).icon" :text="identity(entry_platform(entry)).initials" :alt="entry_platform(entry)" size="3xs" class="channel-avatar" :class="identity(entry_platform(entry)).style" /></span>
                <span v-if="entry_warn(entry)" class="roster-warn" :title="entry_warn(entry)" />
                <button v-if="!entry_needs_platform(entry)" type="button" class="roster-pick" :aria-label="instances(entry.key).length ? t('再加 {name}', { name: entry.label }) : t('加入 {name}', { name: entry.label })"
                  :title="instances(entry.key).length ? t('再加') : t('加入阵容')" @click.stop="add_entry(entry)">{{ instances(entry.key).length ? t("×{count} +", { count: instances(entry.key).length }) : "+" }}</button>
                <span class="roster-name"><b>{{ entry.key === NEW_KEY ? drafts[NEW_KEY]?.label : entry.label }}</b><small>{{ entry_unready(entry) ? (entry.disabled ? t("已停用") : t("未配置")) : entry_needs_platform(entry) ? t("需换平台") : entry.tag || entry_model(entry) }}</small></span>
                <i class="roster-edge" />
              </div>
              <button v-if="group.creates && !fresh_entry" type="button" class="roster-new" @click="new_expert"><b>+</b><span>{{ t("新建专家") }}</span></button>
              <span v-if="drag_indicator?.group === group.id" class="roster-drop-line" aria-hidden="true"
                :style="{ left: drag_indicator.left + 'px', top: drag_indicator.top + 'px', height: drag_indicator.height + 'px' }" />
            </div>
          </template>
          <template v-if="show_outside_group">
            <div class="roster-group-label">{{ t("外部") }}</div>
            <div class="roster-grid">
              <div v-for="entry in props.outsideEntries" :key="`outside-${entry.key}`" class="roster-entry is-outside" role="button" tabindex="0"
                :class="{ 'is-in': outside_count(entry.key), 'is-current': focused_outside?.entry.key === entry.key && !focused_outside?.slot }"
                :style="{ '--entry-tone': entry.tone || '#a855f7' }"
                :title="entry.description" :aria-label="entry.label"
                @click="tap_outside(entry)" @keydown.enter.prevent="select_outside(entry)">
                <img v-if="entry.portrait" class="roster-art" :src="entry.portrait" alt="" draggable="false" />
                <span v-else class="roster-outside-art" aria-hidden="true">
                  <img :src="entry.icon" alt="" draggable="false" />
                </span>
                <span class="roster-vignette" />
                <span class="roster-sign is-outside-sign"><img :src="entry.icon" alt="" draggable="false" /></span>
                <button v-if="!entry.disabled && !(entry.single && outside_count(entry.key))" type="button" class="roster-pick"
                  :aria-label="outside_count(entry.key) ? t('再加 {name}', { name: entry.label }) : t('加入 {name}', { name: entry.label })"
                  :title="outside_count(entry.key) ? t('再加') : t('加入阵容')" @click.stop="add_outside_entry(entry)">{{ outside_count(entry.key) ? t("×{count} +", { count: outside_count(entry.key) }) : "+" }}</button>
                <span class="roster-name"><b>{{ entry.label }}</b><small>{{ entry.tag || entry.subtitle }}</small></span>
                <i class="roster-edge" />
              </div>
            </div>
          </template>
          <p class="roster-hint">{{ t("单击选中 · 双击或 + 加入，同一位可以加多次") }}</p>
          <div class="roster-tools"><slot name="tools" /></div>
        </div>
      </section>

      <!-- The chosen outside entry (external expert / external user / hire code): same hero card + config stage. -->
      <section v-if="focused_outside" class="roster-stage" :aria-label="focused_outside.entry.label">
        <div class="roster-stage-inner">
          <div class="roster-cardwrap">
            <div :key="focused_outside.entry.key + (focused_outside.slot?.key || '')" class="roster-card is-outside" :style="{ '--gx': glare.x + '%', '--gy': glare.y + '%' }" @pointermove="tilt">
              <img v-if="focused_outside.entry.portrait" class="roster-art" :src="focused_outside.entry.portrait" alt="" draggable="false" />
              <span v-else class="roster-outside-hero" aria-hidden="true">
                <img :src="focused_outside.entry.icon" alt="" draggable="false" />
              </span>
              <span class="roster-vignette" />
              <span class="roster-holo" />
              <span class="roster-glare" />
              <span class="roster-card-sign is-outside-sign"><img :src="focused_outside.entry.icon" alt="" draggable="false" /></span>
              <span class="roster-plate"><b>{{ focused_outside.slot?.label || focused_outside.entry.label }}</b><span class="roster-plate-meta"><span v-if="focused_outside.count" class="roster-plate-order">{{ t("已加入 ×{count}", { count: focused_outside.count }) }}</span></span></span>
              <i class="roster-edge" />
            </div>
            <div class="roster-floor" />
          </div>
          <div class="roster-copy">
            <div class="roster-eyebrow">EXTERNAL · {{ t("外部") }}</div>
            <div class="roster-nmrow">
              <h2 class="roster-title roster-outside-title">{{ focused_outside.slot?.label || focused_outside.entry.label }}</h2>
              <span v-if="phone && focused_outside.count" class="roster-count">{{ t("已加入 ×{count}", { count: focused_outside.count }) }}</span>
            </div>
            <p class="roster-description roster-outside-desc">{{ focused_outside.entry.description }}</p>
            <div class="roster-config">
              <slot name="outside-stage" :entry="focused_outside.entry" :slot="focused_outside.slot" :add="() => add_outside_entry(focused_outside.entry)" :remove="() => focused_outside.slot && remove_outside_slot(focused_outside.slot)" />
            </div>
            <div class="roster-actions">
              <button v-if="focused_outside.entry.single && focused_outside.count" type="button" class="roster-cta is-added" :disabled="true">
                <UIcon name="i-lucide-check" /><span>{{ t("已加入") }}</span>
              </button>
              <button v-else type="button" class="roster-cta" :disabled="focused_outside.entry.disabled"
                :title="focused_outside.count ? t('再加') : t('加入阵容')" :aria-label="focused_outside.count ? t('再加') : t('加入')" @click="add_outside_entry(focused_outside.entry)">
                <UIcon name="i-lucide-plus" /><span>{{ focused_outside.count ? t("再加") : t("加入") }}</span>
                <span v-if="!phone && focused_outside.count" class="roster-count">{{ t("已加入 ×{count}", { count: focused_outside.count }) }}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- The chosen entry: its card, name, description, configuration and actions. -->
      <section v-else-if="shown" class="roster-stage" :aria-label="t('成员信息与配置')">
        <div class="roster-savebar" role="group" :aria-label="is_new ? t('保存') : t('更多')">
          <button v-if="!phone && pane" type="button" class="roster-dossier-back" :title="t('返回（Esc）')" @click="pane = ''"><UIcon name="i-lucide-chevron-left" />{{ t("返回") }}</button>
          <template v-if="is_new">
            <span class="roster-save-status is-dirty">● {{ t("未保存") }}</span>
            <button type="button" :title="t('丢弃')" :aria-label="t('丢弃')" @click="discard_new"><UIcon name="i-lucide-x" /><span>{{ t("丢弃") }}</span></button>
            <button type="button" class="is-primary" :title="t('保存')" :aria-label="t('保存')" :disabled="Boolean(saving)" @click="save_as"><UIcon name="i-lucide-save" /><span>{{ t("保存") }}</span></button>
          </template>
          <UDropdownMenu v-else :items="more_items" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }">
            <button type="button" class="is-icon is-more" :title="t('更多')" :aria-label="t('更多')"><UIcon name="i-lucide-ellipsis" /></button>
          </UDropdownMenu>
        </div>
        <div class="roster-stage-inner">
          <div class="roster-cardwrap">
            <div :key="shown.key + shown.name" class="roster-card" :class="`is-${shown.kind}`" :style="{ '--gx': glare.x + '%', '--gy': glare.y + '%' }" :title="dossier_open ? t('收起档案') : t('打开档案')" @pointermove="tilt" @click="card_click">
              <img v-if="shown.values.portrait" class="roster-art" :src="picture(shown.values.portrait)" alt="" draggable="false" />
              <CardPet v-else :platform="shown.platform" :icon="identity(shown.platform).icon" :host="shown.hosting" />
              <span class="roster-vignette" />
              <span class="roster-holo" />
              <span class="roster-glare" />
              <span class="roster-card-sign"><UAvatar :src="identity(shown.platform).icon" :text="identity(shown.platform).initials" :alt="shown.platform" size="2xs" class="channel-avatar" :class="identity(shown.platform).style" /></span>
              <button v-if="shown === focused" type="button" class="roster-skin" :class="{ 'is-on': skin_open }" :aria-expanded="skin_open" @click.stop="skin_open = !skin_open">{{ t("换形象") }}</button>
              <span class="roster-plate"><b>{{ shown.values.label }}</b><span class="roster-plate-meta"><span v-if="shown.member && !advisor" class="roster-plate-order">{{ t("第 {index} 位", { index: shown.index + 1 }) }}</span><span class="roster-dochint"><template v-if="dossier_open">‹ {{ t("收起档案") }}</template><template v-else>{{ t("档案") }} ›</template></span></span></span>
              <i class="roster-edge" />
            </div>
            <div class="roster-floor" />
            <!-- 换形象: beside the card, its top level with the card's, never over the roster (#35962). -->
            <div v-if="skin_open && shown === focused" class="roster-skins" role="dialog" :aria-label="t('换形象')">
              <header><span>{{ t("换形象") }}</span><button type="button" :aria-label="t('关闭')" @click="skin_open = false"><UIcon name="i-lucide-x" /></button></header>
              <div class="roster-skin-group">
                <div class="roster-skin-label">{{ t("官方") }}</div>
                <div class="roster-skin-grid">
                  <button type="button" class="roster-skin-pet" :class="{ 'is-selected': !shown.values.portrait }" :title="t('平台宠物')" @click="choose_portrait('')"><CardPet :platform="shown.platform" :icon="identity(shown.platform).icon" /></button>
                  <button v-for="card in BUILTIN_CARDS" :key="card.value" type="button" :class="{ 'is-selected': shown.values.portrait === card.value }" :title="card.label" :aria-label="card.label" @click="choose_portrait(card.value)"><img :src="picture(card.value)" alt="" /></button>
                </div>
              </div>
              <div class="roster-skin-group">
                <div class="roster-skin-label">{{ t("专属") }}</div>
                <div v-if="shown_custom_portrait" class="roster-skin-custom">
                  <button type="button" class="roster-skin-thumb" :class="{ 'is-selected': shown.values.portrait === shown_custom_portrait }" :title="t('专属形象')" :aria-label="t('专属形象')" @click="choose_portrait(shown_custom_portrait)"><img :src="shown_custom_portrait" alt="" /></button>
                  <div class="roster-skin-custom-actions">
                    <button type="button" class="roster-skin-upload" @click="portrait_input?.click()"><UIcon name="i-lucide-image-up" />{{ t("上传图片") }}</button>
                    <small>{{ t("按 3:4 居中裁切，压缩后随预设保存") }}</small>
                  </div>
                </div>
                <div v-else class="roster-skin-empty">
                  <button type="button" class="roster-skin-upload" @click="portrait_input?.click()"><UIcon name="i-lucide-image-up" />{{ t("上传图片") }}</button>
                  <small>{{ t("按 3:4 居中裁切，压缩后随预设保存") }}</small>
                </div>
                <div v-if="other_custom_portraits.length" class="roster-skin-grid roster-skin-others">
                  <button v-for="item in other_custom_portraits" :key="item.key" type="button" class="is-locked" disabled aria-disabled="true"
                    :title="t('{name} 的专属形象（不可选）', { name: item.label })" :aria-label="t('{name} 的专属形象（不可选）', { name: item.label })"><img :src="item.portrait" alt="" /></button>
                </div>
              </div>
              <input ref="portrait_input" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="upload_portrait" />
            </div>
          </div>

          <div class="roster-copy">
            <div class="roster-eyebrow">{{ KINDS[shown.kind].en }} · {{ KINDS[shown.kind].zh }}<template v-if="shown.entry.tag"> · {{ shown.entry.tag }}</template></div>
            <div class="roster-nmrow">
              <input ref="name_input" :key="'name' + shown.key + shown.name" class="roster-title" :value="shown.values.label" :maxlength="MAX_LABEL" :readonly="shown !== focused" spellcheck="false"
              :title="t('点击改名')" :aria-label="t('{value1} 的显示名称', { value1: shown.name })" @change="commit_name" @keydown.enter.prevent="$event.target.blur()" @keydown.esc.stop="$event.target.value = shown.values.label; $event.target.blur()" />
              <button v-if="!hostless" type="button" class="roster-host" :aria-pressed="shown.hosting" :disabled="shown !== focused"
                :title="shown.hosting ? t('当前主持人') : shown.host_name ? t('设为主持人') : t('加入并设为主持人')" :aria-label="shown.hosting ? t('主持中') : t('主持')" @click="make_host">
                <UIcon name="i-lucide-crown" /><span>{{ shown.hosting ? t("主持中") : t("主持") }}</span>
              </button>
              <span v-if="phone && roster_count" class="roster-count">{{ roster_count }}</span>
            </div>
            <textarea ref="description_input" :key="'desc' + shown.key + shown.name" class="roster-description" :value="shown.values.description" rows="1" maxlength="200" :readonly="shown !== focused" spellcheck="false"
              :placeholder="t('写一两句：它擅长什么、什么时候找它')" :title="t('点击改描述')" :aria-label="t('{value1} 的描述', { value1: shown.name })" @input="grow" @change="commit_description" />
            <p v-if="shown.member && api.status(shown.name).tone === 'warn'" class="roster-warning"><UIcon name="i-lucide-triangle-alert" />{{ api.status(shown.name).text }}</p>
            <p v-else-if="!shown.member && entry_needs_api_key(shown.entry)" class="roster-warning">
              <UIcon name="i-lucide-triangle-alert" />
              <span>{{ t("填写 API Key 后即可添加。") }}</span>
            </p>
            <p v-else-if="!shown.member && entry_needs_platform(shown.entry)" class="roster-warning">
              <UIcon name="i-lucide-triangle-alert" />
              <span>{{ t("本机未配置 {platform}，可切换为其他已配置平台", { platform: bridge.default_name(shown.entry.platform) }) }}</span>
            </p>
            <p v-else-if="restricted_hint(shown)" class="roster-warning"><UIcon name="i-lucide-triangle-alert" /><span>{{ restricted_hint(shown) }}</span></p>
            <div v-if="phone" class="roster-spec" role="button" tabindex="0" :title="t('配置')" :aria-label="t('配置')"
              @click="settings_open = true" @keydown.enter.prevent="settings_open = true" @keydown.space.prevent="settings_open = true">
              <dl class="roster-spec-grid">
                <div><dt>{{ t("软件") }}</dt><dd>{{ (bridge.launch_clients[shown.platform] || []).find((item) => item.value === shown.profile.adapter)?.label || bridge.default_name(shown.platform) }}</dd></div>
                <div><dt>{{ t("模型") }}</dt><dd>{{ shown.profile.model || t("默认") }}</dd></div>
                <div><dt>{{ t("强度") }}</dt><dd>{{ spec_effort(shown) }}</dd></div>
                <div><dt>{{ t("项目") }}</dt><dd>{{ { read: t("只读"), write: t("可写"), auto: t("自动"), full: t("全放开") }[shown.profile.project_access || "read"] }}</dd></div>
              </dl>
              <UIcon name="i-lucide-chevron-right" class="roster-spec-chevron" />
            </div>
            <MemberConfig v-else class="roster-config" :name="shown.name" :profile="shown.profile" :member="shown.member" :mode="shown.mode" :modes="start_modes" :platforms="platform_items"
              :inert="shown !== focused" @field="write" @model="write_model" @reset="reset_model" @mode="write_mode" @platform="change_platform" />
            <div class="roster-actions" :class="{ 'is-new': is_new }">
              <button type="button" class="roster-cta" :disabled="shown !== focused"
                :title="shown.count ? t('再加') : t('加入阵容')" :aria-label="shown.count ? t('再加') : t('加入')" @click="add_entry(focused.entry)">
                <UIcon name="i-lucide-plus" /><span>{{ shown.count ? t("再加") : t("加入") }}</span>
                <span v-if="!phone && roster_count" class="roster-count">{{ roster_count }}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- The right column: the chosen entry's 档案; 收起 or Esc folds it.
           On a desktop the roster, the stage and this column sit on one track that slides as a whole (#37039). -->
      <section v-if="focused" class="roster-pane roster-side" :aria-label="t('档案')" :inert="!pane" :aria-hidden="!pane" @transitionend="side_slid">
        <header class="roster-head">
          <span class="roster-side-title">{{ t("档案") }}<small>{{ focused.values.label }}</small></span>
          <span class="roster-spacer" />

          <button v-if="phone" type="button" class="roster-close" :title="t('收起（Esc）')" @click="pane = ''">{{ t("收起") }}<UIcon name="i-lucide-chevron-down" /></button>
        </header>
        <div class="roster-body">
          <MemberDossier v-if="side_pane === 'doc'" :preset="focused.entry.preset" :advisor="Boolean(advisor)" :prompt="prompt"
            :skills-readonly="Boolean(preset_lock)" :skills-readonly-note="preset_lock" @prompt="commit_prompt" />
        </div>
      </section>
    </div>

    <!-- Phone: 配置 enlarges the card to the middle of the screen and turns it to its back (#35949). -->
    <div v-if="settings_open && focused && phone" class="roster-flip" role="dialog" :aria-label="t('配置')" @click.self="settings_open = false">
      <div class="roster-back">
        <header><b>{{ t("配置") }}</b><small>{{ focused.values.label }}</small></header>
        <MemberConfig :name="focused.name" :profile="focused.profile" :member="focused.member" :mode="focused.mode" :modes="start_modes" :platforms="platform_items"
          @field="write" @model="write_model" @reset="reset_model" @mode="write_mode" @platform="change_platform" />
        <footer><button type="button" class="roster-link is-small is-primary" @click="settings_open = false"><UIcon name="i-lucide-check" />{{ t("完成") }}</button></footer>
      </div>
    </div>

    <!-- The dock: the joined members in order, each with its own configuration. -->
    <footer class="roster-dock">
      <div class="roster-dock-count"><b>{{ dock_count }}<small>{{ t("位成员") }}</small></b><span :class="{ 'is-warn': warn }" :title="summary">{{ summary }}</span></div>
      <div class="roster-slots" role="list" :aria-label="t('参与的 AI')">
        <div v-for="(name, index) in members" :key="name" role="listitem" class="roster-slot" :class="{ 'is-current': focused?.member && focused.name === name, 'is-host': host === name, 'is-warn': Boolean(slot_warning(name)) }"
          :title="slot_warning(name) ? `${bridge.member_label(name)}：${slot_warning(name)}` : bridge.member_label(name)">
          <button type="button" class="roster-mini" :aria-label="t('选中 {name}', { name: bridge.member_label(name) })" @click="select_member(name)">
            <img v-if="bridge.portrait_draft(name)" :src="picture(bridge.portrait_draft(name))" alt="" draggable="false" />
            <CardPet v-else :platform="bridge.platform_of(name)" :icon="identity(name).icon" :host="host === name" pace="roster" />
          </button>
          <span class="roster-slot-no">{{ index + 1 }}</span>
          <button type="button" class="roster-slot-remove" :aria-label="t('移出 {value1}', { value1: name })" :title="t('移出')" @click="remove_member(name)"><UIcon name="i-lucide-x" /></button>
          <small>{{ bridge.member_label(name) }}</small>
        </div>
        <div v-for="(slot, index) in props.outsideSlots" :key="`slot-${slot.key}`" role="listitem" class="roster-slot is-outside" :class="{ 'is-current': focused_outside?.slot?.key === slot.key, 'is-warn': Boolean(slot.warn) }"
          :style="{ '--entry-tone': slot.tone || '#a855f7' }" :title="slot.label">
          <button type="button" class="roster-mini" :class="{ 'is-outside-mini': !slot.portrait }" :aria-label="t('选中 {name}', { name: slot.label })" @click="select_outside_slot(slot)">
            <img :src="slot.portrait || slot.icon" alt="" draggable="false" />
          </button>
          <span class="roster-slot-no">{{ members.length + index + 1 }}</span>
          <button type="button" class="roster-slot-remove" :aria-label="t('移出 {value1}', { value1: slot.label })" :title="t('移出')" @click="remove_outside_slot(slot)"><UIcon name="i-lucide-x" /></button>
          <small>{{ slot.label }}</small>
        </div>
        <span v-if="!dock_count" class="roster-slot-empty">{{ t("还没有成员：点名册里的 + 加入") }}</span>
      </div>
      <div class="roster-dock-actions"><slot name="actions" /></div>
    </footer>

    <ConfirmDialog :open="Boolean(removing)" :title="t('删除预设「{value1}」', { value1: removing?.label || '' })" :description="t('删除后将从预设列表中移除，已加入房间的成员不受影响。')"
      :confirm-label="t('删除')" danger @update:open="(value) => { if (!value) removing = null; }" @confirm="api.remove_preset(removing.key); removing = null" />
  </div>
</template>

<style scoped>
.roster-picker { --slide: transform 511ms cubic-bezier(0.22, 1, 0.36, 1); position: relative; display: grid; grid-template-rows: minmax(0, 1fr) auto; height: 100%; min-height: 0; --rw: 43.5%; --panel: color-mix(in srgb, var(--ui-bg-elevated) 55%, transparent); --line: var(--ui-border-muted); --gold: light-dark(#a67a1c, #ecc66b); --ok: light-dark(#16925a, #55d69a); }
/* The track is wider than the panel: 名册 | 舞台 | 档案. Opening slides every column left by the roster's width (43.5% = --rw),
   so only transform animates and nothing reflows; overflow: clip (not hidden) so focus can never scroll the track. */
.roster-main { position: relative; display: grid; grid-template-columns: var(--rw) calc(100% - var(--rw)) var(--rw); min-height: 0; overflow: clip; container-type: inline-size;
  background: radial-gradient(52% 62% at 72% 46%, color-mix(in srgb, var(--tone) 22%, transparent), transparent 72%); transition: background .6s; }
.roster-main > section { transition: var(--slide); }
.roster-picker.has-pane .roster-main > section { transform: translate3d(-43.5cqw, 0, 0); }
/* A spring, m 2.6 · k 230.9 · c 41.66 (1.5 Hz, ζ 0.85): settles within 2% in 444 ms, 511 ms lets the tail land; sampled from the
   exact solution by the feel skill's exporter. Its 0.6% overshoot peaks after 511 ms, so the scene lands without a visible gap. */
@supports (transition-timing-function: linear(0, 1)) {
  .roster-picker { --slide: transform 511ms linear(0, 0.0048 2.1%, 0.018 4.2%, 0.0382 6.3%, 0.0642 8.3%, 0.0947 10.4%, 0.1288 12.5%, 0.1657 14.6%, 0.2045 16.7%, 0.2445 18.8%, 0.2853 20.8%, 0.3263 22.9%, 0.367 25%, 0.4073 27.1%, 0.4467 29.2%, 0.4851 31.3%, 0.5222 33.3%, 0.5579 35.4%, 0.5921 37.5%, 0.6247 39.6%, 0.6556 41.7%, 0.6849 43.8%, 0.7125 45.8%, 0.7385 47.9%, 0.7628 50%, 0.7854 52.1%, 0.8066 54.2%, 0.8261 56.3%, 0.8443 58.3%, 0.861 60.4%, 0.8764 62.5%, 0.8905 64.6%, 0.9034 66.7%, 0.9152 68.8%, 0.9259 70.8%, 0.9356 72.9%, 0.9444 75%, 0.9523 77.1%, 0.9595 79.2%, 0.9658 81.3%, 0.9715 83.3%, 0.9766 85.4%, 0.9811 87.5%, 0.9851 89.6%, 0.9885 91.7%, 0.9916 93.8%, 0.9942 95.8%, 0.9965 97.9%, 1); }
}
.roster-picker.has-pane .roster-main { background: radial-gradient(52% 62% at 30% 46%, color-mix(in srgb, var(--tone) 22%, transparent), transparent 72%); }
.roster-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--panel); }
.roster-library { grid-column: 1; grid-row: 1; border-right: 1px solid var(--line); }
.roster-side { grid-column: 3; grid-row: 1; border-left: 1px solid var(--line); }
.roster-head { display: flex; flex: none; align-items: center; gap: 6px; height: 52px; padding: 0 24px; border-bottom: 1px solid var(--line); }
.roster-head small { color: var(--ui-text-dimmed); font-size: 11px; }
.roster-spacer { flex: 1; }
.roster-tab { height: 28px; padding: 0 12px; border-radius: 999px; color: var(--ui-text-dimmed); font-size: 12.5px; }
.roster-tab[aria-pressed="true"] { color: var(--ui-text-highlighted); background: var(--ui-bg-elevated); box-shadow: inset 0 0 0 1px var(--line); }
.roster-body { flex: 1; min-height: 0; overflow: auto; padding: 18px 24px 20px; scrollbar-width: thin; }
.roster-group-label { display: flex; align-items: center; gap: 10px; margin: 0 0 9px; color: var(--ui-text-dimmed); font-size: 11px; letter-spacing: .12em; }
.roster-group-label::after { content: ""; flex: 1; height: 1px; background: var(--line); }
.roster-grid { position: relative; display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 11px; margin-bottom: 18px; }
.roster-drop-line { position: absolute; z-index: 4; width: 3px; border-radius: 999px; transform: translateX(-50%); background: var(--channel-accent, var(--ui-primary)); box-shadow: 0 0 0 1px color-mix(in srgb, var(--ui-bg) 70%, transparent), 0 0 10px color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 65%, transparent); pointer-events: none; }
.roster-drop-line::before, .roster-drop-line::after { content: ""; position: absolute; left: 50%; width: 7px; height: 7px; border-radius: 50%; background: inherit; transform: translateX(-50%); }
.roster-drop-line::before { top: -3px; }
.roster-drop-line::after { bottom: -3px; }
/* A roster card: 3:4, the picture or pet, the platform's mark, the add button and the name with its model. */
.roster-entry { position: relative; aspect-ratio: 3 / 4; overflow: hidden; border-radius: 11px; background: #14151a; cursor: pointer; outline: none; touch-action: manipulation;
  transform: translate3d(0, 0, 0); backface-visibility: hidden;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, .08); transition: transform .18s cubic-bezier(.2, .9, .3, 1), box-shadow .18s; }
.roster-entry:focus-visible { z-index: 1; transform: translate3d(0, -4px, 0); box-shadow: 0 16px 30px -10px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .2); }
/* Hover effects only where a pointer hovers: on iOS a tap that would reveal hover content is spent on the hover,
   so selecting a card took two taps (room #37273). */
@media (hover: hover) { .roster-entry:hover { z-index: 1; transform: translate3d(0, -4px, 0); box-shadow: 0 16px 30px -10px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .2); } }
.roster-entry.is-unconfigured { filter: grayscale(1); opacity: .5; }
.roster-entry.is-dragging { opacity: .4; }
.roster-art { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 12%; user-select: none; }
.roster-vignette { position: absolute; inset: 0; background: linear-gradient(transparent 50%, rgba(5, 6, 9, .92)); pointer-events: none; }
.roster-sign { position: absolute; top: 6px; left: 6px; display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: #fff; }
.roster-sign :deep(.channel-avatar) { width: 12px; height: 12px; font-size: 6px; }
.roster-warn { position: absolute; top: 7px; left: 28px; width: 7px; height: 7px; border-radius: 50%; background: #f3b94e; box-shadow: 0 0 0 2px rgba(8, 9, 12, .6); }
.roster-pick { position: absolute; top: 5px; right: 5px; min-width: 22px; height: 22px; padding: 0 7px; border-radius: 999px; background: rgba(8, 9, 12, .55); backdrop-filter: blur(6px);
  color: #fff; font: 700 11.5px/22px var(--font-mono, monospace); opacity: 0; transition: opacity .15s, transform .12s; }
.roster-pick:hover { transform: scale(1.12); }
.roster-entry:focus-visible .roster-pick, .roster-entry.is-in .roster-pick { opacity: 1; }
@media (hover: hover) { .roster-entry:hover .roster-pick { opacity: 1; } }
.roster-entry.is-in .roster-pick { background: #55d69a; color: #06230f; }
.roster-name { position: absolute; left: 8px; right: 8px; bottom: 7px; color: #fff; font-size: 12px; font-weight: 650; line-height: 1.25; }
.roster-name b { display: block; overflow: hidden; font-weight: inherit; white-space: nowrap; text-overflow: ellipsis; }
.roster-name small { display: block; overflow: hidden; color: rgba(255, 255, 255, .6); font-size: 9.5px; font-weight: 500; white-space: nowrap; text-overflow: ellipsis; }
.roster-edge { position: absolute; inset: 0; border-radius: inherit; pointer-events: none; }
.roster-entry.is-advisor .roster-edge { box-shadow: inset 0 0 0 1.5px var(--gold); }
.roster-entry.is-outside { background: radial-gradient(90% 70% at 50% 34%, color-mix(in srgb, var(--entry-tone, #a855f7) 36%, transparent), transparent 72%), linear-gradient(180deg, #1b1d27 0%, #101116 100%); }
.roster-outside-art { position: absolute; inset: 0; display: grid; place-items: center; padding-bottom: 18%; pointer-events: none; }
.roster-outside-art img { width: 42%; height: 42%; object-fit: contain; filter: drop-shadow(0 6px 18px color-mix(in srgb, var(--entry-tone, #a855f7) 55%, transparent)); }
.roster-sign.is-outside-sign img, .roster-card-sign.is-outside-sign img { width: 12px; height: 12px; object-fit: contain; }
.roster-card-sign.is-outside-sign img { width: 18px; height: 18px; }
.roster-card.is-outside { background: radial-gradient(90% 72% at 50% 36%, color-mix(in srgb, var(--tone) 38%, transparent), transparent 72%), linear-gradient(180deg, #1d1f2b 0%, #0f1016 100%); cursor: default; }
.roster-outside-hero { position: absolute; inset: 0; display: grid; place-items: center; padding-bottom: 12%; pointer-events: none; }
.roster-outside-hero img { width: 38%; height: 38%; object-fit: contain; filter: drop-shadow(0 18px 36px color-mix(in srgb, var(--tone) 55%, transparent)); }
.roster-outside-title { margin: 0; }
.roster-outside-desc { padding-right: 0; }
.roster-cta.is-added { opacity: .62; cursor: default; }
.roster-mini.is-outside-mini { display: grid; place-items: center; background: radial-gradient(90% 75% at 50% 36%, color-mix(in srgb, var(--entry-tone, #a855f7) 36%, transparent), transparent 74%), linear-gradient(180deg, #1b1d27 0%, #101116 100%); }
.roster-mini.is-outside-mini img { width: 52%; height: 52%; object-fit: contain; }
.roster-entry.is-current .roster-edge { box-shadow: inset 0 0 0 2px #fff; }
.roster-entry.is-current { box-shadow: 0 0 0 1px rgba(255, 255, 255, .3), 0 0 26px -2px var(--tone); }
.roster-new { display: grid; place-content: center; gap: 4px; aspect-ratio: 3 / 4; border: 1px dashed var(--ui-border); border-radius: 11px; color: var(--ui-text-dimmed); font-size: 12px; text-align: center; }
.roster-new b { font-size: 20px; font-weight: 400; }
.roster-new:hover { border-color: var(--ui-border-accented); color: var(--ui-text-highlighted); }
.roster-hint { margin: 2px 0 12px; color: var(--ui-text-dimmed); font-size: 12px; }
.roster-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
/* The stage: card and information side by side, the save bar at the top right. */
.roster-stage { grid-column: 2; grid-row: 1; position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: auto; scrollbar-width: thin; }
.roster-savebar { position: sticky; top: 0; z-index: 4; display: flex; flex: none; align-items: center; justify-content: flex-end; gap: 6px; padding: 14px 24px 0; }
.roster-save-status { margin-right: 6px; color: var(--ui-text-dimmed); font-size: 12px; }
.roster-save-status.is-dirty { color: light-dark(#a96a0c, #f3b94e); }
.roster-savebar > button { display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 11px; border-radius: 8px; color: var(--ui-text-muted); font-size: 12.5px; box-shadow: inset 0 0 0 1px var(--line); }
.roster-savebar > button:hover:not(:disabled) { color: var(--ui-text-highlighted); background: var(--ui-bg-elevated); }
.roster-savebar > button:disabled { opacity: .4; cursor: not-allowed; }
.roster-savebar > button.is-primary { color: var(--ui-text-highlighted); box-shadow: inset 0 0 0 1.5px var(--ui-text-highlighted); font-weight: 600; }
.roster-savebar > button.is-danger:hover { color: var(--ui-error); }
.roster-savebar .iconify { width: 14px; height: 14px; }
.roster-savebar button.is-icon { width: 30px; height: 30px; padding: 0; justify-content: center; border-radius: 8px; color: var(--ui-text-muted); box-shadow: inset 0 0 0 1px var(--line); }
.roster-savebar button.is-icon:hover { color: var(--ui-text-highlighted); background: var(--ui-bg-elevated); }
.roster-savebar button.is-more { box-shadow: none; }
.roster-savebar button.is-more .iconify { width: 18px; height: 18px; }
.roster-savebar button.is-more[aria-expanded="true"], .roster-savebar button.is-more[data-state="open"] { color: var(--ui-text-highlighted); background: var(--ui-bg-elevated); }
.roster-stage-inner { display: flex; flex: 1; align-items: center; justify-content: center; gap: 44px; padding: 10px 36px 26px; }
.roster-cardwrap { position: relative; flex: none; width: clamp(220px, 22vw, 320px); }
.roster-card { position: relative; aspect-ratio: 3 / 4; overflow: hidden; border-radius: 18px; background: #14151a; box-shadow: 0 30px 60px -18px rgba(0, 0, 0, .6), 0 0 0 1px rgba(255, 255, 255, .08);
  animation: roster-card-in .42s cubic-bezier(.2, .9, .3, 1) both; }
.roster-holo { position: absolute; inset: 0; opacity: 0; mix-blend-mode: color-dodge; pointer-events: none; transition: opacity .25s; background-size: 260% 260%; background-position: var(--gx) var(--gy);
  background-image: linear-gradient(115deg, transparent 20%, rgba(255, 120, 200, .5) 36%, rgba(120, 200, 255, .5) 48%, rgba(140, 255, 170, .45) 60%, transparent 78%); }
.roster-card.is-advisor .roster-holo { opacity: .16; }
@media (hover: hover) { .roster-card.is-advisor:hover .roster-holo { opacity: .4; } }
.roster-glare { position: absolute; inset: 0; opacity: 0; mix-blend-mode: soft-light; pointer-events: none; transition: opacity .25s; background: radial-gradient(circle at var(--gx) var(--gy), rgba(255, 255, 255, .75), transparent 52%); }
@media (hover: hover) { .roster-card:hover .roster-glare { opacity: 1; } }
.roster-card .roster-edge { box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--tone) 55%, rgba(255, 255, 255, .2)); }
.roster-card.is-advisor .roster-edge { box-shadow: inset 0 0 0 2px var(--gold), inset 0 0 26px -6px color-mix(in srgb, var(--gold) 60%, transparent); }
.roster-card-sign { position: absolute; top: 14px; left: 14px; display: grid; place-items: center; width: 30px; height: 30px; border-radius: 50%; background: #fff; box-shadow: 0 2px 8px rgba(0, 0, 0, .35); }
.roster-skin { position: absolute; top: 14px; right: 14px; height: 26px; padding: 0 11px; border-radius: 999px; background: rgba(8, 9, 12, .5); backdrop-filter: blur(8px); color: #fff; font-size: 11.5px; opacity: 0; transition: opacity .2s; }
.roster-skin.is-on, .roster-skin:focus-visible { opacity: 1; }
@media (hover: hover) { .roster-card:hover .roster-skin { opacity: 1; } }
.roster-plate { position: absolute; left: 18px; right: 18px; bottom: 16px; z-index: 3; display: flex; align-items: center; justify-content: space-between; gap: 10px; color: #fff; }
.roster-plate b { min-width: 0; overflow: hidden; font-size: 22px; line-height: 1.15; text-overflow: ellipsis; white-space: nowrap; }
.roster-plate-meta { display: inline-grid; flex: none; align-items: center; justify-items: end; }
.roster-plate-meta > * { grid-area: 1 / 1; transition: opacity .15s, background .15s, color .15s; }
.roster-plate-order { color: rgba(255, 255, 255, .6); font-size: 11px; line-height: 1; letter-spacing: .08em; white-space: nowrap; }
.roster-floor { position: absolute; left: 8%; right: 8%; bottom: -34px; height: 34px; border-radius: 50%; background: radial-gradient(closest-side, color-mix(in srgb, var(--tone) 60%, transparent), transparent); filter: blur(10px); opacity: .75; }
.roster-skins { position: absolute; top: 0; left: calc(100% + 14px); z-index: 6; width: 312px; padding: 14px; border-radius: 16px; background: var(--ui-bg-elevated); box-shadow: 0 30px 70px rgba(0, 0, 0, .4), inset 0 0 0 1px var(--line); animation: roster-rise .22s both; }
.roster-skins header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; color: var(--ui-text-muted); font-size: 12px; }
.roster-skin-group + .roster-skin-group { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line); }
.roster-skin-label { margin-bottom: 7px; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 600; letter-spacing: .04em; }
.roster-skin-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 7px; }
.roster-skin-grid > button, .roster-skin-thumb { position: relative; aspect-ratio: 3 / 4; overflow: hidden; border-radius: 7px; background: #14151a; transition: transform .12s; }
.roster-skin-grid > button:hover, .roster-skin-thumb:hover { transform: scale(1.06); box-shadow: 0 0 0 2px var(--ui-text-highlighted); }
.roster-skin-grid > button.is-selected, .roster-skin-thumb.is-selected { box-shadow: 0 0 0 2px var(--ok); }
.roster-skin-grid img, .roster-skin-thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 12%; }
.roster-skin-custom { display: flex; align-items: center; gap: 10px; }
.roster-skin-thumb { flex: none; width: 52px; }
.roster-skin-custom-actions { display: flex; flex: 1; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0; }
.roster-skin-empty { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.roster-skin-upload { display: inline-flex; flex: none; align-items: center; gap: 5px; color: var(--ui-text-highlighted); font-size: 12px; }
.roster-skin-upload:hover { opacity: .82; }
.roster-skin-custom-actions small, .roster-skin-empty small { color: var(--ui-text-dimmed); font-size: 11px; line-height: 1.35; }
.roster-skin-empty small { text-align: right; }
.roster-skin-others { margin-top: 8px; }
.roster-skin-grid > button.is-locked { opacity: .4; filter: grayscale(1); cursor: not-allowed; }
.roster-skin-grid > button.is-locked:hover { transform: none; box-shadow: none; }
.roster-copy { flex: 0 1 460px; min-width: 0; }
.roster-copy > * { animation: roster-rise .4s cubic-bezier(.2, .9, .3, 1) both; }
.roster-eyebrow { color: color-mix(in srgb, var(--tone) 70%, var(--ui-text-highlighted)); font-size: 11px; font-weight: 600; letter-spacing: .2em; }
.roster-title { display: block; width: 100%; margin: 8px 0 0; padding: 0; border: 0; border-radius: 6px; outline: none; background: transparent; color: var(--ui-text-highlighted); font-size: 40px; font-weight: 800; line-height: 1.12; }
.roster-title:hover:not([readonly]), .roster-description:hover:not([readonly]) { background: color-mix(in srgb, var(--ui-bg-elevated) 70%, transparent); }
.roster-title:focus, .roster-description:focus { box-shadow: 0 0 0 1px var(--channel-accent); }
/* The description is edited where it shows, like the 档案's blocks: the same light ground and small ✎ on hover (#37396).
   Keep the right padding at rest so hovering never reflows the text. */
@media (hover: hover) { .roster-description:hover:not([readonly]):not(:focus) { background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%237c9cff' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 4px top 5px; background-size: 12px; } }
.roster-description { display: block; width: 100%; margin: 10px 0 0; padding: 0 20px 0 0; border: 0; border-radius: 6px; outline: none; resize: none; overflow: hidden; background: transparent; color: var(--ui-text-muted); font: inherit; font-size: 13.5px; line-height: 1.6; }
.roster-warning { display: flex; align-items: flex-start; gap: 6px; margin: 8px 0 0; color: light-dark(#a96a0c, #f3b94e); font-size: 12.5px; line-height: 1.45; }
.roster-warning .iconify { flex-shrink: 0; width: 13px; height: 13px; margin-top: 2px; }
.roster-spec { display: none; }
.roster-config { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--line); }
.roster-actions { display: flex; flex-wrap: wrap; align-items: center; margin-top: 16px; }
.roster-actions .roster-cta { width: 100%; height: 40px; padding: 0 16px; justify-content: center; }
/* 主持 beside the name: one step joins and hosts; gold while hosting (#36822 v16). */
.roster-nmrow { display: flex; align-items: center; gap: 14px; min-width: 0; margin-top: 8px; }
.roster-nmrow .roster-title { flex: 0 1 auto; width: auto; min-width: 2ch; max-width: 100%; margin: 0; field-sizing: content; }
.roster-host { display: inline-flex; flex: none; align-items: center; gap: 6px; height: 32px; padding: 0 12px 0 9px; border-radius: 999px; color: var(--ui-text-toned); font-size: 12.5px; white-space: nowrap; box-shadow: inset 0 0 0 1px var(--line); }
.roster-host:hover:not(:disabled) { color: var(--ui-text-highlighted); background: var(--ui-bg-elevated); }
.roster-host:disabled { opacity: .4; cursor: not-allowed; }
.roster-host[aria-pressed="true"] { color: var(--gold); background: color-mix(in srgb, var(--gold) 12%, transparent); box-shadow: inset 0 0 0 1.5px var(--gold); cursor: default; }
.roster-host .iconify { width: 14px; height: 14px; }
/* Every card opens its 档案: show the cue in the order slot on hover, focus, or while open. */
.roster-card { cursor: pointer; }
.roster-dochint { display: inline-flex; flex: none; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; color: #fff; font-size: 11px; line-height: 1; letter-spacing: .02em; white-space: nowrap;
  background: rgba(255, 255, 255, .16); pointer-events: none; opacity: 0; }
.has-pane .roster-dochint, .roster-card:focus-visible .roster-dochint { opacity: 1; color: #111318; background: #fff; }
.has-pane .roster-plate-order, .roster-card:focus-visible .roster-plate-order { opacity: 0; }
@media (hover: hover) {
  .roster-card:hover .roster-dochint { opacity: 1; }
  .roster-card:hover .roster-plate-order { opacity: 0; }
}
@media (hover: none), (pointer: coarse) {
  .roster-dochint { opacity: 1; }
  .roster-plate-order { opacity: 0; }
}
.roster-cta { display: inline-flex; align-items: center; gap: 7px; height: 44px; padding: 0 22px; border-radius: 12px; background: var(--ui-text-highlighted); color: var(--ui-bg); font-size: 14.5px; font-weight: 700; white-space: nowrap; transition: background-color .15s ease, transform .08s ease; }
.roster-cta:hover:not(:disabled) { background: color-mix(in srgb, var(--ui-text-highlighted) 86%, var(--ui-bg)); }
.roster-cta:active:not(:disabled) { background: color-mix(in srgb, var(--ui-text-highlighted) 78%, var(--ui-bg)); transform: scale(.985); }
.roster-link { display: inline-flex; align-items: center; gap: 6px; height: 44px; padding: 0 16px; border-radius: 12px; color: var(--ui-text-highlighted); font-size: 13.5px; white-space: nowrap; box-shadow: inset 0 0 0 1px var(--line); }
.roster-link:hover:not(:disabled), .roster-link[aria-pressed="true"] { background: var(--ui-bg-elevated); }
.roster-link:disabled { opacity: .38; cursor: not-allowed; }
.roster-link.is-host[aria-pressed="true"] { color: var(--gold); box-shadow: inset 0 0 0 1.5px var(--gold); background: none; }
.roster-link.is-small { height: 30px; padding: 0 12px; border-radius: 8px; font-size: 12.5px; }
.roster-link.is-primary { background: var(--ui-text-highlighted); color: var(--ui-bg); font-weight: 600; box-shadow: none; }
.roster-cta .iconify, .roster-link .iconify { width: 15px; height: 15px; }
.roster-count { font-size: 12px; font-weight: 400; opacity: .8; }
/* The right column: prompt editor or 档案. */
.roster-side-title { color: var(--ui-text-highlighted); font-size: 15px; font-weight: 700; }
.roster-side-title small { margin-left: 10px; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 500; }
/* Leaving controls are outlined, never filled: filled buttons are for going forward (room #37344). */
.roster-close { display: inline-flex; align-items: center; gap: 4px; height: 30px; margin-left: 6px; padding: 0 8px 0 12px; border-radius: 8px; color: var(--ui-text-toned); font-size: 12.5px; box-shadow: inset 0 0 0 1px var(--ui-border); }
.roster-dossier-back { display: inline-flex; flex: none; align-items: center; gap: 2px; height: 30px; margin-right: auto; margin-left: -8px; padding: 0 8px; border-radius: 6px; color: var(--ui-text-muted); font-size: 13px; box-shadow: none !important; }
.roster-dossier-back .iconify { width: 16px; height: 16px; }
.roster-dossier-back:hover, .roster-close:hover { color: var(--ui-text-highlighted); background: var(--ui-bg-elevated); }
.roster-close .iconify { width: 14px; height: 14px; }
.roster-side .roster-body { padding: 22px 30px 26px; }
/* The dock. */
/* Fixed to the height of a filled row so 下一步 stays put when the first member joins (#35987). */
.roster-dock { display: flex; align-items: center; gap: 22px; min-width: 0; height: 107px; padding: 0 28px; border-top: 1px solid var(--line); background: var(--panel); }
.roster-dock-count { flex: 0 1 190px; min-width: 0; }
.roster-dock-count b { display: block; color: var(--ui-text-highlighted); font-size: 26px; font-weight: 800; line-height: 1; }
.roster-dock-count b small { margin-left: 8px; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 500; }
.roster-dock-count > span { display: block; margin-top: 6px; overflow: hidden; color: var(--ui-text-dimmed); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.roster-slots { display: flex; flex: 1; gap: 10px; min-width: 0; overflow-x: auto; padding: 14px 4px 8px; scrollbar-width: thin; scroll-padding-inline: 12px; }
.roster-slot { position: relative; flex: none; width: 50px; text-align: center; animation: roster-pop .36s cubic-bezier(.3, 1.5, .5, 1); }
.roster-mini { position: relative; display: block; width: 50px; height: 64px; overflow: hidden; border-radius: 8px; background: #14151a; box-shadow: 0 0 0 1px rgba(255, 255, 255, .12); transition: transform .15s; }
.roster-mini img { width: 100%; height: 100%; object-fit: cover; object-position: 50% 12%; }
@media (hover: hover) { .roster-slot:hover .roster-mini { transform: translateY(-3px); } }
.roster-slot.is-current .roster-mini { box-shadow: 0 0 0 2px var(--ui-text-highlighted); }
.roster-slot.is-host .roster-mini { box-shadow: 0 0 0 2px var(--gold); }
.roster-slot.is-warn .roster-mini { box-shadow: 0 0 0 2px #f3b94e; }
.roster-slot small { display: block; margin-top: 4px; overflow: hidden; color: var(--ui-text-dimmed); font-size: 10.5px; white-space: nowrap; text-overflow: ellipsis; }
.roster-slot-no { position: absolute; left: -5px; top: -6px; z-index: 2; min-width: 17px; height: 17px; border-radius: 999px; background: var(--ui-text-highlighted); color: var(--ui-bg); font-size: 10px; font-weight: 700; line-height: 17px; pointer-events: none; }
.roster-slot.is-host .roster-slot-no { background: var(--gold); color: #2a1c00; }
/* A light chip with a dark ✕ and a shadow, so it reads on the dark dock as well as the light one (room #37336). */
.roster-slot-remove { position: absolute; right: -7px; top: -8px; z-index: 2; display: none; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: #f4f5f7; color: #1b1d22; box-shadow: 0 2px 6px rgba(0, 0, 0, .45), 0 0 0 1px rgba(0, 0, 0, .18); }
.roster-slot-remove:hover { background: var(--ui-error); color: #fff; }
.roster-slot-remove .iconify { width: 12px; height: 12px; }
.roster-slot-remove:focus-visible { display: grid; }
@media (hover: hover) { .roster-slot:hover .roster-slot-remove { display: grid; } }
@media (hover: none), (pointer: coarse) { .roster-slot-remove { display: grid; } }
.roster-slot-empty { align-self: center; color: var(--ui-text-dimmed); font-size: 12px; white-space: nowrap; }
.roster-dock-actions { display: flex; flex: none; align-items: center; gap: 8px; }
.roster-dock-count > span.is-warn { color: light-dark(#9a6700, #e0b44a); font-weight: 600; }
.roster-setup { min-height: 0; overflow: hidden; }
/* Phone: the card's settings as its back, in the middle of the screen. */
.roster-flip { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 16px; background: rgba(0, 0, 0, .55); }
.roster-back { display: flex; flex-direction: column; gap: 12px; width: min(380px, 100%); max-height: calc(100dvh - 32px); overflow: auto; padding: 18px; border-radius: 18px; background: var(--ui-bg-elevated); box-shadow: 0 30px 70px rgba(0, 0, 0, .5);
  animation: roster-sheet-in .18s cubic-bezier(.2, .9, .3, 1) both; }
.roster-back header { display: flex; align-items: baseline; justify-content: space-between; color: var(--ui-text-highlighted); font-size: 15px; }
.roster-back header small { color: var(--ui-text-dimmed); font-size: 11px; }
.roster-back footer { display: flex; justify-content: flex-end; }
@keyframes roster-rise { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
@keyframes roster-card-in { from { opacity: 0; transform: translateY(14px) perspective(1400px) rotateY(-16deg) scale(.96); } to { opacity: 1; transform: none; } }
@keyframes roster-pop { from { transform: scale(.4); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes roster-sheet-in { from { opacity: 0; transform: translateY(10px) scale(.97); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) {
  .roster-picker *, .roster-picker *::before, .roster-picker *::after { animation: none !important; transition: none !important; }
}
:global(html[data-motion="off"]) .roster-picker * { animation: none !important; transition: none !important; }

@media (max-width: 860px) {
  .roster-main { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); background: none; }
  .roster-picker.has-pane .roster-main { grid-template-columns: minmax(0, 1fr); }
  .roster-library { grid-column: 1; grid-row: 2; border: 0; border-top: 1px solid var(--line); }
  .roster-stage { grid-column: 1; grid-row: 1; overflow: visible; }
  /* Stacked on a phone: nothing slides sideways; 档案 and the prompt rise over the roster and fade out on the same spring. */
  .roster-picker.has-pane .roster-main > section { transform: none; }
  .roster-main > .roster-side { transition: var(--slide), opacity 220ms ease-out, visibility 0s linear 0s; }
  .roster-picker:not(.has-pane) .roster-main > .roster-side { opacity: 0; visibility: hidden; transform: translate3d(0, 16px, 0);
    transition: var(--slide), opacity 220ms ease-out, visibility 0s linear 511ms; }
  /* 档案 covers the roster below the card on tablets; on phones (< 560px) it covers the stage too (#37867, #37876). */
  .roster-side { grid-column: 1; grid-row: 2; z-index: 5; border-left: 0; background: var(--ui-bg); }
  .roster-head { height: 44px; padding: 0 14px; }
  .roster-body { padding: 12px 14px 14px; }
  .roster-side .roster-body { padding: 14px 16px 18px; }
  .roster-side-title small { display: none; }
  .roster-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
  /* A compact stage so the roster below gets most of the height (room #37264): the save buttons share the actions' row
     at its right end instead of a row of their own, the eyebrow goes, the description takes one line and the specs two. */
  .roster-savebar { position: absolute; top: auto; right: 14px; bottom: 12px; padding: 0; gap: 5px; }
  .roster-savebar > button, .roster-savebar button.is-icon { width: 32px; height: 32px; padding: 0; justify-content: center; border-radius: 10px; }
  .roster-savebar > button:not(.is-primary):not(.is-more), .roster-savebar button.is-icon:not(.is-more) { background: color-mix(in srgb, var(--ui-bg-elevated) 92%, transparent); color: var(--ui-text-toned); box-shadow: none; }
  .roster-savebar > button.is-primary { color: light-dark(#a96a0c, #f3b94e); background: color-mix(in srgb, light-dark(#a96a0c, #f3b94e) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, light-dark(#a96a0c, #f3b94e) 32%, transparent); }
  .roster-savebar > button > span:not(.iconify), .roster-save-status { display: none; }
  .roster-stage-inner { align-items: stretch; gap: 12px; padding: 12px 14px; }
  .roster-cardwrap { width: clamp(88px, 26vw, 100px); }
  .roster-eyebrow { display: none; }
  .roster-card { border-radius: 12px; }
  .roster-plate b, .roster-plate-order, .roster-skin, .roster-floor { display: none; }
  .roster-plate { left: 0; right: 0; bottom: 5px; justify-content: center; }
  /* A card opens its 档案 on a tap, so its 换形象 stays as a small button on the card (#36822 v16, #37400). */
  .roster-card .roster-skin { display: block; top: 5px; right: 5px; height: 18px; padding: 0 4px; font-size: 9px; opacity: 1; }
  .roster-dochint { opacity: 1; height: 18px; padding: 0 6px; font-size: 10px; color: #fff; background: rgba(8, 9, 12, .52); backdrop-filter: blur(8px); }
  /* 换形象 on a phone: tap the small card; the gallery spans the screen below the header (#35987). */
  .roster-card { cursor: pointer; }
  .roster-skins { position: fixed; top: 96px; left: 12px; right: 12px; z-index: 60; width: auto; max-height: calc(100dvh - 120px); overflow-y: auto; }
  .roster-skins header button { width: 32px; height: 32px; display: inline-grid; place-items: center; }
  .roster-card-sign { top: 5px; left: 5px; width: 18px; height: 18px; }
  .roster-copy { flex: 1; display: flex; flex-direction: column; }
  .roster-eyebrow { font-size: 9.5px; }
  .roster-title { margin-top: 0; font-size: 19px; font-weight: 700; letter-spacing: -.015em; }
  .roster-nmrow { gap: 8px; margin-top: 0; }
  .roster-host { height: 24px; gap: 4px; padding: 0 9px 0 7px; font-size: 11px; }
  .roster-host .iconify { width: 12px; height: 12px; }
  .roster-host[aria-pressed="true"] { background: color-mix(in srgb, var(--gold) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gold) 55%, transparent); }
  .roster-description { margin-top: 3px; font-size: 11.5px; line-height: 18px; height: 18px !important; max-height: 18px; overflow: hidden; }
  .roster-description::placeholder { color: var(--ui-text-dimmed); opacity: .75; }
  .roster-warning { margin-top: 4px; font-size: 11.5px; line-height: 1.35; }
  .roster-spec { display: flex; align-items: center; gap: 6px; margin: 6px -6px 0; padding: 6px; border-top: 1px solid color-mix(in srgb, var(--line) 75%, transparent); border-radius: 8px; cursor: pointer; touch-action: manipulation; transition: background-color .15s ease; }
  .roster-spec:active, .roster-spec:focus-visible { background: color-mix(in srgb, var(--ui-bg-elevated) 85%, transparent); outline: none; }
  @media (hover: hover) { .roster-spec:hover { background: color-mix(in srgb, var(--ui-bg-elevated) 75%, transparent); } }
  .roster-spec-grid { flex: 1; min-width: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 10px; margin: 0; }
  .roster-spec-grid > div { display: flex; align-items: baseline; gap: 5px; min-width: 0; }
  .roster-spec-grid dt { flex: none; color: var(--ui-text-dimmed); font-size: 10.5px; font-weight: 400; }
  .roster-spec-grid dd { margin: 0; overflow: hidden; color: var(--ui-text); font-size: 11.5px; font-weight: 500; white-space: nowrap; text-overflow: ellipsis; }
  .roster-spec-chevron { flex: none; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
  /* Leave room for the right-end ⋯ (or two save controls while creating a new expert). */
  .roster-actions { gap: 6px; margin-top: auto; padding: 8px 38px 0 0; }
  .roster-actions.is-new { padding-right: 75px; }
  .roster-count { margin-left: auto; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 500; opacity: 1; white-space: nowrap; }
  .roster-actions .roster-cta, .roster-actions .roster-link { width: 32px; height: 32px; padding: 0; justify-content: center; border-radius: 10px; }
  .roster-actions .roster-link { background: color-mix(in srgb, var(--ui-bg-elevated) 92%, transparent); color: var(--ui-text-toned); box-shadow: none; }
  .roster-actions .roster-cta { flex: 1 0 32px; max-width: 200px; container-type: inline-size; font-size: 13.5px; }
  .roster-actions .roster-link > span:not(.iconify) { display: none; }
  @container (width < 88px) {
    .roster-actions .roster-cta > span:not(.iconify) { display: none; }
  }
  .roster-side .roster-head { gap: 10px; }
  .roster-dock { gap: 10px; height: auto; min-height: 82px; padding: 0 12px env(safe-area-inset-bottom); background: var(--ui-bg-elevated); }
  .roster-dock-count { flex: none; }
  .roster-dock-count b { font-size: 20px; }
  .roster-dock-count b small, .roster-dock-count > span { display: none; }
  /* The slots scroll on their own; the next-step button keeps its place at the end (#35961). */
  .roster-slots { align-items: center; gap: 14px; overflow-y: hidden; padding: 10px 10px 6px; mask-image: linear-gradient(to right, #000 calc(100% - 18px), transparent); }
  .roster-slot { width: 44px; }
  /* Step 2 on a phone: the dock keeps only the count, back and create (#35996). */
  .is-step-2 .roster-slots { display: none; }
  .is-step-2 .roster-dock { justify-content: space-between; }
  /* What is still missing shows on a phone too, beside the count (#36047). */
  .is-step-2 .roster-dock-count { display: flex; flex: 1; align-items: center; gap: 10px; min-width: 0; }
  .is-step-2 .roster-dock-count > span.is-warn { display: -webkit-box; margin: 0; overflow: hidden; font-size: 11.5px; line-height: 1.35; white-space: normal; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  .roster-mini { width: 44px; height: 48px; border-radius: 10px; }
  .roster-slot small { margin-top: 3px; font-size: 10px; line-height: 13px; }
  /* Keep the order badge tucked inside the card on compact widths so it never collides with the previous card's ✕. */
  .roster-slot-no { left: 2px; top: 2px; min-width: 14px; height: 14px; padding: 0 3px; font-size: 9px; line-height: 14px; background: rgba(15, 17, 22, .72); color: #fff; }
  .roster-slot-remove { right: -6px; top: -6px; width: 18px; height: 18px; }
  .roster-slot-remove .iconify { width: 10px; height: 10px; }
}
@media (max-width: 559px) {
  .roster-picker:not(.is-step-2) .roster-dock-count { display: none; }
  .roster-side { grid-row: 1 / -1; }
  .roster-side-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .roster-side-title small { display: inline; }
  .roster-name { left: 6px; right: 6px; bottom: 6px; font-size: 10.5px; }
  .roster-name small { font-size: 9px; }
}
@media (min-width: 560px) and (max-width: 860px) {
  /* Tablet portrait: keep the stacked flow, but give the stage card, roster density and dock balanced proportions (#37856, #37862). */
  .roster-head { height: 46px; padding: 0 20px; }
  .roster-body { padding: 14px 20px 18px; }
  .roster-grid { grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 10px; }
  .roster-stage-inner { gap: 18px; padding: 16px 20px; }
  .roster-cardwrap { width: clamp(136px, 20vw, 156px); }
  .roster-card { border-radius: 14px; }
  .roster-card-sign { top: 8px; left: 8px; width: 22px; height: 22px; }
  .roster-card .roster-skin { top: 8px; right: 8px; height: 22px; padding: 0 8px; font-size: 10.5px; }
  .roster-plate { bottom: 8px; }
  .roster-dochint { height: 22px; padding: 0 10px; font-size: 11px; }
  .roster-nmrow { gap: 10px; }
  .roster-title { font-size: 26px; }
  .roster-host { width: auto; height: 28px; padding: 0 11px 0 9px; font-size: 12px; }
  .roster-host > span { display: inline; }
  .roster-description { margin-top: 6px; font-size: 13px; line-height: 1.5; height: auto !important; max-height: 40px; }
  .roster-spec { margin: 12px -6px 0; padding: 10px 6px 6px; border-top: 1px solid var(--line); }
  .roster-spec-grid { gap: 8px 18px; }
  .roster-spec-grid dt { font-size: 11px; }
  .roster-spec-grid dd { font-size: 13px; }
  .roster-savebar { right: 20px; bottom: 16px; gap: 6px; }
  .roster-savebar > button, .roster-savebar button.is-icon { height: 34px; }
  .roster-savebar button.is-icon { width: 34px; }
  .roster-savebar > button:not(.is-icon) { width: auto; padding: 0 11px; }
  .roster-savebar > button > span:not(.iconify) { display: inline; }
  .roster-actions { gap: 8px; padding: 12px 42px 0 0; }
  .roster-actions.is-new { padding-right: 164px; }
  .roster-actions .roster-cta, .roster-actions .roster-link { height: 34px; }
  .roster-actions .roster-link { width: auto; padding: 0 12px; }
  .roster-actions .roster-link > span:not(.iconify) { display: inline; }
  .roster-dock { gap: 16px; height: 104px; padding: 0 20px; }
  .roster-dock-count b { font-size: 24px; }
  .roster-dock-count b small { display: inline; }
  .roster-slots { gap: 12px; padding: 14px 8px 6px; }
  .roster-slot { width: 52px; }
  .roster-mini { width: 52px; height: 68px; border-radius: 9px; }
}
</style>
