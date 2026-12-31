<script setup>
/**
 * The host's strategy and memory as two numbered documents on one branch: read, edit as a whole, renew or delete lapsed memory.
 * Saving only writes the branch's workspace; 版本 commits it, switches and makes branches, merges and goes back through history.
 * Columns share one frame on every tab: the outline, the text and, on wide screens, the notes margin (批注 as in a word processor). A line's difference from the last commit
 * (未提交) or from the official strategy (已改) opens in place; deleted lines show where they were.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import ExcerptEditCard from "./ExcerptEditCard.vue";
import ExperienceDocsHistory from "./ExperienceDocsHistory.vue";
import ExperienceMembers from "./ExperienceMembers.vue";
import MemoryList from "./MemoryList.vue";
import { line_diff } from "./experience-diff.js";
import { hold_selection } from "./file-preview.js";
import { MEMORY_DAYS, MEMORY_RENEW_DAYS, memory_body, memory_expiry, numbered_lines, renewed_day, short_expiry_day, with_expiry } from "./experience-docs.js";
import { t } from "./i18n.js";
import { is_moss_room } from "./moss.js";
import { load_prompts } from "./system-prompts-store.js";

// `branch` opens that branch (a room's 经验页 opens the branch the room reads); "" opens the default branch.
// `target` jumps to a cited entry `{ id: "v4:memory:1", seq }` once the document is ready.
const props = defineProps({
  branch: { type: String, default: "" },
  target: { type: Object, default: null },
});
// `{ room_id, message_id }`: a line's source message, opened in its room.
const emit = defineEmits(["open-message"]);
const { view, bridge } = inject("discussion");
const TABS = ["strategy", "members"];
const TAB_LABELS = { strategy: () => t("策略"), members: () => t("成员提示词") };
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
// The owner's edit for 策略: `{ document, text }`.
const draft = ref(null);
// A save on its way: its text shows at once and goes back to the draft only if the write fails.
const saving = ref(null);
// Independent host memory (host.jsonl, decoupled from strategy Git), rendered as a collapsible section under 策略.
const temp_rules_open = ref(false);
const host_memory = shallowRef(null);
const host_memory_loading = ref(false);
const host_memory_highlight = ref("");
const temp_rules_count = computed(() => {
  const list = Array.isArray(host_memory.value?.items) ? host_memory.value.items : [];
  const expired_ids = new Set(Array.isArray(host_memory.value?.expired_ids) ? host_memory.value.expired_ids : []);
  return list.filter(item => !expired_ids.has(item.id)).length;
});
let host_memory_seq = 0;
function normalize_host_memory(result, error = "") {
  if (!result || typeof result !== "object") {
    return {
      items: [], text: "", revision: "", expected_hash: "",
      expired_ids: [], resident_ids: [], on_demand_ids: [],
      resident_bytes: 0, bytes: 0, limit: 1024,
      resident_text: "", migrated: false, error,
    };
  }
  return {
    items: Array.isArray(result.items) ? result.items : [],
    text: result.text || "",
    revision: result.revision || result.expected_hash || "",
    expected_hash: result.expected_hash || result.revision || "",
    expired_ids: Array.isArray(result.expired_ids) ? result.expired_ids : [],
    resident_ids: Array.isArray(result.resident_ids) ? result.resident_ids : [],
    on_demand_ids: Array.isArray(result.on_demand_ids) ? result.on_demand_ids : [],
    resident_bytes: Number(result.resident_bytes) || 0,
    bytes: Number(result.bytes) || 0,
    limit: Number(result.limit) || 1024,
    resident_text: result.resident_text || "",
    migrated: Boolean(result.migrated),
    error,
  };
}
async function read_host_memory() {
  const token = ++host_memory_seq;
  host_memory_loading.value = true;
  try {
    // Call local_request("settings") directly so receive_experience never overwrites host_experience.documents.
    const res = await bridge.local_request("settings", { experience: { action: "memory", operation: "view" } });
    if (token !== host_memory_seq) return;
    host_memory.value = normalize_host_memory(res?.host_experience);
  } catch (error) {
    if (token !== host_memory_seq) return;
    host_memory.value = host_memory.value
      ? { ...host_memory.value, error: error.message }
      : normalize_host_memory(null, error.message);
  } finally {
    if (token === host_memory_seq) host_memory_loading.value = false;
  }
}
async function mutate_host_memory(operation, fields = {}) {
  const revision = host_memory.value?.revision || host_memory.value?.expected_hash || "";
  if (!revision) {
    await read_host_memory();
    bridge.notify("warning", t("请先读取记忆后再试"));
    return false;
  }
  const token = ++host_memory_seq;
  try {
    const res = await bridge.local_request("settings", {
      experience: { action: "memory", operation, revision, ...fields },
    });
    if (token !== host_memory_seq) return false;
    host_memory.value = normalize_host_memory(res?.host_experience);
    const notice = operation === "delete" ? t("已删除这条记忆。")
      : operation === "append" ? t("已新增记忆并生效。")
        : operation === "renew" ? t("已续期至 {date} 并生效。", { date: fields.expires_at })
          : t("已更新记忆并生效。");
    bridge.notify("info", notice);
    return true;
  } catch (error) {
    const status = Number(error?.http_status || error?.status || 0);
    const message = String(error?.message || "");
    if (status === 409 || error?.code === "memory_conflict" || /已变化|已被外部更新|conflict/i.test(message)) {
      bridge.notify("warning", t("记忆已变化，已重新读取最新版本，请再试一次。"));
      await read_host_memory();
    } else {
      bridge.notify("error", error.message);
    }
    return false;
  }
}
const append_host_memory = payload => mutate_host_memory("append", payload);
const edit_host_memory = payload => mutate_host_memory("edit", payload);
const delete_host_memory = payload => mutate_host_memory("delete", payload);
const renew_host_memory = payload => mutate_host_memory("renew", payload);
onMounted(() => { void read_host_memory(); });

const text_of = name => saving.value?.document === name ? saving.value.text : docs.value?.[name] || "";
const committed_of = name => docs.value?.committed?.[name] ?? docs.value?.[name] ?? "";
const changed = computed(() => new Set(saving.value?.document === "strategy" ? [] : docs.value?.changed_lines || []));
// 版本's dot: an official update waits to be merged into this branch; only on 策略.
const update_pending = computed(() => tab.value === "strategy" && Boolean(docs.value?.official_update?.pending));
const ready = computed(() => Boolean(docs.value));
const dirty_count = computed(() => docs.value?.dirty?.count || 0);
const expired = computed(() => new Set(saving.value?.document === "memory" ? [] : docs.value?.expired_lines || []));
const draft_rows = computed(() => Math.max(18, (draft.value?.text.split("\n").length || 1) + 2));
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
    const hunk = { id: `${prefix}${added.length ? "c" + added[0].after : "d" + next_line}`, removed, added: added.map(row => row.text), lines: added.map(row => row.after) };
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
  if (!ready.value) return [];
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
  nextTick(() => {
    const target = id && document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ block: "start", behavior: "smooth" });
    current_section.value = id;
  });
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
const TARGET_REF = /^v([1-9]\d*):(strategy|memory):([1-9]\d*)(?:-([1-9]\d*))?$/;
const MEMORY_ID_REF = /^memory:(m[a-z0-9]+)$/;
const target_lines = ref(null);
let target_timer = 0, applied_target_seq = 0;
function parse_target(id) {
  const value = typeof id === "string" ? id.trim() : "";
  const id_match = MEMORY_ID_REF.exec(value);
  if (id_match) return { memory_id: id_match[1], tab: "memory" };
  const match = TARGET_REF.exec(value);
  if (!match) return null;
  const start = Number(match[3]), end = Number(match[4] || match[3]);
  return { version: Number(match[1]), tab: match[2], start, end: Math.max(start, end) };
}
function map_target_range(parsed) {
  const total = lines.value.length;
  if (!total) return null;
  let { start, end } = parsed;
  if (docs.value?.version === parsed.version) {
    const to_current = new Map();
    for (const row of line_diff(committed_of(parsed.tab), text_of(parsed.tab)))
      if (row.kind === "same") to_current.set(row.before, row.after);
    const mapped = [];
    for (let no = start; no <= end; no++) {
      const cur = to_current.get(no);
      if (cur) mapped.push(cur);
    }
    if (mapped.length) { start = mapped[0]; end = mapped.at(-1); }
  }
  start = Math.max(1, Math.min(start, total));
  end = Math.max(start, Math.min(end, total));
  return { tab: parsed.tab, start, end };
}
async function apply_target() {
  const target = props.target;
  if (!target?.id || target.seq === applied_target_seq) return;
  const parsed = parse_target(target.id);
  if (!parsed) { applied_target_seq = target.seq; return; }
  if (parsed.memory_id) {
    applied_target_seq = target.seq;
    draft.value = null;
    tab.value = "strategy";
    temp_rules_open.value = true;
    host_memory_highlight.value = parsed.memory_id;
    if (!host_memory.value) void read_host_memory();
    await nextTick();
    document.getElementById("docs-temp-rules")?.scrollIntoView({ block: "start", behavior: "smooth" });
    return;
  }
  if (parsed.tab === "memory") {
    applied_target_seq = target.seq;
    draft.value = null;
    tab.value = "strategy";
    temp_rules_open.value = true;
    if (!host_memory.value) void read_host_memory();
    await nextTick();
    document.getElementById("docs-temp-rules")?.scrollIntoView({ block: "start", behavior: "smooth" });
    return;
  }
  if (!ready.value) return;
  applied_target_seq = target.seq;
  draft.value = null;
  tab.value = parsed.tab;
  await nextTick();
  const range = map_target_range(parsed);
  if (!range) return;
  target_lines.value = range;
  clearTimeout(target_timer);
  target_timer = setTimeout(() => { target_lines.value = null; }, 3500);
  await nextTick();
  document.getElementById(`docs-line-${range.start}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
}
watch([() => props.target, ready], () => { apply_target(); }, { immediate: true });

const outline_open = ref(false);
onMounted(() => page.value?.addEventListener("scroll", spy, { passive: true }));
onBeforeUnmount(() => page.value?.removeEventListener("scroll", spy));

// ---- 批注: notes on committed strategy lines, kept on this computer, never sent to the host ----
// The same interaction as quoting a message or a file (ChannelDiscussion, FilePreview): select text in the strategy, the
// "添加批注" pill offers a note, and the same comment box takes it. A note's number mark at the end of its lines reopens it in the
// same edit card (ExcerptEditCard). Only committed lines can carry notes; a selection over uncommitted lines offers nothing.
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
  const shown = note.ranges.map(range => {
    if (range.start == null) return null;
    const start = line_map.value.to_current.get(range.start), end = line_map.value.to_current.get(range.end);
    return start && end ? { start, end } : null;
  }).filter(Boolean);
  return { ...note, shown, first: shown[0]?.start ?? Infinity };
}).sort((a, b) => a.first - b.first));
const noted_lines = computed(() => {
  const result = new Map();
  for (const note of notes.value) for (const range of note.shown) for (let no = range.start; no <= range.end; no++) result.set(no, note);
  return result;
});
// Notes still on screen, numbered in reading order; the number is shared by the text's mark and the margin card.
const shown_notes = computed(() => notes.value.filter(note => note.shown.length).map((note, index) => ({ ...note, number: index + 1 })));
const lost_notes = computed(() => notes.value.filter(note => !note.shown.length));
// Number marks at the end of each note's last shown range: line → [{ number, note }].
const note_marks = computed(() => {
  const result = new Map();
  for (const note of shown_notes.value) {
    const line = note.shown.at(-1).end;
    result.set(line, [...(result.get(line) || []), { number: note.number, note }]);
  }
  return result;
});
// After the notes: the outline reads `noted_lines`, and watch evaluates its source at once.
watch(outline, () => nextTick(spy));

const OFFER_WIDTH = 110, OFFER_HEIGHT = 28, COMMENT_WIDTH = 440, COMMENT_HEIGHT = 92, SETTLE_MS = 350, GAP = 6;
const offer = ref(null);        // A settled selection over committed lines: `{ range, ranges, touch, left, top }`.
const commenting = ref(null);   // The offer being written up.
const comment = ref("");
const comment_input = ref(null);
const editing = ref(null);      // A note reopened from its mark: `{ note, touch, left, top }`.
let settle_timer = 0, pointer_down = false;
const touch_screen = () => window.matchMedia("(pointer: coarse)").matches;
/** Fixed place `{ left, top }` for a box of this size above the rectangles, or below them when there is no room. */
function place_rects(first, last, width, height) {
  const floor = page.value?.getBoundingClientRect().top ?? 0;
  const above = first.top - height - GAP;
  const left = Math.max(8, Math.min(above >= floor ? first.left : last.right - width / 2, window.innerWidth - width - 8));
  return { left, top: above >= floor ? above : last.bottom + GAP };
}
function place_by(range, width, height) {
  const rects = range.getClientRects(), first = rects[0] || range.getBoundingClientRect();
  return place_rects(first, rects[rects.length - 1] || first, width, height);
}
const line_of = node => (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest?.(".docs-line[id]");
/** The committed ranges a selection covers: the lines from its start to its end that the workspace has not changed. */
function selected_ranges(range) {
  const first = line_of(range.startContainer), last = line_of(range.endContainer);
  if (!first || !last || !page.value?.contains(first)) return [];
  const from = Number(first.id.slice(10)), to = Number(last.id.slice(10));
  const ranges = [];
  for (let no = from; no <= to; no++) {
    const committed = line_map.value.to_committed.get(no);
    if (!committed) continue;
    const previous = ranges.at(-1);
    if (previous && committed === previous.end + 1) previous.end = committed; else ranges.push({ start: committed, end: committed });
  }
  return ranges;
}
function check_selection() {
  if (commenting.value || !notes_tab.value) { offer.value = null; return; }
  const selection = document.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  const ranges = range && range.toString().trim() ? selected_ranges(range) : [];
  const touch = touch_screen();
  offer.value = ranges.length ? { range: range.cloneRange(), ranges, touch, ...(touch ? {} : place_by(range, OFFER_WIDTH, OFFER_HEIGHT)) } : null;
}
/** Hide the offer while a selection is changing and check again once it settles. */
function schedule_offer() {
  offer.value = null;
  clearTimeout(settle_timer);
  if (!pointer_down) settle_timer = setTimeout(check_selection, SETTLE_MS);
}
// Pressing the offer or a comment box must not hide it before its click lands; pressing elsewhere drops the comment box.
const on_offer = event => Boolean(event.target.closest?.(".channel-listen-mark, .channel-listen-pill, .selection-comment, .excerpt-mark"));
// Only a mouse or pen holds the offer until release (see ChannelDiscussion: iOS sends no release after a long-press selection).
const press = event => { if (on_offer(event)) return; pointer_down = event.pointerType !== "touch"; if (commenting.value) cancel_comment(); if (editing.value) editing.value = null; };
const release = event => { if (on_offer(event)) return; pointer_down = false; schedule_offer(); };
onMounted(() => {
  document.addEventListener("selectionchange", schedule_offer);
  document.addEventListener("pointerdown", press, true);
  document.addEventListener("pointerup", release, true);
  page.value?.addEventListener("scroll", schedule_offer, { passive: true });
});
onBeforeUnmount(() => {
  document.removeEventListener("selectionchange", schedule_offer);
  document.removeEventListener("pointerdown", press, true);
  document.removeEventListener("pointerup", release, true);
  clearTimeout(settle_timer);
  clearTimeout(target_timer);
  hold_selection(null);
});
watch([tab, () => docs.value?.branch, () => docs.value?.version, draft], () => { offer.value = null; cancel_comment(); editing.value = null; });
async function start_comment() {
  if (!offer.value) return;
  const { range, touch } = offer.value;
  commenting.value = { ...offer.value, ...(touch ? {} : place_by(range, COMMENT_WIDTH, COMMENT_HEIGHT)) };
  offer.value = null;
  comment.value = "";
  hold_selection(range);
  await nextTick();
  comment_input.value?.focus();
}
function cancel_comment() { commenting.value = null; hold_selection(null); }
function comment_keydown(event) {
  if (event.isComposing) return;
  if (event.key === "Escape") { event.preventDefault(); cancel_comment(); }
  else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); add_note(); }
}
async function read_notes() {
  if (!docs.value?.active) { annotations.value = []; return; }
  try { annotations.value = (await bridge.manage_experience({ action: "annotation_list", branch: docs.value.branch }))?.annotations || []; }
  catch { /* Notes stay as they were; the next read tries again. */ }
}
watch(() => docs.value?.active && `${docs.value.branch}:${docs.value.version}`, key => { if (key) read_notes(); }, { immediate: true });
const write_note = (ranges, note) => bridge.manage_experience({ action: "annotation_add", branch: docs.value.branch, ranges, note });
async function add_note() {
  const note = comment.value.trim(), ranges = commenting.value?.ranges;
  if (!note || !ranges?.length) return;
  cancel_comment();
  document.getSelection()?.removeAllRanges();
  try { annotations.value = (await write_note(ranges, note))?.annotations || annotations.value; }
  catch (error) { bridge.notify("error", error.message); }
}
async function delete_note(note) {
  const before = annotations.value;
  annotations.value = before.filter(row => row.id !== note.id);
  try { annotations.value = (await bridge.manage_experience({ action: "annotation_delete", id: note.id, branch: docs.value.branch }))?.annotations || annotations.value; }
  catch (error) { annotations.value = before; bridge.notify("error", error.message); }
}
function open_mark(note, event) {
  if (wide.value && margin.value) {
    margin_editing.value = note.id;
    nextTick(() => margin.value?.querySelector(`[data-id="${note.id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
    return;
  }
  const touch = touch_screen(), box = event.currentTarget.getBoundingClientRect();
  editing.value = { note, touch, ...(touch ? {} : place_rects(box, box, COMMENT_WIDTH, COMMENT_HEIGHT)) };
}
/** The edit card saves a changed note as a new one over the same lines; an emptied note is removed. */
async function save_mark(text) {
  const { note } = editing.value;
  editing.value = null;
  await save_note(note, text);
}
async function save_note(note, text) {
  if (text === note.note) return;
  if (!text) return delete_note(note);
  const ranges = note.ranges.filter(range => range.start != null).map(({ start, end }) => ({ start, end }));
  const before = annotations.value;
  try {
    await bridge.manage_experience({ action: "annotation_delete", id: note.id, branch: docs.value.branch });
    annotations.value = (await write_note(ranges, text))?.annotations || annotations.value;
  } catch (error) { annotations.value = before; bridge.notify("error", error.message); read_notes(); }
}
const mark_context = note => note.shown.map(range => range.start === range.end ? t("第 {line} 行", { line: range.start })
  : t("第 {start}–{end} 行", { start: range.start, end: range.end })).join("、");
// Wide screens keep the notes in a margin beside the text, as a word processor does: each card level with its first line,
// pushed down when the card above reaches it. Narrow screens have only the marks, which open the floating edit card.
const WIDE_QUERY = "(min-width: 1280px)", CARD_GAP = 8;
const wide = ref(window.matchMedia(WIDE_QUERY).matches);
const margin = ref(null), lines_list = ref(null);
const margin_tops = ref(new Map());
const margin_height = ref(0);
const margin_editing = ref("");
const hovered = ref("");
function layout_margin() {
  if (!wide.value || !margin.value) return;
  const base = margin.value.getBoundingClientRect().top, tops = new Map();
  let bottom = 0;
  for (const card of margin.value.querySelectorAll(".docs-margin-note")) {
    const anchor = card.dataset.line && document.getElementById(`docs-line-${card.dataset.line}`);
    const top = Math.max(anchor ? anchor.getBoundingClientRect().top - base : bottom, bottom);
    tops.set(card.dataset.id, top);
    bottom = top + card.offsetHeight + CARD_GAP;
  }
  margin_tops.value = tops;
  margin_height.value = bottom;
}
const relayout = () => nextTick(layout_margin);
watch([shown_notes, lost_notes, rows, wide, margin_editing], relayout);
let lines_observer = null, wide_media = null;
const on_wide = event => { wide.value = event.matches; };
onMounted(() => {
  wide_media = window.matchMedia(WIDE_QUERY);
  wide_media.addEventListener("change", on_wide);
  lines_observer = new ResizeObserver(relayout);
  watch(lines_list, (element, old) => { if (old) lines_observer.unobserve(old); if (element) lines_observer.observe(element); }, { immediate: true });
});
onBeforeUnmount(() => { wide_media?.removeEventListener("change", on_wide); lines_observer?.disconnect(); });
const author_text = note => note.author === "host" ? t("主持人") : note.author === "moss" ? "MOSS" : t("我");
async function save_margin(note, text) {
  margin_editing.value = "";
  await save_note(note, text);
}

// 交给 MOSS: the notes go to the MOSS window as quotes above its input (`discuss:hand-to-moss`); greyed without MOSS or notes.
const has_moss = computed(() => (view.value.rooms || []).some(room => is_moss_room(room) && !room.archived));
function hand_to_moss() {
  if (!annotations.value.length || !has_moss.value) return;
  document.dispatchEvent(new CustomEvent("discuss:hand-to-moss", { detail: { kind: "experience_annotations", branch: docs.value.branch,
    annotations: annotations.value.map(note => ({ id: note.id, branch: note.branch, ranges: note.ranges, note: note.note })) } }));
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
    // Only reads carry `line_sources` (first save) and `health` (every strategy save); refresh without blocking edits.
    if (first || document === "strategy") void read();
  } catch (error) {
    if (back_to_draft) draft.value = back_to_draft;
    bridge.notify("error", error.message);
    void read();
  } finally { saving.value = null; }
}
function save_draft() {
  const current = draft.value;
  draft.value = null;
  save(current.document, current.text, current);
}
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
function hunk_sources(hunk) {
  const seen = new Set(), result = [];
  for (const no of hunk.lines || []) {
    const source = sources.value.get(no);
    if (source?.source !== "card" || !source.message_id || seen.has(source.message_id)) continue;
    seen.add(source.message_id);
    result.push(source);
  }
  return result;
}
const diff_label = row => !row.hunk.added.length ? deleted_label(row) : row.kind === "pending" ? t("未提交 · 与上次提交") : t("已改 · 与官方");
const deleted_label = mark => mark.kind === "pending" ? t("未提交：删 {count} 行", { count: mark.hunk.removed.length }) : t("已删 {count} 行", { count: mark.hunk.removed.length });
</script>

<template>
  <section ref="page" class="experience-page docs-page" :aria-label="t('经验')">
    <nav class="experience-nav docs-nav" :aria-label="t('经验')">
      <button v-for="name in TABS" :key="name" type="button" class="experience-nav-item" :aria-current="tab === name ? 'page' : undefined"
        :disabled="Boolean(draft)" @click="tab = name">{{ TAB_LABELS[name]() }}</button>
      <div class="docs-tools">
        <button type="button" class="docs-branch" :class="{ 'is-dirty': dirty_count && !on_members }" :disabled="on_members || !ready || Boolean(draft)"
          :title="on_members ? t('只用于策略') : branch_title" @click="open_history()">
          <UIcon name="i-lucide-git-branch" /><span>{{ branch_label }}</span>
        </button>
        <div class="docs-tool-actions">
          <UButton class="docs-outline-button" icon="i-lucide-list-tree" :label="t('大纲')" size="sm" color="neutral" variant="ghost" :disabled="!outline.length" @click="outline_open = true" />
          <UButton class="docs-moss-button" icon="i-lucide-bot" :label="t('交给 MOSS')" :aria-label="t('交给 MOSS')" size="sm" color="neutral" variant="ghost" :disabled="!notes_tab || !annotations.length || !has_moss"
            :title="!has_moss ? t('配置 MOSS 后可用') : notes_tab && annotations.length ? t('把 {count} 条批注作为引用交给 MOSS', { count: annotations.length }) : t('在策略里选中文字写批注后可用')" @click="hand_to_moss" />
          <UButton icon="i-lucide-pencil" :label="t('编辑')" size="sm" color="neutral" variant="ghost"
            :disabled="on_members || !can_edit || Boolean(draft) || Boolean(saving)"
            :title="on_members ? t('只用于策略') : undefined" @click="start_edit" />
          <span class="docs-history-button">
            <UButton icon="i-lucide-history" :label="t('版本')" size="sm" color="neutral" variant="ghost" :disabled="on_members || !ready || Boolean(draft)"
              :title="on_members ? t('只用于策略') : update_pending ? t('有新版待合入') : undefined" @click="open_history()" />
            <span v-if="update_pending && !on_members" class="docs-dot" aria-hidden="true" />
          </span>
        </div>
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
          <div class="docs-editor-bar">
            <span class="docs-hint">{{ t("一句一行；六个二级标题保持不变：通用、均衡、求快、深入、省 Token、附录：模型顺位。") }}</span>
            <div class="docs-actions">
              <UButton color="neutral" variant="ghost" size="xs" :label="t('取消')" @click="draft = null" />
              <UButton type="submit" size="xs" :label="t('保存')" :disabled="docs.active && draft.text === text_of(draft.document)" />
            </div>
          </div>
          <textarea v-model="draft.text" class="docs-field" :rows="draft_rows" spellcheck="false" :aria-label="TAB_LABELS[draft.document]()" />
          <p class="docs-hint docs-editor-foot">{{ docs.active ? t("保存只记在工作区，到“版本”里提交后主持人才收到。") : t("首次保存即作为第 1 版发给主持人。") }}</p>
        </form>
        <div v-else-if="!lines.length && !rows.length" class="experience-group experience-empty-card is-first">
          <strong>{{ t("策略为空") }}</strong>
          <p>{{ t("点“编辑”写下你的策略。") }}</p>
        </div>
        <ol v-else ref="lines_list" class="docs-lines" :class="{ 'is-saving': saving?.document === tab }">
          <template v-for="row in rows" :key="row.key">
            <li v-if="row.type === 'line'" :id="`docs-line-${row.line.no}`" class="docs-line"
              :class="{ 'is-heading': row.line.heading, 'is-title': row.line.heading && row.line.heading <= 2, 'is-changed': row.official, 'is-pending': row.pending, 'is-target': target_lines && target_lines.tab === tab && row.line.no >= target_lines.start && row.line.no <= target_lines.end, 'is-expired': row.line.expired, 'is-expandable': row.hunks.length, 'is-note-hover': hovered && noted_lines.get(row.line.no)?.id === hovered }"
              :tabindex="row.hunks.length ? 0 : undefined" :aria-expanded="row.hunks.length ? row.hunks.some(mark => opened.has(mark.hunk.id)) : undefined"
              :title="line_title(row)" @click="toggle_line(row)" @keydown.enter.self="toggle_line(row)">
              <span class="docs-no">{{ row.line.no }}</span>
              <span class="docs-text">
                <template v-if="tab === 'memory' && memory_expiry(row.line.text)">{{ memory_body(row.line.text) }} <small class="docs-expiry">{{ t("至 {date}", { date: memory_expiry(row.line.text) }) }}</small></template>
                <template v-else-if="row.line.heading">{{ row.line.text.replace(/^#{1,6}\s+/, "") }}</template>
                <template v-else>{{ row.line.text || " " }}</template>
                <button v-for="mark in tab === 'strategy' ? note_marks.get(row.line.no) || [] : []" :key="mark.note.id" type="button" class="excerpt-mark docs-mark" :class="{ 'is-hover': hovered === mark.note.id }" @mouseenter="hovered = mark.note.id" @mouseleave="hovered = ''"
                  :title="t('批注 {number}：{note}', { number: mark.number, note: mark.note.note })" :aria-label="t('修改批注 {number}', { number: mark.number })" @click.stop="open_mark(mark.note, $event)">{{ mark.number }}</button>
              </span>
              <UIcon v-if="row.hunks.length" name="i-lucide-chevron-down" class="docs-line-chevron" :class="{ 'is-open': row.hunks.some(mark => opened.has(mark.hunk.id)), 'is-pending': row.pending && !row.official }" aria-hidden="true" />
            </li>
            <li v-else class="docs-diff" :class="{ 'is-deleted': !row.hunk.added.length }" :aria-label="row.kind === 'pending' ? t('与上次提交的差异') : t('与官方的差异')">
              <p class="docs-diff-head" :class="`is-${row.kind}`">
                <span>{{ diff_label(row) }}</span>
                <span v-if="hunk_sources(row.hunk).length" class="docs-diff-sources">
                  <button v-for="source in hunk_sources(row.hunk)" :key="source.message_id" type="button" class="docs-source"
                    :title="source_title(source)" @click.stop="emit('open-message', { room_id: source.room_id, message_id: source.message_id })">#{{ source.message_id }}</button>
                </span>
              </p>
              <div v-for="(text, index) in row.hunk.removed" :key="'r' + index" class="is-del">{{ text || " " }}</div>
              <div v-for="(text, index) in row.hunk.added" :key="'a' + index" class="is-add">{{ text || " " }}</div>
            </li>
          </template>
        </ol>
        <section v-if="!on_members && !draft" id="docs-temp-rules" class="docs-temp-rules" :aria-label="t('临时规则')">
          <button type="button" class="docs-temp-rules-toggle" :aria-expanded="temp_rules_open"
            @click="temp_rules_open = !temp_rules_open">
            <UIcon name="i-lucide-chevron-right" class="docs-temp-rules-chevron" :class="{ 'is-open': temp_rules_open }" aria-hidden="true" />
            <strong>{{ t("临时规则") }}</strong>
            <span class="docs-temp-rules-count">{{ temp_rules_count }}</span>
            <span class="docs-temp-rules-hint">{{ t("到期自动停用，改动不影响策略版本号") }}</span>
          </button>
          <div v-if="temp_rules_open" class="docs-temp-rules-body">
            <MemoryList
              window-kind="host"
              :memory="host_memory"
              :loading="host_memory_loading"
              :editable="true"
              :default-expiry-days="30"
              :highlight-id="host_memory_highlight"
              :reload="read_host_memory"
              :append="append_host_memory"
              :edit="edit_host_memory"
              :remove="delete_host_memory"
              :renew="renew_host_memory"
              @open-message="emit('open-message', $event)" />
          </div>
        </section>
      </div>
      <aside v-if="wide" ref="margin" class="docs-margin" :style="{ minHeight: `${margin_height}px` }" :aria-label="t('批注')">
        <template v-if="notes_tab">
          <article v-for="note in [...shown_notes, ...lost_notes]" :key="note.id" class="docs-margin-note" :class="{ 'is-hover': hovered === note.id, 'is-lost': !note.shown.length }"
            :data-id="note.id" :data-line="note.shown[0]?.start || ''" :style="{ top: `${margin_tops.get(note.id) ?? 0}px` }" @mouseenter="hovered = note.id" @mouseleave="hovered = ''">
            <header>
              <span v-if="note.number" class="excerpt-mark docs-margin-no">{{ note.number }}</span>
              <span class="docs-margin-who">{{ note.shown.length ? author_text(note) : t("原文已不在") }}</span>
              <button v-if="note.author === 'host' && note.message_id" type="button" class="docs-source" @click="emit('open-message', { room_id: note.room_id, message_id: note.message_id })">#{{ note.message_id }}</button>
              <button type="button" class="docs-margin-delete" :aria-label="t('删除批注')" :title="t('删除批注')" @click="delete_note(note)"><UIcon name="i-lucide-x" /></button>
            </header>
            <ExcerptEditCard v-if="margin_editing === note.id" inline :removable="false" :comment="note.note" @save="save_margin(note, $event)" @cancel="margin_editing = ''" />
            <p v-else :title="t('点击修改')" @click="margin_editing = note.id">{{ note.note }}</p>
          </article>
        </template>
      </aside>
    </div>
    <ExperienceDocsHistory v-if="history_open && docs" :experience="experience" :entry="history_entry" @updated="took" @switch="switch_branch" @close="close_history" />
    <!-- 批注 reuses the quote controls of messages and files: the offer pill, the comment box and the mark's edit card. -->
    <div v-if="offer && !offer.touch" class="channel-offer-marks" :style="{ left: `${offer.left}px`, top: `${offer.top}px` }">
      <button type="button" class="channel-listen-mark" :title="t('给选中的行写批注，只记在本机')" @mousedown.prevent @click="start_comment"><UIcon name="i-lucide-message-square-quote" />{{ t("添加批注") }}</button>
    </div>
    <div v-if="offer?.touch && !commenting" class="docs-offer-dock">
      <button type="button" class="channel-listen-pill" @mousedown.prevent @click="start_comment"><UIcon name="i-lucide-message-square-quote" />{{ t("添加批注") }}</button>
    </div>
    <form v-if="commenting" v-float-box class="selection-comment" :class="{ 'is-docked': commenting.touch }" :style="commenting.touch ? {} : { left: `${commenting.left}px`, top: `${commenting.top}px` }" @submit.prevent="add_note">
      <textarea ref="comment_input" v-model="comment" rows="1" maxlength="500" :placeholder="t('写一句批注，只记在本机，不发给主持人')" :aria-label="t('批注')" enterkeyhint="send" @keydown="comment_keydown"></textarea>
      <div class="selection-comment-actions">
        <button type="button" class="selection-comment-cancel" :aria-label="t('取消添加')" :title="t('取消')" @click="cancel_comment"><UIcon name="i-lucide-x" /></button>
        <button type="submit" class="selection-comment-send channel-primary-button channel-round-button channel-send" :disabled="!comment.trim()" :aria-label="t('添加批注')" :title="t('添加批注（Enter）')"><UIcon name="i-lucide-arrow-up" /></button>
      </div>
    </form>
    <ExcerptEditCard v-if="editing" :key="editing.note.id" :class="{ 'is-docked': editing.touch }" :comment="editing.note.note" :context="editing.touch ? mark_context(editing.note) : ''"
      :style="editing.touch ? {} : { left: `${editing.left}px`, top: `${editing.top}px` }" @save="save_mark" @cancel="editing = null" @remove="delete_note(editing.note); editing = null" />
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
.docs-tool-actions { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
/* Outline and text side by side; the page centres the pair the way it centred the text alone. */
.experience-page.docs-page { padding-inline: max(28px, calc((100% - 1400px) / 2)); }
.docs-body { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 24px; align-items: start; }
.docs-body.is-memory-tab { grid-template-columns: minmax(0, 1fr); max-width: 880px; width: 100%; margin-inline: auto; }
/* The notes margin: cards placed beside their lines (layout_margin), hovering one lights its lines and mark. */
@media (min-width: 1280px) { .docs-body:not(.is-memory-tab) { grid-template-columns: 200px minmax(0, 1fr) 240px; } }
.docs-margin { position: relative; }
.docs-margin-note { position: absolute; left: 0; right: 0; display: grid; gap: 4px; padding: 8px 10px; border: 1px solid var(--ui-border-muted); border-left: 3px solid var(--ui-primary);
  border-radius: 8px; background: var(--ui-bg-elevated, var(--ui-bg)); font-size: 13px; transition: top .15s ease, border-color .15s ease; }
.docs-margin-note.is-hover { border-color: var(--ui-primary); }
.docs-margin-note.is-lost { opacity: .6; border-left-color: var(--ui-border-accented); }
.docs-margin-note header { display: flex; align-items: center; gap: 6px; min-width: 0; }
.docs-margin-note p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ui-text); line-height: 1.5; cursor: text; }
.excerpt-mark.docs-margin-no { position: static; margin: 0; }
.docs-margin-who { color: var(--ui-text-muted); font-size: 12px; }
.docs-margin-delete { display: grid; place-items: center; margin-inline-start: auto; width: 20px; height: 20px; border-radius: 4px; color: var(--ui-text-muted); }
@media (hover: hover) { .docs-margin-delete:hover { color: var(--ui-text-highlighted); background: color-mix(in srgb, var(--ui-text) 8%, transparent); } }
.docs-margin-note .selection-comment.is-inline { position: static; width: auto; padding: 6px 8px 4px; box-shadow: none; }
.docs-line.is-note-hover { background: color-mix(in srgb, var(--ui-primary) 12%, transparent); }
.excerpt-mark.docs-mark.is-hover { filter: brightness(1.2); }
/* 批注 marks sit at the end of their last line, in the text's flow. */
.excerpt-mark.docs-mark { position: relative; display: inline-grid; margin: 0 0 0 6px; vertical-align: 2px; }
.docs-offer-dock { position: fixed; inset: auto 0 calc(env(safe-area-inset-bottom) + 16px); z-index: 40; display: flex; justify-content: center; pointer-events: none; }
.docs-offer-dock > button { pointer-events: auto; }
.docs-note-dot { flex-shrink: 0; width: 6px; height: 6px; border-radius: 999px; background: var(--channel-accent); }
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
.docs-diff { margin: 6px 12px 8px calc(3em + 13px); overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 6px; font-size: 13px; line-height: 1.5; list-style: none; }
.docs-diff > div { padding: 3px 10px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ui-text-highlighted); }
.docs-diff .is-del { background: color-mix(in srgb, var(--ui-error, #e5534b) 14%, transparent); }
.docs-diff .is-add { background: color-mix(in srgb, var(--ui-success, #3fb27f) 14%, transparent); }
@media (max-width: 1100px) {
  .docs-body { grid-template-columns: minmax(0, 1fr); }
  .docs-outline { display: none; }
  .docs-outline-button { display: inline-flex; }
  /* Without the side outline the 大纲 button is the way to jump, so it stays reachable while reading. */
  .docs-nav { position: sticky; top: 0; z-index: 2; flex-wrap: wrap; min-height: 45px; background: var(--ui-bg); box-shadow: 0 -24px 0 var(--ui-bg); }
  .docs-tools { flex-wrap: wrap; justify-content: flex-end; max-width: 100%; }
  .docs-branch { width: auto; max-width: 300px; flex: 1 1 200px; }
}
@media (max-width: 640px) {
  .experience-page.docs-page { padding-inline: 14px; }
  .docs-nav { flex-wrap: wrap; row-gap: 6px; }
  .docs-tools { order: 3; width: 100%; display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; margin-inline-start: 0; }
  .docs-branch { width: 100%; max-width: none; margin-inline-end: 0; }
  .docs-tool-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; width: 100%; gap: 2px; }
  /* Icon only: keeps 大纲, MOSS, 整理, 编辑, 版本 on one compact row at 390px. */
  .docs-moss-button .truncate { display: none; }
}
.docs-history-button { position: relative; display: inline-flex; }
.docs-dot { position: absolute; top: 4px; right: 4px; width: 7px; height: 7px; border-radius: 999px; background: var(--channel-accent); box-shadow: 0 0 0 2px var(--ui-bg); pointer-events: none; }
.docs-temp-rules { border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 2%, transparent); overflow: hidden; }
.docs-temp-rules-toggle { display: flex; align-items: center; gap: 8px; width: 100%; padding: 12px 14px; border: 0; background: transparent; color: var(--ui-text-highlighted); font-size: 14px; text-align: left; cursor: pointer; }
@media (hover: hover) { .docs-temp-rules-toggle:hover { background: color-mix(in srgb, var(--ui-text) 4%, transparent); } }
.docs-temp-rules-chevron { width: 15px; height: 15px; flex-shrink: 0; color: var(--ui-text-muted); transition: transform .15s ease; }
.docs-temp-rules-chevron.is-open { transform: rotate(90deg); }
.docs-temp-rules-count { color: var(--ui-text-muted); font-size: 13px; font-variant-numeric: tabular-nums; }
.docs-temp-rules-hint { margin-inline-start: auto; color: var(--ui-text-muted); font-size: 12px; }
@media (max-width: 640px) { .docs-temp-rules-toggle { flex-wrap: wrap; row-gap: 4px; } .docs-temp-rules-hint { width: 100%; margin-inline-start: 23px; } }
.docs-temp-rules-body { padding: 0 14px 14px; border-top: 1px solid var(--ui-border-muted); }
.docs-lines { margin: 0; padding: 6px 0; list-style: none; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.docs-lines.is-saving { opacity: .7; }
.docs-line { display: flex; align-items: flex-start; gap: 10px; min-height: 24px; padding: 1px 12px 1px 0; border-left: 3px solid transparent; font-size: 14px; line-height: 1.55; }
.docs-line.is-changed { border-left-color: var(--channel-accent); background: color-mix(in srgb, var(--channel-accent) 5%, transparent); }
.docs-line.is-pending { border-left-color: var(--ui-warning); background: color-mix(in srgb, var(--ui-warning) 6%, transparent); }
.docs-line.is-target { border-left-color: var(--channel-accent); background: color-mix(in srgb, var(--channel-accent) 18%, transparent); transition: background .3s ease; }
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
.docs-line-chevron { flex-shrink: 0; align-self: flex-start; margin-top: 4px; width: 14px; height: 14px; color: var(--channel-accent); opacity: .85; transition: transform .15s ease, opacity .15s ease; }
.docs-line-chevron.is-pending { color: var(--ui-warning); }
.docs-line-chevron.is-open { transform: rotate(180deg); opacity: 1; }
@media (hover: hover) { .docs-line.is-expandable:hover { background: color-mix(in srgb, var(--channel-accent) 9%, transparent); } .docs-line.is-expandable:hover .docs-line-chevron { opacity: 1; } .docs-line.is-pending.is-expandable:hover { background: color-mix(in srgb, var(--ui-warning) 10%, transparent); } }
.docs-diff > .docs-diff-head { display: flex; align-items: center; gap: 8px; margin: 0; padding: 4px 10px; color: var(--channel-accent); font-size: 12px; background: color-mix(in srgb, var(--ui-text) 4%, transparent); }
.docs-diff-sources { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-inline-start: auto; }
.docs-diff > .docs-diff-head.is-pending { color: var(--ui-warning); }
.docs-source { flex-shrink: 0; padding: 0 4px; border-radius: 4px; color: var(--channel-accent); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
@media (hover: hover) { .docs-source:hover { background: color-mix(in srgb, var(--channel-accent) 12%, transparent); text-decoration: underline; } }
.docs-line-tools { display: flex; flex-shrink: 0; gap: 2px; }
.docs-editor { display: grid; gap: 0; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); overflow: hidden; }
.docs-editor-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--ui-border-muted); background: color-mix(in srgb, var(--ui-text) 2%, transparent); }
.docs-field { width: 100%; min-height: 280px; padding: 12px 16px; border: 0; background: transparent; color: var(--ui-text-highlighted); font: inherit; font-size: 14px; line-height: 1.55; resize: vertical; field-sizing: content; outline: none; }
.docs-editor-foot { padding: 6px 14px 10px; border-top: 1px solid var(--ui-border-muted); }
.docs-hint { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.docs-actions { display: flex; justify-content: flex-end; gap: 8px; }
.memory-board { display: grid; gap: 12px; }
.memory-list { display: grid; gap: 8px; }
.memory-card { display: grid; gap: 8px; padding: 12px 14px; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); transition: border-color .15s ease, background .15s ease; }
.memory-card.is-editing { border-color: color-mix(in srgb, var(--channel-accent) 45%, var(--ui-border-muted)); background: color-mix(in srgb, var(--ui-text) 4%, transparent); }
.memory-card.is-expired .memory-text { opacity: .55; }
.memory-text { margin: 0; font-size: 14px; line-height: 1.55; color: var(--ui-text-highlighted); white-space: pre-wrap; overflow-wrap: anywhere; }
.memory-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 24px; }
.memory-actions { display: inline-flex; align-items: center; gap: 2px; margin-inline-start: auto; opacity: 0; transition: opacity .15s ease; }
.memory-card:hover .memory-actions, .memory-card:focus-within .memory-actions { opacity: 1; }
@media (hover: none), (max-width: 640px) { .memory-actions { opacity: 1; } }
.memory-edit-input { width: 100%; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 8px; background: var(--ui-bg); color: var(--ui-text-highlighted); font: inherit; font-size: 14px; line-height: 1.5; resize: vertical; outline: none; }
.memory-edit-input:focus { border-color: var(--channel-accent); }
.memory-edit-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
.memory-expiry-picker { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ui-text-muted); }
.memory-expiry-picker input { padding: 3px 6px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg); color: var(--ui-text-highlighted); font-size: 12px; }
.memory-expired-section { display: grid; gap: 8px; margin-top: 4px; }
.memory-expired-toggle { display: inline-flex; align-items: center; gap: 6px; width: fit-content; padding: 4px 8px; border-radius: 6px; color: var(--ui-text-muted); font-size: 13px; cursor: pointer; }
.memory-expired-toggle .docs-line-chevron { margin-top: 0; color: inherit; }
@media (hover: hover) { .memory-expired-toggle:hover { background: color-mix(in srgb, var(--ui-text) 5%, transparent); color: var(--ui-text-highlighted); } }
@media (max-width: 640px) {
  .docs-no { width: 2.2em; }
  .docs-diff { margin: 6px 8px 8px calc(2.2em + 13px); }
  .docs-line { flex-wrap: wrap; }
  .docs-line-tools { width: 100%; justify-content: flex-end; }
}
</style>
