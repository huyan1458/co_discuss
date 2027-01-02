<script>
import { reactive } from "vue";
// Keep advisor source ledgers across mounts and reloads, scoped to the connected computer so 出处 shows on the first
// frame instead of popping in above 观点 after the local service replies.
const LEDGER_STORAGE_PREFIX = "expert-ledgers:v1:";
const ledger_scopes = new Map();
function scope_ledgers(scope) {
  const key = `${LEDGER_STORAGE_PREFIX}${scope || "local"}`;
  if (!ledger_scopes.has(key)) {
    let initial = {};
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) initial = parsed;
    } catch { /* storage blocked or invalid: start empty */ }
    ledger_scopes.set(key, reactive(initial));
  }
  return ledger_scopes.get(key);
}
function save_scope_ledgers(scope, map) {
  const key = `${LEDGER_STORAGE_PREFIX}${scope || "local"}`;
  try { localStorage.setItem(key, JSON.stringify(map)); }
  catch { /* storage full or blocked: keep in memory for this visit */ }
}
const ledger_inflight = new Set();
const ledger_seq = {};
</script>
<script setup>
/**
 * 专家 (left sidebar, under 工作流): this computer's saved experts on a page of their own, for the edits that do not fit
 * the new-room panel. Kept plain (user #39460, #39468): the list filters 全部 / 顾问 / 预设 beside 新建 and 导入导出; the
 * chosen expert's 形象 (官方 / 专属, as in the picker) with its 名称 and 描述 beside it, 保存 and ⋯ (还原, 另存, 导出, 删除)
 * stay on top (user #39540) while two tabs switch below: 资料 (an advisor's 出处 first: its links, sources.md / tracking.md
 * folded and read only; then 主卡提示词) and 技能. The header reads as a profile (user #39566, after codex-host's roles): the
 * expert's 观点 (the "## 观点" section of its main card, one stance per line) under its 描述, and two ways to put it to
 * work: 用它开房间 (the new-room panel with it added) and 交给 AI 打磨 (handed to MOSS with what to do, the owner sends).
 *
 * Everything shows at once from the presets the page already holds (expert_presets in web/app.js); the list is refreshed
 * quietly in the background. Edits stay in this page's drafts per expert until 保存 writes them (save_preset_values),
 * so switching experts or filters keeps them; skills are written one file at a time by ExpertSkills, as elsewhere.
 * Bundled advisors cannot be overwritten or deleted, only saved as a new expert. Only global presets are listed: project
 * presets belong to a project and stay in the new-room panel and the room's member settings.
 *
 * Props: `target` (`{ key, seq }` from 在「专家」页编辑 / 管理专家: the preset to choose on opening; seq repeats a jump).
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import CardPet from "./CardPet.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import ExpertIoMenu from "./ExpertIoMenu.vue";
import ExpertSkills from "./ExpertSkills.vue";
import { builtin_cards, custom_portrait, encode_portrait, portrait_src } from "./expert-portraits.js";
import { MAX_LABEL, member_default_access } from "./member-actions.js";
import { MAX_EXPERT_PROMPT } from "../runner/expert_prompts.mjs";
import { platform_pet } from "../runner/adapters/profiles.mjs";
import { open_room_with_expert } from "./expert-launch.js";
import { t } from "./i18n.js";
import { is_trial_mode } from "./trial-mode.js";
import catalog from "../bundled/catalog.json";

const props = defineProps({ target: { type: Object, default: null } });
const { view, bridge } = inject("discussion");
const is_trial = computed(() => is_trial_mode(view));

const NEW_KEY = "new:";
const SOURCES = "sources";
const MAX_DESCRIPTION = 200;
const BUILTIN_CARDS = builtin_cards();
const BUNDLED_EXPERTS = new Set((catalog.experts || []).map((item) => item.id));
// A saved preset is named platform-id (Claude-khazix); the bundled ones keep their catalog id after the platform.
const is_bundled = (name) => BUNDLED_EXPERTS.has(String(name).replace(/^[A-Za-z]+-/, ""));
const SECTIONS = [{ id: "profile", label: t("资料") }, { id: "skills", label: t("技能") }];
const TABS = [{ id: "all", label: t("全部") }, { id: "advisor", label: t("顾问") }, { id: "preset", label: t("预设") }];

const available = computed(() => Boolean(view.value.launch?.available));
const tab = ref("advisor");
const section = ref("profile");
const selected_key = ref("");
// Unsaved edits per expert key: `{ label, description, portrait, system_prompt }`; a new expert also carries its platform.
const drafts = reactive({});
// Per-expert write in progress, so saving one never blocks another (no page-wide busy flag).
const saving = reactive({});
const removing = ref(null);
const skin_open = ref(false);
// The raw ledger files stay folded behind one chip next to the source links.
const ledger_open = ref(false);
const portrait_input = ref(null);
// Freshly uploaded pictures, so switching to an official card and back stays one click (as in the picker).
const uploaded = reactive({});

// ---- the list ----
const entries = computed(() => (view.value && bridge.expert_presets ? bridge.expert_presets() : []).map((preset) => ({
  key: bridge.preset_key(preset), preset, name: preset.name, platform: bridge.platform_of(preset.name),
  kind: bridge.preset_skilled(preset) ? "advisor" : "preset", bundled: is_bundled(preset.name),
})));
const fresh = computed(() => drafts[NEW_KEY] ? { key: NEW_KEY, preset: null, name: "", platform: drafts[NEW_KEY].platform, kind: "preset", bundled: false, fresh: true } : null);
const listed = computed(() => [...fresh.value ? [fresh.value] : [], ...entries.value.filter((entry) => tab.value === "all" || entry.kind === tab.value)]);
const entry_of = (key) => key === NEW_KEY ? fresh.value : entries.value.find((entry) => entry.key === key) || null;
const current = computed(() => entry_of(selected_key.value));

/** An expert's saved values, which 还原 returns to and 已修改 counts against. */
function source_values(entry) {
  const preset = entry?.preset;
  if (!preset) return { label: "", description: "", portrait: "", system_prompt: "" };
  return { label: preset.label || preset.name, description: preset.description || "", portrait: preset.portrait || "", system_prompt: preset.system_prompt || "" };
}
const values_of = (entry) => entry ? { ...source_values(entry), ...drafts[entry.key] } : null;
const values = computed(() => values_of(current.value));
const EDITABLE = ["label", "description", "portrait", "system_prompt"];
const changed = (entry) => Boolean(entry) && (entry.fresh || EDITABLE.some((field) => (values_of(entry)[field] ?? "") !== (source_values(entry)[field] ?? "")));
const dirty = computed(() => changed(current.value));
const lock = computed(() => "");

