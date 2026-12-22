<script>
// Kept across card unmounts as the transcript scrolls.
const CHANGE_CACHE_LIMIT = 256;
const opened_sections = new Map();
const loaded_changes = new Map();
const loading_changes = new Map();
function remember_recent(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CHANGE_CACHE_LIMIT) cache.delete(cache.keys().next().value);
}
function read_recent(cache, key) {
  const value = cache.get(key);
  if (value !== undefined) remember_recent(cache, key, value);
  return value;
}
</script>

<script setup>
/**
 * The files one execution changed, as "edited N files +a -b": a row per file with its added and removed lines. A click
 * (or tap) on a row opens the execution's diff in the file preview panel at that file (DiffViewer.vue); the hover preview
 * was dropped for it (user 2026-12-17 #36140). Keep unverified changes separate from the member’s edits.
 */
import { computed, inject, ref, shallowRef, watch } from "vue";
import ProposalBar from "./ProposalBar.vue";
import { file_preview } from "./file-preview.js";
import { t } from "./i18n.js";

// Small lists start open so their files can be read right away.
const FOLDED_ABOVE = 5;

const props = defineProps({
  /** The execution report: `id`, `change_summary`, or inline file details on older snapshots. */
  report: { type: Object, required: true },
  roomId: { type: String, required: true },
});
const { bridge, view } = inject("discussion");
const emit = defineEmits(["reissue"]);
const proposal = computed(() => props.report.proposal);
const execution_path = computed(() => `/api/rooms/${encodeURIComponent(props.roomId)}/executions/${props.report.id}`);
// A share page carries no patches: its rows only list the files.
const previews = computed(() => !view.value.share);

const section_key = computed(() => JSON.stringify([props.roomId, props.report.id, Boolean(proposal.value)]));
const details_section = computed(() => proposal.value ? JSON.stringify([section_key.value, view.value.file_cache_scope, view.value.access?.can_manage]) : section_key.value);
const provisional = computed(() => !proposal.value && Boolean(props.report.change_summary?.provisional));
const details_key = computed(() => JSON.stringify([details_section.value, provisional.value]));
const summary_version = computed(() => {
  const { count, added, removed, unattributed_count } = props.report.change_summary || {};
  return provisional.value ? JSON.stringify([count, added, removed, unattributed_count]) : "";
});
const loaded = shallowRef(null), list_loading = ref(false), list_error = ref("");
const boundary = computed(() => !proposal.value && Boolean(props.report.change_summary?.unavailable));
// Inline lists contain only the member's edits. Load the snapshot separately on demand.
const inline = computed(() => !proposal.value && Array.isArray(props.report.change_summary?.changes) ? props.report.change_summary : null);
const snapshot = computed(() => !boundary.value && loaded.value?.key === details_key.value ? loaded.value.value : null);
const details = computed(() => {
  if (!proposal.value && !props.report.change_summary) return props.report;
  return boundary.value ? null : inline.value || snapshot.value;
});
function file_rows(paths, stats) {
  const by_path = new Map((stats || []).map(item => [item.path, item]));
  return paths.map(path => ({ path, stat: by_path.get(path) }));
}
const edited = computed(() => new Set(snapshot.value?.edited || []));
const other_files = computed(() => file_rows((snapshot.value?.changes || []).filter(path => !edited.value.has(path)), snapshot.value?.diff_stats));
const files = computed(() => {
  if (proposal.value) return (details.value?.files || []).map((stat) => ({ path: stat.path, stat }));
  const paths = details.value?.changes || [];
  return file_rows(inline.value || !props.report.change_summary ? paths : paths.filter(path => edited.value.has(path)), details.value?.diff_stats);
});
const totals = computed(() => files.value.reduce((sum, file) => ({
  added: sum.added + (file.stat?.added || 0),
  removed: sum.removed + (file.stat?.removed || 0),
}), { added: 0, removed: 0 }));
const counted = computed(() => files.value.some((file) => Number.isInteger(file.stat?.added)));
const summary = computed(() => proposal.value ? { ...proposal.value, counted: true } : props.report.change_summary ||
  { count: files.value.length, counted: counted.value, ...totals.value });
