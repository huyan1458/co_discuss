<script setup>
/**
 * 版本管理 for the strategy and memory documents (full screen on a phone), in four parts:
 * the branch on screen and merging an official update into it; switching, making, defaulting, merging into main and deleting
 * branches; the uncommitted changes with a commit message, 撤销变更 and 提交; the commit history.
 * Opening an update, a merge into main or a commit shows it in the panel's detail view, with 返回 back to the four parts.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import ExperienceMergeList from "./ExperienceMergeList.vue";
import { document_label } from "./experience-docs.js";
import { line_diff } from "./experience-diff.js";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";

// `experience`: the page's view of the branch on screen (`documents`, `branches`); `entry` "__update" opens on the official update.
const props = defineProps({ experience: { type: Object, required: true }, entry: { type: String, default: "" } });
const emit = defineEmits(["close", "updated", "switch"]);
const { bridge, view } = inject("discussion");
const scope = view.value.file_cache_scope;
const MAIN = "main";
const POLL_MS = 8000;
const PHONE = "(max-width: 640px)";
const docs = computed(() => props.experience.documents);
const branches = computed(() => props.experience.branches || { default: MAIN, list: [] });
const name = computed(() => docs.value.branch);
const dirty = computed(() => docs.value.dirty || { count: 0, changes: [], summary: "" });
const update = computed(() => docs.value.official_update || null);
const update_pending = computed(() => Boolean(update.value?.pending));
const suggestion = computed(() => update.value?.suggestion || null);
const branch_list = computed(() => branches.value.list?.length ? branches.value.list : [{ name: name.value, version: docs.value.version, rooms: [], from: "" }]);
const main_dirty = computed(() => Boolean(branch_list.value.find(row => row.name === MAIN)?.dirty));
const phone = ref(window.matchMedia(PHONE).matches);
const media = window.matchMedia(PHONE);
const on_media = event => { phone.value = event.matches; };
onMounted(() => media.addEventListener("change", on_media));

// The detail view: `{ kind: "update" }`, `{ kind: "merge", branch }` or `{ kind: "commit", id }`; null shows the four parts.
const detail = shallowRef(props.entry === "__update" && update_pending.value ? { kind: "update" } : null);
const busy = ref("");
let active = true, poll = 0;
const current = () => active && scope === view.value.file_cache_scope;
onBeforeUnmount(() => { active = false; clearInterval(poll); media.removeEventListener("change", on_media); });

/** Every write runs alone and hands its result to the page; a refusal is shown and the branch read again. */
async function run(kind, input, done) {
  if (busy.value) return null;
  busy.value = kind;
  try {
    const result = await bridge.manage_experience(input);
    if (!current()) return null;
    emit("updated", result);
    done?.(result);
    return result;
  } catch (error) {
    if (current()) {
      bridge.notify("error", error.message);
      emit("updated", await bridge.manage_experience({ action: "document_read", branch: name.value }).catch(() => null));
    }
    return null;
  } finally { busy.value = ""; }
}
const room_names = rooms => rooms.map(id => view.value.rooms.find(room => room.id === id)?.title || id).join("、");

// ---- 切换 / 新建分支 ----
const new_name = ref("");
const name_error = computed(() => {
  const value = new_name.value;
  if (!value) return "";
  if (value !== value.trim() || [...value].length > 40 || /[\n/]/.test(value)) return t("分支名为 1 至 40 个字符，不含换行与斜杠。");
  return branch_list.value.some(row => row.name === value) ? t("已有同名分支") : "";
});
function create_branch() {
  const value = new_name.value;
  if (!value || name_error.value) return;
  run("create", { action: "branch_create", name: value, from: name.value, revision: branches.value.revision }, () => {
    new_name.value = "";
    bridge.notify("info", t("已从 {from} 新建分支 {name}。", { from: name.value, name: value }));
    emit("switch", value);
  });
}
function branch_menu(row) {
  const is_default = row.name === branches.value.default;
  return [[
    { label: t("设为默认"), icon: "i-lucide-star", disabled: is_default,
      onSelect: () => run("default", { action: "branch_default", name: row.name, revision: branches.value.revision },
        () => bridge.notify("info", t("{name} 已设为默认分支，跟随默认的房间下次唤醒主持人起收它。", { name: row.name }))) },
    { label: t("合并到 main"), icon: "i-lucide-git-merge", disabled: row.name === MAIN, onSelect: () => open_merge(row.name) },
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", disabled: row.name === MAIN || is_default, onSelect: () => { deleting.value = row; } },
  ]];
}
const deleting = ref(null);
function delete_branch() {
  const row = deleting.value;
  if (!row) return;
  run("delete", { action: "branch_delete", name: row.name, revision: branches.value.revision }, () => {
    bridge.notify("info", t("已删除分支 {name}。", { name: row.name }));
    if (row.name === name.value) emit("switch", branches.value.default);
  });
}

