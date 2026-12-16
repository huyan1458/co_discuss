<script setup>
/** Versions of the strategy and memory documents: what going back to one would change, going back, and marking a version stable. */
import { computed, inject, onBeforeUnmount, ref, shallowRef } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import { document_label } from "./experience-docs.js";
import { line_diff } from "./experience-diff.js";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";

const emit = defineEmits(["close"]);
const { bridge, view } = inject("discussion");
const scope = view.value.file_cache_scope;
const history = shallowRef(null);
const selected = ref("");
const target = shallowRef(null);
const retry = ref(false), confirming = ref(false), restoring = ref(false), marking = ref(false);
const docs = computed(() => view.value.launch.host_experience?.documents || null);
const versions = computed(() => history.value?.versions || []);
const chosen = computed(() => versions.value.find(row => row.id === selected.value));
const options = computed(() => versions.value.map(row => ({
  value: row.id,
  label: [row.stable ? "★" : "", t("第 {version} 版", { version: row.version }), row.summary, format_datetime(row.created_at)].filter(Boolean).join(" · "),
})));
// Only the lines that differ: the current text on the left of the change, the chosen version after going back.
const changes = computed(() => !target.value || !docs.value ? [] : ["strategy", "memory"].map(name => ({
  name, rows: line_diff(docs.value[name], target.value[name]).filter(row => row.kind !== "same"),
})).filter(part => part.rows.length));

let active = true, list_request = 0, diff_request = 0;
const current = () => active && scope === view.value.file_cache_scope;
onBeforeUnmount(() => { active = false; });

function show_list(result) {
  history.value = result?.document_history || { available: false, versions: [] };
  // The newest version is the current text; open on the one before it, where there is something to compare.
  if (!chosen.value) selected.value = (versions.value[1] || versions.value[0])?.id || "";
}

async function load() {
  const request = ++list_request;
  retry.value = false;
  try {
    const result = await bridge.manage_experience({ action: "document_history" });
    if (!current() || request !== list_request) return;
    show_list(result);
    if (selected.value) await compare(selected.value);
  } catch (error) {
    if (!current() || request !== list_request) return;
    if (!history.value) retry.value = true;
    bridge.notify("error", error.message);
  }
}

async function compare(id) {
  const request = ++diff_request;
  selected.value = id;
  if (target.value?.id !== id) target.value = null;
  try {
    const result = await bridge.manage_experience({ action: "document_diff", id });
    if (!current() || request !== diff_request || id !== selected.value) return;
    target.value = { id, ...result.document_target };
  } catch (error) {
    if (current() && request === diff_request) bridge.notify("error", error.message);
  }
}

async function mark_stable() {
  const row = chosen.value;
  if (!row || marking.value || !docs.value) return;
  marking.value = true;
  try {
    const result = await bridge.manage_experience({ action: "document_stable", id: row.id, revision: docs.value.revision, stable: !row.stable });
    if (current()) show_list(result);
  } catch (error) {
    if (current()) { bridge.notify("error", error.message); load(); }
  } finally { marking.value = false; }
}

async function restore() {
  const row = chosen.value;
  if (!row || restoring.value || !docs.value) return;
  restoring.value = true;
  try {
    const result = await bridge.manage_experience({ action: "document_restore", id: row.id, revision: docs.value.revision });
    if (!current()) return;
    show_list(result);
    bridge.notify("info", t("已退回第 {version} 版，下次派活时生效。", { version: row.version }));
    target.value = null;
    await load();
  } catch (error) {
    if (current()) { bridge.notify("error", error.message); load(); }
  } finally { restoring.value = false; }
}

load();
</script>

