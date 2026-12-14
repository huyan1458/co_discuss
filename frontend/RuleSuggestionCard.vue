<script>
/** A changed target loses its proposal revision, but the original suggestion still cannot go through a batch merge. */
export function is_card_rule(item) {
  if ((item.kind || "rule") !== "rule" || item.origin === "intent" || item.merge_id) return false;
  if (item.decided_at) return Boolean(item.proposal_revision && item.entry_id && ["accepted", "edited", "undone"].includes(item.status));
  return Boolean(item.proposal_revision || (item.stage === "product" && ["host", "moss"].includes(item.source?.kind) && item.source.message_hash));
}
</script>

<script setup>
import { computed, inject, ref } from "vue";
import { diff_parts } from "./experience-diff.js";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";

const props = defineProps({ item: { type: Object, required: true }, management: Boolean });
defineEmits(["review"]);
const { bridge, view } = inject("discussion");
const draft = ref(null);
const busy = ref("");
const receipt = ref(null);
const change = computed(() => props.item.decided_at ? props.item : receipt.value || props.item);
const version = computed(() => props.item.strategy_version || receipt.value?.strategy_version);
const applied = computed(() => Boolean(receipt.value || props.item.decided_at));
const undone = computed(() => props.item.status === "undone");
const needs_review = computed(() => !props.item.entries_revision || !props.item.proposal_revision || props.item.target_missing || props.item.source_withdrawn);
const removing = computed(() => change.value.after === null);
const edits = computed(() => change.value.before && change.value.after && diff_parts(change.value.before, change.value.after));
// Prefer the owner's words in this room. A MOSS review may use verified dispatches from other rooms.
const source = computed(() => {
  const { source, sources = [] } = props.item;
  const local = !props.management && sources.findLast(row => row.cited === "user" && row.room_id === view.value.room?.id);
  if (local) return local;
  if (source?.cited === "user" || !props.item.review_id) return source;
  return sources.find(row => row.cited === "user") || source;
});
const quote = computed(() => source.value?.full_text || source.value?.excerpt);
const title = computed(() => {
  if (undone.value) return t("已撤销本次规则改动");
  if (applied.value) return t("已更新默认策略");
  if (removing.value) return t("建议删除主持人规则");
  return change.value.before ? t("建议修改主持人规则") : t("建议新增主持人规则");
});

async function undo() {
  if (busy.value || !props.item.can_undo || undone.value) return;
  const { id, proposal_revision } = props.item;
  const scope = view.value.file_cache_scope;
  busy.value = "undo_rule";
  try {
    const current = await bridge.manage_experience({ action: "strategy_list" });
    if (!current || scope !== view.value.file_cache_scope || view.value.share || view.value.guest) return;
    const original = current.history?.find(row => row.id === id && row.proposal_revision === proposal_revision);
    if (!current.strategy_revision || !original?.can_undo)
      throw new Error(t("这条规则已变更或无法撤销，请刷新后核对。"));
    const result = await bridge.manage_experience({ action: "undo_rule", id, strategy_revision: current.strategy_revision });
    if (result && (result.undone_rule?.id !== id || !result.history?.some(row => row.id === id && row.status === "undone")))
      throw new Error(t("未收到这条规则的撤销结果，请核对最新状态。"));
  } catch (error) {
    bridge.notify("error", error.message);
    await bridge.manage_experience().catch(() => {});
  } finally { busy.value = ""; }
}

async function decide(action) {
  if (busy.value || applied.value || (action === "confirm_rule" && needs_review.value)) return;
  const { id, entries_revision, proposal_revision } = props.item;
  const input = { action, id, entries_revision, proposal_revision };
  if (action === "confirm_rule" && draft.value !== null) input.text = draft.value.trim();
  busy.value = action;
  try {
    const snapshot = await bridge.manage_experience(input);
    if (action === "dismiss" || !snapshot) return;
    if (snapshot.applied_rule?.id !== id) throw new Error(t("未收到这条规则的确认结果，请核对最新状态。"));
    receipt.value = { strategy_version: snapshot.strategy_version, ...snapshot.applied_rule };
  } catch (error) {
    bridge.notify("error", error.message);
    // Re-read both revisions, including over a relay where the error may have no HTTP status.
    // A refresh never retries the write or replaces an owner edit.
    await bridge.manage_experience().catch(() => {});
  } finally { busy.value = ""; }
}
</script>