// ---- 当前变更 ----
const message = ref("");
const change_label = change => {
  const where = change.document === "memory" ? t("记忆") : [change.section, change.title].filter(Boolean).join(" · ") || t("策略");
  const range = change.end < change.start ? t("第 {line} 行处删除", { line: change.start })
    : change.end > change.start ? t("第 {start}–{end} 行", { start: change.start, end: change.end }) : t("第 {line} 行", { line: change.start });
  return `${where} · ${range}`;
};
function commit() {
  if (!dirty.value.count) return;
  run("commit", { action: "document_commit", branch: name.value, revision: docs.value.revision, ...(message.value.trim() ? { summary: message.value.trim() } : {}) }, result => {
    message.value = "";
    bridge.notify("info", t("已提交第 {version} 版，主持人下次接活起收到。", { version: result?.documents?.version || "" }));
    load_history();
  });
}
const discarding = ref(false);
function discard() {
  run("discard", { action: "document_discard", branch: name.value, revision: docs.value.revision }, () => bridge.notify("info", t("已撤销未提交的改动。")));
}

// ---- 提交历史 ----
const history = shallowRef(null);
const history_failed = ref(false);
const versions = computed(() => history.value?.versions || []);
let list_request = 0;
async function load_history() {
  const request = ++list_request;
  history_failed.value = false;
  try {
    const result = await bridge.manage_experience({ action: "document_history", branch: name.value });
    if (current() && request === list_request) history.value = result?.document_history || { available: false, versions: [] };
  } catch (error) {
    if (!current() || request !== list_request) return;
    history_failed.value = true;
    bridge.notify("error", error.message);
  }
}
watch(name, () => { history.value = null; detail.value = null; message.value = ""; load_history(); }, { immediate: true });

const target = shallowRef(null);
const chosen = computed(() => detail.value?.kind === "commit" ? versions.value.find(row => row.id === detail.value.id) : null);
let diff_request = 0;
async function open_commit(row) {
  detail.value = { kind: "commit", id: row.id };
  target.value = null;
  const request = ++diff_request;
  try {
    const result = await bridge.manage_experience({ action: "document_diff", id: row.id, branch: name.value });
    if (current() && request === diff_request && detail.value?.id === row.id) target.value = { id: row.id, ...result.document_target };
  } catch (error) {
    if (current() && request === diff_request) bridge.notify("error", error.message);
  }
}
// Only the lines that differ: the current text before, the chosen version after going back.
const changes = computed(() => !target.value ? [] : ["strategy", "memory"].map(part => ({
  name: part, rows: line_diff(docs.value[part] || "", target.value[part] || "").filter(row => row.kind !== "same"),
})).filter(part => part.rows.length));
function mark_stable() {
  const row = chosen.value;
  if (!row) return;
  run("stable", { action: "document_stable", id: row.id, revision: docs.value.revision, stable: !row.stable, branch: name.value }, result => {
    if (result?.document_history) history.value = result.document_history; else load_history();
  });
}
const restoring = ref(false);
function restore() {
  const row = chosen.value;
  if (!row) return;
  run("restore", { action: "document_restore", id: row.id, revision: docs.value.revision, branch: name.value }, () => {
    bridge.notify("info", t("已退回第 {version} 版，下次派活时生效。", { version: row.version }));
    detail.value = null;
    load_history();
  });
}

