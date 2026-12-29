<script setup>
/**
 * The handover card (任务交接 / 换一批接手, #40449 §三, #42822): one folded line between messages using the
 * ScheduleCard skeleton. For `mode === "doc"` cards it surfaces the `HANDOFF.md` attachment chip with preview and
 * download actions, kept/moved-out counts, and `host_analyzing` status; opening it shows the owner's note and the full
 * rendered Markdown body. Its `#123` links jump back to the source messages like any message body.
 */
import { computed, inject } from "vue";
import { t } from "./i18n.js";
import ScheduleCard from "./ScheduleCard.vue";

const props = defineProps({ message: { type: Object, required: true } });
const { view, bridge } = inject("discussion");

const facts = computed(() => props.message.handover || props.message.details || {});
const is_doc = computed(() => facts.value.mode === "doc" || Boolean(facts.value.attachment_id));
const host = computed(() => facts.value.host ? bridge.display_name(facts.value.host) : "");
const count = computed(() => Array.isArray(facts.value.members) ? facts.value.members.length : Number(facts.value.members) || 0);
const removed_count = computed(() => Array.isArray(facts.value.removed_ids) ? facts.value.removed_ids.length : 0);
const away_count = computed(() => Array.isArray(facts.value.away_ids) ? facts.value.away_ids.length : 0);
const out_count = computed(() => removed_count.value + away_count.value);
const cutoff = computed(() => facts.value.cutoff_id || null);
const note = computed(() => (facts.value.owner_note || "").trim());
const host_analyzing = computed(() => Boolean(facts.value.host_analyzing));

const handoff_file = computed(() => {
  const latest_id = facts.value.attachment_id ? String(facts.value.attachment_id) : "";
  const file_name = facts.value.file_name || "HANDOFF.md";
  const attachments = props.message.attachments || [];
  const exact = latest_id
    ? attachments.find(item => String(item.id) === latest_id)
    : attachments.find(item => item.file_name === file_name);
  if (exact) {
    return {
      ...exact,
      room_id: exact.room_id || props.message.room_id || view.value.room?.id || "",
      file_name: exact.file_name || file_name,
      content_type: exact.content_type || "text/markdown; charset=utf-8",
    };
  }
  if (!latest_id) return null;
  const room_id = props.message.room_id || view.value.room?.id || "";
  return {
    id: latest_id,
    room_id,
    message_id: facts.value.attachment_message_id || props.message.id,
    file_name,
    content_type: "text/markdown; charset=utf-8",
  };
});

const line = computed(() => {
  if (is_doc.value) {
    const file_name = facts.value.file_name || "HANDOFF.md";
    if (count.value && out_count.value) {
      return cutoff.value
        ? t("已生成交接文档 {file} · 保留 {kept} 人 · 移出 {out} 人 · 截至 #{until}", { file: file_name, kept: count.value, out: out_count.value, until: cutoff.value })
        : t("已生成交接文档 {file} · 保留 {kept} 人 · 移出 {out} 人", { file: file_name, kept: count.value, out: out_count.value });
    }
    if (count.value) {
      return cutoff.value
        ? t("已生成交接文档 {file} · 保留 {kept} 人 · 截至 #{until}", { file: file_name, kept: count.value, until: cutoff.value })
        : t("已生成交接文档 {file} · 保留 {kept} 人", { file: file_name, kept: count.value });
    }
    return props.message.summary || t("已生成交接文档 {file}", { file: file_name });
  }
  if (host.value && count.value) {
    return cutoff.value
      ? t("已换新一批专家接手：{host}（主持）等 {count} 人 · 交接截至 #{until}", { host: host.value, count: count.value, until: cutoff.value })
      : t("已换新一批专家接手：{host}（主持）等 {count} 人", { host: host.value, count: count.value });
  }
  return props.message.summary || t("已换新一批专家接手");
});

const body = computed(() => bridge.render_room_markdown(props.message.text || ""));

function preview_handoff() {
  if (!handoff_file.value) return;
  void bridge.execute("preview_attachment", handoff_file.value);
}

