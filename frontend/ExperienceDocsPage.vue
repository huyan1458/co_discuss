<script setup>
/**
 * The host's strategy and memory as two numbered documents: read, edit as a whole, renew or delete lapsed memory, and go back through versions.
 * With `roomId`, the strategy is that room's own copy (`room_document`); memory stays the global one.
 */
import { computed, inject, onMounted, ref, shallowRef } from "vue";
import ExperienceDocsHistory from "./ExperienceDocsHistory.vue";
import ExperienceMembers from "./ExperienceMembers.vue";
import { memory_body, memory_expiry, numbered_lines, renewed_day, with_expiry } from "./experience-docs.js";
import { t } from "./i18n.js";
import { load_prompts } from "./system-prompts-store.js";

const props = defineProps({ roomId: { type: String, default: "" } });
const { view, bridge } = inject("discussion");
const TABS = ["strategy", "memory", "members"];
const TAB_LABELS = { strategy: () => t("策略"), memory: () => t("记忆"), members: () => t("成员") };
const tab = ref("strategy");
const history_open = ref(false);
// The history opens on the update to merge when reached from 全局已到第 M 版.
const history_entry = ref("");
const unreachable = ref(false);
const docs = computed(() => view.value.launch.host_experience?.documents || null);
// The room's copy, kept here: the page's own reads carry it, the periodic global refresh does not.
const initial_room = view.value.launch.host_experience?.room_document;
const room_doc = shallowRef(props.roomId && initial_room?.room_id === props.roomId ? initial_room : null);
const room_mode = computed(() => Boolean(props.roomId));
const room_title = computed(() => view.value.rooms.find(item => item.id === props.roomId)?.title || props.roomId);
// The tab shows the room's copy: only the strategy, in a room.
const room_tab = computed(() => room_mode.value && tab.value === "strategy");
const scoped = () => room_tab.value ? { room: props.roomId } : {};
function took(result) {
  const copy = result?.room_document;
  if (props.roomId && copy?.room_id === props.roomId) room_doc.value = copy;
  return result;
}
// The owner's edit: `{ document, text, summary }`. Only one document is edited at a time.
const draft = ref(null);
// A save on its way: its text shows at once and goes back to the draft only if the write fails.
const saving = ref(null);

const text_of = name => saving.value?.document === name ? saving.value.text
  : room_mode.value && name === "strategy" ? room_doc.value?.strategy || "" : docs.value?.[name] || "";