// ---- 合入官方新版 / 合并到 main: line changes to tick ----
const merge = shallowRef(null);
const merge_items = computed(() => detail.value?.kind === "update" ? suggestion.value?.items || [] : detail.value?.kind === "merge" ? merge.value?.items || [] : []);
const ticked = ref(new Set());
watch(merge_items, items => { ticked.value = new Set(items.map(item => item.id)); }, { immediate: true });
function toggle(id) {
  const next = new Set(ticked.value);
  if (next.has(id)) next.delete(id); else next.add(id);
  ticked.value = next;
}
async function open_update() {
  detail.value = { kind: "update" };
  if (!suggestion.value && !dirty.value.count) await request_suggestion();
  watch_suggestion();
}
async function request_suggestion() {
  await run("suggest", { action: "merge_request", revision: docs.value.revision, branch: name.value });
  watch_suggestion();
}
function watch_suggestion() {
  clearInterval(poll);
  if (suggestion.value?.status !== "running") return;
  poll = setInterval(async () => {
    if (!current() || detail.value?.kind !== "update" || suggestion.value?.status !== "running") return clearInterval(poll);
    try { emit("updated", await bridge.manage_experience({ action: "document_read", branch: name.value })); } catch { /* The next read tries again. */ }
  }, POLL_MS);
}
if (detail.value?.kind === "update") open_update();
function apply_update() {
  if (!suggestion.value) return;
  const count = ticked.value.size;
  run("apply", { action: "merge_apply", revision: suggestion.value.revision, items: [...ticked.value], branch: name.value }, () => {
    bridge.notify("info", count ? t("已合入 {count} 条，下次派活时生效。", { count }) : t("已看过这次新版，没有合入改动。"));
    detail.value = null;
    load_history();
  });
}
function dismiss_update() {
  if (!update.value?.revision) return;
  run("dismiss", { action: "merge_dismiss", revision: update.value.revision, branch: name.value }, () => {
    bridge.notify("info", t("已不合入，下个官方版本再提示。"));
    detail.value = null;
  });
}
async function open_merge(branch) {
  detail.value = { kind: "merge", branch };
  merge.value = null;
  try {
    const result = await bridge.manage_experience({ action: "branch_merge_read", branch });
    if (current() && detail.value?.branch === branch) merge.value = result?.branch_merge || { items: [] };
  } catch (error) {
    if (current()) bridge.notify("error", error.message);
  }
}
function apply_merge() {
  const branch = detail.value?.branch;
  if (!merge.value || !ticked.value.size) return;
  const count = ticked.value.size;
  run("merge", { action: "branch_merge_apply", branch, revision: merge.value.revision, items: [...ticked.value] }, () => {
    bridge.notify("info", t("已把 {name} 的 {count} 条合并到 main。", { name: branch, count }));
    detail.value = null;
    if (name.value === MAIN) load_history();
  });
}

const status_label = computed(() => !docs.value.active ? t("尚未启用")
  : dirty.value.count ? t("第 {version} 版 · {count} 处未提交", { version: docs.value.version, count: dirty.value.count })
  : t("第 {version} 版 · 无未提交改动", { version: docs.value.version }));
const update_title = computed(() => !update_pending.value ? t("官方稿没有待合入的新版") : dirty.value.count ? t("先提交或撤销当前变更") : t("官方稿有新版 {id}", { id: update.value.id || "" }));
const restore_title = computed(() => dirty.value.count ? t("先提交或撤销当前变更") : !changes.value.length ? t("此版本与当前内容相同") : undefined);
const merge_title = computed(() => main_dirty.value ? t("main 有未提交的改动，先在 main 上提交或撤销") : undefined);
const detail_title = computed(() => detail.value?.kind === "update" ? t("官方新版 {id} · 待合入", { id: update.value?.id || "" })
  : detail.value?.kind === "merge" ? t("合并 {name} 到 main", { name: detail.value.branch })
  : chosen.value ? [chosen.value.stable ? "★" : "", t("第 {version} 版", { version: chosen.value.version }), chosen.value.summary].filter(Boolean).join(" · ") : "");
</script>

