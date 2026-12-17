<script setup>
/**
 * The host's strategy and memory as two numbered documents on one branch: read, edit as a whole, renew or delete lapsed memory.
 * Saving only writes the branch's workspace; 版本 commits it, switches and makes branches, merges and goes back through history.
 * Three columns share one frame on every tab: the outline, the text, and (later) notes. A line's difference from the last commit
 * (未提交) or from the official strategy (已改) opens in place; deleted lines show where they were.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import ExperienceDocsHistory from "./ExperienceDocsHistory.vue";
import ExperienceMembers from "./ExperienceMembers.vue";
import { line_diff } from "./experience-diff.js";
import { memory_body, memory_expiry, numbered_lines, renewed_day, with_expiry } from "./experience-docs.js";
import { t } from "./i18n.js";
import { is_moss_room } from "./moss.js";
import { load_prompts } from "./system-prompts-store.js";

// `branch` opens that branch (a room's 经验页 opens the branch the room reads); "" opens the default branch.
const props = defineProps({ branch: { type: String, default: "" } });
// `{ room_id, message_id }`: a line's source message, opened in its room.
const emit = defineEmits(["open-message"]);
const { view, bridge } = inject("discussion");
const TABS = ["strategy", "memory", "members"];
const TAB_LABELS = { strategy: () => t("策略"), memory: () => t("记忆"), members: () => t("成员") };
const tab = ref("strategy");
const history_open = ref(false);
// The panel opens on the official update to merge when the dot is lit.
const history_entry = ref("");
const unreachable = ref(false);
// The branch on screen ("" until the first read names the default one). The page keeps its own reads: the periodic
// refresh reads the default branch and must not replace another branch on screen.
const branch = ref(props.branch);
const own = shallowRef(null);
const experience = computed(() => {
  const global = view.value.launch.host_experience;
  if (global?.documents && (!branch.value || global.documents.branch === branch.value)) return global;
  return own.value?.documents?.branch === branch.value ? own.value : null;
});
const docs = computed(() => experience.value?.documents || null);
function took(result) {
  if (!result?.documents) return result;
  if (!branch.value || result.documents.branch === branch.value) {
    own.value = result;
    branch.value = result.documents.branch;
  }
  return result;
}
// The owner's edit: `{ document, text }`. Only one document is edited at a time.
const draft = ref(null);
// A save on its way: its text shows at once and goes back to the draft only if the write fails.
const saving = ref(null);

const text_of = name => saving.value?.document === name ? saving.value.text : docs.value?.[name] || "";
const committed_of = name => docs.value?.committed?.[name] ?? docs.value?.[name] ?? "";
const changed = computed(() => new Set(saving.value?.document === "strategy" ? [] : docs.value?.changed_lines || []));
// 版本's dot: an official update waits to be merged into this branch; only on 策略.
const update_pending = computed(() => tab.value === "strategy" && Boolean(docs.value?.official_update?.pending));
const ready = computed(() => Boolean(docs.value));
const dirty_count = computed(() => docs.value?.dirty?.count || 0);
const expired = computed(() => new Set(saving.value?.document === "memory" ? [] : docs.value?.expired_lines || []));
const lines = computed(() => numbered_lines(text_of(tab.value)).map(line => ({
  ...line,
  heading: line.text.match(/^(#{1,6})\s/)?.[1].length || 0,
  changed: tab.value === "strategy" && changed.value.has(line.no),
  expired: tab.value === "memory" && expired.value.has(line.no),
})));
// 成员 holds the members' prompts; the branch bar, 编辑 and 版本 belong to the two documents and stay in place, disabled there.
const on_members = computed(() => tab.value === "members");
// The branch bar: the branch, its committed version and what is not committed yet.
const branch_label = computed(() => {
  if (!ready.value) return unreachable.value ? t("连接本机服务后管理经验") : t("正在读取…");
  if (!docs.value.active) return t("{branch} · 尚未启用", { branch: docs.value.branch });
  return dirty_count.value
    ? t("{branch} · 第 {version} 版 · {count} 处未提交", { branch: docs.value.branch, version: docs.value.version, count: dirty_count.value })
    : t("{branch} · 第 {version} 版 · 无未提交改动", { branch: docs.value.branch, version: docs.value.version });
});
const branch_title = computed(() => ready.value && !docs.value.active ? t("尚未启用 · 保存后即作为第 1 版发给主持人")
  : ready.value ? t("主持人只收已提交的版本；点开提交、切换或新建分支") : undefined);

/**
 * Runs of difference from `base` to `current`: the lines a run changed share one expansion under its last line; a run that
 * only removed lines shows where they were. `prefix` keeps the ids of the two comparisons apart.
 */
