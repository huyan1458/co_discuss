<script setup>
/**
 * Pick which command-line programs a hosted account with its own Windows user may run, from the shared copy every such
 * account uses. A removed local installation may retain its existing enabled copy; newly enabling it requires a local
 * installation. Lists `state.clis.programs` and marks copies older than this computer's installation.
 * `modelValue` is the list of picked adapters; a missing `programs` list shows nothing to pick and raises no error.
 */
import { computed, inject } from "vue";
import { t } from '../i18n.js';

const props = defineProps({ modelValue: { type: Array, default: () => [] }, retained: { type: Array, default: () => [] }, disabled: { type: Boolean, default: false } });
const emit = defineEmits(["update:modelValue"]);
const { state } = inject("panel");
const programs = computed(() => state.value.clis?.programs || []);
const available = (program) => program.installed || (program.copied && props.retained.includes(program.adapter));

/** Keep the picked list in the order the programs are shown. */
function toggle(adapter, checked) {
  const picked = new Set(props.modelValue);
  if (checked) picked.add(adapter);
  else picked.delete(adapter);
  emit("update:modelValue", programs.value.map((program) => program.adapter).filter((key) => picked.has(key)));
}
</script>

<template>
  <div class="cli-picker">
    <p v-if="!programs.length" class="cli-empty">{{ t('暂未读取到本机的命令行程序') }}</p>
    <label v-for="program in programs" :key="program.adapter" class="cli-row" :class="{ 'is-off': !available(program) }"
      :title="available(program) ? '' : t('本机未安装')">
      <input type="checkbox" :disabled="disabled || !available(program)" :checked="modelValue.includes(program.adapter)"
        @change="toggle(program.adapter, $event.target.checked)" />
      <span>{{ program.label || program.adapter }}</span>
      <small v-if="!program.installed">{{ available(program) ? t('本机已卸载，副本仍可用') : t('本机未安装') }}</small>
      <em v-else-if="program.outdated" class="panel-tag is-blue" :title="t('本机的版本比副本新')">{{ t('可更新') }}</em>
    </label>
  </div>
</template>

<style scoped>
.cli-picker { display: flex; flex-direction: column; gap: 2px; }
.cli-empty { margin: 0; color: var(--panel-faint); font-size: 13px; }
.cli-row { display: flex; align-items: center; gap: 10px; min-height: 34px; padding: 4px 6px; border-radius: 8px; font-size: 14px; cursor: pointer; }
.cli-row:hover { background: var(--panel-tint); }
.cli-row input { width: 16px; height: 16px; flex-shrink: 0; accent-color: var(--panel-blue); }
.cli-row span { flex: 1; min-width: 0; }
.cli-row small { color: var(--panel-faint); font-size: 12px; max-width: 44%; text-align: right; }
.cli-row em { font-style: normal; }
.cli-row.is-off { color: var(--panel-faint); cursor: not-allowed; }
.cli-row.is-off:hover { background: none; }
</style>
