<script>
// Patches already read, by room and execution, so reopening a diff tab draws at once and refreshes quietly.
const PATCH_CACHE_LIMIT = 64;
const patch_cache = new Map();
function remember_patches(key, value) {
  patch_cache.delete(key);
  patch_cache.set(key, value);
  if (patch_cache.size > PATCH_CACHE_LIMIT) patch_cache.delete(patch_cache.keys().next().value);
}
</script>

<script setup>
/**
 * One execution's (or patch proposal's) file changes inside the file preview panel: the changed files on the left, the
 * selected file's patch on the right, side by side or unified, with hunk jumps and quoting selected lines into the
 * composer (user 2026-12-17 #36070, #36140).
 * `diff`: the tab's descriptor `{ room_id, execution_id, member, proposal, provisional, files: [{ path, stat }],
 * patches?: [{ path, patch, truncated }], focus }`; `focus` (the shown file) is written back so the tab keeps it.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import ExcerptEditCard from "./ExcerptEditCard.vue";
import { add_excerpt, diff_excerpt, excerpt_source, patch_lines } from "./file-preview.js";
import { t } from "./i18n.js";
import { use_frame_limit } from "./perf-debug.js";

// Below this panel width the file list folds behind its toggle and floats over the patch when opened.
const COMPACT_WIDTH = 640;
// The narrowest patch area that still gives each side of a side-by-side view about 60 characters of 12px code.
const SPLIT_MIN_WIDTH = 900;
const MODE_KEY = "ai-codiscuss-diff-mode";
const WRAP_KEY = "ai-codiscuss-diff-wrap";
const NARROW_SCREEN = window.matchMedia("(max-width: 640px)");

const props = defineProps({ diff: { type: Object, required: true }, initialWidth: { type: Number, default: Infinity } });
const { bridge, view } = inject("discussion");

const patches = shallowRef(null), loading = ref(false), failure = ref("");
const cache_key = computed(() => JSON.stringify([props.diff.room_id, props.diff.execution_id]));
/** Read the execution's patches; a cached copy shows at once and a running execution's copy is refreshed behind it. */
async function load_patches() {
  if (props.diff.patches) {
    patches.value = new Map(props.diff.patches.map((item) => [item.path, item]));
    return;
  }
  const key = cache_key.value;
  const cached = patch_cache.get(key);
  if (cached) patches.value = cached;
  if (cached && !props.diff.provisional) return;
  loading.value = true;
  failure.value = "";
  try {
    const path = `/api/rooms/${encodeURIComponent(props.diff.room_id)}/executions/${props.diff.execution_id}/diff`;
    const result = await bridge.request(path);
    const value = new Map((result.diffs || []).map((item) => [item.path, item]));
    remember_patches(key, value);
    if (key === cache_key.value) patches.value = value;
  } catch (error) {
    if (key === cache_key.value && !patches.value) failure.value = error.message;
  } finally {
    if (key === cache_key.value) loading.value = false;
  }
}
watch(() => [cache_key.value, props.diff.patches, props.diff.provisional], load_patches, { immediate: true });

const files = computed(() => props.diff.files || []);
const current = computed(() => files.value.find((file) => file.path === props.diff.focus) || files.value[0] || null);
const current_patch = computed(() => current.value && patches.value?.get(current.value.path));
const lines = computed(() => patch_lines(current_patch.value?.patch));
const folder = (path) => path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
const name = (path) => path.slice(path.lastIndexOf("/") + 1);

/** Side by side: removed lines pair with the added lines right after them; unchanged lines and hunk heads span both. */
const split_rows = computed(() => {
  const rows = [];
  let removed = [], added = [];
  const flush = () => {
    for (let index = 0; index < Math.max(removed.length, added.length); index++) {
      rows.push({ kind: "change", left: removed[index] || null, right: added[index] || null });
    }
    removed = [];
    added = [];
  };
  lines.value.forEach((line, index) => {
    const cell = { ...line, index };
    if (line.kind === "del") { if (added.length) flush(); removed.push(cell); }
    else if (line.kind === "add") added.push(cell);
    else { flush(); rows.push({ kind: line.kind, left: cell, right: cell }); }
  });
  flush();
  return rows;
});

