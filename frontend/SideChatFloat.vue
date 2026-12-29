<script setup>
/**
 * Independent floating capsule to reopen the current or most recent side chat after switching away
 * (e.g. back to the messages tab on phones or closing the split pane on desktop).
 * Matches FilePreview.vue's `.file-float` visual language while keeping completely separate state,
 * position persistence, and close behavior.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";
import {
  dismiss_side_chat_float,
  load_side_chats,
  open_side_chat,
  side_chat_float_target,
  side_chat_session,
  side_chat_tab_title,
  side_room_key,
} from "./side-chat.js";

const FLOAT_POS_KEY = "ai-codiscuss-side-chat-float-pos";
const FLOAT_HEIGHT = 40;
const EDGE_MARGIN = 12;
const DEFAULT_TOP_OFFSET = 52;
const DRAG_THRESHOLD_PX = 5;

const props = defineProps({
  paneVisible: { type: Boolean, default: false },
});

const { view, bridge, act } = inject("discussion");

const room_id = computed(() => view.value.room?.id || "");
const room_key = computed(() => side_room_key(view.value));
const session = computed(() => side_chat_session(room_key.value));
const float_target = computed(() => side_chat_float_target(session.value, {
  is_share: Boolean(view.value.share),
  pane_visible: props.paneVisible,
}));

const capsule_label = computed(() => {
  const target = float_target.value;
  if (!target) return "";
  const chat = target.chat;
  const title = (chat?.parent_member_label || "").trim();
  if (title) return title;
  if (chat?.parent_member_id) {
    const member = (view.value.room?.free?.members || []).find((item) => item.id === chat.parent_member_id);
    if (member) return bridge.display_name(member.name);
  }
  return side_chat_tab_title(chat, t);
});

const pos = ref(load_pos());
const dragging = ref(false);
let drag_state = null;
let suppress_click = false;

function default_top() {
  const base = typeof window !== "undefined" ? Math.round(window.innerHeight * 0.62) : 420;
  return clamp_top(base + DEFAULT_TOP_OFFSET);
}

function clamp_top(value) {
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  return Math.max(EDGE_MARGIN + 48, Math.min(vh - FLOAT_HEIGHT - EDGE_MARGIN, Math.round(value)));
}

function load_pos() {
  try {
    const saved = JSON.parse(localStorage.getItem(FLOAT_POS_KEY) || "null");
    if (saved && (saved.side === "left" || saved.side === "right") && Number.isFinite(saved.top)) {
      return { side: saved.side, top: clamp_top(saved.top) };
    }
  } catch { /* fall back to default */ }
  return { side: "right", top: default_top() };
}

function save_pos() {
  try {
    localStorage.setItem(FLOAT_POS_KEY, JSON.stringify({ side: pos.value.side, top: pos.value.top }));
  } catch { /* keep in memory only */ }
}

const float_style = computed(() => {
  const base = { top: `${pos.value.top}px`, zIndex: 44 };
  if (dragging.value && drag_state) {
    return { ...base, left: `${drag_state.left}px`, right: "auto" };
  }
  return pos.value.side === "right" ? { ...base, right: "0" } : { ...base, left: "0" };
});

function on_pointer_down(event) {
  if (event.button !== 0 || event.target.closest?.(".side-chat-float-close")) return;
  const el = event.currentTarget;
  const rect = el.getBoundingClientRect();
  drag_state = {
    pointer: event.pointerId,
    start_x: event.clientX,
    start_y: event.clientY,
    origin_top: rect.top,
    origin_left: rect.left,
    width: rect.width,
    left: rect.left,
    moved: false,
  };
  el.setPointerCapture?.(event.pointerId);
}

