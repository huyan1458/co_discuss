<script setup>
/**
 * The handover card (换一批接手, #40449 §三): one folded line between messages, the ScheduleCard skeleton; opening it
 * shows the whole cheat sheet the new team starts from, with the owner's note set apart on top. Its `#123` links jump
 * back to the source messages like any message body.
 * Reads the message's handover facts (`message.handover`: `host`, `members`, `cutoff_id`, `owner_note`) where the site
 * sends them, else falls back to the message's summary.
 */
import { computed, inject } from "vue";
import { t } from "./i18n.js";
import ScheduleCard from "./ScheduleCard.vue";

const props = defineProps({ message: { type: Object, required: true } });
const { bridge } = inject("discussion");

const facts = computed(() => props.message.handover || props.message.details || {});
const host = computed(() => facts.value.host ? bridge.display_name(facts.value.host) : "");
const count = computed(() => Array.isArray(facts.value.members) ? facts.value.members.length : Number(facts.value.members) || 0);
const cutoff = computed(() => facts.value.cutoff_id || null);
const note = computed(() => (facts.value.owner_note || "").trim());
const line = computed(() => {
  if (host.value && count.value) {
    return cutoff.value
      ? t("已换新一批专家接手：{host}（主持）等 {count} 人 · 交接截至 #{until}", { host: host.value, count: count.value, until: cutoff.value })
      : t("已换新一批专家接手：{host}（主持）等 {count} 人", { host: host.value, count: count.value });
  }
  return props.message.summary || t("已换新一批专家接手");
});
const body = computed(() => bridge.render_room_markdown(props.message.text || ""));
</script>

<template>
  <ScheduleCard icon="i-lucide-refresh-cw" plain toggle-line class="handover-card" :label="t('交接卡片')" :title="line" :toggle-label="t('展开或收起交接内容')">
    <template #text><span class="handover-card-line">{{ line }}</span><UBadge v-if="note" size="xs" color="neutral" variant="soft" class="handover-card-badge">{{ t("含房主嘱咐") }}</UBadge></template>
    <template #actions><span class="handover-card-id">#{{ message.id }}</span></template>
    <div class="handover-card-detail">
      <div v-if="note" class="handover-card-note"><strong>{{ t("房主嘱咐") }}</strong><p>{{ note }}</p></div>
      <div class="markdown-body handover-card-body" v-html="body"></div>
    </div>
  </ScheduleCard>
</template>

<style scoped>
.handover-card-line { overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
.handover-card-badge { margin-inline-start: 6px; vertical-align: 1px; }
.handover-card-id { color: var(--ui-text-dimmed); font-size: 11px; font-variant-numeric: tabular-nums; }
.handover-card-detail { display: grid; gap: 10px; min-width: 0; }
.handover-card-note { border-inline-start: 3px solid var(--ui-warning); padding: 8px 12px; background: var(--ui-bg-elevated); border-radius: 4px; color: var(--ui-text); }
.handover-card-note p { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.handover-card-body { min-width: 0; color: var(--ui-text); font-size: 13px; overflow-wrap: anywhere; }
.handover-card :deep(.channel-schedule-text) { min-height: 36px; }
@media (max-width: 700px) {
  .handover-card :deep(.channel-schedule-detail) { padding-left: 0; }
}
</style>
