<script setup>
/**
 * An advisor's 档案 in the member picker (room #35873): its 工作方法 (the expert prompt), 技能 (each skill's name and
 * when to use it) and 出处 (the advisor's source ledger, skills/sources/sources.md). Read-only; skills are edited from
 * 管理技能.
 *
 * Props: `preset` (the advisor's saved preset: `name`, `scope`, `project_id`), `prompt` (its expert prompt text).
 */
import { computed, inject, ref, watch } from "vue";
import { t } from "./i18n.js";

const props = defineProps({ preset: { type: Object, required: true }, prompt: { type: String, default: "" } });
const { view, bridge } = inject("discussion");
const SOURCES = "sources";
const skills = ref(null), failure = ref("");
let request = 0;

/** Read the advisor's skills from the local service; a failed read says why instead of an empty 档案. */
async function load() {
  const current = ++request;
  failure.value = "";
  if (!view.value.launch.available) { skills.value = []; failure.value = t("连接本机服务后可读取技能与出处"); return; }
  try {
    const result = await bridge.local_request("workflows", { action: "skills", preset: props.preset.name, scope: props.preset.scope || "global",
      ...(props.preset.scope === "project" && props.preset.project_id ? { project_id: props.preset.project_id } : {}) });
    if (current === request) skills.value = result.skills || [];
  } catch (error) { if (current === request) { skills.value = []; failure.value = error.message; } }
}
watch(() => props.preset.name + (props.preset.scope || ""), load, { immediate: true });

const render = (text) => window.discuss_markdown?.render_markdown ? window.discuss_markdown.render_markdown(text, []) : "";
const method_html = computed(() => props.prompt.trim() ? render(props.prompt) : "");
const own_skills = computed(() => (skills.value || []).filter((skill) => skill.name !== SOURCES));
const sources_text = computed(() => (skills.value || []).find((skill) => skill.name === SOURCES)?.files.find((file) => /\.md$/i.test(file.path) && file.text)?.text || "");
const sources_html = computed(() => sources_text.value ? render(sources_text.value.replace(/^#\s+.*\n+/, "")) : "");
</script>

<template>
  <div class="member-dossier">
    <section>
      <h5>{{ t("工作方法") }}</h5>
      <div v-if="method_html" class="member-dossier-text markdown-body" v-html="method_html" />
      <p v-else-if="prompt.trim()" class="member-dossier-plain">{{ prompt }}</p>
      <p v-else class="member-dossier-empty">{{ t("这位顾问没有专属提示词") }}</p>
    </section>
    <section>
      <h5>{{ t("技能") }}<small v-if="skills">{{ t("{count} 项", { count: own_skills.length }) }}</small></h5>
      <p v-if="!skills" class="member-dossier-empty">{{ t("正在读取…") }}</p>
      <p v-else-if="failure" class="member-dossier-empty">{{ failure }}</p>
      <p v-else-if="!own_skills.length" class="member-dossier-empty">{{ t("还没有技能") }}</p>
      <div v-for="skill in own_skills" :key="skill.name" class="member-dossier-skill">
        <b>{{ skill.name }}</b>
        <p>{{ skill.description || t("没有描述") }}</p>
      </div>
    </section>
    <section>
      <h5>{{ t("出处") }}</h5>
      <p class="member-dossier-note">{{ preset.description }}</p>
      <div v-if="sources_html" class="member-dossier-text markdown-body" v-html="sources_html" />
      <p v-else-if="skills && !failure" class="member-dossier-empty">{{ t("没有消息源台账") }}</p>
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
.member-dossier-plain { margin: 0; color: var(--ui-text-toned); font-size: 13.5px; line-height: 1.75; white-space: pre-wrap; }
.member-dossier-empty, .member-dossier-note { margin: 0 0 10px; color: var(--ui-text-dimmed); font-size: 12.5px; line-height: 1.6; }
.member-dossier-skill { margin-bottom: 10px; padding: 14px 16px; border-radius: 12px; background: var(--ui-bg-elevated); box-shadow: inset 0 0 0 1px var(--ui-border-muted); }
.member-dossier-skill b { color: var(--ui-text-highlighted); font-size: 14px; }
.member-dossier-skill p { margin: 6px 0 0; color: var(--ui-text-muted); font-size: 13px; line-height: 1.6; }
@keyframes dossier-rise { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .member-dossier section { animation: none; } }
</style>
