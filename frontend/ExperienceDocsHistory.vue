<script setup>
/**
 * Versions of the strategy and memory documents: what going back to one would change, going back, and marking a version stable.
 * Above the versions, when there is one: the official (or, for a room's own copy, the global) update to merge in, and for a
 * room's copy, merging it back into the global strategy. Both list line changes to tick, the same way.
 */
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import ExperienceMergeList from "./ExperienceMergeList.vue";
import { document_label } from "./experience-docs.js";
import { line_diff } from "./experience-diff.js";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";

// `roomId` and `roomDoc` (the room's `room_document`) when this is a room's own copy; `entry` opens on the update to merge.
const props = defineProps({ roomId: { type: String, default: "" }, roomDoc: { type: Object, default: null }, entry: { type: String, default: "" } });
const emit = defineEmits(["close", "updated"]);
const { bridge, view } = inject("discussion");
const scope = view.value.file_cache_scope;
const UPDATE = "__update", BACK = "__back";
const POLL_MS = 8000;
const history = shallowRef(null);
const selected = ref("");
const target = shallowRef(null);
const retry = ref(false), confirming = ref(false), restoring = ref(false), marking = ref(false), merging = ref(false);
const room = computed(() => props.roomId ? { room: props.roomId } : {});
const docs = computed(() => view.value.launch.host_experience?.documents || null);
// What the versions are compared with: the room's copy holds only the strategy.
const current_texts = computed(() => props.roomId ? (props.roomDoc ? { strategy: props.roomDoc.strategy } : null) : docs.value);
const revision = computed(() => props.roomId ? props.roomDoc?.revision : docs.value?.revision);
// The update waiting to be merged: the official one for the global strategy, the global one (`update`) for a room's copy.
const update = computed(() => props.roomId ? props.roomDoc?.update || null : docs.value?.official_update || null);
const update_pending = computed(() => Boolean(update.value?.pending));
const suggestion = computed(() => update.value?.suggestion || null);
const versions = computed(() => history.value?.versions || []);
const chosen = computed(() => versions.value.find(row => row.id === selected.value));
const options = computed(() => [
  ...(update_pending.value ? [{ value: UPDATE, label: props.roomId
    ? t("全局新版 第 {version} 版 · 待合入", { version: props.roomDoc?.global_version })
    : t("官方新版 {id} · 待合入", { id: update.value?.id || "" }) }] : []),
  ...(props.roomId && props.roomDoc?.enabled ? [{ value: BACK, label: t("并回全局 · 相对全局第 {version} 版", { version: props.roomDoc.global_version }) }] : []),
  ...versions.value.map(row => ({
    value: row.id,
    label: [row.stable ? "★" : "", t("第 {version} 版", { version: row.version }), row.summary, format_datetime(row.created_at)].filter(Boolean).join(" · "),
  })),
]);
// Only the lines that differ: the current text on the left of the change, the chosen version after going back.
const changes = computed(() => !target.value || !current_texts.value ? [] : Object.keys(current_texts.value).filter(name => ["strategy", "memory"].includes(name)).map(name => ({
  name, rows: line_diff(current_texts.value[name], target.value[name]).filter(row => row.kind !== "same"),
})).filter(part => part.rows.length));

// The changes on offer and the ones ticked: the update's suggestion, or the program's comparison for merging back.
const back = shallowRef(null);
const merge_items = computed(() => selected.value === UPDATE ? suggestion.value?.items || [] : selected.value === BACK ? back.value?.items || [] : []);
const ticked = ref(new Set());
watch(merge_items, items => { ticked.value = new Set(items.map(item => item.id)); }, { immediate: true });
function toggle(id) {
  const next = new Set(ticked.value);
  if (next.has(id)) next.delete(id); else next.add(id);
  ticked.value = next;
}

let active = true, list_request = 0, diff_request = 0, previous = "";
const current = () => active && scope === view.value.file_cache_scope;
let poll = 0;
onBeforeUnmount(() => { active = false; clearInterval(poll); });

/** Results of room actions carry the room's copy; the page keeps it. */
function took(result) {
  if (result) emit("updated", result);
  return result;
}

function show_list(result) {
  history.value = result?.document_history || { available: false, versions: [] };
  // The newest version is the current text; open on the one before it, where there is something to compare.
  if (!selected.value) selected.value = props.entry && options.value.some(item => item.value === props.entry) ? props.entry : (versions.value[1] || versions.value[0])?.id || "";
}