function diff_runs(base, current, prefix) {
  const result = { by_line: new Map(), after: new Map(), deleted: new Map() };
  if (base === current) return result;
  const rows = line_diff(base, current);
  let next_line = 1;
  for (let index = 0; index < rows.length;) {
    if (rows[index].kind === "same") { next_line = rows[index].after + 1; index++; continue; }
    const run = [];
    while (index < rows.length && rows[index].kind !== "same") run.push(rows[index++]);
    const removed = run.filter(row => row.kind === "removed").map(row => row.text);
    const added = run.filter(row => row.kind === "added");
    const hunk = { id: `${prefix}${added.length ? "c" + added[0].after : "d" + next_line}`, removed, added: added.map(row => row.text) };
    if (added.length) {
      for (const row of added) result.by_line.set(row.after, hunk);
      result.after.set(added.at(-1).after, hunk);
      next_line = added.at(-1).after + 1;
    } else result.deleted.set(next_line, hunk);
  }
  return result;
}
// 已改: the strategy against the official one. 未提交: either document against its last commit.
const official_runs = computed(() => tab.value === "strategy" && !saving.value && docs.value?.official ? diff_runs(docs.value.official, text_of("strategy"), "o") : diff_runs("", "", "o"));
const pending_runs = computed(() => !on_members.value && !saving.value && docs.value?.active ? diff_runs(committed_of(tab.value), text_of(tab.value), "u") : diff_runs("", "", "u"));
const opened = ref(new Set());
function toggle_hunk(id) {
  const next = new Set(opened.value);
  if (next.has(id)) next.delete(id); else next.add(id);
  opened.value = next;
}
watch(tab, () => { opened.value = new Set(); });
// The list as rows: deletion markers before a line, the line, then any opened comparison under it. 未提交 comes first.
const KINDS = [{ kind: "pending", runs: pending_runs }, { kind: "official", runs: official_runs }];
// Deleted lines take no row of their own: the line above where they were (line 1 for the top of the document) carries the
// coloured edge, and opening that line shows them.
const row_official = (line, marks, deleted) => line.changed || [...marks, ...deleted].some(mark => mark.kind === "official");
const rows = computed(() => {
  const list = [];
  for (const line of lines.value) {
    const marks = KINDS.map(({ kind, runs }) => ({ kind, hunk: runs.value.by_line.get(line.no) })).filter(mark => mark.hunk);
    const deleted = KINDS.flatMap(({ kind, runs }) => [line.no === 1 && runs.value.deleted.get(1), runs.value.deleted.get(line.no + 1)]
      .filter(Boolean).map(hunk => ({ kind, hunk })));
    list.push({ type: "line", key: `l${line.no}`, line, marks, deleted, hunks: [...marks, ...deleted],
      pending: [...marks, ...deleted].some(mark => mark.kind === "pending"), official: row_official(line, marks, deleted) });
    KINDS.forEach(({ kind, runs }) => {
      const hunk = runs.value.after.get(line.no);
      if (hunk && opened.value.has(hunk.id)) list.push({ type: "diff", key: `x${hunk.id}`, kind, hunk, anchor: line.no });
    });
    for (const { kind, hunk } of deleted)
      if (opened.value.has(hunk.id)) list.push({ type: "diff", key: `x${hunk.id}`, kind, hunk });
    const note = tab.value === "strategy" && notes_after.value.get(line.no);
    if (note) list.push({ type: "note", key: `n${note.id}`, note });
  }
  return list;
});
/**
 * Where each line came from (`line_sources`, numbered as lines of the last commit): a confirmed card's message, a manual edit or
 * the official strategy. Lines carried over unchanged into the workspace keep theirs; uncommitted lines have none yet.
 */
// Only reads carry `line_sources`; after a save or commit the last read's sources stand while the committed version is the same.
const sources_cache = shallowRef(null);
watch(() => docs.value?.line_sources, list => {
  if (list) sources_cache.value = { branch: docs.value.branch, version: docs.value.version, list };
}, { immediate: true });
const line_sources = computed(() => docs.value?.line_sources
  || (sources_cache.value?.branch === docs.value?.branch && sources_cache.value?.version === docs.value?.version ? sources_cache.value.list : []));
const sources = computed(() => {
  const result = new Map();
  const ranges = line_sources.value.filter(item => (item.document || "strategy") === tab.value);
  if (!ranges.length || saving.value || on_members.value) return result;
  const by_committed = new Map();
  for (const item of ranges) for (let no = item.start; no <= item.end; no++) by_committed.set(no, item);
  for (const row of line_diff(committed_of(tab.value), text_of(tab.value)))
    if (row.kind === "same" && by_committed.has(row.before)) result.set(row.after, by_committed.get(row.before));
  return result;
});
const room_title = id => view.value.rooms?.find(room => room.id === id)?.title || id;
function source_title(source) {
  if (source.source === "card") return t("{room} · #{id} 确认 · 第 {version} 版，点了跳到那条消息", { room: room_title(source.room_id), id: source.message_id, version: source.version });
  return source.source === "official" ? t("官方") : t("手动编辑 · 第 {version} 版", { version: source.version });
}
const pending_lines = computed(() => new Set([...pending_runs.value.by_line.keys(), ...pending_runs.value.deleted.keys()]));

