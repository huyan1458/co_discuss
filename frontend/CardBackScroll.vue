<script setup>
import { onBeforeUnmount, onMounted, ref } from "vue";

const MIN_THUMB_HEIGHT = 18;
const SCROLL_HIDE_DELAY = 650;
const body = ref(null), content = ref(null);
const thumb_height = ref(0), thumb_top = ref(0), has_more = ref(false);
const scrolling = ref(false), dragging = ref(false);
let observer, scroll_timer, drag;

/** Match the floating indicator to the native scroll position. */
function measure() {
  const { clientHeight, scrollHeight, scrollTop } = body.value;
  const range = scrollHeight - clientHeight;
  thumb_height.value = clientHeight && range > 0
    ? Math.min(clientHeight, Math.max(MIN_THUMB_HEIGHT, clientHeight * clientHeight / scrollHeight)) : 0;
  const progress = range > 0 ? Math.min(1, Math.max(0, scrollTop / range)) : 0;
  thumb_top.value = (clientHeight - thumb_height.value) * progress;
  has_more.value = clientHeight > 0 && range - scrollTop > 1;
}

/** Keep the thumb visible briefly during native wheel, keyboard, or touch scrolling. */
function on_scroll() {
  measure();
  scrolling.value = true;
  clearTimeout(scroll_timer);
  scroll_timer = setTimeout(() => { scrolling.value = false; }, SCROLL_HIDE_DELAY);
}

/** Convert a captured pointer's movement into native scroll, including on a zoomed canvas. */
function start_drag(event) {
  if (event.button !== 0 || drag) return;
  const { clientHeight, scrollHeight, scrollTop } = body.value;
  const scale = body.value.getBoundingClientRect().height / clientHeight;
  const travel = (clientHeight - thumb_height.value) * scale;
  if (travel <= 0) return;
  drag = { id: event.pointerId, y: event.clientY, top: scrollTop, ratio: (scrollHeight - clientHeight) / travel };
  event.currentTarget.setPointerCapture(event.pointerId);
  dragging.value = true;
}

function move_drag(event) {
  if (drag?.id === event.pointerId) body.value.scrollTop = drag.top + (event.clientY - drag.y) * drag.ratio;
}

function end_drag(event) {
  if (drag?.id !== event.pointerId) return;
  drag = null;
  dragging.value = false;
}

onMounted(() => {
  observer = new ResizeObserver(measure);
  observer.observe(body.value);
  observer.observe(content.value);
  measure();
});
onBeforeUnmount(() => {
  observer.disconnect();
  clearTimeout(scroll_timer);
});
</script>

<template>
  <div class="expert-card-back-scroll nowheel nopan nodrag" :class="{ 'is-scrolling': scrolling, 'is-dragging': dragging }">
    <div ref="body" class="expert-card-back-body nowheel nopan nodrag" :class="{ 'has-more-below': has_more }" tabindex="0" @scroll.passive="on_scroll">
      <div ref="content" class="expert-card-back-content"><slot /></div>
    </div>
    <div v-if="thumb_height" class="card-scroll-rail" aria-hidden="true">
      <div class="card-scroll-handle nowheel nopan nodrag" :style="{ top: thumb_top + 'px', height: thumb_height + 'px' }"
        @pointerdown.stop.prevent="start_drag" @pointermove.stop="move_drag"
        @pointerup.stop="end_drag" @pointercancel.stop="end_drag" @lostpointercapture="end_drag" />
    </div>
  </div>
</template>

<style scoped>
.expert-card-back-scroll { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); flex: 1; min-height: 0; min-width: 0; }
.expert-card-back-body, .card-scroll-rail { grid-area: 1 / 1; }
.expert-card-back-body { min-width: 0; min-height: 0; padding: 2px; overflow: hidden auto; scrollbar-width: none; }
.expert-card-back-body::-webkit-scrollbar { display: none; }
.expert-card-back-body:focus-visible { outline: 1px solid var(--ui-border-accented); outline-offset: -1px; }
.expert-card-back-content { display: flex; flex-direction: column; gap: 10px; }
.expert-card-back-body.has-more-below { mask-image: linear-gradient(#000 calc(100% - 12px), transparent); }
.card-scroll-rail { justify-self: end; position: relative; width: 12px; margin-inline-end: -12px; pointer-events: none; }
.card-scroll-handle { position: absolute; inset-inline: 0; opacity: 0; pointer-events: none; touch-action: none; cursor: ns-resize; }
.card-scroll-handle::after { content: ""; position: absolute; inset-block: 0; inset-inline-end: 4px; width: 3px; border-radius: 99px; background: color-mix(in srgb, var(--ui-text-dimmed) 45%, transparent); }
.expert-card-back-scroll:is(:focus-within, .is-scrolling, .is-dragging) .card-scroll-handle { opacity: 1; pointer-events: auto; }
@media (hover: hover) {
  .expert-card-back-scroll:hover .card-scroll-handle { opacity: 1; pointer-events: auto; }
}
</style>
