<script setup>
/**
 * The 档案 of the chosen entry in the member picker (room #35873, redesigned in #37396 / #37400): every entry has one.
 * An advisor's shows 出处 (its source ledger, skills/sources/sources.md: links first, the full ledger folded), 提示词 and
 * 技能; any other entry only 提示词. Each piece shows in one place and is edited where it shows: a click turns the prompt
 * or a skill's SKILL.md into a text box of the same size; leaving it or Ctrl + Enter keeps the edit, Esc drops it. Kept
 * edits are not written here: the picker counts them with its other unsaved fields and writes them on 更新 / 另存.
 *
 * Props: `preset` (the entry's saved preset, null for a platform), `advisor` (it has skills and sources), `prompt`
 * (`{ text, own, preset }`), `skillsEditable`, `skillDrafts` (`{ [path]: { text } }` kept but unsaved), `revision` (bumped
 * after the picker wrote skills, to read them again).
 * Emits: `prompt` (text) and `skill` (`{ path, text, digest, original }`).
 */
import { computed, inject, nextTick, ref, watch } from "vue";
import ExpertSkills from "./ExpertSkills.vue";
import { MAX_EXPERT_PROMPT } from "../runner/expert_prompts.mjs";
import { t } from "./i18n.js";

const props = defineProps({
  preset: { type: Object, default: null },
  advisor: Boolean,
  prompt: { type: Object, default: () => ({ text: "", own: false, preset: "" }) },
  skillsReadonly: Boolean,
  skillsReadonlyNote: { type: String, default: "" },
});
const emit = defineEmits(["prompt"]);
const { view, bridge } = inject("discussion");
const SOURCES = "sources";
const skills = ref(null), failure = ref("");
let request = 0;

const skill_source = computed(() => {
  if (!props.preset) return null;
  const scope = props.preset.scope || "global";
  const cwd = view.value.launch.workspace?.cwd || "";
  return {
    preset: props.preset.name,
    scope,
    ...(scope === "project" && props.preset.project_id ? { project_id: props.preset.project_id } : {}),
    ...(scope === "project" && cwd ? { cwd } : {}),
  };
});
const skill_blocked = computed(() => !view.value.launch.available ? t("连接本机服务后可读取技能与出处") : "");

/** Read the advisor's sources ledger from the local service; a failed read says why instead of an empty 档案. */
async function load() {
  const current = ++request;
  failure.value = "";
  if (!props.advisor || !skill_source.value) { skills.value = []; return; }
  if (!view.value.launch.available) { skills.value = []; failure.value = skill_blocked.value; return; }
  try {
    const result = await bridge.local_request("workflows", { action: "skills", ...skill_source.value });
    if (current === request) skills.value = result.skills || [];
  } catch (error) { if (current === request) { skills.value = []; failure.value = error.message; } }
}
watch([() => JSON.stringify(skill_source.value), () => props.advisor, skill_blocked], load, { immediate: true });

const render = (text) => window.discuss_markdown?.render_markdown ? window.discuss_markdown.render_markdown(text, []) : "";

// ---- the one block being edited: "prompt" ----
const editing = ref(""), draft = ref(""), box_height = ref(0), root = ref(null);
async function start(key, text, event) {
  if (editing.value) return;
  box_height.value = event?.currentTarget?.offsetHeight || 0;
  editing.value = key; draft.value = text;
  await nextTick();
  root.value?.querySelector(".member-dossier-box")?.focus();
}
/** Keep the edit (leaving the box or Ctrl + Enter); unchanged text keeps nothing. */
function finish() {
  const key = editing.value;
  if (!key) return;
  editing.value = "";
  if (key === "prompt") emit("prompt", draft.value);
}
function on_key(event) {
  if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); editing.value = ""; }
  else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); finish(); }
}
watch(() => props.preset?.name + "|" + props.prompt.text, () => { editing.value = ""; });

const sources_text = computed(() => (skills.value || []).find((skill) => skill.name === SOURCES)?.files.find((file) => /\.md$/i.test(file.path) && file.text)?.text || "");
const sources_html = computed(() => sources_text.value ? render(sources_text.value.replace(/^#\s+.*\n+/, "")) : "");
// 出处 leads the 档案 as a short list of links and the collection date; the full ledger stays one click away (room #37343).
const MAX_SOURCE_LINKS = 5;
const short_url = (url) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
const source_links = computed(() => {
  const links = new Map();
  for (const match of sources_text.value.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s)>，。、]+)/g)) {
    const url = match[2] || match[3];
    if (!links.has(url)) links.set(url, match[1] || short_url(url));
  }
  return [...links].map(([url, label]) => ({ url, label }));
});
const sources_date = computed(() => sources_text.value.match(/(?:采集于|采集日期)[*：:\s]*(\d{4}-\d{2}-\d{2})/)?.[1] || "");
const prompt_note = computed(() => props.prompt.own ? "" : props.prompt.preset ? t("软件预设") : "");
</script>

