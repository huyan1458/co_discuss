<script setup>
/**
 * The workflow dropdown shared by the new room panel and "上架服务": a trigger naming the chosen workflow and a panel of
 * workflow cards (WorkflowPicker) floating right below it, aligned to its start. `wide` fills the row; its panel then
 * takes the trigger's width. The `panel-top` slot puts extra rows above the cards (as "不用工作流" in the listing form).
 */
import WorkflowPicker from "./WorkflowPicker.vue";
import { workflow_key } from "./workflow-library.js";
import { t } from "./i18n.js";

const props = defineProps({
  open: Boolean,
  selected: { type: Object, default: null },
  items: { type: Array, default: () => [] },
  listed: Boolean,
  disabled: Boolean,
  reading: Boolean,
  title: { type: String, default: "" },
  labelledby: { type: String, default: undefined },
  emptyLabel: { type: String, default: "" },
  wide: Boolean,
});
const emit = defineEmits(["update:open", "pick"]);
</script>

<template>
  <UPopover :open="open" :content="{ align: 'start', side: 'bottom', sideOffset: 6 }" :ui="{ content: wide ? 'workflow-select-popover is-wide' : 'workflow-select-popover' }"
    @update:open="emit('update:open', $event)">
    <button type="button" class="workflow-select-trigger" :class="{ 'is-empty': !selected, 'is-wide': wide }" :disabled="disabled" :title="title" :aria-labelledby="labelledby" @mousedown.prevent>
      <UIcon :name="reading ? 'i-lucide-loader-circle' : 'i-lucide-network'" :class="{ 'animate-spin': reading }" />
      <span>{{ selected ? selected.label : emptyLabel || t("不使用工作流") }}</span>
      <small v-if="selected?.project_name">{{ selected.project_name }}</small>
      <UIcon name="i-lucide-chevron-down" class="workflow-select-chevron" />
    </button>
    <template #content>
      <div class="workflow-select-panel">
        <slot name="panel-top" />
        <WorkflowPicker v-if="items.length || !listed" :items="items" :loading="!items.length && !listed"
          :selected="selected ? workflow_key(selected) : ''" max-height="min(46vh, 330px)" @pick="emit('pick', $event)" />
        <p v-else class="workflow-select-empty">{{ t("还没有可用的工作流。可在左栏“工作流”页新建或导入。") }}</p>
      </div>
    </template>
  </UPopover>
</template>

<style scoped>
.workflow-select-trigger { display: inline-flex; flex: 0 1 auto; align-items: center; gap: 6px; min-width: 0; max-width: 100%; height: 30px; padding: 0 10px; border: 1px solid var(--channel-edge-control, var(--ui-border)); border-radius: 8px; color: var(--ui-text-highlighted); font-size: 13px; text-align: left; }
.workflow-select-trigger.is-wide { display: flex; width: 100%; height: 32px; }
.workflow-select-trigger.is-wide > span { flex: 1; }
.workflow-select-trigger.is-empty { color: var(--ui-text-muted); }
.workflow-select-trigger:hover:not(:disabled), .workflow-select-trigger[data-state="open"] { border-color: var(--ui-border-accented); }
.workflow-select-trigger:disabled { opacity: .55; cursor: default; }
.workflow-select-trigger > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.workflow-select-trigger > small { flex-shrink: 1; min-width: 0; overflow: hidden; color: var(--ui-text-dimmed); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.workflow-select-trigger > [class*="icon"] { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-dimmed); }
.workflow-select-panel { width: min(600px, calc(100vw - 32px)); padding: 12px; }
.workflow-select-empty { margin: 0; padding: 16px 4px; color: var(--ui-text-muted); font-size: 13px; }
</style>

<style>
/* The full-row trigger's panel is exactly as wide as the trigger. */
.workflow-select-popover.is-wide { width: var(--reka-popover-trigger-width); max-width: calc(100vw - 16px); }
.workflow-select-popover.is-wide .workflow-select-panel { width: auto; }
</style>
