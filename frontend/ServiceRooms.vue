<script setup>
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";

defineProps({ rooms: Array, showCode: Boolean });
defineEmits(["watch-room"]);
// A service room's state in the owner's list (`order-room-list`, B2 §0.4): working, queued behind the one that works,
// idle, or archived after a quiet spell.
const ROOM_STATES = { working: ["success", t("在干活")], queued: ["warning", t("排队中")], idle: ["neutral", t("空闲")], archived: ["neutral", t("已存档")] };
const time_text = (value) => value ? format_datetime(value, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
</script>

<template>
  <ul class="order-link-rooms">
    <li v-for="room in rooms" :key="room.room_id">
      <button type="button" class="order-link-room" :title="t('进房旁观')" @click="$emit('watch-room', room)">
        <span class="order-link-row-main"><strong>{{ room.title || t("新房间") }}</strong><small v-if="showCode">{{ room.note || t("未备注") }} · …{{ room.code_tail }}</small><small>{{ t("最近活动 {time}", { time: time_text(room.last_activity_at) }) }}</small></span>
        <UBadge class="shrink-0 whitespace-nowrap" v-if="room.connected === false" size="sm" variant="soft" color="neutral" :title="t('访客已不能进这间房，记录保留')">{{ t("已断开") }}</UBadge>
        <UBadge class="shrink-0 whitespace-nowrap" size="sm" variant="soft" :color="ROOM_STATES[room.state]?.[0] || 'neutral'">{{ ROOM_STATES[room.state]?.[1] || room.state }}</UBadge>
        <UIcon name="i-lucide-chevron-right" class="order-link-room-go" />
      </button>
    </li>
  </ul>
</template>

<style scoped>
.order-link-row-main { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.order-link-row-main strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 500; }
.order-link-rooms { display: grid; gap: 2px; margin: 0 0 6px; padding: 0; list-style: none; }
.order-link-room { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; border-radius: 6px; text-align: left; }
.order-link-room:hover { background: var(--ui-bg-elevated); }
.order-link-room-go { flex-shrink: 0; color: var(--ui-text-dimmed); }
.order-link-row-main { overflow-wrap: anywhere; }
.order-link-row-main small { font-size: 12px; color: var(--ui-text-muted); }
</style>
