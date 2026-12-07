<script setup>
import { ref } from "vue";
import RosterAdd from "./RosterAdd.vue";

defineProps({ description: { type: String, required: true }, label: { type: String, required: true }, items: { type: Array, required: true } });
defineEmits(["add"]);
const choices = ref(null);
defineExpose({ focus_first: () => choices.value?.focus_first() });
</script>

<template>
  <div class="capability-section">
    <p class="capability-description" :title="description">{{ description }}</p>
    <RosterAdd ref="choices" class="capability-choices" :label="label" :items="items" @add="$emit('add', $event)" />
    <div class="capability-result"><slot /></div>
  </div>
</template>

<style scoped>
.capability-section { display: grid; gap: 10px; min-width: 0; container-type: inline-size; }
.capability-description { margin: 0; min-width: 0; height: 20px; overflow: hidden; color: var(--ui-text-muted); font-size: 13px; line-height: 20px; }
.capability-choices { min-width: 0; height: 30px; align-items: center; }
.capability-choices :deep(.roster-add-chips) { min-width: 0; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; }
.capability-choices :deep(.roster-add-chip) { flex-shrink: 0; }
.capability-result { min-width: 0; }
@container (max-width: 500px) {
  .capability-description { height: 40px; }
  .capability-choices :deep(.roster-add-chips) { gap: 4px; }
  .capability-choices :deep(.roster-add-main) { gap: 4px; padding-right: 6px; }
}
@media (pointer: coarse) { .capability-choices { height: 36px; } }
</style>