// A file only added (or only removed) has nothing for the other half: side by side, it is drawn as one full-width
// column with that side's line numbers, and the mode buttons stay as chosen.
const one_side = computed(() => {
  const kinds = new Set(lines.value.map((line) => line.kind));
  if (kinds.has("ctx") || (kinds.has("add") && kinds.has("del"))) return "";
  return kinds.has("add") ? "new_line" : kinds.has("del") ? "old_line" : "";
});
const number_sides = computed(() => one_side.value ? [one_side.value] : ["old_line", "new_line"]);

const stored_mode = localStorage.getItem(MODE_KEY);
const mode = ref(["split", "unified"].includes(stored_mode) ? stored_mode : NARROW_SCREEN.matches ? "unified" : "split");
function choose_mode(value) {
  mode.value = value;
  localStorage.setItem(MODE_KEY, value);
  // Pressing 并排 while it was set aside for width keeps it side by side in this panel anyway (user #36955).
  forced_split.value = value === "split" && !split_fits.value;
}
// Side panels are often narrow and frequently show Markdown/prompts; default wrap on, persisted across sessions.
const wrap = ref(localStorage.getItem(WRAP_KEY) !== "0");
function toggle_wrap() {
  wrap.value = !wrap.value;
  localStorage.setItem(WRAP_KEY, wrap.value ? "1" : "0");
}

// Hunk jumps: the patch lines that open a hunk, and which one was jumped to last.
const hunks = computed(() => lines.value.flatMap((line, index) => line.text.startsWith("@@ ") ? [index] : []));
const hunk_at = ref(0);
const code = ref(null);
let pending_hunk = null;
function jump(step) {
  if (!hunks.value.length) return;
  hunk_at.value = Math.min(hunks.value.length - 1, Math.max(0, hunk_at.value + step));
  pending_hunk = hunks.value[hunk_at.value];
  align_hunk();
}
function align_hunk() {
  if (pending_hunk === null) return;
  // Wait for enough rows below the anchor so the browser won't clamp scrollTop
  // on every append. A later jump replaces this one.
  if (row_limit.value < row_count.value) {
    const position = shown_mode.value === "split" && !one_side.value
      ? split_rows.value.findIndex(row => row.left?.index === pending_hunk) : pending_hunk;
    if (position + first_rows > row_limit.value) return;
  }
  const target = code.value?.querySelector(`[data-hunk="${pending_hunk}"]`);
  if (target) code.value.scrollTop = target.offsetTop;
  pending_hunk = null;
}

// The list stays beside the patch while the panel is wide enough; narrower, it floats over the patch when opened.
// A single changed file leaves nothing to pick, so its list starts folded and the patch gets the width.
// The dock already knows its inner width. Avoid mounting a wide file list and
// split rows only to tear both down in the first ResizeObserver callback.
const root = ref(null), width = ref(props.initialWidth), list_open = ref(files.value.length > 1), compact_list = ref(false);
const compact = computed(() => width.value < COMPACT_WIDTH);
const list_shown = computed(() => compact.value ? compact_list.value : list_open.value);
const watcher = new ResizeObserver(([entry]) => { width.value = entry.contentRect.width; });
// Side by side needs room for two columns of code; narrower, the patch is shown unified (old and new lines stacked)
// while the chosen mode is kept for when the panel widens again (user 2026-12-17 #36943).
const code_width = ref(width.value - (list_shown.value ? 240 : 0));
const split_fits = computed(() => code_width.value >= SPLIT_MIN_WIDTH);
const forced_split = ref(false);
const shown_mode = computed(() => mode.value === "split" && (split_fits.value || forced_split.value) ? "split" : "unified");
const row_count = computed(() => shown_mode.value === "split" && !one_side.value ? split_rows.value.length : lines.value.length);
const first_rows = Math.ceil(window.innerHeight / 19);
const row_limit = use_frame_limit(row_count, () => current.value?.path, first_rows, 12, "diff");
watch(row_limit, align_hunk, { flush: "post" });
const code_watcher = new ResizeObserver(([entry]) => { code_width.value = entry.contentRect.width; });
onMounted(() => { watcher.observe(root.value); code_watcher.observe(code.value); });
onBeforeUnmount(() => { watcher.disconnect(); code_watcher.disconnect(); });
function toggle_list() {
  if (compact.value) compact_list.value = !compact_list.value;
  else list_open.value = !list_open.value;
}
function select_file(path) {
  props.diff.focus = path;
  if (compact.value) compact_list.value = false;
}
watch(() => current.value?.path, () => {
  cancel_annotation();
  hunk_at.value = 0;
  pending_hunk = null;
  // Reset on the old content, before Vue patches the new rows.
  code.value?.scrollTo(0, 0);
});