<template>
  <div ref="root" class="member-dossier">
    <section v-if="advisor">
      <h5>{{ t("出处") }}<small v-if="sources_date">{{ t("采集于 {date}", { date: sources_date }) }}</small></h5>
      <ul v-if="source_links.length" class="member-dossier-sources">
        <li v-for="link in source_links.slice(0, MAX_SOURCE_LINKS)" :key="link.url"><a :href="link.url" target="_blank" rel="noopener noreferrer" :title="link.url">{{ link.label }}</a></li>
      </ul>
      <details v-if="sources_html" class="member-dossier-ledger">
        <summary>{{ source_links.length > MAX_SOURCE_LINKS ? t("完整台账（另有 {count} 条来源）", { count: source_links.length - MAX_SOURCE_LINKS }) : t("完整台账") }}</summary>
        <div class="member-dossier-text markdown-body" v-html="sources_html" />
      </details>
      <p v-else-if="skills && !failure" class="member-dossier-empty">{{ t("没有消息源台账") }}</p>
    </section>
    <section>
      <h5>{{ t("提示词") }}<small v-if="prompt_note">{{ prompt_note }}</small></h5>
      <textarea v-if="editing === 'prompt'" v-model="draft" class="member-dossier-box" :style="{ minHeight: box_height + 'px' }" :maxlength="MAX_EXPERT_PROMPT"
        :placeholder="t('例如：回答先给结论，控制在三段以内。')" :aria-label="t('提示词')" @blur="finish" @keydown="on_key" />
      <div v-else class="member-dossier-block member-dossier-plain" :class="{ 'is-empty': !prompt.text }" role="button" tabindex="0" :title="t('点击修改')"
        @click="start('prompt', prompt.text, $event)" @keydown.enter.prevent="start('prompt', prompt.text, $event)">{{ prompt.text || t("还没有提示词，点击添加") }}</div>
    </section>
    <section v-if="skill_source" class="member-dossier-skills-section">
      <h5>{{ t("技能") }}</h5>
      <ExpertSkills :source="skill_source" :blocked="skill_blocked" :readonly="skillsReadonly" :readonly-note="skillsReadonlyNote" :exclude="[SOURCES]" />
    </section>
  </div>
</template>

<style scoped>
.member-dossier section { margin-bottom: 28px; animation: dossier-rise .45s cubic-bezier(.2, .9, .3, 1) both; }
.member-dossier section:nth-child(2) { animation-delay: .05s; }
.member-dossier section:nth-child(3) { animation-delay: .1s; }
.member-dossier h5 { display: flex; align-items: baseline; gap: 10px; margin: 0 0 12px; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 700; }
.member-dossier h5 small { margin-left: auto; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 500; }
.member-dossier-text { color: var(--ui-text-toned); font-size: 13.5px; line-height: 1.75; overflow-wrap: anywhere; }
.member-dossier-text :deep(p), .member-dossier-text :deep(ul), .member-dossier-text :deep(ol) { margin: 0 0 10px; }
.member-dossier-text :deep(li) { margin-bottom: 6px; }
.member-dossier-plain { color: var(--ui-text-toned); font-size: 13.5px; line-height: 1.75; white-space: pre-wrap; overflow-wrap: anywhere; }
.member-dossier-plain.is-empty { color: var(--ui-text-dimmed); }
/* Click to edit, no buttons (#37396): a light ground and a small ✎ on hover; on touch, where nothing hovers, the ✎ stays. */
.member-dossier-block { position: relative; margin: -8px -10px; padding: 8px 30px 8px 10px; border-radius: 8px; cursor: text; transition: background-color .15s; }
.member-dossier-block::after { content: ""; position: absolute; top: 10px; right: 10px; width: 12px; height: 12px; background: var(--channel-accent, var(--ui-primary)); opacity: 0; transition: opacity .15s;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z'/%3E%3C/svg%3E") center / contain no-repeat; }
.member-dossier-block:focus-visible { outline: none; background: var(--ui-bg-elevated); }
.member-dossier-block:focus-visible::after { opacity: 1; }
@media (hover: hover) { .member-dossier-block:hover { background: var(--ui-bg-elevated); } .member-dossier-block:hover::after { opacity: 1; } }
@media (hover: none) { .member-dossier-block::after { opacity: .6; } }
.member-dossier-box { display: block; width: calc(100% + 20px); margin: -8px -10px; padding: 8px 10px; border: 0; border-radius: 8px; outline: none; resize: vertical; field-sizing: content;
  background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); font: inherit; font-size: 13.5px; line-height: 1.75; box-shadow: inset 0 0 0 1px var(--channel-accent, var(--ui-primary)); }
.member-dossier-box.is-code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12.5px; line-height: 1.65; }
.member-dossier-empty, .member-dossier-note { margin: 0 0 10px; color: var(--ui-text-dimmed); font-size: 12.5px; line-height: 1.6; }
.member-dossier-sources { display: flex; flex-wrap: wrap; gap: 6px 8px; margin: 0 0 8px; padding: 0; list-style: none; }
.member-dossier-sources a { display: inline-block; max-width: 100%; padding: 4px 10px; overflow: hidden; border-radius: 999px; background: var(--ui-bg-elevated); color: var(--ui-text-toned); font-size: 12.5px; white-space: nowrap; text-overflow: ellipsis; box-shadow: inset 0 0 0 1px var(--ui-border-muted); }
.member-dossier-sources a:hover { color: var(--ui-text-highlighted); box-shadow: inset 0 0 0 1px var(--ui-border-accented); }
.member-dossier-ledger summary { color: var(--ui-text-dimmed); font-size: 12px; cursor: pointer; }
.member-dossier-ledger summary:hover { color: var(--ui-text-highlighted); }
.member-dossier-ledger > div { margin-top: 10px; }
.member-dossier-skills-section :deep(.expert-skills) { height: auto; }
.member-dossier-skills-section :deep(.skill-files) { min-height: 240px; }
@keyframes dossier-rise { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .member-dossier section { animation: none; } }
</style>
