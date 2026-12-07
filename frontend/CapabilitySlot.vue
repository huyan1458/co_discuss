<script setup>
import { t } from "./i18n.js";

defineProps({
  name: String, detail: String, icon: String, initials: String, avatarStyle: String,
  status: Object, empty: Boolean, editing: Boolean, disabled: Boolean, settingsLabel: String,
  removable: Boolean, removeDisabled: Boolean, removeLabel: String, saving: Boolean,
});
defineEmits(["settings", "remove", "cancel", "done"]);
</script>

<template>
  <div class="capability-slot" :class="{ 'is-editing': editing }">
    <div v-if="empty" class="capability-empty"><slot /></div>
    <div v-else class="capability-card">
      <div class="capability-head">
        <UAvatar :src="icon" :text="initials" :alt="name" size="sm" class="channel-avatar" :class="avatarStyle" />
        <div class="capability-copy">
          <div class="capability-title"><strong :title="name">{{ name }}</strong><span v-if="status" class="capability-status" :class="'is-' + status.tone"><i aria-hidden="true" />{{ status.text }}</span></div>
          <small v-if="detail && !editing" :title="detail">{{ detail }}</small>
        </div>
        <div class="capability-tools">
          <slot v-if="editing" name="tools" />
          <UButton v-else type="button" icon="i-lucide-settings-2" :label="t('设置')" :aria-label="settingsLabel || t('设置')" :disabled="disabled" size="xs" variant="ghost" color="neutral" @click="$emit('settings')" />
          <UButton v-if="removable" type="button" :icon="editing ? 'i-lucide-trash-2' : 'i-lucide-x'" :title="removeLabel || t('移出')" :aria-label="removeLabel || t('移出')" :disabled="disabled || removeDisabled || saving" size="xs" variant="ghost" color="neutral" @click="$emit('remove')" />
        </div>
      </div>
      <div v-if="editing" class="capability-body">
        <slot />
        <div class="capability-footer">
          <UButton type="button" :label="t('取消')" :disabled="saving" size="xs" variant="ghost" color="neutral" @click="$emit('cancel')" />
          <UButton type="button" icon="i-lucide-check" :label="t('完成')" :loading="saving" :disabled="disabled" size="xs" variant="soft" @click="$emit('done')" />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.capability-slot { min-width: 0; width: 100%; max-width: 560px; padding: 4px; border: 1px dashed var(--ui-border); border-radius: 9px; }
.capability-slot.is-editing { padding: 0; border-color: transparent; }
.capability-empty { display: grid; place-items: center; min-height: 62px; padding: 8px; text-align: center; color: var(--ui-text-muted); font-size: 12px; }
.capability-card { min-width: 0; border: 1px solid var(--channel-edge-control, var(--ui-border)); border-radius: 8px; background: color-mix(in srgb, var(--ui-bg-elevated) 50%, var(--ui-bg)); }
.capability-head { display: flex; align-items: center; gap: 8px; padding: 10px; min-height: 60px; }
.capability-slot.is-editing .capability-head { min-height: 44px; border-bottom: 1px solid var(--ui-border-muted); }
.capability-copy { flex: 1; overflow: hidden; }
.capability-title { display: flex; align-items: center; gap: 6px; }
.capability-title strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; }
.capability-copy small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ui-text-muted); font-size: 11px; }
.capability-status { display: inline-flex; flex-shrink: 0; gap: 4px; align-items: center; white-space: nowrap; font-size: 11px; padding: 0 6px; border-radius: 999px; color: var(--ui-text-toned); background: color-mix(in srgb, var(--ui-text) 7%, transparent); }
.capability-status i { width: 5px; height: 5px; border-radius: 50%; background: var(--ui-warning, #e0a33a); }
.capability-status.is-ready i { background: var(--ui-success, #3fb27f); }
.capability-tools, .capability-footer { display: flex; flex-shrink: 0; gap: 3px; align-items: center; }
.capability-body { padding: 10px; display: grid; gap: 10px; }
.capability-footer { justify-content: flex-end; border-top: 1px solid var(--ui-border-muted); padding-top: 6px; }
@media (max-width: 560px) {
  .capability-title { display: contents; }
  .capability-copy { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 5px; align-items: center; }
  .capability-title strong { grid-column: 1 / -1; }
  .capability-status { justify-self: start; }
  .capability-slot.is-editing .capability-head { flex-wrap: wrap; }
  .capability-slot.is-editing .capability-copy { min-width: max-content; }
  .capability-slot.is-editing .capability-tools { margin-left: auto; }
}
</style>