<template>
  <section class="rule-card" :class="{ 'in-management': management }" :aria-label="title">
    <header>
      <UIcon :name="undone ? 'i-lucide-undo-2' : applied ? 'i-lucide-circle-check' : 'i-lucide-lightbulb'" :class="{ applied: applied && !undone }" />
      <strong role="status">{{ title }}</strong>
      <small v-if="applied && version" :title="version">{{ t("策略版本 {version}", { version: version.slice(0, 8) }) }}</small>
    </header>
    <small v-if="!undone">{{ t("影响所有沿用默认策略的房间，从下一次派活起生效。") }}</small>
    <dl>
      <template v-if="item.source_withdrawn">
        <dt>{{ t("来源") }}</dt>
        <dd>{{ t("来源 #{id} 已撤回", { id: item.source_withdrawn }) }}</dd>
      </template>
      <template v-else-if="quote">
        <dt>{{ source.cited === "user" ? t("原话 #{id}", { id: source.message_id }) : t("依据 #{id}", { id: source.message_id }) }}</dt>
        <dd>{{ quote }}</dd>
      </template>
      <template v-if="change.before && !item.target_missing">
        <dt>{{ t("改前") }}</dt>
        <dd><template v-if="edits"><span v-for="(part, index) in edits.removed" :key="index" :class="{ removed: part.changed }">{{ part.text }}</span></template><span v-else :class="{ removed: removing }">{{ change.before }}</span></dd>
      </template>
      <dt>{{ undone ? t("已撤销的改动") : applied ? t("改后") : removing ? t("建议删除") : change.before ? t("改为") : t("新增") }}</dt>
      <dd v-if="removing">{{ applied ? t("已删除") : item.why || t("删除这条规则") }}</dd>
      <dd v-else-if="!applied && draft !== null">
        <UTextarea v-model="draft" autofocus autoresize :rows="2" :maxrows="12" :maxlength="4000" class="w-full" :aria-label="t('最终规则文字')" :disabled="!!busy" @keydown.esc.stop.prevent="draft = null" />
      </dd>
      <dd v-else><template v-if="edits"><span v-for="(part, index) in edits.added" :key="index" :class="{ added: part.changed }">{{ part.text }}</span></template><template v-else>{{ change.after }}</template></dd>
    </dl>
    <small v-if="item.expires_at">{{ t("到 {date}", { date: format_datetime(item.expires_at) }) }}</small>
    <footer v-if="!applied">
      <small v-if="needs_review && management">{{ t("这条建议已无法直接确认，请核对当前规则。") }}</small>
      <UButton v-else-if="needs_review" size="sm" variant="soft" :label="t('到策略页核对建议')" @click="$emit('review')" />
      <UButton v-else size="sm" :label="t('更新默认策略')" :loading="busy === 'confirm_rule'" :disabled="!!busy || (draft !== null && !draft.trim())" @click="decide('confirm_rule')" />
      <UButton v-if="!removing && (!needs_review || draft !== null)" size="sm" variant="soft" color="neutral" :disabled="!!busy" :label="draft === null ? t('改一下') : t('取消编辑')" @click="draft = draft === null ? item.after : null" />
      <UButton size="sm" variant="ghost" color="neutral" :disabled="!!busy" :loading="busy === 'dismiss'" :label="t('忽略')" @click="decide('dismiss')" />
    </footer>
    <footer v-else-if="!undone && (item.can_undo || busy === 'undo_rule')">
      <UButton size="sm" variant="soft" color="neutral" icon="i-lucide-undo-2" :label="t('撤销')" :disabled="!!busy" :loading="busy === 'undo_rule'" @click="undo" />
    </footer>
  </section>
</template>

<style scoped>
.rule-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin-top: 14px;
  padding: 12px 14px;
  border: 1px solid var(--ui-border-muted);
  border-radius: 12px;
  background: color-mix(in srgb, var(--channel-accent) 4%, transparent);
  font-size: 14px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.rule-card.in-management { margin: 0; border-width: 1px 0 0; border-radius: 0; }
header, footer { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
header > :first-child { color: var(--channel-accent); }
header > .applied { color: var(--ui-success); }
small, dt { color: var(--ui-text-muted); font-size: 12px; }
dl { display: grid; grid-template-columns: fit-content(32%) minmax(0, 1fr); gap: 8px 12px; margin: 5px 0; }
dt { padding-top: 2px; }
dd { margin: 0; white-space: pre-wrap; }
.removed { background: color-mix(in srgb, var(--ui-error) 12%, transparent); text-decoration: line-through; }
.added { background: color-mix(in srgb, var(--ui-success) 16%, transparent); }
</style>
