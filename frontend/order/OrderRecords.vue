<script setup>
/**
 * The room list in visitor mode (B2 §0.3, §0.6): “新开房间” where a room list has “新建房间”, then the rooms this code
 * opened, newest activity first, each with its state and last activity, and at the foot the code in use, the records to
 * download, another code and the page language.
 */
import { computed } from "vue";
import { compact_datetime } from "../timezone.js";
import { t } from "../i18n.js";
import OrderLocale from "./OrderLocale.vue";

const props = defineProps({ session: { type: Object, required: true }, active: { type: String, default: "" } });
const emit = defineEmits(["select", "create", "forget"]);
const { rooms, code, creating } = props.session;
const STATE_LABELS = { running: t("工作中"), queued: t("排队中"), idle: t("空闲") };
const lamp = (room) => room.state === "running" ? "running" : room.state === "queued" ? "awaiting" : "";
const code_tail = computed(() => code.value ? t("使用码尾号 {tail}", { tail: code.value.slice(-4) }) : "");
const create_reason = computed(() => creating.value ? t("正在新开…") : props.session.blocked_reason(""));

/** Every message read so far of every room, as one JSON file. */
function download_all() {
  const details = props.session.details.value;
  const data = rooms.value.map((room) => ({ ...room, messages: details.get(room.id)?.messages || [] }));
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = "records.json"; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
</script>

<template>
  <nav class="channel-fixed-tools order-tools" :aria-label="t('常用入口')">
    <UTooltip :text="create_reason" :disabled="!create_reason">
      <button type="button" class="channel-nav-item channel-nav-create" :disabled="!code || Boolean(create_reason)" @click="emit('create')">
        <span class="channel-nav-create-icon" aria-hidden="true"><UIcon name="i-lucide-plus" /></span><span>{{ t("新开房间") }}</span>
      </button>
    </UTooltip>
  </nav>
  <div class="channel-sidebar-content">
    <p class="order-records-heading">{{ t("我的房间") }}</p>
    <nav class="channel-room-list order-room-list" :aria-label="t('我的房间')">
      <div v-for="room in rooms" :key="room.id" class="channel-room-row" :class="{ active: room.id === active }">
        <span aria-hidden="true"></span>
        <div class="channel-room-content">
          <button type="button" class="channel-room-select" :title="room.title || t('新房间')" :aria-current="room.id === active ? 'page' : undefined" @click="emit('select', room.id)">
            <span class="channel-room-name"><span>{{ room.title || t("新房间") }}</span></span>
            <small class="channel-room-time channel-room-attention order-room-meta" :data-attention="lamp(room) || undefined" :data-running="room.state === 'running' || undefined" :title="STATE_LABELS[room.state]">
              <span class="order-room-state" :data-state="room.state">{{ STATE_LABELS[room.state] || STATE_LABELS.idle }}</span>
              <span>{{ compact_datetime(room.last_activity_at || room.created_at) }}</span><span class="channel-room-dot" aria-hidden="true" />
            </small>
          </button>
        </div>
      </div>
      <p v-if="!rooms.length" class="order-records-empty">{{ code ? t("还没有房间。") : t("输入使用码后，这里列出你开的房间。") }}</p>
    </nav>
  </div>
  <footer class="channel-sidebar-footer order-records-foot">
    <div v-if="code" class="order-records-code">
      <span class="order-code"><UIcon name="i-lucide-key-round" class="shrink-0" /><span class="order-code-text">{{ code_tail }}</span></span>
      <UTooltip v-if="rooms.length" :text="t('下载全部记录')"><UButton icon="i-lucide-download" color="neutral" variant="ghost" size="sm" class="channel-icon-button" :aria-label="t('下载全部记录')" @click="download_all" /></UTooltip>
      <UButton :label="t('换一个码')" color="neutral" variant="ghost" size="sm" @click="emit('forget')" />
    </div>
    <OrderLocale :session="session" />
  </footer>
</template>

<style scoped>
.order-tools .channel-nav-item { display: flex; align-items: center; gap: 10px; width: 100%; height: 32px; padding: 0 8px; border-radius: 8px; color: var(--ui-text-toned); font-size: var(--channel-nav-text); text-align: left; }
.order-tools .channel-nav-item.active { background: var(--channel-ghost-active); color: var(--ui-text-highlighted); }
.order-tools .channel-nav-item:disabled { opacity: .5; }
.order-tools > * { width: 100%; }
.order-tools { display: grid; flex-shrink: 0; padding: 10px 8px 6px; border-bottom: 1px solid var(--channel-line); }
.order-records-heading { margin: 12px 16px 4px; color: var(--ui-text-dimmed); font-size: var(--channel-nav-meta); font-weight: 600; }
.order-records-empty { margin: 4px 8px; color: var(--ui-text-dimmed); font-size: 12px; }
.order-records-foot { flex-direction: column; align-items: stretch; gap: 4px; }
.order-records-code { display: flex; align-items: center; gap: 4px; }
.order-records-foot > .order-locale { align-self: flex-start; }
.order-code-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* Name on the first line, state and last activity under it: both stay readable in the narrow list, and stay on hover
   since a visitor's rows have no actions to make room for. */
.order-room-list .channel-room-select { flex-direction: column; align-items: stretch; gap: 2px; padding: 6px 4px; }
.order-room-list .channel-room-row .channel-room-time.order-room-meta { display: flex; align-items: center; margin-left: 0; padding-left: 0; }
.order-room-state { margin-right: 6px; }
.order-room-state[data-state="running"] { color: var(--ui-success); }
.order-room-state[data-state="queued"] { color: var(--ui-warning); }
.order-code { display: inline-flex; flex: 1; align-items: center; gap: 6px; min-width: 0; color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; }
</style>