<template>
  <UModal :open="true" :title="t('版本管理')" :fullscreen="phone" :ui="{ content: phone ? 'version-modal' : 'glass-panel studio-modal version-modal is-fixed', body: 'dialog-body version-body' }"
    @update:open="open => { if (!open) emit('close'); }">
    <template #body>
      <section class="version-head">
        <div class="version-head-title"><UIcon name="i-lucide-git-branch" /><strong>{{ name }}</strong>
          <span v-if="name === branches.default" class="experience-tag">{{ t("默认") }}</span></div>
        <p class="version-head-meta"><span class="version-state" :class="{ 'is-dirty': dirty.count }" />{{ status_label }}</p>
        <div class="version-head-actions">
          <span class="docs-history-button">
            <UButton icon="i-lucide-download" size="sm" color="neutral" variant="outline" :label="t('合入官方新版')" :title="update_title"
              :disabled="!update_pending || Boolean(busy) || detail?.kind === 'update'" @click="open_update" />
            <span v-if="update_pending" class="docs-dot" aria-hidden="true" />
          </span>
        </div>
      </section>

      <section v-if="detail" class="version-detail">
        <header class="version-detail-head">
          <UButton icon="i-lucide-arrow-left" size="sm" color="neutral" variant="ghost" :label="t('返回')" @click="detail = null" />
          <strong>{{ detail_title }}</strong>
        </header>
        <template v-if="detail.kind === 'update'">
          <p v-if="dirty.count" class="version-status">{{ t("当前分支有未提交的改动。先提交或撤销，再合入官方新版。") }}</p>
          <template v-else>
            <p class="docs-merge-intro">{{ t("官方稿有新版 {id}。下面是建议合进 {branch} 的改动，不要的勾掉；合入后提交为新版本。", { id: update?.id || "", branch: name }) }}</p>
            <template v-if="!suggestion || suggestion.status === 'running'">
              <p class="version-status" role="status">{{ t("MOSS 正在比对新版，生成建议…") }}</p>
              <USkeleton v-for="index in 2" :key="index" class="h-24 w-full" />
            </template>
            <div v-else-if="suggestion.status === 'failed'" class="version-status">
              <p>{{ t("没有收到建议。请确认 MOSS 已配置并在运行。") }}</p>
              <UButton color="neutral" variant="outline" :label="t('重新生成')" :loading="busy === 'suggest'" @click="request_suggestion" />
            </div>
            <p v-else-if="!merge_items.length" class="version-status">{{ t("新版没有需要合进来的改动。") }}</p>
            <ExperienceMergeList v-else :items="merge_items" :selected="ticked" :disabled="Boolean(busy)" :before="t('现在')" :after="t('官方')" @toggle="toggle" />
          </template>
          <div class="docs-merge-actions">
            <UButton color="neutral" variant="outline" :label="t('不合入')" :disabled="Boolean(busy) || !update_pending" @click="dismiss_update" />
            <UButton :label="suggestion?.status === 'ready' && !merge_items.length ? t('知道了') : t('合入（{count} 条）', { count: ticked.size })" :loading="busy === 'apply'"
              :disabled="Boolean(dirty.count) || suggestion?.status !== 'ready' || (merge_items.length > 0 && !ticked.size)" @click="apply_update" />
          </div>
        </template>
        <template v-else-if="detail.kind === 'merge'">
          <p class="docs-merge-intro">{{ t("{name} 已提交的策略与 main 的不同之处。勾选的提交到 main，main 版本加一；{name} 不变。", { name: detail.branch }) }}</p>
          <template v-if="!merge"><USkeleton v-for="index in 2" :key="index" class="h-24 w-full" /></template>
          <p v-else-if="!merge_items.length" class="version-status">{{ t("与 main 相同，没有可合并的改动。") }}</p>
          <ExperienceMergeList v-else :items="merge_items" :selected="ticked" :disabled="Boolean(busy)" :before="MAIN" :after="detail.branch" @toggle="toggle" />
          <div class="docs-merge-actions">
            <UButton color="neutral" variant="outline" :label="t('取消')" :disabled="Boolean(busy)" @click="detail = null" />
            <UButton :label="t('合并到 main（{count} 条）', { count: ticked.size })" :loading="busy === 'merge'" :title="merge_title"
              :disabled="!merge || !ticked.size || main_dirty || Boolean(busy)" @click="apply_merge" />
          </div>
        </template>
        <template v-else>
          <p v-if="chosen" class="version-head-meta">{{ [chosen.branch && chosen.branch !== name ? t("来自 {name}", { name: chosen.branch }) : "", format_datetime(chosen.created_at)].filter(Boolean).join(" · ") }}</p>
          <div class="docs-merge-actions is-start">
            <UButton icon="i-lucide-star" color="neutral" size="sm" :variant="chosen?.stable ? 'soft' : 'outline'" :label="chosen?.stable ? t('取消稳定标记') : t('标为稳定版')"
              :aria-pressed="Boolean(chosen?.stable)" :disabled="!chosen || Boolean(busy)" @click="mark_stable" />
            <UButton size="sm" :label="t('退回此版')" :loading="busy === 'restore'" :title="restore_title"
              :disabled="!chosen || !target || !changes.length || Boolean(dirty.count) || Boolean(busy)" @click="restoring = true" />
          </div>
          <template v-if="!target"><USkeleton v-for="index in 2" :key="index" class="h-24 w-full" /></template>
          <p v-else-if="!changes.length" class="version-status">{{ t("此版本与当前内容相同。") }}</p>
          <article v-for="part in changes" v-else :key="part.name">
            <h3>{{ t("{document} · 退回后", { document: document_label(part.name) }) }}</h3>
            <ol class="version-diff">
              <li v-for="(row, index) in part.rows" :key="index" :class="`is-${row.kind}`">
                <span class="version-no" aria-hidden="true">{{ row.kind === "added" ? row.after : row.before }}</span>
                <span class="version-sign" aria-hidden="true">{{ row.kind === "added" ? "+" : "−" }}</span>
                <span class="version-text">{{ row.text || " " }}</span>
              </li>
            </ol>
          </article>
        </template>
      </section>

      <div v-else class="version-parts">
        <details class="version-part">
          <summary><UIcon name="i-lucide-git-branch" />{{ t("切换 / 新建分支") }}<span class="version-count">{{ branch_list.length }}</span></summary>
          <ul class="version-branches">
            <li v-for="row in branch_list" :key="row.name" :class="{ 'is-current': row.name === name }">
              <button type="button" class="version-branch" :aria-current="row.name === name ? 'true' : undefined" :disabled="Boolean(busy)" @click="emit('switch', row.name)">
                <strong>{{ row.name }}</strong>
                <span v-if="row.name === branches.default" class="experience-tag">{{ t("默认") }}</span>
                <span v-if="row.dirty" class="docs-pending-dot" :title="t('有未提交的改动')" />
                <small>{{ [t("第 {version} 版", { version: row.version }), row.from ? t("从 {name} 分出", { name: row.from }) : "", row.rooms?.length ? t("房间：{names}", { names: room_names(row.rooms) }) : ""].filter(Boolean).join(" · ") }}</small>
              </button>
              <UDropdownMenu :items="branch_menu(row)" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }">
                <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('分支操作')" :disabled="Boolean(busy)" />
              </UDropdownMenu>
            </li>
          </ul>
          <form class="version-new" @submit.prevent="create_branch">
            <input v-model="new_name" class="experience-field" maxlength="40" :placeholder="t('新分支名')" :aria-label="t('新分支名')" :aria-invalid="Boolean(name_error)">
            <UButton type="submit" size="sm" icon="i-lucide-plus" :label="t('从 {name} 新建', { name })" :title="name_error || undefined"
              :disabled="!new_name || Boolean(name_error) || Boolean(busy)" :loading="busy === 'create'" />
          </form>
          <p v-if="name_error" class="version-hint is-error">{{ name_error }}</p>
        </details>

        <details class="version-part" open>
          <summary>{{ t("当前变更") }}<span class="version-count" :class="{ 'is-dirty': dirty.count }">{{ dirty.count }}</span></summary>
          <label class="version-message">
            <span>{{ t("提交说明") }}</span>
            <textarea v-model="message" class="experience-field" rows="2" maxlength="160" :disabled="!dirty.count"
              :placeholder="dirty.summary || t('有变更后自动生成，可直接编辑')" />
          </label>
          <footer class="version-commit">
            <p class="version-hint">{{ dirty.count ? t("提交后主持人下次接活起收到这一版。") : t("没有待提交的变更") }}</p>
            <UButton color="neutral" variant="outline" size="sm" :label="t('撤销变更')" :disabled="!dirty.count || Boolean(busy)" :loading="busy === 'discard'" @click="discarding = true" />
            <UButton size="sm" :label="t('提交')" :disabled="!dirty.count || Boolean(busy)" :loading="busy === 'commit'" @click="commit" />
          </footer>
          <ul v-if="dirty.count" class="version-changes">
            <li v-for="(change, index) in dirty.changes" :key="index">{{ change_label(change) }}<small>{{ t("{count} 行", { count: change.lines }) }}</small></li>
          </ul>
        </details>

        <details class="version-part" open>
          <summary><UIcon name="i-lucide-history" />{{ t("提交历史") }}<span class="version-count is-text">{{ t("最近 {count} 条", { count: versions.length }) }}</span></summary>
          <div v-if="!history && !history_failed" class="version-history"><USkeleton v-for="index in 3" :key="index" class="h-10 w-full" /></div>
          <div v-else-if="history_failed" class="version-status"><UButton color="neutral" variant="outline" :label="t('重试')" @click="load_history" /></div>
          <p v-else-if="!history.available" class="version-hint">{{ t("版本历史不可用。请检查运行共议的电脑是否已安装 Git。现有配置仍可使用。") }}</p>
          <p v-else-if="!versions.length" class="version-hint">{{ t("提交第一个版本后，历史记录会显示在这里。") }}</p>
          <ol v-else class="version-history">
            <li v-for="row in versions" :key="row.id">
              <button type="button" class="version-entry" @click="open_commit(row)">
                <span class="version-node" aria-hidden="true" />
                <span class="version-entry-copy">
                  <strong>{{ row.stable ? "★ " : "" }}{{ row.summary || t("第 {version} 版", { version: row.version }) }}</strong>
                  <small>{{ [t("第 {version} 版", { version: row.version }), row.branch && row.branch !== name ? row.branch : "", format_datetime(row.created_at)].filter(Boolean).join(" · ") }}</small>
                </span>
              </button>
            </li>
          </ol>
        </details>
      </div>

      <ConfirmDialog v-model:open="restoring" :title="t('退回第 {version} 版？', { version: chosen?.version })"
        :description="t('两份文档按所示差异退回，并作为新的一次提交，旧版本都保留。下次派活时生效。')" :confirm-label="t('确认退回')" @confirm="restore" />
      <ConfirmDialog :open="discarding" :title="t('撤销 {count} 处未提交的改动？', { count: dirty.count })"
        :description="t('{name} 的策略和共用的记忆回到上次提交的内容，撤销后找不回。', { name })" :confirm-label="t('撤销变更')"
        @update:open="discarding = $event" @confirm="discard" />
      <ConfirmDialog :open="Boolean(deleting)" :title="t('删除分支 {name}？', { name: deleting?.name || '' })"
        :description="deleting?.rooms?.length ? t('连同它未提交的改动一起删除；指向它的房间（{names}）回到跟随默认分支。', { names: room_names(deleting.rooms) }) : t('连同它未提交的改动一起删除，已提交的版本仍在历史里。')"
        :confirm-label="t('删除')" @update:open="open => { if (!open) deleting = null; }" @confirm="delete_branch" />
    </template>
  </UModal>