const expanded = ref(false);
watch([section_key, () => summary.value.count > 0], ([key, has_changes]) => {
  if (!has_changes) return;
  expanded.value = read_recent(opened_sections, key) ?? summary.value.count <= FOLDED_ABOVE;
  remember_recent(opened_sections, key, expanded.value);
}, { immediate: true });
const other_expanded = ref(false);
watch(section_key, key => { other_expanded.value = read_recent(opened_sections, key + ":other") ?? false; }, { immediate: true });
const groups = computed(() => {
  const { count, unattributed_count } = summary.value;
  const result = [];
  if (count && (!proposal.value || !view.value.share)) {
    result.push({ other: false, count, expanded: expanded.value, files: files.value,
      title: proposal.value ? t('拟改 {count} 个文件', { count }) : t('已修改 {count} 个文件', { count }) });
  }
  if (!proposal.value && unattributed_count) {
    result.push({ other: true, count: unattributed_count, expanded: other_expanded.value, files: other_files.value,
      title: count ? t('同期还有 {count} 个文件变化 · 作者未确认', { count: unattributed_count })
        : t('执行期间有 {count} 个文件变化 · 作者未确认', { count: unattributed_count }) });
  }
  return result;
});
function toggle_section(other) {
  if (other) {
    other_expanded.value = !other_expanded.value;
    remember_recent(opened_sections, section_key.value + ":other", other_expanded.value);
    return;
  }
  expanded.value = !expanded.value;
  remember_recent(opened_sections, section_key.value, expanded.value);
}
async function load_changes(refresh = false) {
  if (boundary.value || (inline.value && !other_expanded.value) || (proposal.value && view.value.share)) return;
  list_error.value = "";
  const key = details_key.value;
  const section = details_section.value;
  const version = summary_version.value;
  const request_key = JSON.stringify([key, version]);
  const wanted = () => key === details_key.value && version === summary_version.value;
  const cached = read_recent(loaded_changes, key);
  if (cached && !snapshot.value) loaded.value = { key, value: cached };
  if (cached && !refresh) return;
  let request = loading_changes.get(request_key);
  if (!request) {
    request = bridge.request(`${execution_path.value}/${proposal.value ? "proposal/diff" : "changes"}`);
    loading_changes.set(request_key, request);
  }
  list_loading.value = !snapshot.value;
  try {
    const result = await request;
    if (!wanted()) return;
    const value = proposal.value ? { files: result.diffs || [] } : result;
    const result_key = JSON.stringify([section, Boolean(value.provisional)]);
    remember_recent(loaded_changes, result_key, value);
    loaded.value = { key, value };
  } catch (error) {
    if (wanted() && proposal.value && (error.status === 403 || error.code === "reading_boundary")) {
      loaded_changes.delete(key);
      loaded.value = null;
      list_error.value = "reading_boundary";
      return;
    }
    if (!wanted() || snapshot.value) return;
    if (view.value.share && error.status === 404) {
      loaded.value = { key, value: { changes: [] } };
    } else {
      list_error.value = error.code === "reading_boundary" ? "reading_boundary" : error.message;
    }
  } finally {
    if (loading_changes.get(request_key) === request) loading_changes.delete(request_key);
    if (wanted()) list_loading.value = false;
  }
}
watch([details_key, () => groups.value.some(group => group.expanded && (group.other || !inline.value)), boundary, () => Boolean(inline.value), summary_version], ([key, shown], previous = []) => {
  if (key !== previous[0]) list_loading.value = false;
  list_error.value = "";
  if (shown && (proposal.value || provisional.value || !snapshot.value)) load_changes(Boolean(proposal.value) || provisional.value);
}, { immediate: true });
/** Open the diff panel at the clicked file, with this card's file list (and a proposal's patches, already read). */
function open_panel(path, group) {
  file_preview.open_diff?.({
    room_id: props.roomId, execution_id: props.report.id, member: group.other ? "" : props.report.member, proposal: Boolean(proposal.value),
    provisional: provisional.value, files: group.files.map((file) => ({ path: file.path, stat: file.stat })),
    patches: proposal.value ? details.value?.files || [] : null, focus: path,
  });
}
const folder = (path) => path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
const name = (path) => path.slice(path.lastIndexOf("/") + 1);
</script>

