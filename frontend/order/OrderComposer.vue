<script setup>
/**
 * The room's message box in visitor mode (B2 §0.6): the same box as a room's, sending one message to the room shown;
 * writing “@” and a member's name calls that member. Files can be added by the paperclip, dropped on the box or pasted;
 * each uploads at once and shows its progress above the text (B2 §0.6a item 2). The line under it says why it cannot
 * send, or what a message costs.
 */
import { computed, inject, ref } from "vue";
import { ENTER_SENDS } from "../enter-sends.js";
import { t } from "../i18n.js";
import { UPLOAD_FILES_PER_MESSAGE } from "./order-session.js";

const props = defineProps({ session: { type: Object, required: true }, roomId: { type: String, default: "" } });
const { drafts, notice, sending, quota, uploads } = props.session;
const draft = computed({ get: () => drafts[props.roomId] || "", set: (value) => props.session.set_draft(props.roomId, value) });
const reason = computed(() => props.session.blocked_reason(props.roomId));
const members = computed(() => props.session.details.value.get(props.roomId)?.room?.members || []);
const files = computed(() => uploads[props.roomId] || []);
const uploading = computed(() => files.value.some((item) => item.state === "uploading"));
const failed = computed(() => files.value.some((item) => item.state === "failed"));
// Files may be added whenever a message could be sent; a message on its way does not stop the next one's files.
const attach_reason = computed(() => sending.value.has(props.roomId) ? "" : reason.value);
const file_notice = ref("");
const hint = computed(() => file_notice.value || notice.value || reason.value || (uploading.value ? t("附件上传完才能发送。")
  : failed.value ? t("有附件没传上，移除后才能发送。") : quota.value?.mode === "count" ? t("每发一条扣一条，打招呼也算。") : ""));
const can_send = computed(() => !reason.value && !uploading.value && !failed.value && Boolean(draft.value.trim() || files.value.length));
const picker = ref(null);
const dragging = ref(false);

function add(list) {
  const picked = [...(list || [])];
  if (!picked.length || attach_reason.value) return;
  file_notice.value = props.session.add_files(props.roomId, picked);
}
function picked(event) {
  add(event.target.files);
  event.target.value = "";
}
function dropped(event) {
  dragging.value = false;
  add(event.dataTransfer?.files);
}
function pasted(event) {
  const list = event.clipboardData?.files;
  if (!list?.length) return;
  event.preventDefault();
  add(list);
}
function remove(key) {
  file_notice.value = "";
  props.session.remove_file(props.roomId, key);
}
// Sizes in the units of the message's file cards: the one formatter in web/app.js.
const { bridge } = inject("discussion");
const file_size = (size) => bridge.attachment_size(size);
const percent = (item) => item.size ? Math.min(100, Math.round((item.sent / item.size) * 100)) : 100;

async function submit() {
  if (!can_send.value) return;
  const text = draft.value;
  const mentions = members.value.filter((member) => text.includes(`@${member.label}`)).map((member) => member.id);
  file_notice.value = "";
  props.session.post(props.roomId, text, mentions);
}
</script>

<template>
  <div class="channel-composer-column order-composer" :class="{ 'is-dragging': dragging }" @dragover.prevent="dragging = !attach_reason"
    @dragleave.self="dragging = false" @drop.prevent="dropped" @paste="pasted">
    <UChatPrompt v-model="draft" :submit-on-enter="ENTER_SENDS" :enterkeyhint="ENTER_SENDS ? 'send' : 'enter'" :autofocus="false" :rows="1" :maxrows="8"
      :disabled="Boolean(reason) && !sending.has(roomId)" :placeholder="t('发消息，写 @成员名 可以点名')" :aria-label="t('留言正文')" variant="outline" color="neutral" class="channel-composer"
      :ui="{ base: 'channel-editor', footer: 'channel-composer-footer' }" @submit="submit">
      <template v-if="files.length" #header>
        <ul class="order-files" :aria-label="t('附件')">
          <li v-for="item in files" :key="item.key" class="order-file" :data-state="item.state" :title="item.error || item.name">
            <UIcon :name="item.state === 'failed' ? 'i-lucide-file-x' : 'i-lucide-file'" class="order-file-icon" />
            <span class="order-file-text">
              <span class="order-file-name">{{ item.name }}</span>
              <small class="order-file-meta">{{ item.state === "failed" ? t("没传上") : item.state === "uploading" ? t("{size} · 上传中 {percent}%", { size: file_size(item.size), percent: percent(item) }) : file_size(item.size) }}</small>
            </span>
            <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="xs" class="order-file-remove" :aria-label="t('移除 {name}', { name: item.name })" @click="remove(item.key)" />
            <span v-if="item.state === 'uploading'" class="order-file-progress" :style="{ width: `${percent(item)}%` }" aria-hidden="true" />
          </li>
        </ul>
      </template>
      <template #footer>
        <input ref="picker" type="file" multiple hidden @change="picked">
        <UTooltip :text="attach_reason || t('添加附件')">
          <UButton icon="i-lucide-paperclip" color="neutral" variant="ghost" size="sm" class="channel-icon-button" :aria-label="t('添加附件')"
            :disabled="Boolean(attach_reason) || files.length >= UPLOAD_FILES_PER_MESSAGE" @click="picker?.click()" />
        </UTooltip>
        <span class="channel-share-stamp order-composer-hint" role="status">{{ hint }}</span>
        <UButton type="submit" icon="i-lucide-arrow-up" color="neutral" size="sm" class="channel-primary-button channel-round-button channel-send"
          :aria-label="t('发送')" :title="reason || undefined" :loading="sending.has(roomId)" :disabled="!can_send" />
      </template>
    </UChatPrompt>
  </div>
</template>

<style scoped>
.order-composer-hint { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.order-composer.is-dragging :deep(.channel-composer) { outline: 2px dashed var(--ui-primary); outline-offset: 2px; }
.order-files { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
.order-file { position: relative; display: flex; align-items: center; gap: 8px; width: 220px; max-width: 100%; padding: 6px 4px 6px 10px; overflow: hidden;
  border: 1px solid var(--ui-border); border-radius: 8px; background: var(--ui-bg-elevated); }
.order-file[data-state="failed"] { border-color: var(--ui-error); }
.order-file-icon { flex-shrink: 0; color: var(--ui-text-muted); }
.order-file[data-state="failed"] .order-file-icon { color: var(--ui-error); }
.order-file-text { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.order-file-name { overflow: hidden; color: var(--ui-text); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.order-file-meta { color: var(--ui-text-dimmed); font-size: 11px; font-variant-numeric: tabular-nums; }
.order-file[data-state="failed"] .order-file-meta { color: var(--ui-error); }
.order-file-remove { flex-shrink: 0; }
.order-file-progress { position: absolute; left: 0; bottom: 0; height: 2px; background: var(--ui-primary); transition: width .2s; }
@media (max-width: 640px) {
  .order-composer-hint { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
  .order-file { width: calc(50% - 4px); }
}
</style>