<template>
  <UModal :open="true" :title="t('版本历史')" :ui="{ content: 'glass-panel studio-modal strategy-history-modal', body: 'dialog-body strategy-history-body' }"
    @update:open="open => { if (!open) emit('close'); }">
    <template #body>
      <div class="docs-history-tools">
        <USelect :model-value="selected" :items="options" :aria-label="t('选择历史版本')" :disabled="!chosen"
          :placeholder="history || retry ? t('选择历史版本') : t('加载中…')" @update:model-value="compare" />
        <UButton icon="i-lucide-star" color="neutral" :variant="chosen?.stable ? 'soft' : 'outline'" :label="chosen?.stable ? t('取消稳定标记') : t('标为稳定版')"
          :aria-pressed="Boolean(chosen?.stable)" :disabled="!chosen || marking" @click="mark_stable" />
        <UButton :label="t('退回此版')" :loading="restoring" :disabled="!chosen || !target || !changes.length || restoring" @click="confirming = true" />
      </div>
      <div :key="selected" class="docs-history-body">
        <div v-if="retry" class="docs-history-status"><UButton color="neutral" variant="outline" :label="t('重试')" @click="load" /></div>
        <p v-else-if="history && !history.available" class="docs-history-status">{{ t("版本历史不可用。请检查运行共议的电脑是否已安装 Git。现有配置仍可使用。") }}</p>
        <p v-else-if="history && !chosen" class="docs-history-status">{{ t("还没有保存过版本。") }}</p>
        <template v-else-if="!target"><USkeleton v-for="index in 2" :key="index" class="h-24 w-full" /></template>
        <p v-else-if="!changes.length" class="docs-history-status">{{ t("此版本与当前内容相同。") }}</p>
        <article v-for="part in changes" v-else :key="part.name">
          <h3>{{ t("{document} · 退回后", { document: document_label(part.name) }) }}</h3>
          <ol class="docs-diff">
            <li v-for="(row, index) in part.rows" :key="index" :class="`is-${row.kind}`">
              <span class="docs-no" aria-hidden="true">{{ row.kind === "added" ? row.after : row.before }}</span>
              <span class="docs-diff-sign" aria-hidden="true">{{ row.kind === "added" ? "+" : "−" }}</span>
              <span class="docs-text">{{ row.text || " " }}</span>
            </li>
          </ol>
        </article>
      </div>
      <ConfirmDialog v-model:open="confirming" :title="t('退回第 {version} 版？', { version: chosen?.version })"
        :description="t('两份文档按所示差异退回，并另存为新版本，旧版本都保留。下次派活时生效。')" :confirm-label="t('确认退回')" @confirm="restore" />
    </template>
  </UModal>
</template>

<style scoped>
.docs-history-tools { display: grid; grid-template-columns: minmax(0, 1fr) 9rem auto; gap: 8px; }
.docs-history-tools > * { min-width: 0; justify-content: center; }
.docs-history-tools > :first-child { justify-content: space-between; }
.docs-history-body { display: grid; align-content: start; gap: 14px; overflow: auto; scrollbar-gutter: stable; }
.docs-history-status { margin: 32px auto; max-width: 32em; color: var(--ui-text-muted); font-size: 14px; text-align: center; }
h3 { margin-bottom: 6px; font-size: 14px; font-weight: 600; }
.docs-diff { margin: 0; padding: 4px 0; list-style: none; border: 1px solid var(--ui-border); border-radius: 10px; font-size: 13px; line-height: 1.6; }
.docs-diff > li { display: flex; gap: 8px; padding: 1px 10px 1px 0; }
.docs-diff > .is-added { background: color-mix(in srgb, var(--ui-success) 12%, transparent); }
.docs-diff > .is-removed { background: color-mix(in srgb, var(--ui-error) 10%, transparent); text-decoration: line-through; }
.docs-diff-sign { flex-shrink: 0; width: 1em; color: var(--ui-text-muted); }
.docs-no { flex-shrink: 0; width: 3em; color: var(--ui-text-dimmed); font-size: 12px; font-variant-numeric: tabular-nums; text-align: right; }
.docs-text { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 640px) {
  .docs-history-tools { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .docs-history-tools > :first-child { grid-column: 1 / -1; }
}
</style>