<template>
  <div v-for="group in groups" :key="group.other" class="execution-changes">
    <div class="execution-changes-box">
    <button type="button" class="execution-changes-head" :aria-expanded="group.expanded" @click="toggle_section(group.other)">
      <span class="execution-changes-title">{{ group.title }}</span>
      <span v-if="!group.other && summary.counted" class="execution-changes-count"><b class="is-add">+{{ summary.added }}</b> <b class="is-del">-{{ summary.removed }}</b></span>
      <UIcon name="i-lucide-chevron-down" class="execution-changes-chevron" />
    </button>
    <ul v-if="group.expanded && list_loading && !group.files.length" class="execution-changes-list" :aria-label="t('正在读取改动…')" aria-busy="true">
      <li v-for="row in group.count" :key="row" class="execution-changes-row" aria-hidden="true"><USkeleton class="h-3 w-1/2" /></li>
    </ul>
    <p v-else-if="group.expanded && !group.files.length && (boundary || list_error === 'reading_boundary')" class="execution-changes-note">{{ t('暂不可见') }}</p>
    <p v-else-if="group.expanded && !group.files.length && list_error" class="execution-changes-note">
      {{ t('读取改动失败：{value1}', { value1: list_error }) }}
      <button type="button" class="execution-changes-retry" @click="load_changes">{{ t('重试') }}</button>
    </p>
    <ul v-else-if="group.expanded && group.files.length" class="execution-changes-list">
      <li v-for="file in group.files" :key="file.path">
        <button type="button" class="execution-changes-row" :title="file.path" :disabled="!previews || !file.stat || file.stat.skipped" @click="open_panel(file.path, group)">
          <span class="execution-changes-path" :class="proposal && `is-${file.stat?.op}`"><span class="execution-changes-folder">{{ folder(file.path) }}</span>{{ name(file.path) }}</span>
          <span v-if="proposal && file.stat?.high_sensitivity" class="execution-changes-sensitive">{{ t('高敏路径') }}</span>
          <span v-if="group.other && !file.stat" class="execution-changes-note">{{ t('未保存逐行差异') }}</span>
          <span v-else-if="file.stat?.skipped" class="execution-changes-note" :title="file.stat.skipped === 'binary' ? '' : t('文件超过 1 MB，只记录了改动，没有保存逐行差异')">{{ file.stat.skipped === 'binary' ? t('二进制文件') : t('未记录差异') }}</span>
          <span v-else-if="Number.isInteger(file.stat?.added)" class="execution-changes-count"><b class="is-add">+{{ file.stat.added }}</b> <b class="is-del">-{{ file.stat.removed }}</b></span>
          <UIcon v-if="previews && file.stat && !file.stat.skipped" name="i-lucide-chevron-right" class="execution-changes-chevron" />
        </button>
      </li>
    </ul>
    <ProposalBar v-if="proposal" :room-id="roomId" :execution-id="report.id" :proposal="proposal" @reissue="emit('reissue', $event)" />
    </div>
  </div>
</template>

<style scoped>
/* As Codex shows a turn's changes: the list always fills the card, a file's diff opens inside that same width and
   scrolls sideways on its own, so opening or closing a file never changes the card's width (user 2026-11-16: on phones
   the list was narrower closed than open). */
.execution-changes { width: 100%; min-width: 0; margin-top: 4px; line-height: round(1.4em, 1px); }
/* Inside the execution report's own frame the list draws no lines of its own (user 2026-11-17: "too many frame
   lines"): the summary row, a row per file and the other-sources row are told apart by weight and colour, a row shows a
   hover tint, and an opened patch sits on a tinted panel. */
.execution-changes-box { width: 100%; margin: 0 -6px; width: calc(100% + 12px); }
.execution-changes-head { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 28px; padding: 3px 6px; border-radius: 4px; color: var(--ui-text-toned); text-align: left; cursor: pointer; }
.execution-changes-head:hover { background: var(--ui-bg-elevated); }
.execution-changes-title { flex: 1; min-width: 0; }
.execution-changes-head[aria-expanded="true"] .execution-changes-chevron { transform: rotate(180deg); }
.execution-changes-list { width: 100%; margin: 0; padding: 0; list-style: none; }
.execution-changes-list > li { min-width: 0; }
.execution-changes-row { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; min-height: 28px; padding: 3px 6px; border-radius: 4px; text-align: left; cursor: pointer; }
.execution-changes-row:hover { background: var(--ui-bg-elevated); }
.execution-changes-path { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
.execution-changes-folder { color: var(--ui-text-dimmed); }
.execution-changes-path.is-create { color: var(--ui-success); }
.execution-changes-path.is-delete { color: var(--ui-error); }
.execution-changes-sensitive { flex-shrink: 0; color: var(--ui-warning); font-size: 11px; }
.execution-changes-count { flex-shrink: 0; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; line-height: 16px; font-variant-numeric: tabular-nums; }
.execution-changes-count .is-add { color: var(--ui-success, #3fb27f); font-weight: 500; }
.execution-changes-count .is-del { color: var(--ui-error, #e5534b); font-weight: 500; }
.execution-changes-note { flex-shrink: 0; margin: 0; color: var(--ui-text-dimmed); font-size: 11px; line-height: 15px; }
.execution-changes-retry { margin-inline-start: 4px; text-decoration: underline; }
.execution-changes-chevron { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); transition: transform .15s; }
.execution-changes-row:disabled { cursor: default; }
.execution-changes-row:disabled:hover { background: none; }
@media (pointer: coarse) { .execution-changes-row, .execution-changes-head { min-height: 30px; } }
</style>