async function download_handoff() {
  const file = handoff_file.value;
  if (!file) return;
  try {
    const url = bridge.attachment_preview_download_url
      ? await bridge.attachment_preview_download_url(file, file.url)
      : await bridge.attachment_url(file, { download: true });
    if (!url) throw new Error(t("未能获取附件下载链接"));
    const link = document.createElement("a");
    link.href = url;
    link.download = file.file_name || "HANDOFF.md";
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } catch (error) {
    bridge.notify("error", error?.message || t("未能下载 {name}", { name: file.file_name || "HANDOFF.md" }));
  }
}
</script>

<template>
  <ScheduleCard :icon="is_doc ? 'i-lucide-file-text' : 'i-lucide-refresh-cw'" plain toggle-line class="handover-card" :label="is_doc ? t('交接文档') : t('交接卡片')" :title="line" :toggle-label="t('展开或收起交接内容')">
    <template #text>
      <span class="handover-card-line">{{ line }}</span>
      <UBadge v-if="host_analyzing" size="xs" color="info" variant="soft" class="handover-card-badge">{{ t("主持人分析中…") }}</UBadge>
      <UBadge v-if="note" size="xs" color="neutral" variant="soft" class="handover-card-badge">{{ t("含房主嘱咐") }}</UBadge>
    </template>
    <template #actions>
      <div v-if="handoff_file" class="handover-file-actions" @click.stop>
        <UButton size="xs" color="neutral" variant="soft" icon="i-lucide-eye" :label="t('预览')" :title="t('预览 {name}', { name: handoff_file.file_name })" @click="preview_handoff" />
        <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-download" :aria-label="t('下载 {name}', { name: handoff_file.file_name })" :title="t('下载 {name}', { name: handoff_file.file_name })" @click="download_handoff" />
      </div>
      <span class="handover-card-id">#{{ message.id }}</span>
    </template>
    <div class="handover-card-detail">
      <div v-if="handoff_file" class="handover-file-chip">
        <UIcon name="i-lucide-file-text" class="size-4 shrink-0" />
        <strong class="handover-file-name">{{ handoff_file.file_name }}</strong>
        <span class="handover-file-meta">{{ host_analyzing ? t("初稿 · 等待主持人补充分析") : t("房间附件") }}</span>
        <div class="handover-file-chip-actions">
          <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-eye" :label="t('预览')" @click="preview_handoff" />
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-download" :label="t('下载')" @click="download_handoff" />
        </div>
      </div>
      <div v-if="note" class="handover-card-note"><strong>{{ t("房主嘱咐") }}</strong><p>{{ note }}</p></div>
      <div class="markdown-body handover-card-body" v-html="body"></div>
    </div>
  </ScheduleCard>
</template>

<style scoped>
.handover-card-line { overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
.handover-card-badge { margin-inline-start: 6px; vertical-align: 1px; }
.handover-card-id { color: var(--ui-text-dimmed); font-size: 11px; font-variant-numeric: tabular-nums; }
.handover-file-actions { display: inline-flex; align-items: center; gap: 2px; }
.handover-card-detail { display: grid; gap: 10px; min-width: 0; }
.handover-file-chip { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 8px; background: var(--ui-bg-elevated); }
.handover-file-name { font-size: 13px; color: var(--ui-text-highlighted); }
.handover-file-meta { flex: 1 1 120px; font-size: 12px; color: var(--ui-text-muted); }
.handover-file-chip-actions { display: inline-flex; align-items: center; gap: 4px; }
.handover-card-note { border-inline-start: 3px solid var(--ui-warning); padding: 8px 12px; background: var(--ui-bg-elevated); border-radius: 4px; color: var(--ui-text); }
.handover-card-note p { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.handover-card-body { min-width: 0; color: var(--ui-text); font-size: 13px; overflow-wrap: anywhere; }
.handover-card :deep(.channel-schedule-text) { min-height: 36px; }
@media (max-width: 700px) {
  .handover-card :deep(.channel-schedule-detail) { padding-left: 0; }
}
</style>