// Quoting lines: press a line number and drag (or tap both ends on touch screens), then add an optional comment.
const can_annotate = computed(() => !view.value.share && Boolean(view.value.access?.can_manage));
const selection = ref(null), editing = ref(null);
let drag_pointer = null;
const mouse = window.matchMedia("(hover: hover) and (pointer: fine)");
function cancel_annotation() {
  drag_pointer = null;
  selection.value = editing.value = null;
}
function start_drag(index, event) {
  if (editing.value || drag_pointer !== null || event.pointerType === "touch" || event.button !== 0) return;
  event.preventDefault();
  selection.value = { first: index, last: index };
  drag_pointer = event.pointerId;
  event.currentTarget.setPointerCapture(event.pointerId);
}
function move_drag(event) {
  if (event.pointerId !== drag_pointer) return;
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-diff-line]");
  if (row && code.value?.contains(row)) selection.value.last = Number(row.dataset.diffLine);
}
function finish_drag(event) {
  if (event.pointerId !== drag_pointer) return;
  if (event.type === "pointercancel" || event.type === "lostpointercapture") return cancel_annotation();
  move_drag(event);
  drag_pointer = null;
  edit_selection();
}
function select_line(index, event) {
  if (editing.value || (event.detail && event.pointerType !== "touch" && mouse.matches)) return;
  // A keyboard activation selects one line. Touch taps mark the two ends (tap twice for one line).
  if (!event.detail || selection.value) {
    selection.value = selection.value ? { ...selection.value, last: index } : { first: index, last: index };
    edit_selection();
  } else selection.value = { first: index, last: index };
}
function edit_selection() {
  const { first, last } = selection.value;
  const excerpt = diff_excerpt(lines.value, first, last, {
    path: current.value.path, execution_id: props.diff.execution_id, diff_member: props.diff.member,
  });
  if (excerpt) editing.value = excerpt; else cancel_annotation();
}
function selected(cell) {
  const range = selection.value;
  return Boolean(range && cell && cell.index >= Math.min(range.first, range.last) && cell.index <= Math.max(range.first, range.last));
}
function save_annotation(comment) {
  add_excerpt({ ...editing.value, comment });
  cancel_annotation();
}
function escape_key(event) {
  if (event.key !== "Escape" || event.isComposing || !(selection.value || compact_list.value)) return;
  if (selection.value) cancel_annotation(); else compact_list.value = false;
  event.stopPropagation();
}
</script>

