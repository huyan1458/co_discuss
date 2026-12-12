<script setup>
/**
 * The room's message box in visitor mode (B2 §0.6): the same box as a room's, sending one message to the room shown;
 * writing “@” and a member's name calls that member. The line under it says why it cannot send, or what a message costs.
 */
import { computed } from "vue";
import { ENTER_SENDS } from "../enter-sends.js";
import { t } from "../i18n.js";
import { format_duration } from "../LimitPicker.vue";
import { quota_line } from "./order-session.js";

const props = defineProps({ session: { type: Object, required: true }, roomId: { type: String, default: "" } });
const { drafts, notice, sending, quota } = props.session;
const draft = computed({ get: () => drafts[props.roomId] || "", set: (value) => props.session.set_draft(props.roomId, value) });
const reason = computed(() => props.session.blocked_reason(props.roomId));
const members = computed(() => props.session.details.value.get(props.roomId)?.room?.members || []);
const hint = computed(() => notice.value || reason.value || (quota.value?.mode === "count" ? t("每发一条扣一条，打招呼也算。") : ""));
const can_send = computed(() => !reason.value && Boolean(draft.value.trim()));
// Below 1200px the page header hides its context line, so the balance shows here instead (it updates as the room is read).
const balance = computed(() => quota_line(props.session, props.session.rooms.value.find((room) => room.id === props.roomId),
  (minutes) => format_duration(minutes, { days: true })));

function submit() {
  if (!can_send.value) return;
  const text = draft.value;
  const mentions = members.value.filter((member) => text.includes(`@${member.label}`)).map((member) => member.id);
  props.session.post(props.roomId, text, mentions);
}
</script>

<template>
  <div class="channel-composer-column order-composer">
    <UChatPrompt v-model="draft" :submit-on-enter="ENTER_SENDS" :enterkeyhint="ENTER_SENDS ? 'send' : 'enter'" :autofocus="false" :rows="1" :maxrows="8"
      :disabled="Boolean(reason) && !sending.has(roomId)" :placeholder="t('发消息，写 @成员名 可以点名')" :aria-label="t('留言正文')" variant="outline" color="neutral" class="channel-composer"
      :ui="{ base: 'channel-editor', footer: 'channel-composer-footer' }" @submit="submit">
      <template #footer>
        <span class="channel-share-stamp order-composer-hint" role="status"><span v-if="balance && !reason && !notice" class="order-composer-balance">{{ balance }}<template v-if="hint"> · </template></span>{{ hint }}</span>
        <UButton type="submit" icon="i-lucide-arrow-up" color="neutral" size="sm" class="channel-primary-button channel-round-button channel-send"
          :aria-label="t('发送')" :title="reason || undefined" :loading="sending.has(roomId)" :disabled="!can_send" />
      </template>
    </UChatPrompt>
  </div>
</template>

<style scoped>
.order-composer-balance { display: none; }
@media (max-width: 1199px) { .order-composer-balance { display: inline; white-space: pre; } }
.order-composer-hint { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 640px) { .order-composer-hint { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; } }
</style>