</template>

<style scoped>
.version-head { display: grid; gap: 6px; padding: 12px 14px; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.version-head-title { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 15px; }
.version-head-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.version-head-meta { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.version-state { width: 7px; height: 7px; border-radius: 999px; background: var(--ui-success); }
.version-state.is-dirty { background: var(--ui-warning); }
.version-head-actions { display: flex; gap: 6px; }
.version-head-actions :deep(button:disabled), .version-part :deep(button:disabled), .version-detail :deep(button:disabled) { opacity: .4; }
.version-parts { display: grid; align-content: start; overflow-y: auto; overflow-x: hidden; scrollbar-gutter: stable; padding-inline-end: 8px; scrollbar-width: thin; scrollbar-color: var(--ui-border-accented) transparent; }
.version-part { border-bottom: 1px solid var(--ui-border-muted); }
.version-part > summary { display: flex; align-items: center; gap: 6px; padding: 12px 2px; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; cursor: pointer; list-style-position: inside; }
.version-count { margin-inline-start: auto; min-width: 22px; padding: 0 6px; border-radius: 6px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-muted); font-size: 12px; font-weight: 400; text-align: center; }
.version-count.is-dirty { background: color-mix(in srgb, var(--ui-warning) 16%, transparent); color: var(--ui-warning); }
.version-count.is-text { background: none; }
.version-part > :not(summary) { margin-bottom: 12px; }
.version-branches { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.version-branches > li { display: flex; align-items: center; gap: 4px; border-radius: 8px; }
.version-branches > li.is-current { background: color-mix(in srgb, var(--channel-accent) 10%, transparent); }
.version-branch { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; padding: 6px 10px; text-align: left; font-size: 13px; }
.version-branch strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.version-branch small { flex-basis: 100%; color: var(--ui-text-muted); font-size: 12px; }
@media (hover: hover) { .version-branches > li:not(.is-current):hover { background: color-mix(in srgb, var(--ui-text) 5%, transparent); } }
.docs-pending-dot { flex-shrink: 0; width: 6px; height: 6px; border-radius: 999px; background: var(--ui-warning); }
.version-new { display: flex; gap: 8px; margin-top: 10px; }
.version-new input { flex: 1; min-width: 0; padding-block: 4px; font-size: 13px; }
.version-hint { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.version-hint.is-error { margin-top: 4px; color: var(--ui-error); }
.version-changes { display: grid; gap: 4px; margin: 10px 0 0; padding: 0; list-style: none; font-size: 13px; }
.version-changes li { display: flex; justify-content: space-between; gap: 8px; padding: 4px 8px; border-left: 3px solid var(--ui-warning); background: color-mix(in srgb, var(--ui-warning) 6%, transparent); }
.version-changes small { flex-shrink: 0; color: var(--ui-text-muted); }
.version-message { display: grid; gap: 4px; margin-top: 2px; color: var(--ui-text-toned); font-size: 13px; font-weight: 600; }
.version-message textarea { font-size: 13px; font-weight: 400; }
.version-message textarea:disabled { opacity: .6; }
.version-commit { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.version-commit .version-hint { flex: 1; min-width: 0; }
.version-history { display: grid; gap: 0; margin: 0; padding: 0; list-style: none; }
.version-entry { position: relative; display: flex; gap: 10px; width: 100%; padding: 6px 8px; border-radius: 8px; text-align: left; }
@media (hover: hover) { .version-entry:hover { background: color-mix(in srgb, var(--ui-text) 5%, transparent); } }
.version-node { flex-shrink: 0; width: 9px; height: 9px; margin-top: 6px; border: 2px solid var(--channel-accent); border-radius: 999px; }
.version-entry-copy { display: grid; min-width: 0; }
.version-entry-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 500; }
.version-entry-copy small { color: var(--ui-text-muted); font-size: 12px; }
.version-detail { display: grid; align-content: start; gap: 12px; overflow-y: auto; overflow-x: hidden; scrollbar-gutter: stable; padding-inline-end: 8px; scrollbar-width: thin; scrollbar-color: var(--ui-border-accented) transparent; }
.version-detail-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.version-detail-head strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
.docs-merge-intro { margin: 0; color: var(--ui-text-toned); font-size: 13px; }
.docs-merge-actions { display: flex; justify-content: flex-end; gap: 8px; }
.docs-merge-actions.is-start { justify-content: flex-start; }
.version-status { margin: 24px auto; max-width: 32em; color: var(--ui-text-muted); font-size: 14px; text-align: center; }
h3 { margin-bottom: 6px; font-size: 14px; font-weight: 600; }
.version-diff { margin: 0; padding: 4px 0; list-style: none; border: 1px solid var(--ui-border); border-radius: 10px; font-size: 13px; line-height: 1.6; }
.version-diff > li { display: flex; gap: 8px; padding: 1px 10px 1px 0; }
.version-diff > .is-added { background: color-mix(in srgb, var(--ui-success) 12%, transparent); }
.version-diff > .is-removed { background: color-mix(in srgb, var(--ui-error) 10%, transparent); text-decoration: line-through; }
.version-sign { flex-shrink: 0; width: 1em; color: var(--ui-text-muted); }
.version-no { flex-shrink: 0; width: 3em; color: var(--ui-text-dimmed); font-size: 12px; font-variant-numeric: tabular-nums; text-align: right; }
.version-text { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.docs-history-button { position: relative; display: inline-flex; }
.docs-dot { position: absolute; top: 4px; right: 4px; width: 7px; height: 7px; border-radius: 999px; background: var(--channel-accent); box-shadow: 0 0 0 2px var(--ui-bg); pointer-events: none; }
</style>

<style>
/* The panel lists four parts; on a phone it fills the screen. */
.version-modal { max-width: 560px; }
/* A fixed height: the panel would otherwise grow and shrink with its parts and move every button with it. */
.version-modal.is-fixed { height: min(720px, calc(100dvh - 4rem)); }
/* The body fills the panel: the shared 72dvh cap on dialog bodies left the bottom of the full-screen panel empty on a phone. */
.version-modal .version-body { display: grid; align-content: start; gap: 12px; flex: 1; min-height: 0; max-height: none; }
</style>