async function load() {
  const request = ++list_request;
  retry.value = false;
  try {
    const result = took(await bridge.manage_experience({ action: "document_history", ...room.value }));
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
  if (![UPDATE, BACK].includes(id)) previous = id;
  selected.value = id;
  if (id === UPDATE) return open_update();
  if (id === BACK) return read_back();
  const request = ++diff_request;
  if (target.value?.id !== id) target.value = null;
  try {
    const result = await bridge.manage_experience({ action: "document_diff", id, ...room.value });
    if (!current() || request !== diff_request || id !== selected.value) return;
    target.value = { id, ...result.document_target };
  } catch (error) {
    if (current() && request === diff_request) bridge.notify("error", error.message);
  }
}

/** The update's suggestion comes from MOSS: ask for it once, then read until it is ready or has failed. */
async function open_update() {
  if (!suggestion.value) await request_suggestion();
  watch_suggestion();
}
async function request_suggestion() {
  if (!revision.value || merging.value) return;
  merging.value = true;
  try { took(await bridge.manage_experience({ action: "merge_request", revision: revision.value, ...room.value })); }
  catch (error) { if (current()) bridge.notify("error", error.message); }
  finally { merging.value = false; }
  watch_suggestion();
}
function watch_suggestion() {
  clearInterval(poll);
  if (suggestion.value?.status !== "running") return;
  poll = setInterval(async () => {
    if (!current() || selected.value !== UPDATE || suggestion.value?.status !== "running") return clearInterval(poll);
    try { took(await bridge.manage_experience({ action: "document_read", ...room.value })); } catch { /* The next read tries again. */ }
  }, POLL_MS);
}

/** Merging writes a new version against the suggestion's own revision; a stale one is refused and the view is read again. */
async function apply_update() {
  if (!suggestion.value || merging.value) return;
  merging.value = true;
  try {
    took(await bridge.manage_experience({ action: "merge_apply", revision: suggestion.value.revision, items: [...ticked.value], ...room.value }));
    bridge.notify("info", ticked.value.size ? t("已合入 {count} 条，下次派活时生效。", { count: ticked.value.size }) : t("已看过这次新版，没有合入改动。"));
    emit("close");
  } catch (error) {
    if (current()) { bridge.notify("error", error.message); took(await bridge.manage_experience({ action: "document_read", ...room.value }).catch(() => null)); }
  } finally { merging.value = false; }
}
async function dismiss_update() {
  if (!update.value?.revision || merging.value) return;
  merging.value = true;
  try {
    took(await bridge.manage_experience({ action: "merge_dismiss", revision: update.value.revision, ...room.value }));
    bridge.notify("info", props.roomId ? t("已不合入，全局再有新版时再提示。") : t("已不合入，下个官方版本再提示。"));
    emit("close");
  } catch (error) {
    if (current()) bridge.notify("error", error.message);
  } finally { merging.value = false; }
}

/** Merging back is a line comparison done by the program: read it, tick, write into the global strategy. */
async function read_back() {
  back.value = null;
  try {
    const result = await bridge.manage_experience({ action: "room_merge_read", ...room.value });
    if (current() && selected.value === BACK) back.value = result?.room_merge || { items: [] };
  } catch (error) {
    if (current()) bridge.notify("error", error.message);
  }
}
async function apply_back() {
  if (!back.value || !ticked.value.size || merging.value) return;
  merging.value = true;
  try {
    took(await bridge.manage_experience({ action: "room_merge_apply", revision: back.value.revision, items: [...ticked.value], ...room.value }));
    bridge.notify("info", t("已把 {count} 条并回全局。", { count: ticked.value.size }));
    emit("close");
  } catch (error) {
    if (current()) { bridge.notify("error", error.message); read_back(); }
  } finally { merging.value = false; }
}
const cancel_back = () => compare(previous || versions.value[0]?.id || "");

async function mark_stable() {
  const row = chosen.value;
  if (!row || marking.value || !revision.value) return;
  marking.value = true;
  try {
    const result = took(await bridge.manage_experience({ action: "document_stable", id: row.id, revision: revision.value, stable: !row.stable, ...room.value }));
    if (current()) show_list(result);
  } catch (error) {
    if (current()) { bridge.notify("error", error.message); load(); }
  } finally { marking.value = false; }
}

async function restore() {
  const row = chosen.value;
  if (!row || restoring.value || !revision.value) return;
  restoring.value = true;
  try {
    const result = took(await bridge.manage_experience({ action: "document_restore", id: row.id, revision: revision.value, ...room.value }));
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
  <UModal :open="true" :title="roomId ? t('版本历史 · 本房间稿') : t('版本历史')" :ui="{ content: 'glass-panel studio-modal strategy-history-modal', body: 'dialog-body strategy-history-body' }"
    @update:open="open => { if (!open) emit('close'); }">
    <template #body>
      <div class="docs-history-tools">
        <USelect :model-value="selected" :items="options" :aria-label="t('选择历史版本')" :disabled="!options.length"
          :placeholder="history || retry ? t('选择历史版本') : t('加载中…')" @update:model-value="compare" />
        <UButton icon="i-lucide-star" color="neutral" :variant="chosen?.stable ? 'soft' : 'outline'" :label="chosen?.stable ? t('取消稳定标记') : t('标为稳定版')"
          :aria-pressed="Boolean(chosen?.stable)" :disabled="!chosen || marking" @click="mark_stable" />
        <UButton :label="t('退回此版')" :loading="restoring" :disabled="!chosen || !target || !changes.length || restoring" @click="confirming = true" />
      </div>
      <div :key="selected" class="docs-history-body">
        <template v-if="selected === UPDATE">
          <p class="docs-merge-intro">{{ roomId
            ? t("全局已到第 {version} 版。下面是建议合进本房间稿的改动，不要的勾掉；合入后本房间稿版本加一。", { version: roomDoc?.global_version })
            : t("官方稿有新版 {id}。下面是建议合进你这份稿的改动，不要的勾掉；合入后版本加一。", { id: update?.id || "" }) }}</p>
          <template v-if="!suggestion || suggestion.status === 'running'">
            <p class="docs-history-status" role="status">{{ t("MOSS 正在比对新版，生成建议…") }}</p>
            <USkeleton v-for="index in 2" :key="index" class="h-24 w-full" />
          </template>
          <div v-else-if="suggestion.status === 'failed'" class="docs-history-status">
            <p>{{ t("没有收到建议。请确认 MOSS 已配置并在运行。") }}</p>
            <UButton color="neutral" variant="outline" :label="t('重新生成')" :loading="merging" @click="request_suggestion" />
          </div>
          <p v-else-if="!merge_items.length" class="docs-history-status">{{ t("新版没有需要合进来的改动。") }}</p>
          <ExperienceMergeList v-else :items="merge_items" :selected="ticked" :disabled="merging" :before="t('现在')" :after="roomId ? t('全局') : t('官方')" @toggle="toggle" />
          <div class="docs-merge-actions">
            <UButton color="neutral" variant="outline" :label="t('不合入')" :disabled="merging" @click="dismiss_update" />
            <UButton :label="suggestion?.status === 'ready' && !merge_items.length ? t('知道了') : t('合入（{count} 条）', { count: ticked.size })" :loading="merging"
              :disabled="suggestion?.status !== 'ready' || (merge_items.length > 0 && !ticked.size)" @click="apply_update" />
          </div>
        </template>
        <template v-else-if="selected === BACK">
          <p class="docs-merge-intro">{{ t("本房间稿与全局第 {version} 版的不同之处。勾选的写进全局稿，全局版本加一；本房间稿不变。", { version: roomDoc?.global_version }) }}</p>
          <template v-if="!back"><USkeleton v-for="index in 2" :key="index" class="h-24 w-full" /></template>
          <p v-else-if="!merge_items.length" class="docs-history-status">{{ t("本房间稿与全局当前版相同。") }}</p>
          <ExperienceMergeList v-else :items="merge_items" :selected="ticked" :disabled="merging" :before="t('全局')" :after="t('本房间')" @toggle="toggle" />
          <div class="docs-merge-actions">
            <UButton color="neutral" variant="outline" :label="t('取消')" :disabled="merging" @click="cancel_back" />
            <UButton :label="t('并回全局（{count} 条）', { count: ticked.size })" :loading="merging" :disabled="!back || !ticked.size" @click="apply_back" />
          </div>
        </template>
        <div v-else-if="retry" class="docs-history-status"><UButton color="neutral" variant="outline" :label="t('重试')" @click="load" /></div>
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
              <span class="docs-text">{{ row.text || " " }}</span>
            </li>
          </ol>
        </article>
      </div>
      <ConfirmDialog v-model:open="confirming" :title="t('退回第 {version} 版？', { version: chosen?.version })"
        :description="roomId ? t('本房间稿按所示差异退回，并另存为新版本，旧版本都保留。下次派活时生效。') : t('两份文档按所示差异退回，并另存为新版本，旧版本都保留。下次派活时生效。')" :confirm-label="t('确认退回')" @confirm="restore" />
    </template>
  </UModal>
</template>

<style scoped>
.docs-history-tools { display: grid; grid-template-columns: minmax(0, 1fr) 9rem auto; gap: 8px; }
.docs-history-tools > * { min-width: 0; justify-content: center; }
.docs-history-tools > :first-child { justify-content: space-between; }
.docs-history-body { display: grid; align-content: start; gap: 14px; overflow: auto; scrollbar-gutter: stable; }
.docs-history-tools button:disabled { opacity: .4; }
.docs-merge-intro { margin: 6px 0 0; color: var(--ui-text-toned); font-size: 13px; }
.docs-merge-actions { display: flex; justify-content: flex-end; gap: 8px; }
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