function on_pointer_move(event) {
  if (!drag_state || drag_state.pointer !== event.pointerId) return;
  const dx = event.clientX - drag_state.start_x;
  const dy = event.clientY - drag_state.start_y;
  if (!drag_state.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
  drag_state.moved = true;
  dragging.value = true;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1000;
  drag_state.left = Math.max(EDGE_MARGIN, Math.min(vw - drag_state.width - EDGE_MARGIN, drag_state.origin_left + dx));
  pos.value = { ...pos.value, top: clamp_top(drag_state.origin_top + dy) };
}

function on_pointer_up(event) {
  if (!drag_state || drag_state.pointer !== event.pointerId) return;
  const was_moved = drag_state.moved;
  if (was_moved) {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1000;
    const center_x = drag_state.left + drag_state.width / 2;
    pos.value = { side: center_x >= vw / 2 ? "right" : "left", top: pos.value.top };
    save_pos();
    suppress_click = true;
    setTimeout(() => { suppress_click = false; }, 0);
  }
  event.currentTarget.releasePointerCapture?.(event.pointerId);
  drag_state = null;
  dragging.value = false;
}

function on_resize() {
  pos.value = { ...pos.value, top: clamp_top(pos.value.top) };
}

function handle_open() {
  if (suppress_click || !float_target.value) return;
  open_side_chat(act, { side_chat_id: float_target.value.id, view: view.value, key: room_key.value });
}

function handle_dismiss() {
  dismiss_side_chat_float({ key: room_key.value });
}

watch([room_id, room_key], ([id, key]) => {
  if (!id || view.value.share || session.value.loaded) return;
  load_side_chats(bridge, id, { key }).catch(() => {});
}, { immediate: true });

onMounted(() => window.addEventListener("resize", on_resize));
onBeforeUnmount(() => window.removeEventListener("resize", on_resize));
</script>

<template>
  <div
    v-if="float_target"
    class="side-chat-float"
    :class="{ 'is-right': pos.side === 'right', 'is-dragging': dragging }"
    :style="float_style"
    role="region"
    :aria-label="t('侧聊悬浮入口')"
    @pointerdown="on_pointer_down"
    @pointermove="on_pointer_move"
    @pointerup="on_pointer_up"
    @pointercancel="on_pointer_up"
  >
    <button
      type="button"
      class="side-chat-float-open"
      :title="t('回到侧聊：{name}', { name: capsule_label })"
      :aria-label="t('回到侧聊：{name}', { name: capsule_label })"
      @click="handle_open"
    >
      <UIcon name="i-lucide-message-square-dashed" />
      <span class="side-chat-float-name">{{ capsule_label }}</span>
      <span v-if="float_target.count > 0" class="side-chat-float-count">{{ float_target.count }}</span>
    </button>
    <button
      type="button"
      class="side-chat-float-close"
      :aria-label="t('收起侧聊悬浮胶囊')"
      :title="t('收起侧聊悬浮胶囊')"
      @click.stop="handle_dismiss"
    >
      <UIcon name="i-lucide-x" />
    </button>
  </div>
</template>

<style scoped>
.side-chat-float {
  position: fixed;
  display: flex;
  align-items: center;
  height: 40px;
  padding: 0 4px 0 12px;
  border: 1px solid var(--ui-border-accented);
  border-left: 0;
  border-radius: 0 999px 999px 0;
  background: var(--ui-bg-elevated);
  box-shadow: 0 6px 20px #0006;
  animation: side-chat-float-in 0.2s ease-out;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}
@keyframes side-chat-float-in {
  from { opacity: 0; transform: translateX(-12px); }
}
.side-chat-float.is-right {
  border-left: 1px solid var(--ui-border-accented);
  border-right: 0;
  border-radius: 999px 0 0 999px;
  animation-name: side-chat-float-in-right;
}
@keyframes side-chat-float-in-right {
  from { opacity: 0; transform: translateX(12px); }
}
.side-chat-float.is-dragging {
  border: 1px solid var(--ui-border-accented);
  border-radius: 999px;
  animation: none;
  cursor: grabbing;
}
.side-chat-float-open {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 100%;
  max-width: 190px;
  border: 0;
  background: transparent;
  font-size: 13px;
  color: var(--ui-text-highlighted);
  cursor: pointer;
  padding: 0;
}
.side-chat-float-name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.side-chat-float-count {
  flex-shrink: 0;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: var(--ui-primary);
  color: var(--ui-bg);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
}
.side-chat-float-close {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  margin-left: 2px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--ui-text-dimmed);
  cursor: pointer;
  padding: 0;
}
.side-chat-float-close > span {
  width: 14px;
  height: 14px;
}
.side-chat-float-close:hover {
  background: var(--ui-bg-accented);
  color: var(--ui-text);
}
@media (max-width: 640px) {
  .side-chat-float-name {
    max-width: 84px;
  }
}
</style>