// Bundled advisor official updates (only shown when local edits conflict with a new official version).
const update_modal_open = ref(false);
const update_diff = ref(null);
const update_diff_loading = ref(false);
const update_applying = ref("");
const FIELD_LABELS = computed(() => ({
  platform: t("平台"),
  label: t("名称"),
  description: t("描述"),
  model: t("模型"),
  effort: t("思考强度"),
  service_tier: t("速度"),
  portrait: t("形象"),
  system_prompt: t("主卡提示词"),
}));
const current_update = computed(() => current.value?.preset?.bundled_update || null);
async function open_update_diff() {
  const entry = current.value;
  if (!entry?.preset?.bundled_update || !available.value) return;
  update_modal_open.value = true;
  update_diff.value = null;
  update_diff_loading.value = true;
  try {
    const result = await bridge.local_request("presets", { action: "bundled-update-diff", name: entry.preset.name });
    update_diff.value = result?.diff || null;
  } catch (error) {
    bridge.notify("error", error.message);
    update_modal_open.value = false;
  } finally { update_diff_loading.value = false; }
}
async function apply_official_update(mode) {
  const entry = current.value;
  if (!entry?.preset || update_applying.value) return;
  update_applying.value = mode;
  try {
    await bridge.save_presets({ action: "apply-bundled-update", name: entry.preset.name, mode });
    if (mode === "overwrite") delete drafts[entry.key];
    update_modal_open.value = false;
    update_diff.value = null;
    bridge.notify("info", mode === "keep"
      ? t("已保留你的版本，不再提示这次官方更新。")
      : t("已备份原文件并更新到官方新版。"));
  } catch (error) {
    bridge.notify("error", error.message);
  } finally { update_applying.value = ""; }
}

// One quiet line under a name: the platform, with 顾问 in front for an advisor.
const sub_label = (entry) => entry.kind === "advisor" ? `${t("顾问")} · ${bridge.default_name(entry.platform)}` : bridge.default_name(entry.platform);
const identity = (platform) => bridge.identities?.[platform] || {};

function choose(key) {
  selected_key.value = key;
  skin_open.value = false;
}
/** The detail column on a narrow page replaces the list; 返回 goes back to it. */
const detail_open = computed(() => Boolean(current.value));
function back_to_list() { selected_key.value = ""; skin_open.value = false; }

// The first expert is chosen on a wide page, so the right column never opens empty; a phone opens on the list.
const page = ref(null), narrow = ref(false);
let resize = null;
onMounted(() => {
  if (typeof ResizeObserver === "function" && page.value) {
    resize = new ResizeObserver(([entry]) => { narrow.value = entry.contentRect.width <= 820; });
    resize.observe(page.value);
  }
  narrow.value = (page.value?.clientWidth || 1200) <= 820;
  if (!selected_key.value && !narrow.value && !props.target?.key && listed.value.length) selected_key.value = listed.value[0].key;
  refresh();
});
onBeforeUnmount(() => resize?.disconnect());
watch(() => props.target?.seq, () => {
  const key = props.target?.key;
  if (key && entry_of(key)) { tab.value = "all"; choose(key); }
}, { immediate: true });
// A deleted expert, or one gone after a refresh, falls back to the first in the list on a wide page.
watch(entries, () => {
  if (selected_key.value && !entry_of(selected_key.value)) selected_key.value = narrow.value ? "" : listed.value[0]?.key || "";
});
// A filter that hides the chosen expert moves the choice to the first one it shows (a new unsaved one stays).
watch(tab, () => {
  const entry = current.value;
  if (entry && !entry.fresh && !listed.value.some((item) => item.key === entry.key)) selected_key.value = narrow.value ? "" : listed.value[0]?.key || "";
});

/** Quiet refresh of the saved presets: the list already shows the last known ones; a failure keeps them. */
const refreshing = ref(false);
async function refresh() {
  if (!available.value || refreshing.value || !bridge.load_project_presets) return;
  refreshing.value = true;
  try { await bridge.load_project_presets({}); } catch { /* keep what is shown */ } finally { refreshing.value = false; }
}

// ---- editing ----
function write(field, value) {
  const entry = current.value;
  if (!entry) return;
  drafts[entry.key] = { ...drafts[entry.key], [field]: value };
}
function revert() {
  const entry = current.value;
  if (!entry || entry.fresh) return;
  delete drafts[entry.key];
}

/** The fields a save writes: the expert's own values for what this page does not edit (model, effort, access). */
function save_values(entry) {
  const preset = entry.preset || {};
  const edited = values_of(entry);
  return {
    ...edited, label: String(edited.label || "").trim(),
    model: preset.model || "", effort: preset.effort || "", service_tier: preset.service_tier || "",
    project_access: preset.project_access || member_default_access(view.value.launch),
  };
}

/** 保存: write the edits into this expert (a new one is saved for the first time). */
async function save() {
  const entry = current.value;
  if (!entry || saving[entry.key] || lock.value || !dirty.value) return;
  if (entry.fresh) return save_as();
  const edited = save_values(entry);
  if (!edited.label) return bridge.notify("warning", t("请填写专家名称"));
  saving[entry.key] = true;
  try {
    const saved = await bridge.save_preset_values({ name: entry.preset.name, scope: "global" }, edited);
    if (saved) { delete drafts[entry.key]; bridge.notify("info", t("已保存专家「{name}」", { name: edited.label })); }
  } finally { delete saving[entry.key]; }
}

/** 另存为新专家 / a new expert's first save: a new preset on the same platform, then choose it. */
async function save_as() {
  const entry = current.value;
  if (!entry || saving[entry.key]) return;
  const edited = save_values(entry);
  const platform = entry.fresh ? drafts[NEW_KEY]?.platform : entry.platform;
  if (!platform) return bridge.notify("warning", t("先配置一个平台，再新建专家"));
  const source_label = source_values(entry).label;
  const label = entry.fresh || edited.label !== source_label ? edited.label : t("{name} 副本", { name: source_label });
  if (!label) return bridge.notify("warning", t("请填写专家名称"));
  saving[entry.key] = true;
  try {
    const saved = await bridge.save_preset_values({ platform, scope: "global" }, edited, { label });
    if (!saved) return;
    delete drafts[entry.key];
    bridge.notify("info", t("已存为新专家「{name}」", { name: label }));
    await nextTick();
    const key = bridge.preset_key({ scope: "global", name: saved.name });
    if (entry_of(key)) choose(key);
  } finally { delete saving[entry.key]; }
}

/** 新建: an unsaved expert on the first configured platform, its name ready to type. */
const platforms = computed(() => Object.keys(bridge.launch_clients || {}).filter((name) => bridge.platform_configured(name) && !bridge.platform_disabled?.(name))
  .map((name) => ({ value: name, label: bridge.default_name(name) })));
const name_input = ref(null);
async function start_new() {
  const platform = platforms.value[0]?.value;
  if (!platform) return bridge.notify("warning", t("先配置一个平台，再新建专家"));
  if (!drafts[NEW_KEY]) drafts[NEW_KEY] = { platform, label: t("新专家"), description: "", portrait: "", system_prompt: "" };
  tab.value = "all";
  section.value = "profile";
  choose(NEW_KEY);
  await nextTick();
  name_input.value?.focus();
  name_input.value?.select();
}
function discard_new() {
  delete drafts[NEW_KEY];
  if (selected_key.value === NEW_KEY) selected_key.value = narrow.value ? "" : listed.value[0]?.key || "";
}
function imported(preset) {
  const key = bridge.preset_key({ scope: "global", ...preset });
  nextTick(() => { if (entry_of(key)) { tab.value = "all"; choose(key); } });
}