const changed = computed(() => new Set(saving.value?.document === "strategy" ? [] : (room_mode.value ? room_doc.value : docs.value)?.changed_lines || []));
// 版本历史's dot: an update waits to be merged into this strategy (official, or the global one for a room's copy); only on 策略.
const update_pending = computed(() => tab.value === "strategy" && Boolean((room_mode.value ? room_doc.value?.update : docs.value?.official_update)?.pending));
const ready = computed(() => Boolean(docs.value && (!room_tab.value || room_doc.value)));
const expired = computed(() => new Set(saving.value?.document === "memory" ? [] : docs.value?.expired_lines || []));
const lines = computed(() => numbered_lines(text_of(tab.value)).map(line => ({
  ...line,
  heading: line.text.match(/^(#{1,6})\s/)?.[1].length || 0,
  changed: tab.value === "strategy" && changed.value.has(line.no),
  expired: tab.value === "memory" && expired.value.has(line.no),
})));
// 成员 holds the members' prompts; 编辑 and 版本历史 belong to the two documents and stay in place, disabled there.
const on_members = computed(() => tab.value === "members");
const head_note = computed(() => {
  if (on_members.value) return t("各平台、各成员的提示词");
  if (!ready.value) return unreachable.value ? t("连接本机服务后管理经验") : t("正在读取…");
  if (room_tab.value) return room_doc.value.enabled
    ? t("本房间稿，从第 {base} 版分出 · 第 {version} 版", { base: room_doc.value.base_version, version: room_doc.value.version })
    : t("未开启本房间单独一份，主持人用全局稿");
  if (room_mode.value) return t("记忆沿用全局 · 第 {version} 版", { version: docs.value.version });
  if (!docs.value.active) return t("尚未启用 · 保存后即作为第 1 版发给主持人");
  return t("第 {version} 版", { version: docs.value.version });
});

async function read() {
  try {
    took(await bridge.manage_experience({ action: "document_read", ...(props.roomId ? { room: props.roomId } : {}) }));
    unreachable.value = false;
  } catch (error) {
    unreachable.value = true;
    if (!docs.value) bridge.notify("error", error.message);
  }
}
onMounted(() => {
  read();
  load_prompts(bridge);
});

const can_edit = computed(() => ready.value && (!room_tab.value || room_doc.value.enabled));
function start_edit() {
  if (!can_edit.value || saving.value) return;
  draft.value = { document: tab.value, text: text_of(tab.value), summary: "" };
}

/** Saves one document as a whole against the revision it was read at; a stale revision is refused, never retried. */
async function save(document, text, summary, back_to_draft) {
  if (!docs.value || saving.value) return;
  saving.value = { document, text };
  try {
    const room = room_mode.value && document === "strategy";
    took(await bridge.manage_experience({ action: "document_save", revision: room ? room_doc.value.revision : docs.value.revision, [document]: text,
      ...(summary ? { summary } : {}), ...(room ? { room: props.roomId } : {}) }));
  } catch (error) {
    if (back_to_draft) draft.value = back_to_draft;
    bridge.notify("error", error.message);
    read();
  } finally { saving.value = null; }
}
function save_draft() {
  const current = draft.value;
  draft.value = null;
  save(current.document, current.text, current.summary.trim(), current);
}
/** Renewing or deleting a lapsed memory line saves the whole memory with only that line changed. */
function change_memory(no, replacement, summary) {
  const rows = text_of("memory").split("\n");
  if (replacement == null) rows.splice(no - 1, 1);
  else rows[no - 1] = replacement;
  save("memory", rows.join("\n"), summary);
}
const renew = line => change_memory(line.no, with_expiry(line.text, renewed_day()), t("续期第 {line} 行", { line: line.no }));
const remove = line => change_memory(line.no, null, t("删除第 {line} 行", { line: line.no }));
function open_history(entry = "") {
  history_entry.value = entry;
  history_open.value = true;
}
function close_history() {
  history_open.value = false;
  read();
}
</script>

<template>
  <section class="experience-page docs-page" :aria-label="t('经验')">
    <nav class="experience-nav" :aria-label="t('经验')">
      <button v-for="name in TABS" :key="name" type="button" class="experience-nav-item" :aria-current="tab === name ? 'page' : undefined"
        :disabled="Boolean(draft)" @click="tab = name">{{ TAB_LABELS[name]() }}</button>
      <div class="docs-tools">
        <UButton icon="i-lucide-pencil" :label="t('编辑')" size="sm" color="neutral" variant="ghost" :disabled="on_members || !can_edit || Boolean(draft) || Boolean(saving)" :title="on_members ? t('只用于策略和记忆') : undefined" @click="start_edit" />
        <span class="docs-history-button">
          <UButton icon="i-lucide-history" :label="t('版本历史')" size="sm" color="neutral" variant="ghost" :disabled="on_members || !ready || Boolean(draft)"
            :title="on_members ? t('只用于策略和记忆') : update_pending ? t('有新版待合入') : undefined" @click="open_history()" />
          <span v-if="update_pending && !on_members" class="docs-dot" aria-hidden="true" />
        </span>
      </div>
    </nav>
    <div class="docs-note-row">
      <p class="docs-note"><template v-if="room_mode && !on_members"><strong class="docs-room">{{ t("房间：{title}", { title: room_title }) }}</strong> · </template>{{ head_note }}</p>
      <div id="docs-members-add" class="docs-note-action">
        <button v-if="room_tab && room_doc?.enabled && room_doc.update?.pending && !draft" type="button" class="docs-global-link" @click="open_history('__update')">
          {{ t("全局已到第 {version} 版", { version: room_doc.global_version }) }}<UIcon name="i-lucide-chevron-right" />
        </button>
      </div>
    </div>
    <ExperienceMembers v-if="on_members" head-target="#docs-members-add" />
    <div v-else-if="!ready" class="experience-section" role="status" :aria-label="t('正在读取…')">
      <USkeleton v-for="index in 6" :key="index" class="h-5 w-full" />
    </div>
    <form v-else-if="draft" class="docs-editor" @submit.prevent="save_draft">
      <textarea v-model="draft.text" class="experience-field docs-field" spellcheck="false" :aria-label="TAB_LABELS[draft.document]()" />
      <p v-if="draft.document === 'strategy'" class="docs-hint">{{ t("一句一行；六个二级标题保持不变：通用、均衡、求快、深入、省 Token、附录：模型顺位。") }}</p>
      <p v-else class="docs-hint">{{ t("一行一条，行尾写到期日，如 〔至 2026-12-30〕。") }}</p>
      <input v-model="draft.summary" class="experience-field" maxlength="120" :placeholder="t('这次改了什么（选填）')" :aria-label="t('这次改了什么（选填）')" />
      <div class="docs-actions">
        <UButton color="neutral" variant="ghost" :label="t('取消')" @click="draft = null" />
        <UButton type="submit" :label="t('保存')" :disabled="(room_tab || docs.active) && draft.text === text_of(draft.document)" />
      </div>
    </form>
    <div v-else-if="!lines.length" class="experience-group experience-empty-card is-first">
      <strong>{{ tab === "memory" ? t("还没有记忆") : t("策略为空") }}</strong>
      <p>{{ tab === "memory" ? t("主持人记下的观察经你确认后出现在这里，到期后不再发给主持人。") : t("点“编辑”写下你的策略。") }}</p>
    </div>
    <ol v-else class="docs-lines" :class="{ 'is-saving': saving?.document === tab }">
      <li v-for="line in lines" :key="line.no" class="docs-line" :class="{ 'is-heading': line.heading, 'is-title': line.heading && line.heading <= 2, 'is-changed': line.changed, 'is-expired': line.expired }"
        :title="line.changed ? t('与官方不同') : line.expired ? t('已到期，不再发给主持人') : undefined">
        <span class="docs-no" aria-hidden="true">{{ line.no }}</span>
        <span class="docs-text">
          <template v-if="tab === 'memory' && memory_expiry(line.text)">{{ memory_body(line.text) }} <small class="docs-expiry">{{ t("至 {date}", { date: memory_expiry(line.text) }) }}</small></template>
          <template v-else-if="line.heading">{{ line.text.replace(/^#{1,6}\s+/, "") }}</template>
          <template v-else>{{ line.text || " " }}</template>
        </span>
        <span v-if="line.changed" class="experience-tag is-accent docs-mark">{{ t("已改") }}</span>
        <span v-if="line.expired" class="docs-line-tools">
          <UButton size="xs" color="neutral" variant="ghost" :label="t('续期')" :title="t('延长 14 天')" :disabled="Boolean(saving)" @click="renew(line)" />
          <UButton size="xs" color="neutral" variant="ghost" :label="t('删除')" :disabled="Boolean(saving)" @click="remove(line)" />
        </span>
      </li>
    </ol>
    <ExperienceDocsHistory v-if="history_open" :room-id="room_tab ? roomId : ''" :room-doc="room_tab ? room_doc : null" :entry="history_entry" @updated="took" @close="close_history" />
  </section>
</template>

<style>
/* Not scoped: ExperienceMembers (成员 tab) shares these experience- classes. */
/* The page scrolls itself like 工作流; rules are paragraphs, so the column stays at 880px to keep lines readable. */
.experience-page { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; align-content: start; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; padding: 24px max(28px, calc((100% - 880px) / 2)) 40px; overflow-wrap: anywhere; }
.experience-page { gap: 14px; }
.experience-nav { display: flex; align-items: center; gap: 4px; padding-bottom: 8px; border-bottom: 1px solid var(--ui-border-muted); }
.experience-nav-item { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 6px 12px; border-radius: 8px; color: var(--ui-text-muted); font-size: 14px; white-space: nowrap; }
@media (hover: hover) {
  .experience-nav-item:hover { background: color-mix(in srgb, var(--ui-text) 5%, transparent); }
}
.experience-nav-item[aria-current="page"] { background: color-mix(in srgb, var(--channel-accent) 12%, transparent); color: var(--ui-text-highlighted); font-weight: 600; }
@media (max-width: 640px) {
  .experience-nav-item { padding-inline: 8px; }
}
.experience-empty-card.is-first { display: grid; justify-items: center; gap: 6px; padding: 36px 20px; text-align: center; }
.experience-empty-card.is-first strong { color: var(--ui-text-highlighted); font-size: 14px; }
.experience-empty-card.is-first p { margin: 0 0 8px; }
.experience-fixed-head { justify-content: space-between; width: 100%; color: var(--ui-text-muted); font-size: 13px; text-align: left; }
.experience-fixed-chevron { flex-shrink: 0; transition: transform .15s; }
.experience-fixed-chevron.is-up { transform: rotate(180deg); }
.experience-empty-card { padding: 20px 14px; color: var(--ui-text-muted); font-size: 13px; text-align: center; }
.experience-tag.is-error { color: var(--ui-error); }
.experience-section { display: grid; gap: 8px; }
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
.experience-tag.is-accepted, .experience-tag.is-edited { color: var(--ui-success); }
.experience-tag { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-muted); font-size: 12px; line-height: 18px; }
.experience-tag.is-link { cursor: pointer; }
@media (hover: hover) {
  .experience-tag.is-link:hover { color: var(--ui-text-highlighted); }
}
.experience-tag.is-busy, .experience-tag.is-accent { background: color-mix(in srgb, var(--channel-accent) 14%, transparent); color: var(--channel-accent); }
.experience-tag.is-warning { color: var(--ui-warning); }
.experience-tag.is-effective { color: var(--ui-success); }
.experience-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.experience-editor { flex: 1; display: grid; gap: 10px; }
.experience-editor label { display: grid; gap: 4px; color: var(--ui-text-muted); font-size: 12px; }
.experience-field { width: 100%; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg); color: var(--ui-text); font-size: 14px; line-height: 1.6; resize: vertical; }
.experience-field:focus { outline: 2px solid var(--channel-accent); outline-offset: -1px; }
@media (max-width: 640px) {
  .experience-page { padding: 16px 14px 32px; }
}
.docs-page .experience-nav-item:disabled { opacity: .5; }
.docs-tools button:disabled { opacity: .4; }
.docs-tools { display: flex; align-items: center; gap: 2px; margin-inline-start: auto; }
.docs-note-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 32px; }
.docs-note-action { display: flex; flex-shrink: 0; }
.docs-note { margin: 0; min-height: 20px; color: var(--ui-text-muted); font-size: 13px; }
.docs-room { color: var(--ui-text-highlighted); font-weight: 600; }
.docs-history-button { position: relative; display: inline-flex; }
.docs-dot { position: absolute; top: 4px; right: 4px; width: 7px; height: 7px; border-radius: 999px; background: var(--channel-accent); box-shadow: 0 0 0 2px var(--ui-bg); pointer-events: none; }
.docs-global-link { display: inline-flex; align-items: center; gap: 2px; color: var(--channel-accent); font-size: 13px; white-space: nowrap; }
@media (hover: hover) { .docs-global-link:hover { text-decoration: underline; } }
.docs-lines { margin: 0; padding: 6px 0; list-style: none; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.docs-lines.is-saving { opacity: .7; }
.docs-line { display: flex; align-items: flex-start; gap: 10px; min-height: 28px; padding: 3px 12px 3px 0; border-left: 3px solid transparent; font-size: 14px; line-height: 1.6; }
.docs-line.is-changed { border-left-color: var(--channel-accent); background: color-mix(in srgb, var(--channel-accent) 5%, transparent); }
.docs-line.is-heading { padding-top: 10px; color: var(--ui-text-highlighted); font-weight: 600; }
.docs-line.is-title { font-size: 15px; }
.docs-line.is-expired .docs-text { opacity: .45; }
.docs-no { flex-shrink: 0; width: 3em; padding-top: 1px; color: var(--ui-text-dimmed); font-size: 12px; font-variant-numeric: tabular-nums; text-align: right; user-select: none; }
.docs-text { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.docs-expiry { color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; }
.docs-mark { flex-shrink: 0; margin-top: 2px; }
.docs-line-tools { display: flex; flex-shrink: 0; gap: 2px; }
.docs-editor { display: grid; gap: 10px; }
.docs-field { min-height: min(60vh, 560px); font-family: var(--font-mono, ui-monospace, monospace); font-size: 13px; }
.docs-hint { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.docs-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 640px) {
  .docs-no { width: 2.2em; }
  .docs-line { flex-wrap: wrap; }
  .docs-line-tools { width: 100%; justify-content: flex-end; }
}
</style>