<template>
  <div ref="root" class="diff-viewer" :class="{ 'is-compact': compact }" @keydown="escape_key">
    <div class="diff-viewer-bar">
      <UButton icon="i-lucide-list-tree" color="neutral" variant="ghost" size="sm" :aria-pressed="list_shown"
        :title="list_shown ? t('隐藏文件列表') : t('显示文件列表')" :aria-label="list_shown ? t('隐藏文件列表') : t('显示文件列表')" @click="toggle_list" />
      <span class="diff-viewer-path" :title="current?.path">
        <bdi v-if="current" dir="ltr"><span class="diff-viewer-folder">{{ folder(current.path) }}</span>{{ name(current.path) }}</bdi>
      </span>
      <UButton icon="i-lucide-arrow-up" color="neutral" variant="ghost" size="sm" :title="t('上一处差异')" :aria-label="t('上一处差异')" :disabled="hunk_at <= 0" @click="jump(-1)" />
      <UButton icon="i-lucide-arrow-down" color="neutral" variant="ghost" size="sm" :title="t('下一处差异')" :aria-label="t('下一处差异')" :disabled="hunk_at >= hunks.length - 1" @click="jump(1)" />
      <span class="diff-viewer-counter">{{ t('{value1}/{value2} 处差异', { value1: hunks.length ? hunk_at + 1 : 0, value2: hunks.length }) }}</span>
      <UButton icon="i-lucide-wrap-text" :color="wrap ? 'primary' : 'neutral'" :variant="wrap ? 'soft' : 'ghost'" size="sm"
        :aria-pressed="wrap" :title="wrap ? t('关闭自动换行') : t('自动换行')" :aria-label="wrap ? t('关闭自动换行') : t('自动换行')" @click="toggle_wrap" />
      <div class="diff-viewer-modes" role="group" :aria-label="t('差异显示方式')">
        <button type="button" :aria-pressed="shown_mode === 'split'" :title="split_fits || shown_mode === 'split' ? t('并排对比') : t('宽度不足，已按统一视图显示，点击仍用并排')" @click="choose_mode('split')"><UIcon name="i-lucide-columns-2" /><span v-if="!compact">{{ t('并排') }}</span></button>
        <button type="button" :aria-pressed="shown_mode === 'unified'" :title="t('统一视图')" @click="choose_mode('unified')"><UIcon name="i-lucide-rows-2" /><span v-if="!compact">{{ t('统一') }}</span></button>
      </div>
    </div>
    <div class="diff-viewer-main">
      <ul v-if="list_shown" class="diff-viewer-files" :class="{ 'is-floating': compact }" :aria-label="t('改动的文件')">
        <li v-for="file in files" :key="file.path">
          <button type="button" class="diff-viewer-file" :aria-current="file.path === current?.path" :title="file.path" @click="select_file(file.path)">
            <span class="diff-viewer-file-name">{{ name(file.path) }}<small><bdi dir="ltr">{{ folder(file.path) }}</bdi></small></span>
            <span v-if="file.stat?.skipped" class="diff-viewer-note">{{ file.stat.skipped === 'binary' ? t('二进制文件') : t('未记录差异') }}</span>
            <span v-else-if="Number.isInteger(file.stat?.added)" class="diff-viewer-count"><b class="is-add">+{{ file.stat.added }}</b> <b class="is-del">-{{ file.stat.removed }}</b></span>
          </button>
        </li>
      </ul>
      <div ref="code" class="diff-viewer-code" :class="[`is-${shown_mode}`, wrap ? 'is-wrap' : 'is-nowrap']"
        @wheel.passive="pending_hunk = null" @pointerdown="pending_hunk = null" @keydown="pending_hunk = null"
        @pointermove="move_drag" @pointerup="finish_drag" @pointercancel="finish_drag" @lostpointercapture="finish_drag">
        <div v-if="!patches && loading" class="diff-viewer-skeleton" :aria-label="t('正在读取改动…')" aria-busy="true">
          <USkeleton v-for="row in 6" :key="row" class="h-3" :class="row % 2 ? 'w-3/5' : 'w-2/5'" />
        </div>
        <div v-else-if="!patches && failure" class="project-editor-state">
          <UIcon name="i-lucide-circle-alert" />
          <p>{{ t('读取改动失败：{value1}', { value1: failure }) }}</p>
          <UButton :label="t('重试')" color="neutral" variant="outline" size="sm" @click="load_patches" />
        </div>
        <p v-else-if="current?.stat?.skipped" class="diff-viewer-empty">{{ current.stat.skipped === 'binary' ? t('二进制文件') : t('文件超过 1 MB，只记录了改动，没有保存逐行差异') }}</p>
        <p v-else-if="patches && !current_patch" class="diff-viewer-empty">{{ t('未记录差异') }}</p>
        <!-- A patch too long to keep is stored empty (a minified file is one huge line), so there are no lines to draw. -->
        <p v-else-if="current_patch && !current_patch.patch" class="diff-viewer-empty">{{ current_patch.truncated ? t('改动太长，无法显示差异') : t('没有逐行内容变化') }}</p>
        <div v-else-if="current_patch && shown_mode === 'split' && !one_side" class="diff-viewer-rows">
          <div v-for="(row, position) in split_rows.slice(0, row_limit)" :key="position"
            v-memo="[row, can_annotate, Boolean(editing), selected(row.left), selected(row.right)]"
            class="diff-viewer-split" :class="`is-${row.kind}`" :data-hunk="row.kind === 'hunk' && row.left.text.startsWith('@@ ') ? row.left.index : undefined">
            <span v-if="row.kind === 'hunk'" class="diff-viewer-hunk">{{ row.left.text }}</span>
            <template v-else>
              <template v-for="(cell, side) in { old_line: row.left, new_line: row.right }" :key="side">
                <span class="diff-viewer-number" :class="cell && `is-${cell.kind}`" :data-diff-line="cell?.[side] ? cell.index : undefined"><button v-if="can_annotate && cell?.[side]" type="button" :disabled="Boolean(editing)"
                  :aria-label="t('批注差异行 {value1}', { value1: cell[side] })" @pointerdown="start_drag(cell.index, $event)" @click="select_line(cell.index, $event)">{{ cell[side] }}</button><template v-else>{{ cell?.[side] }}</template></span>
                <span class="diff-viewer-text" :class="[cell ? `is-${cell.kind}` : 'is-blank', { 'is-selected': selected(cell) }]" :data-diff-line="cell?.[side] ? cell.index : undefined">{{ cell ? cell.text.slice(1) : "" }}<span v-if="diff.proposal && cell?.show_cr" class="diff-viewer-cr" aria-hidden="true">␍</span></span>
              </template>
            </template>
          </div>
        </div>
        <div v-else-if="current_patch" class="diff-viewer-rows">
          <div v-for="(line, index) in lines.slice(0, row_limit)" :key="index"
            v-memo="[line, can_annotate, Boolean(editing), selected({ index })]"
            class="diff-viewer-unified" :class="[`is-${line.kind}`, { 'is-selected': selected({ index }) }]"
            :data-hunk="line.text.startsWith('@@ ') ? index : undefined" :data-diff-line="line.old_line || line.new_line ? index : undefined">
            <span v-for="side in number_sides" :key="side" class="diff-viewer-number"><button v-if="can_annotate && line[side]" type="button" :disabled="Boolean(editing)"
              :aria-label="t('批注差异行 {value1}', { value1: line[side] })" @pointerdown="start_drag(index, $event)" @click="select_line(index, $event)">{{ line[side] }}</button><template v-else>{{ line[side] }}</template></span>
            <span class="diff-viewer-text">{{ line.text }}<span v-if="diff.proposal && line.show_cr" class="diff-viewer-cr" aria-hidden="true">␍</span></span>
          </div>
        </div>
        <p v-if="current_patch?.patch && current_patch.truncated && row_limit >= row_count" class="diff-viewer-empty">{{ t('改动较长，只显示前面一部分') }}</p>
      </div>
      <div v-if="editing" class="diff-viewer-editor">
        <ExcerptEditCard :key="`${editing.start}-${editing.end}`" inline :removable="false" :context="excerpt_source(editing)"
          @save="save_annotation" @cancel="cancel_annotation" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.diff-viewer { display: flex; flex: 1; flex-direction: column; min-width: 0; height: 100%; min-height: 0; --diff-bg: var(--ui-bg); background: var(--diff-bg); }
