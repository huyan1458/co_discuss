<script setup>
/** An AI's proposed change to the strategy or memory document, under the owner's message it came from: confirm or dismiss; when the lines changed since, choose again. */
import { computed, inject, ref } from "vue";
import { diff_parts } from "./experience-diff.js";
import { document_label, memory_body, memory_expiry, range_label, with_expiry } from "./experience-docs.js";
import { t } from "./i18n.js";
import { calendar_day } from "./timezone.js";

const props = defineProps({ item: { type: Object, required: true } });
const { bridge } = inject("discussion");
const busy = ref("");
// A memory deadline the owner picked on the card; empty keeps the proposed one.
const day = ref("");
const memory = computed(() => props.item.document === "memory");
const pending = computed(() => props.item.status === "pending");
const kind = computed(() => !props.item.before ? "add" : !props.item.after ? "remove" : "edit");
const after = computed(() => memory.value && day.value && props.item.after ? with_expiry(props.item.after, day.value) : props.item.after);
const conflicted = computed(() => pending.value && props.item.conflict);
const parts = computed(() => kind.value === "edit" && !conflicted.value ? diff_parts(props.item.before, after.value) : null);
// In a conflict, what changed in these lines since the proposal.
const owner_parts = computed(() => conflicted.value && props.item.before && props.item.current ? diff_parts(props.item.before, props.item.current) : null);
const TITLES = {
  strategy: { add: () => t("建议在策略中加一行"), edit: () => t("建议修改策略"), remove: () => t("建议删除策略中的行") },
  memory: { add: () => t("建议记下一条记忆"), edit: () => t("建议修改记忆"), remove: () => t("建议删除记忆") },
};
const title = computed(() => {
  if (props.item.status === "confirmed") return t("已写入{document}第 {version} 版", { document: document_label(props.item.document), version: props.item.applied_version });
  if (props.item.status === "dismissed") return t("已忽略");
  if (props.item.conflict) return t("这几行在提议后已被改过");
  return TITLES[props.item.document]?.[kind.value]() || "";
});

/** Writes against the card's own revision; a 409 re-reads so the card shows the current lines. A conflicted card can only be dismissed. */
async function decide(action) {
  if (busy.value || !pending.value) return;
  const input = { action, id: props.item.id, revision: props.item.revision };
  if (action === "document_confirm" && after.value !== props.item.after) input.after = after.value;
  busy.value = action;
  try { await bridge.manage_experience(input); }
  catch (error) {
    bridge.notify("error", error.message);
    await bridge.manage_experience({ action: "document_read" }).catch(() => {});
  } finally { busy.value = ""; }
}
</script>

<template>
  <section class="doc-card" :class="{ 'is-done': !pending, 'is-conflict': pending && item.conflict }" :aria-label="title">
    <header>
      <UIcon :name="item.status === 'confirmed' ? 'i-lucide-circle-check' : item.conflict && pending ? 'i-lucide-triangle-alert' : 'i-lucide-file-pen-line'" />
      <strong role="status">{{ title }}</strong>
      <small>{{ t("{document} · {range} · 基于第 {version} 版", { document: document_label(item.document), range: range_label(item), version: item.base_version }) }}</small>
    </header>
    <p v-if="item.summary" class="doc-card-summary">{{ item.summary }}</p>
    <dl>
      <template v-if="item.before">
        <dt>{{ t("提议时") }}</dt>
        <dd><template v-if="parts"><span v-for="(part, index) in parts.removed" :key="index" :class="{ removed: part.changed }">{{ part.text }}</span></template><span v-else :class="{ removed: kind === 'remove' }">{{ item.before }}</span></dd>
      </template>
      <template v-if="conflicted && (item.before || item.current)">
        <dt>{{ t("现在") }}</dt>
        <dd><template v-if="owner_parts"><span v-for="(part, index) in owner_parts.added" :key="index" :class="{ changed: part.changed }">{{ part.text }}</span></template><template v-else>{{ item.current || t("（已删除）") }}</template></dd>
      </template>
      <template v-if="item.after">
        <dt>{{ item.before ? t("改为") : t("新增") }}</dt>
        <dd><template v-if="parts"><span v-for="(part, index) in parts.added" :key="index" :class="{ added: part.changed }">{{ part.text }}</span></template><template v-else>{{ pending && memory ? memory_body(after) : after }}</template></dd>
      </template>
    </dl>
    <p v-if="conflicted" class="doc-card-hint">{{ t("提议后原文已改动，请核对后重新提议，或在经验页直接编辑。") }}</p>
    <label v-else-if="pending && memory && item.after" class="doc-card-day">
      {{ t("到期") }}
      <input type="date" class="experience-field" :value="day || memory_expiry(item.after)" :min="calendar_day(Date.now())" :disabled="!!busy" @change="day = $event.target.value" />
    </label>
    <footer v-if="pending">
      <UButton v-if="!conflicted" size="sm" :label="t('确认')" :loading="busy === 'document_confirm'" :disabled="!!busy" @click="decide('document_confirm')" />
      <UButton size="sm" variant="ghost" color="neutral" :label="t('忽略')" :loading="busy === 'document_dismiss'" :disabled="!!busy" @click="decide('document_dismiss')" />
    </footer>
  </section>
</template>

<style scoped>
.doc-card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; margin-top: 14px; padding: 12px 14px; border: 1px solid var(--ui-border-muted); border-radius: 12px;
  background: color-mix(in srgb, var(--channel-accent) 4%, transparent); font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; }
.doc-card.is-conflict { border-color: color-mix(in srgb, var(--ui-warning) 55%, transparent); }
.doc-card.is-done { background: transparent; }
header, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
header > :first-child { color: var(--channel-accent); }
.is-done header > :first-child { color: var(--ui-success); }
.is-conflict header > :first-child { color: var(--ui-warning); }
small, dt, .doc-card-day { color: var(--ui-text-muted); font-size: 12px; }
.doc-card-hint { margin: 0; color: var(--ui-warning); font-size: 13px; }
.doc-card-summary { margin: 0; color: var(--ui-text-toned); font-size: 13px; }
dl { display: grid; grid-template-columns: fit-content(32%) minmax(0, 1fr); gap: 8px 12px; margin: 5px 0; }
dt { padding-top: 2px; }
dd { margin: 0; white-space: pre-wrap; }
.doc-card-day { display: flex; align-items: center; gap: 8px; }
.doc-card-day .experience-field { width: auto; padding: 2px 8px; font-size: 13px; }
.removed { background: color-mix(in srgb, var(--ui-error) 12%, transparent); text-decoration: line-through; }
.added { background: color-mix(in srgb, var(--ui-success) 16%, transparent); }
.changed { background: color-mix(in srgb, var(--ui-warning) 18%, transparent); }
</style>