async function export_current() {
  const entry = current.value;
  if (!entry?.preset) return;
  try {
    const { download_expert } = await import("./workflow-files.js");
    download_expert(await bridge.local_request("workflows", { action: "export-expert", preset: entry.preset.name, scope: "global" }));
  } catch (error) { bridge.notify("error", error.message); }
}
async function confirm_remove() {
  const entry = removing.value;
  removing.value = null;
  if (!entry?.preset) return;
  delete drafts[entry.key];
  await bridge.delete_expert_preset(entry.preset.name);
}
const more_items = computed(() => {
  const entry = current.value;
  if (!entry || entry.fresh) return [];
  return [[
    { label: t("还原为已保存的内容"), icon: "i-lucide-rotate-ccw", disabled: !dirty.value, onSelect: revert },
    { label: t("另存为新专家"), icon: "i-lucide-copy-plus", disabled: Boolean(saving[entry.key]) || !available.value, onSelect: save_as },
    { label: t("导出"), icon: "i-lucide-download", disabled: !available.value, onSelect: export_current },
  ], [
    { label: t("删除专家"), icon: "i-lucide-trash-2", color: "error", disabled: !available.value, onSelect: () => { removing.value = entry; } },
  ]];
});

// ---- the card's light: its tone, and the glare / tilt that follow the pointer (as the picker's card) ----
const tone_of = (entry, portrait) => portrait ? (entry.kind === "advisor" ? "#c9a35a" : "#9aa3b5") : platform_pet(entry.platform)?.stage?.[0] || "#7c9cff";
const tone = computed(() => current.value ? tone_of(current.value, values.value?.portrait) : "#7c9cff");
const light = ref({ x: 50, y: 30, rx: 0, ry: 0 });
function tilt(event) {
  if (event.pointerType !== "mouse") return;
  const box = event.currentTarget.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width, y = (event.clientY - box.top) / box.height;
  light.value = { x: Math.round(x * 100), y: Math.round(y * 100), rx: +((0.5 - y) * 10).toFixed(2), ry: +((x - 0.5) * 12).toFixed(2) };
}
function untilt() { light.value = { ...light.value, rx: 0, ry: 0 }; }