/* Fixed order, with the path taking the slack, so the jump and mode controls keep their places across files. */
.diff-viewer-bar { display: flex; flex-shrink: 0; align-items: center; gap: 2px; height: 36px; padding: 0 6px; border-bottom: 1px solid var(--ui-border-muted); }
.diff-viewer-path { flex: 1; min-width: 0; padding: 0 6px; overflow: hidden; color: var(--ui-text-highlighted); font: 12px/16px ui-monospace, SFMono-Regular, Consolas, monospace; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.diff-viewer-folder { color: var(--ui-text-dimmed); }
.diff-viewer-counter { flex-shrink: 0; min-width: 9ch; padding: 0 4px; color: var(--ui-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; text-align: center; white-space: nowrap; }
.diff-viewer-modes { display: flex; flex-shrink: 0; padding: 2px; margin-inline-start: 4px; border-radius: 6px; background: var(--ui-bg-elevated); }
.diff-viewer-modes button { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px; border-radius: 4px; color: var(--ui-text-muted); font-size: 12px; cursor: pointer; }
.diff-viewer-modes button[aria-pressed="true"] { background: var(--ui-bg); color: var(--ui-text-highlighted); box-shadow: 0 1px 2px rgb(0 0 0 / .2); }
.diff-viewer-main { position: relative; display: flex; flex: 1; min-height: 0; }
.diff-viewer-files { flex-shrink: 0; width: 240px; margin: 0; padding: 4px; overflow: auto; border-right: 1px solid var(--ui-border-muted); list-style: none; scrollbar-width: thin; }
.diff-viewer-files.is-floating { position: absolute; inset: 0 auto 0 0; z-index: 2; width: min(320px, 88%); background: var(--ui-bg); box-shadow: 8px 0 24px rgb(0 0 0 / .3); }
.diff-viewer-file { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 40px; padding: 4px 8px; border-radius: 4px; text-align: left; cursor: pointer; }
.diff-viewer-file:hover { background: var(--ui-bg-elevated); }
.diff-viewer-file[aria-current="true"] { background: color-mix(in srgb, var(--ui-primary) 16%, transparent); }
.diff-viewer-file-name { display: flex; flex: 1; flex-direction: column; min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 12.5px; line-height: 16px; white-space: nowrap; text-overflow: ellipsis; }
.diff-viewer-file-name small { overflow: hidden; color: var(--ui-text-dimmed); font-size: 11px; text-overflow: ellipsis; direction: rtl; text-align: left; }
.diff-viewer-count { flex-shrink: 0; font: 11.5px/16px ui-monospace, SFMono-Regular, Consolas, monospace; font-variant-numeric: tabular-nums; }
.diff-viewer-count .is-add { color: var(--ui-success, #3fb27f); font-weight: 500; }
.diff-viewer-count .is-del { color: var(--ui-error, #e5534b); font-weight: 500; }
.diff-viewer-note { flex-shrink: 0; color: var(--ui-text-dimmed); font-size: 11px; }
.diff-viewer-code { position: relative; flex: 1; min-width: 0; overflow: auto; font: calc(12px * var(--file-font-scale, 1))/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; overscroll-behavior: contain; }
.diff-viewer-skeleton { display: flex; flex-direction: column; gap: 10px; padding: 12px; }
.diff-viewer-empty { margin: 0; padding: 12px; color: var(--ui-text-dimmed); font-family: var(--ui-font-sans, inherit); font-size: 12px; }
.diff-viewer-rows { min-width: max-content; }
.diff-viewer-code.is-split .diff-viewer-rows,
.diff-viewer-code.is-wrap .diff-viewer-rows { min-width: 0; }
.diff-viewer-number { flex-shrink: 0; width: 6ch; padding: 0 1ch; color: var(--ui-text-dimmed); text-align: right; user-select: none; }
.diff-viewer-number button { position: relative; width: 100%; text-align: right; cursor: pointer; }
.diff-viewer-number button:not(:disabled):is(:hover, :focus-visible)::before { content: '+'; position: absolute; left: 0; color: var(--ui-primary); }
.diff-viewer-text { padding: 0 10px 0 6px; }
.diff-viewer-cr { color: var(--ui-text-dimmed); }
/* Unified: one long line scrolls sideways while both line numbers stay put; wrapping removes the scrollbar. */
.diff-viewer-unified { display: flex; white-space: pre; }
.diff-viewer-unified .diff-viewer-number { position: sticky; left: 0; background: var(--diff-bg); }
.diff-viewer-unified .diff-viewer-number + .diff-viewer-number { left: 6ch; }
.diff-viewer-code.is-wrap .diff-viewer-unified { white-space: pre-wrap; overflow-wrap: anywhere; }
.diff-viewer-code.is-wrap .diff-viewer-unified .diff-viewer-text { flex: 1; min-width: 0; }
/* Side by side: each half wraps its own long lines so the two sides stay row-aligned; unwrapped scrolls inside the half. */
.diff-viewer-split { display: grid; grid-template-columns: 6ch minmax(0, 1fr) 6ch minmax(0, 1fr); }
/* Wrap at spaces and punctuation; only a run too long for the column breaks inside it. */
.diff-viewer-split .diff-viewer-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.diff-viewer-code.is-split.is-nowrap .diff-viewer-text { white-space: pre; overflow-x: auto; scrollbar-width: thin; }
.diff-viewer-code.is-split.is-nowrap .diff-viewer-unified .diff-viewer-text { flex: 1; min-width: 0; }
.diff-viewer-split .diff-viewer-number:nth-child(3) { border-left: 1px solid var(--ui-border-muted); }
.diff-viewer-hunk { grid-column: 1 / -1; padding: 0 10px; white-space: pre; overflow: hidden; text-overflow: ellipsis; }
.diff-viewer-code :is(.is-hunk) { color: var(--ui-text-dimmed); background: color-mix(in srgb, var(--ui-primary) 8%, var(--diff-bg)); }
.diff-viewer-code .is-ctx { color: var(--ui-text-muted); }
.diff-viewer-code .is-add { background: color-mix(in srgb, var(--ui-success, #3fb27f) 14%, var(--diff-bg)); color: var(--ui-text-highlighted); }
.diff-viewer-code .diff-viewer-number.is-add, .diff-viewer-unified.is-add .diff-viewer-number { background: color-mix(in srgb, var(--ui-success, #3fb27f) 22%, var(--diff-bg)); }
.diff-viewer-code .is-del { background: color-mix(in srgb, var(--ui-error, #e5534b) 14%, var(--diff-bg)); color: var(--ui-text-highlighted); }
.diff-viewer-code .diff-viewer-number.is-del, .diff-viewer-unified.is-del .diff-viewer-number { background: color-mix(in srgb, var(--ui-error, #e5534b) 22%, var(--diff-bg)); }
.diff-viewer-code .is-blank { background: color-mix(in srgb, var(--ui-bg-elevated) 60%, var(--diff-bg)); }
.diff-viewer-code .is-selected, .diff-viewer-unified.is-selected .diff-viewer-number { background: color-mix(in srgb, var(--ui-primary) 22%, var(--diff-bg)); }
.diff-viewer-editor { position: absolute; right: 12px; bottom: 12px; z-index: 3; width: min(480px, calc(100% - 24px)); }
.diff-viewer-editor :deep(.selection-comment) { margin: 0; box-shadow: 0 8px 24px rgb(0 0 0 / .35); }
@media (pointer: coarse) { .diff-viewer-file { min-height: 44px; } }
</style>
