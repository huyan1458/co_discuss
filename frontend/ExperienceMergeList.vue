<script setup>
/** Line changes offered for merging into a strategy (official update, global update or back into the global one): one card each, ticked ones go in. */
import { diff_parts } from "./experience-diff.js";
import { range_label } from "./experience-docs.js";
import { t } from "./i18n.js";

const props = defineProps({ items: { type: Array, default: () => [] }, selected: { type: Set, required: true }, disabled: Boolean,
  // Labels for the two sides of a rewrite: the text being changed and the text it would become.
  before: { type: String, default: "" }, after: { type: String, default: "" } });
const emit = defineEmits(["toggle"]);
const KINDS = { add: () => t("新增"), rewrite: () => t("改写"), delete: () => t("删除") };
// A wording too different for a character diff shows as a whole line struck out and a whole line added.
const parts = item => diff_parts(item.before, item.after) || { removed: [{ text: item.before, changed: true }], added: [{ text: item.after, changed: true }] };
</script>

<template>
  <section v-for="item in items" :key="item.id" class="doc-card merge-card" :class="{ 'is-off': !props.selected.has(item.id) }">
    <header>
      <input type="checkbox" class="merge-check" :checked="props.selected.has(item.id)" :disabled="disabled" :aria-label="t('合入这一条')" @change="emit('toggle', item.id)">
      <strong>{{ KINDS[item.kind]?.() || item.kind }}</strong>
      <small>{{ range_label(item) }}</small>
    </header>
    <p v-if="item.reason" class="doc-card-summary">{{ item.reason }}</p>
    <dl>
      <template v-if="item.kind === 'add'"><dt>{{ t("新增") }}</dt><dd><span class="added">{{ item.after }}</span></dd></template>
      <template v-else-if="item.kind === 'delete'"><dt>{{ t("删除") }}</dt><dd><span class="removed">{{ item.before }}</span></dd></template>
      <template v-else>
        <dt>{{ before || t("现在") }}</dt>
        <dd><span v-for="(part, index) in parts(item).removed" :key="index" :class="{ removed: part.changed }">{{ part.text }}</span></dd>
        <dt>{{ after || t("改为") }}</dt>
        <dd><span v-for="(part, index) in parts(item).added" :key="index" :class="{ added: part.changed }">{{ part.text }}</span></dd>
      </template>
    </dl>
  </section>
</template>

<style scoped>
.doc-card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 12px 14px; border: 1px solid var(--ui-border-muted); border-radius: 12px;
  background: color-mix(in srgb, var(--channel-accent) 4%, transparent); font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; transition: opacity .15s; }
.doc-card.is-off { opacity: .55; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.merge-check { width: 15px; height: 15px; accent-color: var(--channel-accent); }
small, dt { color: var(--ui-text-muted); font-size: 12px; }
.doc-card-summary { margin: 0; color: var(--ui-text-toned); font-size: 13px; }
dl { display: grid; grid-template-columns: fit-content(32%) minmax(0, 1fr); gap: 8px 12px; margin: 5px 0; }
dt { padding-top: 2px; }
dd { margin: 0; white-space: pre-wrap; }
.removed { background: color-mix(in srgb, var(--ui-error) 12%, transparent); text-decoration: line-through; }
.added { background: color-mix(in srgb, var(--ui-success) 16%, transparent); }
</style>
