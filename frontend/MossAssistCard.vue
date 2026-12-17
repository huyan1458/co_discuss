<script setup>
/**
 * A 经你同意 card: strategy version operations MOSS proposed (`assist_propose`), under the answer that proposed them in
 * MOSS's window. Nothing runs until the owner approves; approving runs every listed task with credentials the program
 * reads itself (`assist_decide`). A card whose branches changed since is stale and can only be dismissed.
 */
import { computed, inject, ref } from "vue";
import { t } from "./i18n.js";

const props = defineProps({ item: { type: Object, required: true } });
const { view, bridge } = inject("discussion");
const busy = ref("");
const pending = computed(() => props.item.status === "pending");
const stale = computed(() => props.item.status === "stale");

const branch_name = (name) => name || t("默认分支");
const room_name = (id) => view.value.rooms.find((room) => room.id === id)?.title || id;

/** One operation in the owner's words. */
function task_label(task) {
  const branch = branch_name(task.branch);
  switch (task.kind) {
    case "commit": return task.summary ? t("提交分支「{branch}」：{summary}", { branch, summary: task.summary }) : t("提交分支「{branch}」", { branch });
    case "discard": return t("撤销分支「{branch}」未提交的改动", { branch });
    case "branch_create": return task.from ? t("从「{from}」新建分支「{name}」", { from: task.from, name: task.name }) : t("新建分支「{name}」", { name: task.name });
    case "branch_default": return t("把「{name}」设为默认分支", { name: task.name });
    case "room_branch": return task.branch === null ? t("让房间「{room}」跟随默认分支", { room: room_name(task.room) })
      : t("让房间「{room}」使用分支「{branch}」", { room: room_name(task.room), branch });
    case "branch_merge": return t("把分支「{branch}」合并到 main", { branch });
    case "official_merge": return t("把官方新版合入分支「{branch}」", { branch });
    default: return task.kind;
  }
}

const tasks = computed(() => (props.item.tasks || []).map(task_label));
const lines = computed(() => (props.item.ranges || []).map(({ start, end }) => start === end
  ? t("第 {value1} 行", { value1: start }) : t("第 {value1}–{value2} 行", { value1: start, value2: end })).join(t("、")));
const TITLES = { pending: () => t("经你同意后执行"), stale: () => t("已过期"), done: () => t("已同意并执行"), dismissed: () => t("已忽略") };
const title = computed(() => TITLES[props.item.status]?.() || "");

/** Approve or dismiss; a 409 (the card went stale) re-reads so the card shows its new state. */
async function decide(decision) {
  if (busy.value || !(pending.value || (stale.value && decision === "dismiss"))) return;
  busy.value = decision;
  try { await bridge.manage_experience({ action: "assist_decide", id: props.item.id, decision }); }
  catch (error) {
    bridge.notify("error", error.message);
    await bridge.manage_experience({ action: "assist_list" }).catch(() => {});
  } finally { busy.value = ""; }
}
</script>

<template>
  <section class="assist-card" :class="{ 'is-done': !pending && !stale, 'is-stale': stale }" :aria-label="title">
    <header>
      <UIcon :name="item.status === 'done' ? 'i-lucide-circle-check' : stale ? 'i-lucide-triangle-alert' : 'i-lucide-shield-check'" />
      <strong role="status">{{ title }}</strong>
      <small>{{ lines ? t("分支「{branch}」 · {lines}", { branch: branch_name(item.branch), lines }) : t("分支「{branch}」", { branch: branch_name(item.branch) }) }}</small>
    </header>
    <p v-if="item.reason" class="assist-card-reason">{{ item.reason }}</p>
    <ol :aria-label="t('要做的操作')">
      <li v-for="(label, index) in tasks" :key="index">{{ label }}</li>
    </ol>
    <p v-if="stale" class="assist-card-hint">{{ t("卡片涉及的分支已变化或已超过 1 小时，请让 MOSS 重新提出。") }}</p>
    <footer v-if="pending || stale">
      <UButton v-if="pending" size="sm" :label="t('同意')" :loading="busy === 'approve'" :disabled="!!busy" @click="decide('approve')" />
      <UButton size="sm" variant="ghost" color="neutral" :label="t('忽略')" :loading="busy === 'dismiss'" :disabled="!!busy" @click="decide('dismiss')" />
    </footer>
  </section>
</template>

<style scoped>
.assist-card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; margin-top: 14px; padding: 12px 14px; border: 1px solid var(--ui-border-muted); border-radius: 12px;
  background: color-mix(in srgb, var(--channel-accent) 4%, transparent); font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; }
.assist-card.is-stale { border-color: color-mix(in srgb, var(--ui-warning) 55%, transparent); }
.assist-card.is-done { background: transparent; }
header, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
header > :first-child { color: var(--channel-accent); }
.is-done header > :first-child { color: var(--ui-success); }
.is-stale header > :first-child { color: var(--ui-warning); }
small { color: var(--ui-text-muted); font-size: 12px; }
ol { margin: 0; padding-inline-start: 1.4em; list-style: decimal; }
.assist-card-reason { margin: 0; color: var(--ui-text-toned); font-size: 13px; }
.assist-card-hint { margin: 0; color: var(--ui-warning); font-size: 13px; }
</style>