// ---- 观点: the main card's "## 核心观点" (as expert-distill writes it), one stance per line ("- 话题 → 立场（日期）") ----
// Folded to three one-line stances so the header keeps its size (#39601); 全部 opens every stance in a bounded panel
// floating over the page, so nothing below moves. A click elsewhere or Esc closes it.
const VIEWS_SHOWN = 3;
const views_open = ref(false);
const views = computed(() => {
  const lines = String(values.value?.system_prompt || "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{2,3}\s*(核心)?观点/.test(line));
  if (start < 0) return [];
  const list = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3}\s/.test(line)) break;
    const item = line.match(/^\s*[-*]\s+(.+)$/)?.[1];
    if (!item) continue;
    const text = item.replace(/\*\*|`/g, "").trim();
    const parts = text.match(/^(.{1,24}?)\s*(?:→|｜|\|)\s*(.+?)\s*(?:[（(](\d{4}-\d{2}(?:-\d{2})?)[）)])?$/);
    list.push(parts ? { topic: parts[1], stance: parts[2], date: parts[3] || "" } : { topic: "", stance: text, date: "" });
  }
  return list;
});
watch(selected_key, () => {
  views_open.value = false;
  section.value = "profile";
});
const views_box = ref(null);
function close_views(event) {
  if (!views_open.value) return;
  if (event.type === "keydown" ? event.key === "Escape" : !views_box.value?.contains(event.target)) views_open.value = false;
}
onMounted(() => { document.addEventListener("pointerdown", close_views); document.addEventListener("keydown", close_views); });
onBeforeUnmount(() => { document.removeEventListener("pointerdown", close_views); document.removeEventListener("keydown", close_views); });

// ---- putting the expert to work ----
function start_room() {
  const entry = current.value;
  if (!entry?.preset) return;
  if (dirty.value) bridge.notify("warning", t("还有未保存的修改，新房间里用的是已保存的版本"));
  open_room_with_expert(entry.preset.name);
}
/** 交给 AI 打磨: MOSS gets the expert and the chosen job above its box as a quote; the owner adds a word and sends. */
const POLISH = [
  { id: "views", label: t("整理观点"), ask: t("请为这位专家整理「观点」：主卡加一节「## 观点」，每条一行写话题、一句话立场和日期，十来条以内；原话、出处与适用边界另存一份文件按需读取。只收有出处可核对的。") },
  { id: "distill", label: t("增量取经：更新出处与观点"), advisor: true, ask: t("请用 $expert-distill 给这位顾问做一次增量更新：按台账里的采集水位查新的公开分享，补进出处与观点；改动前先说明要改什么。") },
  { id: "prompt", label: t("打磨主卡提示词"), ask: t("请打磨这位专家的主卡提示词：保留它的做法、文风与观点的原意，改得更准、更短；改动前先给出前后对比。") },
];
function polish(job) {
  const entry = current.value;
  if (!entry?.preset) return;
  const label = source_values(entry).label;
  document.dispatchEvent(new CustomEvent("discuss:hand-to-moss", { detail: { excerpts: [{
    name: label, path: entry.preset.name,
    text: t("专家「{label}」（全局预设 {name}，{platform}）：{description}", { label, name: entry.preset.name, platform: bridge.default_name(entry.platform), description: entry.preset.description || "—" }),
    comment: job.ask,
  }] } }));
}
const polish_items = computed(() => [POLISH.map((job) => ({
  label: job.label, disabled: Boolean(job.advisor && current.value?.kind !== "advisor"), onSelect: () => polish(job),
}))]);

// ---- picture ----
const shown_custom = computed(() => {
  const entry = current.value;
  if (!entry) return "";
  return custom_portrait(values.value.portrait) || uploaded[entry.key] || entry.preset?.custom_portrait || custom_portrait(entry.preset?.portrait) || "";
});
const other_custom_portraits = computed(() => {
  const target = current.value;
  const own = shown_custom.value;
  const seen = new Set(own ? [own] : []);
  const list = [];
  for (const entry of entries.value) {
    if (!entry || entry.key === target?.key) continue;
    const pic = uploaded[entry.key] || entry.preset?.custom_portrait || custom_portrait(entry.preset?.portrait) || "";
    if (!pic || seen.has(pic)) continue;
    seen.add(pic);
    list.push({ key: entry.key, label: entry.preset?.label || entry.name, portrait: pic });
  }
  return list;
});
async function upload_portrait(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  const entry = current.value;
  if (!file || !entry) return;
  try {
    const encoded = await encode_portrait(file);
    uploaded[entry.key] = encoded;
    write("portrait", encoded);
  } catch (failure) { bridge.notify("error", t("形象图未更换：{value1}", { value1: failure.message })); }
}

// ---- skills and sources ----
const skill_source = computed(() => current.value?.preset ? { preset: current.value.preset.name, scope: "global" } : null);
// Read every advisor's source ledger ahead of time and keep it per advisor (across mounts and reloads), so opening the
// page or switching advisors shows 出处 at once while the chosen one is quietly refreshed in the background.
const ledger_scope = computed(() => view.value.file_cache_scope || "local");
const ledgers = computed(() => scope_ledgers(ledger_scope.value));
async function fetch_ledger(entry, { force = false } = {}) {
  if (!entry?.preset || entry.kind !== "advisor" || !available.value) return;
  const scope = ledger_scope.value;
  const store = scope_ledgers(scope);
  const key = entry.key;
  const req_key = `${scope}:${key}`;
  if (ledger_inflight.has(req_key) || (!force && key in store)) return;
  const mine = (ledger_seq[req_key] || 0) + 1;
  ledger_seq[req_key] = mine;
  ledger_inflight.add(req_key);
  try {
    const result = await bridge.local_request("workflows", { action: "skills", preset: entry.preset.name, scope: "global" });
    if (mine !== ledger_seq[req_key]) return;
    const files = (result.skills || []).find((skill) => skill.name === SOURCES)?.files || [];
    const next_files = files.filter((file) => /\.md$/i.test(file.path) && typeof file.text === "string")
      .sort((left, right) => ledger_rank(left.path) - ledger_rank(right.path));
    if (JSON.stringify(store[key] ?? null) !== JSON.stringify(next_files)) {
      store[key] = next_files;
      save_scope_ledgers(scope, store);
    }
  } catch { /* keep cached 出处 (if any) on refresh failure */ }
  finally { if (mine === ledger_seq[req_key]) ledger_inflight.delete(req_key); }
}
function preload_ledgers() {
  if (!available.value) return;
  for (const entry of entries.value) {
    if (entry.kind === "advisor") fetch_ledger(entry);
  }
}
const ledger_rank = (path) => /sources\.md$/i.test(path) ? 0 : /views\.md$/i.test(path) ? 1 : /tracking\.md$/i.test(path) ? 2 : 3;
watch(() => [entries.value.map((entry) => entry.key).join("\n"), available.value], preload_ledgers, { immediate: true });
watch(() => [selected_key.value, available.value], () => fetch_ledger(current.value, { force: true }), { immediate: true });
const ledger = computed(() => current.value ? ledgers.value[current.value.key] || null : null);
const render = (text) => window.discuss_markdown?.render_markdown ? window.discuss_markdown.render_markdown(text, []) : "";
const ledger_title = (path) => /sources\.md$/i.test(path) ? t("出处（sources.md）") : /views\.md$/i.test(path) ? t("观点原文（views.md）") : /tracking\.md$/i.test(path) ? t("追更记录（tracking.md）") : path.replace(/^sources\//, "");
// 出处 shows as a few links; the full files stay folded below them (as in the picker's 档案).
const short_url = (url) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
const source_links = computed(() => {
  const text = (ledger.value || []).find((file) => /sources\.md$/i.test(file.path))?.text || "";
  const links = new Map();
  for (const match of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s)>，。、]+)/g)) {
    const url = match[2] || match[3];
    if (!links.has(url)) links.set(url, match[1] || short_url(url));
  }
  return [...links].map(([url, label]) => ({ url, label }));
});
</script>

<template>
  <div ref="page" class="experts-page">
    <div class="experts-layout" :class="{ 'show-detail': detail_open }">
      <!-- The list: 全部 / 顾问 / 预设, with 新建 and 导入导出 on its bar. -->
      <section class="experts-list" :aria-label="t('专家列表')">
        <div class="experts-bar">
          <div class="experts-tabs" role="tablist">
            <button v-for="item in TABS" :key="item.id" type="button" role="tab" :aria-selected="tab === item.id" :class="{ 'is-on': tab === item.id }" @click="tab = item.id">{{ item.label }}</button>
          </div>
          <template v-if="!is_trial">
            <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-plus" :aria-label="t('新建')" :title="!available ? t('连接本机服务后可管理专家') : fresh ? t('先保存或丢弃正在新建的专家') : t('新建')" :disabled="!available || Boolean(fresh)" @click="start_new" />
            <ExpertIoMenu global-only @imported="imported"><UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-arrow-down-up" :aria-label="t('导入导出专家')" :title="t('导入导出专家')" :disabled="!available" /></ExpertIoMenu>
          </template>
        </div>
        <div class="experts-scroll">
          <p v-if="!available && !entries.length" class="experts-note">{{ t("连接本机服务后可管理专家") }}</p>
          <p v-else-if="!listed.length" class="experts-note">{{ tab === "advisor" ? t("还没有顾问。顾问是带自己技能与出处的专家，可以导入或用「取经」技能蒸馏。") : t("还没有专家，点「新建」或导入一位。") }}</p>
          <div class="experts-grid">
            <button v-for="entry in listed" :key="entry.key" type="button" class="experts-tile" :class="[`is-${entry.kind}`, { 'is-on': entry.key === selected_key }]"
              :style="{ '--tone': tone_of(entry, values_of(entry).portrait) }" :aria-current="entry.key === selected_key ? 'true' : undefined" :title="values_of(entry).label" @click="choose(entry.key)">
              <img v-if="values_of(entry).portrait" class="experts-art" :src="portrait_src(values_of(entry).portrait)" alt="" draggable="false" />
              <CardPet v-else :platform="entry.platform" :icon="identity(entry.platform).icon" pace="roster" />
              <span class="experts-vignette" />
              <span class="experts-sign"><UAvatar :src="identity(entry.platform).icon" :text="identity(entry.platform).initials" :alt="entry.platform" size="3xs" class="channel-avatar" :class="identity(entry.platform).style" /></span>
              <span v-if="entry.preset?.bundled_update" class="experts-update-dot" :title="t('有官方新版')" />
              <span class="experts-tile-name"><b>{{ values_of(entry).label || t("未命名") }}</b><small>{{ sub_label(entry) }}</small></span>
              <i class="experts-edge" />
            </button>
          </div>
        </div>
      </section>

      <!-- The chosen expert: scrolls with the whole page so the prompt grows instead of trapping a scrollbar. -->
      <section class="experts-detail" :aria-label="t('专家详情')" :style="{ '--tone': tone }">
        <template v-if="current && values">
          <header class="experts-head">
            <button v-if="narrow" type="button" class="experts-back" :aria-label="t('返回专家列表')" @click="back_to_list"><UIcon name="i-lucide-chevron-left" /></button>
            <div class="experts-portrait">
              <div :key="current.key" class="experts-card" :class="`is-${current.kind}`"
                :style="{ '--gx': light.x + '%', '--gy': light.y + '%', '--rx': light.rx + 'deg', '--ry': light.ry + 'deg' }" @pointermove="tilt" @pointerleave="untilt">
                <img v-if="values.portrait" class="experts-art" :src="portrait_src(values.portrait)" alt="" draggable="false" />
                <CardPet v-else :platform="current.platform" :icon="identity(current.platform).icon" />
                <span class="experts-vignette" />
                <span class="experts-holo" />
                <span class="experts-glare" />
                <span class="experts-card-sign"><UAvatar :src="identity(current.platform).icon" :text="identity(current.platform).initials" :alt="current.platform" size="2xs" class="channel-avatar" :class="identity(current.platform).style" /></span>
                <button type="button" class="experts-skin" :class="{ 'is-on': skin_open }" :aria-expanded="skin_open" @click.stop="skin_open = !skin_open">{{ t("换形象") }}</button>
                <span class="experts-plate">{{ values.label }}</span>
                <i class="experts-edge" />
              </div>
              <div class="experts-floor" />
              <div v-if="skin_open" class="experts-skins" role="dialog" :aria-label="t('换形象')">
                <header><span>{{ t("换形象") }}</span><button type="button" :aria-label="t('关闭')" @click="skin_open = false"><UIcon name="i-lucide-x" /></button></header>
                <div class="experts-skin-label">{{ t("官方") }}</div>
                <div class="experts-skin-grid">
                  <button type="button" :class="{ 'is-selected': !values.portrait }" :title="t('平台宠物')" @click="write('portrait', '')"><CardPet :platform="current.platform" :icon="identity(current.platform).icon" pace="still" /></button>
                  <button v-for="card in BUILTIN_CARDS" :key="card.value" type="button" :class="{ 'is-selected': values.portrait === card.value }" :title="card.label" :aria-label="card.label" @click="write('portrait', card.value)"><img :src="portrait_src(card.value)" alt="" /></button>
                </div>
                <div class="experts-skin-label">{{ t("专属") }}</div>
                <div class="experts-skin-custom">
                  <button v-if="shown_custom" type="button" class="experts-skin-thumb" :class="{ 'is-selected': values.portrait === shown_custom }" :title="t('专属形象')" :aria-label="t('专属形象')" @click="write('portrait', shown_custom)"><img :src="shown_custom" alt="" /></button>
                  <div>
                    <button type="button" class="experts-skin-upload" @click="portrait_input?.click()"><UIcon name="i-lucide-image-up" />{{ t("上传图片") }}</button>
                    <small>{{ t("按 3:4 居中裁切，压缩后随预设保存") }}</small>
                  </div>
                </div>
                <div v-if="other_custom_portraits.length" class="experts-skin-grid experts-skin-others">
                  <button v-for="item in other_custom_portraits" :key="item.key" type="button" class="is-locked" disabled aria-disabled="true"
                    :title="t('{name} 的专属形象（不可选）', { name: item.label })" :aria-label="t('{name} 的专属形象（不可选）', { name: item.label })"><img :src="item.portrait" alt="" /></button>
                </div>
                <input ref="portrait_input" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="upload_portrait" />
              </div>
            </div>
            <div class="experts-title">
              <input ref="name_input" class="experts-name" :value="values.label" :maxlength="MAX_LABEL" spellcheck="false" :placeholder="t('专家名称')" :aria-label="t('专家名称')"
                @input="write('label', $event.target.value)" @keydown.enter.prevent="$event.target.blur()" />
              <div v-if="!current.fresh" class="experts-sub-row">
                <small class="experts-sub" :title="sub_label(current)">{{ sub_label(current) }}</small>
                <button v-if="current_update && !is_trial" type="button" class="experts-update-chip" :title="t('查看与官方新版的差异')" @click="open_update_diff">{{ t("有新版") }}</button>
              </div>
              <USelect v-if="current.fresh" :model-value="drafts[NEW_KEY].platform" :items="platforms" size="xs" class="experts-platform" :aria-label="t('平台')" @update:model-value="(value) => write('platform', value)" />
            </div>
            <div class="experts-about">
              <textarea class="experts-description" :value="values.description" rows="2" :maxlength="MAX_DESCRIPTION" :aria-label="t('描述')" :placeholder="t('描述：一两句话说明这位专家擅长什么，房间里的成员和主持人会看到')" @input="write('description', $event.target.value)" />
              <div v-if="!current.fresh" class="experts-go">
                <UButton class="channel-primary-button" icon="i-lucide-play" :label="t('创建房间')" :title="t('用它开房间')" :disabled="!available" @click="start_room" />
                <UDropdownMenu :items="polish_items" :content="{ align: 'start' }" :ui="{ content: 'channel-menu' }">
                  <UButton color="neutral" variant="soft" icon="i-lucide-sparkles" :label="t('AI 打磨')" :title="t('交给 AI 打磨')" />
                </UDropdownMenu>
              </div>
            </div>
            <div v-if="!is_trial" class="experts-actions">
              <template v-if="current.fresh">
                <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-x" :label="t('丢弃')" @click="discard_new" />
                <UButton size="sm" color="primary" icon="i-lucide-save" :label="t('保存')" :loading="Boolean(saving[current.key])" :disabled="!available" @click="save" />
              </template>
              <template v-else>
                <UButton size="sm" color="primary" :variant="dirty ? 'solid' : 'soft'" icon="i-lucide-save" :label="t('保存')" :loading="Boolean(saving[current.key])" :disabled="!dirty || Boolean(lock) || !available" :title="lock || (!available ? t('连接本机服务后可管理专家') : undefined)" @click="save" />
                <UDropdownMenu :items="more_items" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }">
                  <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-ellipsis" :aria-label="t('更多')" :title="t('更多')" />
                </UDropdownMenu>
              </template>
            </div>
          </header>

          <nav class="experts-sections" role="tablist">
            <button v-for="item in SECTIONS" :key="item.id" type="button" role="tab" :aria-selected="section === item.id" :class="{ 'is-on': section === item.id }" @click="section = item.id">{{ item.label }}</button>
          </nav>
          <div class="experts-body">
            <template v-if="section === 'profile'">
              <section v-if="current.kind === 'advisor' && (source_links.length || ledger?.length)" class="experts-field">
                <span>{{ t("出处") }}</span>
                <ul class="experts-links">
                  <li v-for="link in source_links" :key="link.url"><a :href="link.url" target="_blank" rel="noopener noreferrer" :title="link.url">{{ link.label }}</a></li>
                  <li v-if="ledger?.length"><button type="button" class="experts-ledger-toggle" :class="{ 'is-on': ledger_open }" :aria-expanded="ledger_open" @click="ledger_open = !ledger_open">{{ t("原始文件 {count}", { count: ledger.length }) }}<UIcon name="i-lucide-chevron-down" /></button></li>
                </ul>
                <div v-if="ledger_open && ledger?.length" class="experts-ledger">
                  <details v-for="file in ledger" :key="file.path" class="experts-ledger-file">
                    <summary>{{ ledger_title(file.path) }}</summary>
                    <div class="markdown-body" v-html="render(file.text)" />
                  </details>
                </div>
              </section>
              <section v-if="views.length || current.kind === 'advisor'" class="experts-field experts-views">
                <span>{{ t("观点") }}</span>
                <ul v-if="views.length">
                  <li v-for="(view, index) in views" :key="index"><b v-if="view.topic">{{ view.topic }}</b>{{ view.stance }}<time v-if="view.date">{{ view.date }}</time></li>
                </ul>
                <p v-if="!views.length" class="experts-views-empty">{{ t("还没有整理观点。") }}<button v-if="!current.fresh" type="button" @click="polish(POLISH[0])">{{ t("交给 AI 整理") }}</button></p>
              </section>
              <label class="experts-field is-grow">
                <span>{{ t("主卡提示词") }}</span>
                <textarea class="experts-input is-prompt" :value="values.system_prompt" :maxlength="MAX_EXPERT_PROMPT" :placeholder="t('这位专家的身份、做法与文风；留空则使用软件预设')" @input="write('system_prompt', $event.target.value)" />
              </label>
            </template>
            <template v-else-if="section === 'skills'">
              <p v-if="!skill_source || !available" class="experts-note">{{ !available ? t("连接本机服务后可读取技能与出处") : t("先保存这位专家，再给它加技能") }}</p>
              <ExpertSkills v-else :source="skill_source" :exclude="[SOURCES]" />
            </template>
          </div>
        </template>
        <div v-else class="experts-empty">
          <UIcon name="i-lucide-user-star" />
          <p>{{ !available && !entries.length ? t("连接本机服务后可管理专家") : entries.length ? t("从左侧选一位专家查看和编辑") : t("还没有专家，点「新建」或导入一位。") }}</p>
        </div>
      </section>
    </div>
    <ConfirmDialog :open="Boolean(removing)" :title="t('删除专家「{name}」', { name: removing ? values_of(removing).label : '' })" :description="t('删除后将从预设列表中移除，已加入房间的成员不受影响。')"
      :confirm-label="t('删除')" danger @update:open="(value) => { if (!value) removing = null; }" @confirm="confirm_remove" />
    <UModal v-model:open="update_modal_open" :title="t('官方顾问有新版')" :ui="{ content: 'max-w-2xl' }">
      <template #body>
        <p v-if="update_diff_loading" class="experts-note">{{ t("正在读取差异…") }}</p>
        <div v-else-if="update_diff" class="experts-diff-body">
          <p class="experts-note">{{ update_diff.legacy_base ? t("未找到旧版基线，当前版本与官方新版存在以下差异，默认保留你的本地版本。") : t("你和官方都改过以下内容，默认保留你的本地版本。") }}</p>
          <section v-for="item in update_diff.fields" :key="item.key" class="experts-diff-item">
            <h4>{{ FIELD_LABELS[item.key] || item.key }}</h4>
            <div class="experts-diff-cols">
              <div><span>{{ t("当前本地") }}</span><pre>{{ item.local || t("（空）") }}</pre></div>
              <div><span>{{ t("官方新版") }}</span><pre>{{ item.official || t("（空）") }}</pre></div>
            </div>
          </section>
          <section v-for="item in update_diff.skills" :key="item.path" class="experts-diff-item">
            <h4>{{ t("技能文件：{path}", { path: item.path }) }}</h4>
            <div class="experts-diff-cols">
              <div><span>{{ t("当前本地") }}</span><pre>{{ item.missing_local ? t("（已删除）") : item.local }}</pre></div>
              <div><span>{{ t("官方新版") }}</span><pre>{{ item.missing_official ? t("（已移除）") : item.official }}</pre></div>
            </div>
          </section>
        </div>
      </template>
      <template #footer>
        <div class="experts-diff-footer">
          <UButton color="neutral" variant="soft" :label="t('保留我的')" :loading="update_applying === 'keep'" :disabled="Boolean(update_applying)" @click="apply_official_update('keep')" />
          <UButton color="primary" :label="t('采用官方新版（先备份）')" :loading="update_applying === 'overwrite'" :disabled="Boolean(update_applying)" @click="apply_official_update('overwrite')" />
        </div>
      </template>
    </UModal>
  </div>
</template>

<style scoped>
/* The page is the one scroller (as 统计): the list stays put beside it and the prompt grows with its text. A size
   container, so the sticky list and the detail's floor use the page's own height (100cqh), not the window's. */
.experts-page { flex: 1; min-width: 0; height: 100%; overflow-y: auto; scrollbar-gutter: stable both-edges; container: experts / size; }
.experts-layout {
  --experts-list-width: 340px; --gold: light-dark(#a67a1c, #ecc66b);
  max-width: calc(var(--experts-list-width) + var(--channel-reading-width, 960px));
  min-height: 100%; margin-inline: auto;
  display: grid; grid-template-columns: var(--experts-list-width) minmax(0, 1fr); align-items: stretch;
}
.experts-list { position: sticky; top: 0; align-self: start; height: 100cqh; display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 10px; min-width: 0; padding: 14px; }
.experts-bar { display: flex; align-items: center; gap: 2px; min-height: 36px; }
.experts-tabs { display: flex; flex: 1; gap: 2px; margin-right: 4px; padding: 3px; border-radius: 10px; background: var(--ui-bg-elevated); }
.experts-tabs button { display: inline-flex; flex: 1; align-items: center; justify-content: center; gap: 5px; height: 28px; border-radius: 7px; color: var(--ui-text-muted); font-size: 12.5px; }
.experts-tabs button.is-on { background: var(--ui-bg); color: var(--ui-text-highlighted); box-shadow: 0 1px 2px rgba(0, 0, 0, .12); }
.experts-scroll { display: grid; grid-auto-rows: max-content; align-content: start; gap: 4px; min-height: 0; overflow: auto; padding-right: 2px; }
.experts-skin-grid img, .experts-skin-thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 12%; }
.experts-note { margin: 0; color: var(--ui-text-muted); font-size: 12.5px; line-height: 1.6; }
.experts-note.is-error { color: var(--ui-error, #e5484d); }

.experts-detail { display: flex; flex-direction: column; min-width: 0; min-height: 100cqh; border-left: 1px solid var(--ui-border); }
/* The name, description and the two buttons sit as one block centred beside the card, so no gap opens under it. */
.experts-head { display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto; grid-template-rows: 1fr auto auto 1fr;
  grid-template-areas: "back card . ." "back card title title" "back card about about" "back card . ."; align-items: start; position: relative; column-gap: 28px; row-gap: 0; padding: 22px 24px 30px; background: radial-gradient(40% 90% at 14% 40%, color-mix(in srgb, var(--tone) 20%, transparent), transparent 72%); }
.experts-back { flex: none; display: grid; place-items: center; width: 30px; height: 30px; margin: 6px -6px 0 -10px; border-radius: 8px; color: var(--ui-text-muted); }
.experts-back:hover { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.experts-portrait { position: relative; flex: none; }
/* A list card: 3:4, the picture or pet, the platform's mark and the name, lifted under the pointer (as in the picker). */
.experts-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(92px, 1fr)); gap: 11px; padding: 4px 2px 12px; }
.experts-tile { position: relative; aspect-ratio: 3 / 4; overflow: hidden; border-radius: 11px; background: #14151a; outline: none; text-align: left;
  transform: translate3d(0, 0, 0); box-shadow: 0 0 0 1px rgba(255, 255, 255, .08); transition: transform .18s cubic-bezier(.2, .9, .3, 1), box-shadow .18s; }
.experts-tile:focus-visible { z-index: 1; transform: translate3d(0, -4px, 0); box-shadow: 0 16px 30px -10px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .2); }
@media (hover: hover) { .experts-tile:hover { z-index: 1; transform: translate3d(0, -4px, 0); box-shadow: 0 16px 30px -10px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .2); } }
.experts-tile.is-on { box-shadow: 0 0 0 1px rgba(255, 255, 255, .3), 0 0 26px -2px var(--tone); }
.experts-art { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 12%; user-select: none; }
.experts-vignette { position: absolute; inset: 0; background: linear-gradient(transparent 50%, rgba(5, 6, 9, .92)); pointer-events: none; }
.experts-sign { position: absolute; top: 6px; left: 6px; display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: #fff; }
.experts-sign :deep(.channel-avatar) { width: 12px; height: 12px; font-size: 6px; }
.experts-tile-name { position: absolute; left: 8px; right: 8px; bottom: 7px; color: #fff; font-size: 12px; font-weight: 650; line-height: 1.25; }
.experts-tile-name b { display: block; overflow: hidden; font-weight: inherit; white-space: nowrap; text-overflow: ellipsis; }
.experts-tile-name small { display: block; overflow: hidden; color: rgba(255, 255, 255, .6); font-size: 9.5px; font-weight: 500; white-space: nowrap; text-overflow: ellipsis; }
.experts-edge { position: absolute; inset: 0; border-radius: inherit; pointer-events: none; }
.experts-tile.is-advisor .experts-edge { box-shadow: inset 0 0 0 1.5px var(--gold); }
.experts-tile.is-on .experts-edge { box-shadow: inset 0 0 0 2px #fff; }
/* The chosen expert's card: big, tilting toward the pointer with a glare, and a holo sheen for an advisor. */
.experts-card { position: relative; width: clamp(180px, 17vw, 240px); aspect-ratio: 3 / 4; overflow: hidden; border-radius: 18px; background: #14151a;
  box-shadow: 0 30px 60px -18px rgba(0, 0, 0, .6), 0 0 0 1px rgba(255, 255, 255, .08);
  transform: perspective(900px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg)); transition: transform .25s cubic-bezier(.2, .9, .3, 1); animation: experts-card-in .42s cubic-bezier(.2, .9, .3, 1) backwards; }
.experts-card:hover { transition: transform .08s linear; }
.experts-holo { position: absolute; inset: 0; opacity: 0; mix-blend-mode: color-dodge; pointer-events: none; transition: opacity .25s; background-size: 260% 260%; background-position: var(--gx) var(--gy);
  background-image: linear-gradient(115deg, transparent 20%, rgba(255, 120, 200, .5) 36%, rgba(120, 200, 255, .5) 48%, rgba(140, 255, 170, .45) 60%, transparent 78%); }
.experts-card.is-advisor .experts-holo { opacity: .16; }
.experts-glare { position: absolute; inset: 0; opacity: 0; mix-blend-mode: soft-light; pointer-events: none; transition: opacity .25s; background: radial-gradient(circle at var(--gx) var(--gy), rgba(255, 255, 255, .75), transparent 52%); }
@media (hover: hover) { .experts-card:hover .experts-glare { opacity: 1; } .experts-card.is-advisor:hover .experts-holo { opacity: .4; } }
.experts-card .experts-edge { box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--tone) 55%, rgba(255, 255, 255, .2)); }
.experts-card.is-advisor .experts-edge { box-shadow: inset 0 0 0 2px var(--gold), inset 0 0 26px -6px color-mix(in srgb, var(--gold) 60%, transparent); }
.experts-card-sign { position: absolute; top: 12px; left: 12px; display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; background: #fff; box-shadow: 0 2px 8px rgba(0, 0, 0, .35); }
.experts-skin { position: absolute; top: 12px; right: 12px; z-index: 2; height: 26px; padding: 0 11px; border-radius: 999px; background: rgba(8, 9, 12, .5); backdrop-filter: blur(8px); color: #fff; font-size: 11.5px; opacity: 0; transition: opacity .2s; }
.experts-skin.is-on, .experts-skin:focus-visible { opacity: 1; }
@media (hover: hover) { .experts-card:hover .experts-skin { opacity: 1; } }
@media (hover: none) { .experts-skin { opacity: 1; } }
.experts-plate { position: absolute; left: 16px; right: 16px; bottom: 14px; overflow: hidden; color: #fff; font-size: 20px; font-weight: 700; line-height: 1.15; text-overflow: ellipsis; white-space: nowrap; }
.experts-floor { position: absolute; left: 8%; right: 8%; bottom: -26px; height: 28px; border-radius: 50%; background: radial-gradient(closest-side, color-mix(in srgb, var(--tone) 60%, transparent), transparent); filter: blur(10px); opacity: .75; pointer-events: none; }
@keyframes experts-card-in { from { opacity: 0; transform: translateY(14px) perspective(1400px) rotateY(-16deg) scale(.96); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .experts-card { animation: none; transform: none; } }
.experts-skins { position: absolute; top: 0; left: calc(100% + 12px); z-index: 20; width: 312px; padding: 14px; border-radius: 14px; background: var(--ui-bg-elevated); box-shadow: 0 24px 60px rgba(0, 0, 0, .35), inset 0 0 0 1px var(--ui-border); }
.experts-skins > header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; color: var(--ui-text-muted); font-size: 12px; }
.experts-skin-label { margin: 10px 0 6px; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 600; letter-spacing: .04em; }
.experts-skin-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; }
.experts-skin-grid > button, .experts-skin-thumb { position: relative; aspect-ratio: 3 / 4; overflow: hidden; border-radius: 6px; background: #14151a; }
.experts-skin-grid > button:hover, .experts-skin-thumb:hover { box-shadow: 0 0 0 2px var(--ui-text-highlighted); }
.experts-skin-grid > button.is-selected, .experts-skin-thumb.is-selected { box-shadow: 0 0 0 2px var(--ok, var(--ui-success)); }
.experts-skin-custom { display: flex; align-items: center; gap: 10px; }
.experts-skin-custom > div { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.experts-skin-custom small { color: var(--ui-text-dimmed); font-size: 11px; }
.experts-skin-thumb { flex: none; width: 46px; }
.experts-skin-upload { display: inline-flex; align-items: center; gap: 5px; color: var(--ui-text-highlighted); font-size: 12px; }
.experts-skin-others { margin-top: 8px; }
.experts-skin-grid > button.is-locked { opacity: .4; filter: grayscale(1); cursor: not-allowed; }
.experts-skin-grid > button.is-locked:hover { transform: none; box-shadow: none; }
.experts-back { grid-area: back; }
.experts-portrait { grid-area: card; }
.experts-title { grid-area: title; display: flex; flex-direction: column; gap: 6px; min-width: 0; padding-top: 8px; }
.experts-about { grid-area: about; align-self: start; display: flex; flex-direction: column; min-width: 0; }
.experts-actions { grid-area: actions; }
.experts-name { width: 100%; margin-left: -6px; padding: 2px 6px; border: 0; border-radius: 6px; outline: none; background: transparent; color: var(--ui-text-highlighted); font: inherit; font-size: 28px; font-weight: 750; letter-spacing: -.01em; }
.experts-name:hover { background: var(--ui-bg-elevated); }
.experts-name:focus { background: var(--ui-bg-elevated); box-shadow: inset 0 0 0 1px var(--channel-accent, var(--ui-primary)); }
.experts-platform { width: 180px; }
/* 保存 and ⋯ stay pinned to the header's top-right corner (#40001); the name leaves room for them. */
.experts-actions { position: absolute; top: 22px; right: 24px; display: flex; flex: none; align-items: center; gap: 6px; }
.experts-title { padding-right: 112px; }
.experts-sections { display: flex; gap: 18px; padding: 0 24px; border-bottom: 1px solid var(--ui-border); }
.experts-sections button { position: relative; height: 36px; color: var(--ui-text-muted); font-size: 13px; }
.experts-sections button.is-on { color: var(--ui-text-highlighted); font-weight: 600; }
.experts-sections button.is-on::after { content: ""; position: absolute; inset: auto 0 -1px; height: 2px; border-radius: 2px; background: var(--channel-accent, var(--ui-primary)); }
.experts-body { flex: 1; display: flex; flex-direction: column; gap: 18px; padding: 18px 24px 28px; }
.experts-field.is-grow { flex: 1 0 auto; }
.experts-body > :deep(.expert-skills) { flex: 1; }
.experts-field { display: flex; flex-direction: column; gap: 8px; }
.experts-field > span { display: flex; align-items: baseline; gap: 8px; color: var(--ui-text-highlighted); font-size: 13.5px; font-weight: 650; }
.experts-sub { color: var(--ui-text-dimmed); font-size: 12px; }
.experts-sub-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.experts-update-dot { position: absolute; top: 7px; right: 7px; width: 8px; height: 8px; border-radius: 50%; background: var(--ui-warning, #f59e0b); box-shadow: 0 0 0 1.5px #14151a; }
.experts-update-chip { height: 20px; padding: 0 8px; border-radius: 999px; background: color-mix(in srgb, var(--ui-warning, #f59e0b) 18%, transparent); color: var(--ui-warning, #d97706); font-size: 11px; font-weight: 650; }
.experts-update-chip:hover { background: color-mix(in srgb, var(--ui-warning, #f59e0b) 28%, transparent); }
.experts-diff-body { display: flex; flex-direction: column; gap: 14px; max-height: 60vh; overflow: auto; }
.experts-diff-item h4 { margin: 0 0 6px; font-size: 12.5px; font-weight: 650; color: var(--ui-text-highlighted); }
.experts-diff-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.experts-diff-cols > div { min-width: 0; border-radius: 8px; border: 1px solid var(--ui-border); background: var(--ui-bg-elevated); padding: 8px 10px; }
.experts-diff-cols span { display: block; margin-bottom: 4px; font-size: 11px; color: var(--ui-text-muted); }
.experts-diff-cols pre { margin: 0; max-height: 180px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 1.5; }
.experts-diff-footer { display: flex; justify-content: flex-end; gap: 8px; width: 100%; }
@media (max-width: 640px) { .experts-diff-cols { grid-template-columns: 1fr; } }
.experts-description { width: 100%; margin: 4px 0 0 -6px; padding: 4px 6px; border: 0; border-radius: 6px; outline: none; resize: none; field-sizing: content; min-height: 2lh; max-height: 6lh; background: transparent; color: var(--ui-text-toned); font: inherit; font-size: 13px; line-height: 1.6; }
.experts-description:hover { background: var(--ui-bg-elevated); }
.experts-views { display: flex; flex-direction: column; gap: 8px; }
.experts-views ul { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
.experts-views li b { margin-right: 8px; color: color-mix(in srgb, var(--tone) 70%, var(--ui-text-highlighted)); font-weight: 650; }
.experts-views li time { margin-left: 8px; color: var(--ui-text-dimmed); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.experts-views li { position: relative; padding-left: 14px; color: var(--ui-text-highlighted); font-size: 13px; line-height: 1.6; }
.experts-views li::before { content: ""; position: absolute; left: 2px; top: .65em; width: 5px; height: 5px; border-radius: 50%; background: var(--tone); box-shadow: 0 0 8px var(--tone); }
.experts-views-empty button:hover { color: var(--ui-text-highlighted); }
.experts-views-empty { margin: 0; color: var(--ui-text-dimmed); font-size: 12.5px; }
.experts-views-empty button { margin-left: 6px; color: var(--channel-accent, var(--ui-primary)); font-size: 12.5px; }
.experts-go { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 14px; }
.experts-description:focus { background: var(--ui-bg-elevated); box-shadow: inset 0 0 0 1px var(--channel-accent, var(--ui-primary)); }
.experts-links { display: flex; flex-wrap: wrap; gap: 6px 8px; margin: 0; padding: 0; list-style: none; }
.experts-links a { display: inline-block; max-width: 100%; padding: 3px 10px; overflow: hidden; border-radius: 999px; color: var(--ui-text-toned); font-size: 12.5px; white-space: nowrap; text-overflow: ellipsis; box-shadow: inset 0 0 0 1px var(--ui-border-muted); }
.experts-links a:hover { color: var(--ui-text-highlighted); }
.experts-input { width: 100%; padding: 10px 12px; border: 0; border-radius: 10px; outline: none; resize: vertical; background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); font: inherit; font-size: 13.5px; line-height: 1.7; box-shadow: inset 0 0 0 1px var(--ui-border-muted); }
.experts-input:focus { box-shadow: inset 0 0 0 1px var(--channel-accent, var(--ui-primary)); }
.experts-input.is-prompt { flex: 1 0 auto; min-height: 280px; field-sizing: content; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12.5px; line-height: 1.65; }
.experts-field :deep(.skill-files) { min-height: 220px; }
.experts-links button.experts-ledger-toggle { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px 3px 10px; border-radius: 999px; color: var(--ui-text-dimmed); font-size: 12.5px; white-space: nowrap; box-shadow: inset 0 0 0 1px var(--ui-border-muted); }
.experts-ledger-toggle:hover, .experts-ledger-toggle.is-on { color: var(--ui-text-highlighted); }
.experts-ledger-toggle svg { width: 13px; height: 13px; transition: transform .15s; }
.experts-ledger-toggle.is-on svg { transform: rotate(180deg); }
.experts-ledger { display: flex; flex-direction: column; gap: 8px; padding: 2px 0 0 2px; }
.experts-ledger-file { color: var(--ui-text-muted); }
.experts-ledger-file > summary { color: var(--ui-text-dimmed); font-size: 12px; cursor: pointer; }
.experts-ledger-file > div { padding: 8px 0 4px; font-size: 13px; line-height: 1.75; overflow-wrap: anywhere; }
.experts-empty { grid-row: 1 / -1; display: grid; place-content: center; justify-items: center; gap: 10px; height: 100%; color: var(--ui-text-dimmed); font-size: 13px; }
.experts-empty > span { width: 32px; height: 32px; font-size: 32px; }

/* A narrow page shows the list or the chosen expert, as the 服务 page does. */
@container experts (max-width: 820px) {
  .experts-layout { grid-template-columns: minmax(0, 1fr); }
  .experts-list { position: static; height: auto; }
  .experts-detail { border-left: 0; min-height: 100%; }
  .experts-layout.show-detail > .experts-list, .experts-layout:not(.show-detail) > .experts-detail { display: none; }
}
@container experts (max-width: 640px) {
  /* Narrow: 保存/更多 sit in the top-right corner beside the small sub-label, the name gets the full line below, the two big buttons stack at the card's foot. */
  .experts-head {
    grid-template-columns: auto auto minmax(0, 1fr) auto;
    grid-template-rows: auto auto 1fr auto auto;
    grid-template-areas: "back card sub actions" "back card name name" "back card . ." "back card go go" "desc desc desc desc";
    column-gap: 12px; row-gap: 4px; padding: 14px 16px 16px;
  }
  .experts-back { margin: 2px -6px 0 -8px; }
  .experts-title { display: contents; }
  .experts-name { grid-area: name; font-size: 20px; padding-block: 0; }
  .experts-sub, .experts-platform { grid-area: sub; align-self: center; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .experts-actions { position: static; align-self: start; gap: 2px; margin-top: -2px; padding-top: 0; }
  .experts-about { display: contents; }
  .experts-description { grid-area: desc; margin: 10px 0 0 -6px; width: calc(100% + 6px); }
  /* The main action at the card's foot, AI 打磨 above it (#40001). */
  .experts-go { grid-area: go; align-self: end; flex-direction: column-reverse; flex-wrap: nowrap; gap: 8px; margin-top: 0; padding-top: 8px; }
  .experts-go > * { width: 100%; }
  .experts-go :deep(button) { justify-content: center; white-space: nowrap; }
  .experts-card { width: 116px; border-radius: 12px; }
  .experts-skin { top: 5px; right: 5px; height: 18px; padding: 0 4px; font-size: 9px; }
  .experts-plate, .experts-card-sign { display: none; }
  .experts-sections { gap: 14px; padding: 0 16px; }
  .experts-body { padding: 14px 16px 24px; }
  .experts-skins { position: fixed; top: auto; bottom: 12px; left: 12px; right: 12px; width: auto; max-height: 70vh; overflow: auto; }
  .experts-input.is-prompt { min-height: 260px; }
}
</style>