// The outline: sections and their subheadings on 策略, valid and lapsed lines on 记忆, platforms on 成员.
// A heading whose lines have uncommitted changes carries an orange dot.
const member_outline = shallowRef([]);
const outline = computed(() => {
  if (on_members.value) return member_outline.value.map(item => ({ ...item, level: 2 }));
  if (!ready.value || draft.value) return [];
  if (tab.value === "memory") {
    const rows = lines.value.filter(line => line.text.trim());
    const valid = rows.filter(line => !line.expired), lapsed = rows.filter(line => line.expired);
    const dot = group => group.some(line => pending_lines.value.has(line.no));
    return [
      { id: valid[0] ? `docs-line-${valid[0].no}` : "", label: t("有效 · {count}", { count: valid.length }), level: 2, pending: dot(valid) },
      { id: lapsed[0] ? `docs-line-${lapsed[0].no}` : "", label: t("已到期 · {count}", { count: lapsed.length }), level: 2, pending: dot(lapsed) },
    ];
  }
  const headings = lines.value.filter(line => line.heading >= 2 && line.heading <= 3);
  return headings.map((line, index) => {
    const end = headings[index + 1]?.no ?? lines.value.length + 2;
    const pending = [...pending_lines.value].some(no => no >= line.no && no < end);
    const noted = [...noted_lines.value.keys()].some(no => no >= line.no && no < end);
    return { id: `docs-line-${line.no}`, label: line.text.replace(/^#{1,6}\s+/, ""), level: line.heading, pending, noted };
  });
});
const page = ref(null);
const current_section = ref("");
function jump(id) {
  const target = id && document.getElementById(id);
  if (!target) return;
  target.scrollIntoView({ block: "start", behavior: "smooth" });
  current_section.value = id;
}
/** The section in view: the last outline entry whose line has scrolled to the top of the page. */
function spy() {
  const top = (page.value?.getBoundingClientRect().top || 0) + 80;
  let found = outline.value[0]?.id || "";
  for (const item of outline.value) {
    const element = item.id && document.getElementById(item.id);
    if (element && element.getBoundingClientRect().top <= top) found = item.id;
  }
  current_section.value = found;
}
const outline_open = ref(false);
onMounted(() => page.value?.addEventListener("scroll", spy, { passive: true }));
onBeforeUnmount(() => page.value?.removeEventListener("scroll", spy));

// ---- 批注: notes on committed strategy lines, kept on this computer, never sent to the host ----
// Lines are picked on the line-number column: a click picks one, Shift extends from the last pick, Ctrl or Cmd adds or drops one,
// dragging down the numbers picks the run; on a phone a long press adds or drops a line. Only committed lines can carry notes.
const annotations = shallowRef([]);
const notes_tab = computed(() => tab.value === "strategy" && ready.value && docs.value.active && !draft.value);
// Current line ⇄ committed line, for the lines the workspace has not changed.
const line_map = computed(() => {
  const to_committed = new Map(), to_current = new Map();
  if (!notes_tab.value) return { to_committed, to_current };
  for (const row of line_diff(committed_of("strategy"), text_of("strategy")))
    if (row.kind === "same") { to_committed.set(row.after, row.before); to_current.set(row.before, row.after); }
  return { to_committed, to_current };
});
// Each note with its ranges in current line numbers; a range whose text is gone, or changed in the workspace, has none.
const notes = computed(() => annotations.value.map(note => {
  const ranges = note.ranges.map(range => {
    if (range.start == null) return null;
    const start = line_map.value.to_current.get(range.start), end = line_map.value.to_current.get(range.end);
    return start && end ? { start, end } : null;
  });
  const shown = ranges.filter(Boolean);
  return { ...note, shown, first: shown[0]?.start ?? Infinity };
}).sort((a, b) => a.first - b.first));
const noted_lines = computed(() => {
  const result = new Map();
  for (const note of notes.value) for (const range of note.shown) for (let no = range.start; no <= range.end; no++) result.set(no, note);
  return result;
});
// Inline notes on narrow screens: under the last line of a note's first range.
const notes_after = computed(() => new Map(notes.value.filter(note => note.shown.length).map(note => [note.shown[0].end, note])));
// After the notes: the outline reads `noted_lines`, and watch evaluates its source at once.
watch(outline, () => nextTick(spy));
const picked = ref(new Set());
let pick_anchor = 0, dragging = false, press_timer = 0, pressed = false;
const pickable = no => notes_tab.value && line_map.value.to_committed.has(no);
watch([tab, () => docs.value?.branch, () => docs.value?.version], () => { picked.value = new Set(); });
function pick(no, event) {
  if (pressed) { pressed = false; return; }
  if (!pickable(no)) return;
  const next = new Set(event.ctrlKey || event.metaKey ? picked.value : []);
  if (event.shiftKey && pick_anchor) {
    for (let line = Math.min(pick_anchor, no); line <= Math.max(pick_anchor, no); line++) if (pickable(line)) next.add(line);
  } else if ((event.ctrlKey || event.metaKey) && next.has(no)) next.delete(no);
  else { next.add(no); pick_anchor = no; }
  picked.value = next;
}
function drag_start(no, event) {
  if (event.pointerType === "touch") {
    clearTimeout(press_timer);
    press_timer = setTimeout(() => {
      pressed = true;
      const next = new Set(picked.value);
      if (next.has(no)) next.delete(no); else if (pickable(no)) next.add(no);
      picked.value = next;
    }, 450);
    return;
  }
  if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || !pickable(no)) return;
  dragging = true;
  pick_anchor = no;
}
function drag_over(no) {
  if (!dragging) return;
  const next = new Set();
  for (let line = Math.min(pick_anchor, no); line <= Math.max(pick_anchor, no); line++) if (pickable(line)) next.add(line);
  picked.value = next;
}
const press_end = () => { clearTimeout(press_timer); dragging = false; };
const clear_press = event => { if (event.pointerType === "touch") clearTimeout(press_timer); };
onMounted(() => window.addEventListener("pointerup", press_end));
onBeforeUnmount(() => { window.removeEventListener("pointerup", press_end); clearTimeout(press_timer); });
/** The picked lines as committed ranges: consecutive committed lines form one range. */
function picked_ranges() {
  const lines_ = [...picked.value].map(no => line_map.value.to_committed.get(no)).filter(Boolean).sort((a, b) => a - b);
  const ranges = [];
  for (const no of lines_) {
    const last = ranges.at(-1);
    if (last && no === last.end + 1) last.end = no; else ranges.push({ start: no, end: no });
  }
  return ranges;
}
const note_text = ref("");
const note_busy = ref(false);
async function read_notes() {
  if (!docs.value?.active) { annotations.value = []; return; }
  try { annotations.value = (await bridge.manage_experience({ action: "annotation_list", branch: docs.value.branch }))?.annotations || []; }
  catch { /* Notes stay as they were; the next read tries again. */ }
}
watch(() => docs.value?.active && `${docs.value.branch}:${docs.value.version}`, key => { if (key) read_notes(); }, { immediate: true });
async function add_note() {
  const note = note_text.value.trim(), ranges = picked_ranges();
  if (!note || !ranges.length || note_busy.value) return;
  note_busy.value = true;
  try {
    const result = await bridge.manage_experience({ action: "annotation_add", branch: docs.value.branch, ranges, note });
    annotations.value = result?.annotations || annotations.value;
    note_text.value = "";
    picked.value = new Set();
  } catch (error) { bridge.notify("error", error.message); }
  finally { note_busy.value = false; }
}
async function delete_note(note) {
  const before = annotations.value;
  annotations.value = before.filter(row => row.id !== note.id);
  try { annotations.value = (await bridge.manage_experience({ action: "annotation_delete", id: note.id, branch: docs.value.branch }))?.annotations || annotations.value; }
  catch (error) { annotations.value = before; bridge.notify("error", error.message); }
}
// 交给 MOSS: the ticked notes go to the MOSS window as a quote above its input (`discuss:hand-to-moss`); greyed without MOSS.
const handed = ref(new Set());
const has_moss = computed(() => (view.value.rooms || []).some(room => is_moss_room(room) && !room.archived));
function toggle_handed(id) {
  const next = new Set(handed.value);
  if (next.has(id)) next.delete(id); else next.add(id);
  handed.value = next;
}
function hand_to_moss() {
  const chosen = annotations.value.filter(note => handed.value.has(note.id));
  if (!chosen.length || !has_moss.value) return;
  document.dispatchEvent(new CustomEvent("discuss:hand-to-moss", { detail: { kind: "experience_annotations", branch: docs.value.branch,
    annotations: chosen.map(note => ({ id: note.id, branch: note.branch, ranges: note.ranges, note: note.note })) } }));
  handed.value = new Set();
}
const range_text = note => note.shown.length ? note.shown.map(range => range.start === range.end ? t("第 {line} 行", { line: range.start })
  : t("第 {start}–{end} 行", { start: range.start, end: range.end })).join("、") : t("原文已不在");
const author_text = note => note.author === "host" ? t("主持人") : note.author === "moss" ? "MOSS" : t("我");
function jump_note(note) {
  if (note.shown.length) jump(`docs-line-${note.shown[0].start}`);
}

async function read() {
  try {
    took(await bridge.manage_experience({ action: "document_read", ...(branch.value ? { branch: branch.value } : {}) }));
    unreachable.value = false;
  } catch (error) {
    unreachable.value = true;
    // The branch was deleted elsewhere: back to the default one.
    if (error.code === "branch_missing" && branch.value) { branch.value = ""; own.value = null; return read(); }
    if (!docs.value) bridge.notify("error", error.message);
  }
}
onMounted(() => {
  read();
  load_prompts(bridge);
});
/** Another branch from 版本: what is on screen goes, its own text and workspace come. */
function switch_branch(name) {
  if (name === branch.value) return;
  draft.value = null;
  own.value = null;
  branch.value = name;
  read();
}

const can_edit = computed(() => ready.value);
function start_edit() {
  if (!can_edit.value || saving.value) return;
  draft.value = { document: tab.value, text: text_of(tab.value) };
}

/** Writes one document into the branch's workspace against the revision it was read at; a stale revision is refused, never retried. */
async function save(document, text, back_to_draft) {
  if (!docs.value || saving.value) return;
  saving.value = { document, text };
  const first = !docs.value.active;
  try {
    took(await bridge.manage_experience({ action: "document_save", branch: docs.value.branch, revision: docs.value.revision, [document]: text }));
    // The first save is version 1: read it back for what only reads carry, such as each line's source.
    if (first) read();
  } catch (error) {
    if (back_to_draft) draft.value = back_to_draft;
    bridge.notify("error", error.message);
    read();
  } finally { saving.value = null; }
}
function save_draft() {
  const current = draft.value;
  draft.value = null;
  save(current.document, current.text, current);
}
/** Renewing or deleting a lapsed memory line saves the whole memory with only that line changed. */
function change_memory(no, replacement) {
  const rows = text_of("memory").split("\n");
  if (replacement == null) rows.splice(no - 1, 1);
  else rows[no - 1] = replacement;
  save("memory", rows.join("\n"));
}
const renew = line => change_memory(line.no, with_expiry(line.text, renewed_day()));
const remove = line => change_memory(line.no, null);
/** 版本 (and the branch bar) open the version panel; with an official update waiting, on that update. */
function open_history(entry = update_pending.value ? "__update" : "") {
  history_entry.value = entry;
  history_open.value = true;
}
function close_history() {
  history_open.value = false;
  read();
}
/**
 * A changed line carries no tags: its coloured edge says it changed, a click opens its comparisons (and closes them again);
 * the labels and the source message show in the opened block. Selecting text in the line does not count as a click.
 */
function toggle_line(row) {
  if (!row.hunks.length || window.getSelection()?.toString()) return;
  const ids = row.hunks.map(mark => mark.hunk.id);
  const next = new Set(opened.value);
  const open = ids.some(id => next.has(id));
  for (const id of ids) open ? next.delete(id) : next.add(id);
  opened.value = next;
}
const line_title = row => row.line.expired ? t("已到期，不再发给主持人")
  : row.pending && row.official && row.hunks.length ? t("与上次提交和官方都不同，点开对照")
  : row.hunks.length ? (row.pending ? t("与上次提交不同，点开对照") : t("与官方不同，点开对照"))
  : sources.value.get(row.line.no) ? source_title(sources.value.get(row.line.no)) : undefined;
const diff_label = row => !row.hunk.added.length ? deleted_label(row) : row.kind === "pending" ? t("未提交 · 与上次提交") : t("已改 · 与官方");
const deleted_label = mark => mark.kind === "pending" ? t("未提交：删 {count} 行", { count: mark.hunk.removed.length }) : t("已删 {count} 行", { count: mark.hunk.removed.length });
</script>

<template>
  <section ref="page" class="experience-page docs-page" :aria-label="t('经验')">
    <nav class="experience-nav docs-nav" :aria-label="t('经验')">
      <UButton class="docs-outline-button" icon="i-lucide-list-tree" :label="t('大纲')" size="sm" color="neutral" variant="ghost" :disabled="!outline.length" @click="outline_open = true" />
      <button v-for="name in TABS" :key="name" type="button" class="experience-nav-item" :aria-current="tab === name ? 'page' : undefined"
        :disabled="Boolean(draft)" @click="tab = name">{{ TAB_LABELS[name]() }}</button>
      <div class="docs-tools">
        <button type="button" class="docs-branch" :class="{ 'is-dirty': dirty_count && !on_members }" :disabled="on_members || !ready || Boolean(draft)"
          :title="on_members ? t('只用于策略和记忆') : branch_title" @click="open_history()">
          <UIcon name="i-lucide-git-branch" /><span>{{ branch_label }}</span>
        </button>
        <UButton icon="i-lucide-pencil" :label="t('编辑')" size="sm" color="neutral" variant="ghost" :disabled="on_members || !can_edit || Boolean(draft) || Boolean(saving)" :title="on_members ? t('只用于策略和记忆') : undefined" @click="start_edit" />
        <span class="docs-history-button">
          <UButton icon="i-lucide-history" :label="t('版本')" size="sm" color="neutral" variant="ghost" :disabled="on_members || !ready || Boolean(draft)"
            :title="on_members ? t('只用于策略和记忆') : update_pending ? t('有新版待合入') : undefined" @click="open_history()" />
          <span v-if="update_pending && !on_members" class="docs-dot" aria-hidden="true" />
        </span>
      </div>
    </nav>
    <!-- Narrow screens: the same outline slides in from the left, where it sits on wide ones. -->
    <USlideover v-model:open="outline_open" side="left" :title="t('大纲')" :ui="{ overlay: 'channel-drawer-overlay', content: 'docs-outline-drawer', body: 'docs-outline-drawer-body' }">
      <template #body>
        <button v-for="item in outline" :key="item.label + item.id" type="button" class="docs-outline-item" :class="[`is-level-${item.level}`, { 'is-current': item.id && item.id === current_section }]"
            :disabled="!item.id" @click="outline_open = false; jump(item.id)"><span>{{ item.label }}</span><span v-if="item.noted" class="docs-note-dot" :title="t('有批注')" /><span v-if="item.pending" class="docs-pending-dot" :title="t('有未提交的改动')" /></button>
      </template>
    </USlideover>
    <div class="docs-body">
      <aside class="docs-outline" :aria-label="t('大纲')">
        <template v-if="outline.length">
          <button v-for="item in outline" :key="item.label + item.id" type="button" class="docs-outline-item" :class="[`is-level-${item.level}`, { 'is-current': item.id && item.id === current_section }]"
            :disabled="!item.id" @click="jump(item.id)"><span>{{ item.label }}</span><span v-if="item.noted" class="docs-note-dot" :title="t('有批注')" /><span v-if="item.pending" class="docs-pending-dot" :title="t('有未提交的改动')" /></button>
        </template>
        <template v-else-if="!ready"><USkeleton v-for="index in 5" :key="index" class="h-4 w-3/4" /></template>
      </aside>
      <div class="docs-main">
        <ExperienceMembers v-if="on_members" @outline="member_outline = $event" />
        <div v-else-if="!ready" class="experience-section" role="status" :aria-label="t('正在读取…')">
          <USkeleton v-for="index in 6" :key="index" class="h-5 w-full" />
        </div>
        <form v-else-if="draft" class="docs-editor" @submit.prevent="save_draft">
          <textarea v-model="draft.text" class="experience-field docs-field" spellcheck="false" :aria-label="TAB_LABELS[draft.document]()" />
          <p v-if="draft.document === 'strategy'" class="docs-hint">{{ t("一句一行；六个二级标题保持不变：通用、均衡、求快、深入、省 Token、附录：模型顺位。") }}</p>
          <p v-else class="docs-hint">{{ t("一行一条，行尾写到期日，如 〔至 2026-12-30〕。") }}</p>
          <p class="docs-hint">{{ docs.active ? t("保存只记在工作区，到“版本”里提交后主持人才收到。") : t("首次保存即作为第 1 版发给主持人。") }}</p>
          <div class="docs-actions">
            <UButton color="neutral" variant="ghost" :label="t('取消')" @click="draft = null" />
            <UButton type="submit" :label="t('保存')" :disabled="docs.active && draft.text === text_of(draft.document)" />
          </div>
        </form>
        <div v-else-if="!lines.length && !rows.length" class="experience-group experience-empty-card is-first">
          <strong>{{ tab === "memory" ? t("还没有记忆") : t("策略为空") }}</strong>
          <p>{{ tab === "memory" ? t("主持人记下的观察经你确认后出现在这里，到期后不再发给主持人。") : t("点“编辑”写下你的策略。") }}</p>
        </div>
        <ol v-else class="docs-lines" :class="{ 'is-saving': saving?.document === tab }">
          <template v-for="row in rows" :key="row.key">
            <li v-if="row.type === 'line'" :id="`docs-line-${row.line.no}`" class="docs-line"
              :class="{ 'is-heading': row.line.heading, 'is-title': row.line.heading && row.line.heading <= 2, 'is-changed': row.official, 'is-pending': row.pending, 'is-expired': row.line.expired, 'is-expandable': row.hunks.length, 'is-picked': picked.has(row.line.no) }"
              :tabindex="row.hunks.length ? 0 : undefined" :aria-expanded="row.hunks.length ? row.hunks.some(mark => opened.has(mark.hunk.id)) : undefined"
              :title="line_title(row)" @click="toggle_line(row)" @keydown.enter.self="toggle_line(row)">
              <span class="docs-no" :class="{ 'is-picked': picked.has(row.line.no), 'is-noted': noted_lines.has(row.line.no), 'is-pickable': pickable(row.line.no) }"
                :title="pickable(row.line.no) ? t('点选这一行写批注；Shift 连选，Ctrl 多选，拖动框选') : notes_tab ? t('提交后才能批注') : undefined"
                @click.stop="pick(row.line.no, $event)" @pointerdown="drag_start(row.line.no, $event)" @pointerenter="drag_over(row.line.no)"
                @pointerleave="clear_press" @contextmenu="pressed && $event.preventDefault()">{{ row.line.no }}</span>
              <span class="docs-text">
                <template v-if="tab === 'memory' && memory_expiry(row.line.text)">{{ memory_body(row.line.text) }} <small class="docs-expiry">{{ t("至 {date}", { date: memory_expiry(row.line.text) }) }}</small></template>
                <template v-else-if="row.line.heading">{{ row.line.text.replace(/^#{1,6}\s+/, "") }}</template>
                <template v-else>{{ row.line.text || " " }}</template>
              </span>
              <button v-if="sources.get(row.line.no)?.source === 'card' && sources.get(row.line.no).message_id" type="button" class="docs-source"
                :title="source_title(sources.get(row.line.no))" @click.stop="emit('open-message', { room_id: sources.get(row.line.no).room_id, message_id: sources.get(row.line.no).message_id })">#{{ sources.get(row.line.no).message_id }}</button>
              <span v-if="row.line.expired" class="docs-line-tools">
                <UButton size="xs" color="neutral" variant="ghost" :label="t('续期')" :title="t('延长 14 天')" :disabled="Boolean(saving)" @click.stop="renew(row.line)" />
                <UButton size="xs" color="neutral" variant="ghost" :label="t('删除')" :disabled="Boolean(saving)" @click.stop="remove(row.line)" />
              </span>
            </li>
            <li v-else-if="row.type === 'note'" class="docs-note-inline">
              <span class="docs-note-who">{{ author_text(row.note) }}</span>{{ row.note.note }}
              <button type="button" class="docs-note-delete" :aria-label="t('删除批注')" :title="t('删除批注')" @click="delete_note(row.note)"><UIcon name="i-lucide-x" /></button>
            </li>
            <li v-else class="docs-diff" :class="{ 'is-deleted': !row.hunk.added.length }" :aria-label="row.kind === 'pending' ? t('与上次提交的差异') : t('与官方的差异')">
              <p class="docs-diff-head" :class="`is-${row.kind}`">
                <span>{{ diff_label(row) }}</span>
              </p>
              <div v-for="(text, index) in row.hunk.removed" :key="'r' + index" class="is-del">{{ text || " " }}</div>
              <div v-for="(text, index) in row.hunk.added" :key="'a' + index" class="is-add">{{ text || " " }}</div>
            </li>
          </template>
        </ol>
      </div>
      <aside class="docs-notes" :aria-label="t('批注')">
        <form v-if="picked.size" class="docs-composer" @submit.prevent="add_note">
          <strong>{{ t("已选 {count} 行", { count: picked.size }) }}</strong>
          <textarea v-model="note_text" class="experience-field" rows="3" maxlength="500" :placeholder="t('写一句批注，只记在本机，不发给主持人')" :aria-label="t('批注')"
            @keydown.enter.ctrl.prevent="add_note" @keydown.enter.meta.prevent="add_note" />
          <div class="docs-actions">
            <UButton color="neutral" variant="ghost" size="sm" :label="t('取消')" @click="picked = new Set(); note_text = ''" />
            <UButton type="submit" size="sm" :label="t('添加批注')" :loading="note_busy" :disabled="!note_text.trim() || note_busy" />
          </div>
        </form>
        <template v-if="notes_tab">
          <header class="docs-notes-head">
            <strong>{{ t("批注") }}</strong><span class="docs-notes-count">{{ notes.length }}</span>
            <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-bot" :label="t('交给 MOSS（{count}）', { count: handed.size })"
              :disabled="!has_moss || !handed.size" :title="has_moss ? t('勾选批注后交给 MOSS 处理') : t('配置 MOSS 后可用')" @click="hand_to_moss" />
          </header>
          <p v-if="!notes.length && !picked.size" class="docs-hint">{{ t("点行号选行后写批注；批注只记在本机，不改文档，也不发给主持人。") }}</p>
          <article v-for="note in notes" :key="note.id" class="docs-note" :class="{ 'is-lost': !note.shown.length }">
            <header>
              <input type="checkbox" :checked="handed.has(note.id)" :aria-label="t('交给 MOSS')" @change="toggle_handed(note.id)">
              <button type="button" class="docs-note-range" :disabled="!note.shown.length" @click="jump_note(note)">{{ range_text(note) }}</button>
              <span class="docs-note-who">{{ author_text(note) }}</span>
              <button v-if="note.author === 'host' && note.message_id" type="button" class="docs-source" @click="emit('open-message', { room_id: note.room_id, message_id: note.message_id })">#{{ note.message_id }}</button>
              <button type="button" class="docs-note-delete" :aria-label="t('删除批注')" :title="t('删除批注')" @click="delete_note(note)"><UIcon name="i-lucide-x" /></button>
            </header>
            <p>{{ note.note }}</p>
          </article>
        </template>
        <p v-else-if="ready && !on_members && tab === 'memory'" class="docs-hint">{{ t("批注只用于策略。") }}</p>
      </aside>
    </div>
    <ExperienceDocsHistory v-if="history_open && docs" :experience="experience" :entry="history_entry" @updated="took" @switch="switch_branch" @close="close_history" />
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
.docs-tools { display: flex; align-items: center; gap: 2px; margin-inline-start: auto; min-width: 0; }
/* Outline and text side by side; the page centres the pair the way it centred the text alone. */
.experience-page.docs-page { padding-inline: max(28px, calc((100% - 1400px) / 2)); }
.docs-body { display: grid; grid-template-columns: 200px minmax(0, 1fr) 260px; gap: 24px; align-items: start; }
/* 批注: the right column on wide screens; on narrow ones notes sit under their lines and the composer docks at the bottom. */
.docs-notes { position: sticky; top: 0; display: grid; gap: 10px; align-content: start; max-height: calc(100vh - 160px); overflow-y: auto; }
.docs-notes-head { display: flex; align-items: center; gap: 6px; color: var(--ui-text-highlighted); font-size: 13px; }
.docs-notes-head > :last-child { margin-inline-start: auto; }
.docs-notes-head button:disabled { opacity: .4; }
.docs-notes-count { color: var(--ui-text-muted); font-size: 12px; }
.docs-composer { display: grid; gap: 8px; padding: 10px; border: 1px solid color-mix(in srgb, var(--channel-accent) 45%, transparent); border-radius: 10px; background: var(--ui-bg-elevated, var(--ui-bg)); font-size: 13px; }
.docs-composer textarea { font-size: 13px; }
.docs-note { display: grid; gap: 4px; padding: 8px 10px; border: 1px solid var(--ui-border-muted); border-radius: 10px; font-size: 13px; }
.docs-note.is-lost { opacity: .55; }
.docs-note header { display: flex; align-items: center; gap: 6px; min-width: 0; }
.docs-note p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ui-text); line-height: 1.5; }
.docs-note-range { color: var(--channel-accent); font-size: 12px; text-align: left; }
.docs-note-range:disabled { color: var(--ui-text-muted); }
.docs-note-who { flex-shrink: 0; color: var(--ui-text-muted); font-size: 12px; }
.docs-note-delete { display: grid; place-items: center; margin-inline-start: auto; width: 20px; height: 20px; border-radius: 4px; color: var(--ui-text-muted); }
@media (hover: hover) { .docs-note-delete:hover { color: var(--ui-text-highlighted); background: color-mix(in srgb, var(--ui-text) 8%, transparent); } }
.docs-note-inline { display: none; }
.docs-note-dot { flex-shrink: 0; width: 6px; height: 6px; border-radius: 999px; background: var(--channel-accent); }
.docs-no.is-pickable { cursor: pointer; user-select: none; touch-action: pan-y; }
.docs-no.is-noted { position: relative; }
.docs-no.is-noted::before { content: ""; position: absolute; left: 4px; top: 8px; width: 5px; height: 5px; border-radius: 999px; background: var(--channel-accent); }
.docs-no.is-picked { color: var(--channel-accent); font-weight: 600; }
.docs-line.is-picked { background: color-mix(in srgb, var(--channel-accent) 14%, transparent); }
@media (hover: hover) { .docs-no.is-pickable:hover { color: var(--ui-text-highlighted); } }
@media (max-width: 1279px) {
  .docs-body { grid-template-columns: 200px minmax(0, 1fr); }
  .docs-notes { position: sticky; top: auto; bottom: 0; grid-column: 1 / -1; max-height: none; overflow: visible; z-index: 3; }
  .docs-notes > :not(.docs-composer) { display: none; }
  .docs-note-inline { display: flex; align-items: flex-start; gap: 6px; margin: 0 12px 4px calc(3em + 13px); padding: 4px 8px; border-left: 2px solid var(--channel-accent);
    background: color-mix(in srgb, var(--channel-accent) 7%, transparent); font-size: 13px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; list-style: none; }
}
.docs-outline { position: sticky; top: 0; display: grid; gap: 2px; max-height: calc(100vh - 160px); overflow-y: auto; padding: 4px 0; }
.docs-outline-item { display: block; width: 100%; padding: 3px 8px; border-radius: 6px; border-left: 2px solid transparent; color: var(--ui-text-muted); font-size: 13px; line-height: 1.45; text-align: left; }
.docs-outline-item.is-level-2 { color: var(--ui-text-toned); font-weight: 600; }
.docs-outline-item.is-level-3 { padding-inline-start: 20px; }
.docs-outline-item.is-current { border-left-color: var(--channel-accent); color: var(--ui-text-highlighted); background: color-mix(in srgb, var(--channel-accent) 8%, transparent); }
.docs-outline-item { display: flex; align-items: center; gap: 6px; }
.docs-outline-item > span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.docs-outline-item:disabled { opacity: .5; }
.docs-pending-dot { flex-shrink: 0; width: 6px; height: 6px; border-radius: 999px; background: var(--ui-warning); }
@media (hover: hover) { .docs-outline-item:not(:disabled):hover { background: color-mix(in srgb, var(--ui-text) 5%, transparent); } }
.docs-main { min-width: 0; display: grid; gap: 14px; align-content: start; }
.docs-outline-button { display: none; }
.docs-outline-drawer { max-width: min(336px, calc(100vw - 56px)); }
.docs-outline-drawer-body { display: grid; align-content: start; gap: 2px; padding: 8px 10px; }
/* A fixed width: the branch text changes with the version and state, the buttons beside it must not move. */
.docs-branch { display: inline-flex; align-items: center; gap: 6px; min-width: 0; width: 300px; height: 28px; margin-inline-end: 6px; padding: 0 10px; border: 1px solid var(--ui-border); border-radius: 999px; color: var(--ui-text-toned); font-size: 12px; }
.docs-branch span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.docs-branch.is-dirty { border-color: color-mix(in srgb, var(--ui-warning) 55%, transparent); color: var(--ui-warning); }
@media (hover: hover) { .docs-branch:not(:disabled):hover { border-color: var(--ui-border-accented); color: var(--ui-text-highlighted); } }
/* The same red and green as the file difference viewer (DiffViewer.vue). */
.docs-diff { margin: 0 12px 4px calc(3em + 13px); overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 6px; font-size: 13px; line-height: 1.5; list-style: none; }
.docs-diff > div { padding: 1px 10px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ui-text-highlighted); }
.docs-diff .is-del { background: color-mix(in srgb, var(--ui-error, #e5534b) 14%, transparent); }
.docs-diff .is-add { background: color-mix(in srgb, var(--ui-success, #3fb27f) 14%, transparent); }
@media (max-width: 1100px) {
  .docs-body { grid-template-columns: minmax(0, 1fr); }
  .docs-notes { grid-column: auto; }
  .docs-outline { display: none; }
  .docs-outline-button { display: inline-flex; margin-inline-end: 6px; }
  /* Without the side outline the 大纲 button is the way to jump, so it stays reachable while reading. */
  .docs-nav { position: sticky; top: 0; z-index: 2; background: var(--ui-bg); box-shadow: 0 -24px 0 var(--ui-bg); }
}
@media (max-width: 640px) {
  .experience-page.docs-page { padding-inline: 14px; }
  .docs-nav { flex-wrap: wrap; }
  .docs-tools { order: 3; width: 100%; }
  .docs-branch { flex: 1; width: auto; margin-inline-end: auto; }
}
.docs-history-button { position: relative; display: inline-flex; }
.docs-dot { position: absolute; top: 4px; right: 4px; width: 7px; height: 7px; border-radius: 999px; background: var(--channel-accent); box-shadow: 0 0 0 2px var(--ui-bg); pointer-events: none; }
.docs-lines { margin: 0; padding: 6px 0; list-style: none; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.docs-lines.is-saving { opacity: .7; }
.docs-line { display: flex; align-items: flex-start; gap: 10px; min-height: 24px; padding: 1px 12px 1px 0; border-left: 3px solid transparent; font-size: 14px; line-height: 1.55; }
.docs-line.is-changed { border-left-color: var(--channel-accent); background: color-mix(in srgb, var(--channel-accent) 5%, transparent); }
.docs-line.is-pending { border-left-color: var(--ui-warning); background: color-mix(in srgb, var(--ui-warning) 6%, transparent); }
.experience-tag.is-pending { background: color-mix(in srgb, var(--ui-warning) 16%, transparent); color: var(--ui-warning); }
.docs-line.is-heading { padding-top: 6px; color: var(--ui-text-highlighted); font-weight: 600; }
.docs-line.is-title { font-size: 15px; }
.docs-line.is-expired .docs-text { opacity: .45; }
/* Line numbers stay quieter than the text. */
.docs-no { flex-shrink: 0; width: 3em; padding-top: 1px; color: color-mix(in srgb, var(--ui-text-dimmed) 55%, transparent); font-size: 12px; font-variant-numeric: tabular-nums; text-align: right; user-select: none; }
.docs-text { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.docs-expiry { color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; }
.docs-line.is-expandable { cursor: pointer; }
.docs-line.is-expandable:focus-visible { outline: 2px solid var(--channel-accent); outline-offset: -2px; }
@media (hover: hover) { .docs-line.is-expandable:hover { background: color-mix(in srgb, var(--channel-accent) 9%, transparent); } .docs-line.is-pending.is-expandable:hover { background: color-mix(in srgb, var(--ui-warning) 10%, transparent); } }
.docs-diff > .docs-diff-head { display: flex; align-items: center; gap: 8px; margin: 0; padding: 2px 10px; color: var(--channel-accent); font-size: 12px; background: color-mix(in srgb, var(--ui-text) 4%, transparent); }
.docs-diff > .docs-diff-head.is-pending { color: var(--ui-warning); }
.docs-source { flex-shrink: 0; padding: 0 4px; border-radius: 4px; color: var(--channel-accent); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
@media (hover: hover) { .docs-source:hover { background: color-mix(in srgb, var(--channel-accent) 12%, transparent); text-decoration: underline; } }
.docs-line-tools { display: flex; flex-shrink: 0; gap: 2px; }
.docs-editor { display: grid; gap: 10px; }
.docs-field { min-height: min(60vh, 560px); font-family: var(--font-mono, ui-monospace, monospace); font-size: 13px; }
.docs-hint { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.docs-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 640px) {
  .docs-no { width: 2.2em; }
  .docs-diff { margin: 0 8px 4px calc(2.2em + 13px); }
  .docs-line { flex-wrap: wrap; }
  .docs-line-tools { width: 100%; justify-content: flex-end; }
}
</style>
