<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { t } from "./i18n.js";

const props = defineProps({
  file: { type: Object, default: null },
  busy: { type: Boolean, default: false },
});
const open = defineModel("open", { type: Boolean, default: false });
const emit = defineEmits(["confirm"]);

const MIN_ZOOM = 1;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.1;

const stage_el = ref(null);
const ring_el = ref(null);
const stage_diameter = ref(220);
const preview_url = ref("");
const nat_w = ref(0);
const nat_h = ref(0);
const load_error = ref("");
const zoom = ref(1);
const offset_x = ref(0);
const offset_y = ref(0);
const dragging = ref(false);
const pointers = new Map();
let pinch_distance = 0;
let pinch_center = null;
let resize_observer = null;

function revoke_url() {
  if (preview_url.value) {
    URL.revokeObjectURL(preview_url.value);
    preview_url.value = "";
  }
}

function measure_diameter() {
  const width = ring_el.value?.clientWidth;
  if (width && width > 0) stage_diameter.value = width;
}

function crop_diameter() {
  return ring_el.value?.clientWidth || stage_diameter.value || 220;
}

function base_scale() {
  const short_side = Math.min(nat_w.value, nat_h.value);
  return short_side ? stage_diameter.value / short_side : 1;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function clamp_offsets(next_x, next_y, next_zoom = zoom.value) {
  const diameter = crop_diameter();
  const scale = base_scale() * next_zoom;
  const max_x = Math.max(0, (nat_w.value * scale - diameter) / 2);
  const max_y = Math.max(0, (nat_h.value * scale - diameter) / 2);
  return { x: clamp(next_x, -max_x, max_x), y: clamp(next_y, -max_y, max_y) };
}

function set_zoom(next_zoom) {
  const clamped = clamp(Math.round(next_zoom * 100) / 100, MIN_ZOOM, MAX_ZOOM);
  const ratio = zoom.value ? clamped / zoom.value : 1;
  zoom.value = clamped;
  const clamped_pos = clamp_offsets(offset_x.value * ratio, offset_y.value * ratio, clamped);
  offset_x.value = clamped_pos.x;
  offset_y.value = clamped_pos.y;
}

function reset_view() {
  zoom.value = 1;
  offset_x.value = 0;
  offset_y.value = 0;
}

watch(() => [open.value, props.file], ([is_open, file]) => {
  pointers.clear();
  dragging.value = false;
  pinch_distance = 0;
  pinch_center = null;
  revoke_url();
  nat_w.value = 0;
  nat_h.value = 0;
  load_error.value = "";
  reset_view();
  if (!is_open || !file) return;
  if (!file.type?.startsWith("image/")) {
    load_error.value = t("请选择图片文件");
    return;
  }
  preview_url.value = URL.createObjectURL(file);
  nextTick(measure_diameter);
}, { immediate: true });

watch(ring_el, (el) => {
  resize_observer?.disconnect();
  resize_observer = null;
  if (!el) return;
  measure_diameter();
  if (typeof ResizeObserver !== "undefined") {
    resize_observer = new ResizeObserver(() => {
      measure_diameter();
      const pos = clamp_offsets(offset_x.value, offset_y.value);
      offset_x.value = pos.x;
      offset_y.value = pos.y;
    });
    resize_observer.observe(el);
  }
});

onBeforeUnmount(() => {
  resize_observer?.disconnect();
  revoke_url();
});

function on_image_load(event) {
  const img = event.target;
  nat_w.value = img.naturalWidth || 0;
  nat_h.value = img.naturalHeight || 0;
  if (!nat_w.value || !nat_h.value) {
    load_error.value = t("无法读取这张图片");
    return;
  }
  measure_diameter();
  reset_view();
}

function on_image_error() {
  load_error.value = t("无法读取这张图片");
}

const image_style = computed(() => {
  if (!nat_w.value || !nat_h.value) return {};
  const scale = base_scale() * zoom.value;
  return {
    width: `${nat_w.value * scale}px`,
    height: `${nat_h.value * scale}px`,
    transform: `translate(-50%, -50%) translate(${offset_x.value}px, ${offset_y.value}px)`,
  };
});

const ready = computed(() => Boolean(preview_url.value && nat_w.value > 0 && nat_h.value > 0 && !load_error.value));
const zoom_percent = computed(() => `${Math.round(zoom.value * 100)}%`);
const is_default = computed(() => zoom.value === 1 && Math.abs(offset_x.value) < 0.5 && Math.abs(offset_y.value) < 0.5);

function pair_metrics() {
  const [a, b] = [...pointers.values()];
  return {
    distance: Math.hypot(b.x - a.x, b.y - a.y),
    center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
  };
}

function on_pointer_down(event) {
  if (!ready.value) return;
  event.currentTarget.setPointerCapture?.(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  dragging.value = true;
  if (pointers.size === 2) {
    const metrics = pair_metrics();
    pinch_distance = metrics.distance;
    pinch_center = metrics.center;
  }
}

function on_pointer_move(event) {
  if (!pointers.has(event.pointerId) || !ready.value) return;
  const prev = pointers.get(event.pointerId);
  const next = { x: event.clientX, y: event.clientY };
  pointers.set(event.pointerId, next);
  if (pointers.size >= 2) {
    const metrics = pair_metrics();
    if (pinch_distance > 0) set_zoom(zoom.value * (metrics.distance / pinch_distance));
    if (pinch_center) {
      const moved = clamp_offsets(offset_x.value + metrics.center.x - pinch_center.x, offset_y.value + metrics.center.y - pinch_center.y);
      offset_x.value = moved.x;
      offset_y.value = moved.y;
    }
    pinch_distance = metrics.distance;
    pinch_center = metrics.center;
    return;
  }
  const moved = clamp_offsets(offset_x.value + next.x - prev.x, offset_y.value + next.y - prev.y);
  offset_x.value = moved.x;
  offset_y.value = moved.y;
}

function on_pointer_up(event) {
  pointers.delete(event.pointerId);
  if (pointers.size < 2) {
    pinch_distance = 0;
    pinch_center = null;
  }
  if (!pointers.size) dragging.value = false;
}

function on_wheel(event) {
  if (!ready.value) return;
  const delta = event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
  set_zoom(zoom.value + delta);
}

function on_keydown(event) {
  if (!ready.value) return;
  const step = event.shiftKey ? 16 : 6;
  if (event.key === "ArrowLeft") { event.preventDefault(); const pos = clamp_offsets(offset_x.value - step, offset_y.value); offset_x.value = pos.x; }
  else if (event.key === "ArrowRight") { event.preventDefault(); const pos = clamp_offsets(offset_x.value + step, offset_y.value); offset_x.value = pos.x; }
  else if (event.key === "ArrowUp") { event.preventDefault(); const pos = clamp_offsets(offset_x.value, offset_y.value - step); offset_y.value = pos.y; }
  else if (event.key === "ArrowDown") { event.preventDefault(); const pos = clamp_offsets(offset_x.value, offset_y.value + step); offset_y.value = pos.y; }
  else if (event.key === "+" || event.key === "=") { event.preventDefault(); set_zoom(zoom.value + ZOOM_STEP); }
  else if (event.key === "-") { event.preventDefault(); set_zoom(zoom.value - ZOOM_STEP); }
}

function confirm_crop() {
  if (!ready.value || props.busy) return;
  const diameter = crop_diameter();
  const total_scale = base_scale() * zoom.value;
  const disp_w = nat_w.value * total_scale;
  const disp_h = nat_h.value * total_scale;
  const sx = ((disp_w - diameter) / 2 - offset_x.value) / total_scale;
  const sy = ((disp_h - diameter) / 2 - offset_y.value) / total_scale;
  const side = diameter / total_scale;
  emit("confirm", { file: props.file, crop: { sx, sy, sw: side, sh: side } });
}
</script>

<template>
  <UModal v-model:open="open" :title="t('调整头像')" :ui="{ content: 'glass-panel studio-modal avatar-crop-modal', body: 'dialog-body' }">
    <template #body>
      <div class="avatar-crop">
        <p class="avatar-crop-hint">{{ t("拖动图片调整位置，滑动或滚轮调整缩放比例。") }}</p>
        <div ref="stage_el" class="avatar-crop-stage" :class="{ 'is-dragging': dragging, 'is-ready': ready }"
          tabindex="0" role="application" :aria-label="t('拖动调整头像位置')"
          @pointerdown="on_pointer_down" @pointermove="on_pointer_move" @pointerup="on_pointer_up" @pointercancel="on_pointer_up"
          @wheel.prevent="on_wheel" @keydown="on_keydown">
          <img v-if="preview_url && !load_error" :src="preview_url" alt="" class="avatar-crop-image" :style="image_style" draggable="false" @load="on_image_load" @error="on_image_error" />
          <p v-if="load_error" class="avatar-crop-error">{{ load_error }}</p>
          <div ref="ring_el" class="avatar-crop-ring" aria-hidden="true"></div>
        </div>
        <div class="avatar-crop-controls">
          <UButton icon="i-lucide-zoom-out" size="xs" color="neutral" variant="ghost" :aria-label="t('缩小')" :title="t('缩小')" :disabled="!ready || zoom <= MIN_ZOOM" @click="set_zoom(zoom - ZOOM_STEP)" />
          <input type="range" class="avatar-crop-slider" :min="MIN_ZOOM" :max="MAX_ZOOM" step="0.01" :value="zoom" :disabled="!ready" :aria-label="t('缩放比例')" @input="set_zoom(Number($event.target.value))" />
          <UButton icon="i-lucide-zoom-in" size="xs" color="neutral" variant="ghost" :aria-label="t('放大')" :title="t('放大')" :disabled="!ready || zoom >= MAX_ZOOM" @click="set_zoom(zoom + ZOOM_STEP)" />
          <span class="avatar-crop-zoom-value">{{ zoom_percent }}</span>
          <UButton icon="i-lucide-rotate-ccw" size="xs" color="neutral" variant="ghost" :label="t('重置')" :disabled="!ready || is_default" @click="reset_view" />
        </div>
        <div class="avatar-crop-actions">
          <UButton color="neutral" variant="ghost" size="sm" :label="t('取消')" :disabled="busy" @click="open = false" />
          <UButton class="channel-primary-button" size="sm" :label="t('应用头像')" :loading="busy" :disabled="!ready || busy" @click="confirm_crop" />
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.avatar-crop { display: grid; gap: 14px; }
.avatar-crop-hint { margin: 0; color: var(--ui-text-muted); font-size: 13px; line-height: 1.5; }
.avatar-crop-stage { position: relative; width: min(260px, 100%); aspect-ratio: 1; margin: 0 auto; overflow: hidden; border-radius: 12px; background: #141519; border: 1px solid var(--ui-border-muted); touch-action: none; user-select: none; -webkit-user-select: none; }
.avatar-crop-stage.is-ready { cursor: grab; }
.avatar-crop-stage.is-dragging { cursor: grabbing; }
.avatar-crop-stage:focus-visible { outline: 2px solid var(--ui-primary); outline-offset: 2px; }
.avatar-crop-image { position: absolute; left: 50%; top: 50%; max-width: none; max-height: none; pointer-events: none; will-change: transform; }
.avatar-crop-ring { position: absolute; left: 50%; top: 50%; width: 84.6%; height: 84.6%; transform: translate(-50%, -50%); border-radius: 50%; border: 1.5px solid rgba(255, 255, 255, 0.78); box-shadow: 0 0 0 999px rgba(0, 0, 0, 0.56); pointer-events: none; }
.avatar-crop-error { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; padding: 16px; color: var(--ui-error); font-size: 13px; text-align: center; }
.avatar-crop-controls { display: flex; align-items: center; gap: 8px; }
.avatar-crop-slider { flex: 1; min-width: 0; accent-color: var(--ui-primary); cursor: pointer; }
.avatar-crop-zoom-value { min-width: 3.4em; text-align: right; color: var(--ui-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.avatar-crop-actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
</style>
