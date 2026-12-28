<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { file_preview, put_visual_result } from "./file-preview.js";
import { INLINE_VISUAL_SANDBOX, VISUAL_RESULT_LIMIT, inline_visual_document, inline_visual_height, inline_visual_input, inline_visual_theme, observe_inline_visual, observe_visual_theme, remember_visual_height, remembered_visual_height, send_visual_theme, visual_result } from "./inline-visual.js";
import { attach_inline_visual, detach_inline_visual, find_inline_visual_entry, hash_inline_visual, sync_inline_visual_entry } from "./inline-visual-pool.js";
import PreviewLoading from "./loading/PreviewLoading.vue";
import { t } from "./i18n.js";

const props = defineProps({ visual: { type: Object, required: true } });
const notify = inject("discussion", null)?.bridge?.notify;
// A panel that submits in a loop only keeps replacing its own quote; the notice is shown at most this often.
const RESULT_NOTICE_INTERVAL_MS = 1500;
let last_result_notice = 0;
const panel = ref(null), slot = ref(null);
const pool_entry = ref(null);
const frame = computed(() => pool_entry.value?.el || null);
const visible = ref(false);
const hovered = ref(false);
// The opaque frame may not get a leave when the pointer moves directly into the parent.
watch(hovered, (inside, previous, on_cleanup) => {
  if (!inside) return;
  const clear = () => { hovered.value = false; };
  document.addEventListener("pointerover", clear, true);
  on_cleanup(() => document.removeEventListener("pointerover", clear, true));
});
const srcdoc = computed(() => inline_visual_document(props.visual.source, true, { submit: file_preview.visual_results }));
const entry_key = computed(() => `${props.visual.id}:${hash_inline_visual(srcdoc.value)}`);

/** Take a panel's result into the composer as a quote; the reader still reviews and sends it. */
function receive_result(event) {
  const result = file_preview.visual_results ? visual_result(event, frame.value?.contentWindow) : null;
  if (!result) return false;
  const now = Date.now(), quiet = now - last_result_notice < RESULT_NOTICE_INTERVAL_MS;
  if (!quiet) last_result_notice = now;
  if (result.error) {
    if (!quiet) notify?.("warning", t('可视化提交的内容超过 {value1} 字，没有放进输入框。', { value1: VISUAL_RESULT_LIMIT }));
    return true;
  }
  const outcome = put_visual_result(props.visual, result.text);
  if (!quiet) notify?.("info", outcome === "added" ? t('已放到输入框上方，确认后发送。') : t('已更新输入框上方的可视化结果。'));
  return true;
}
const height = ref(remembered_visual_height(props.visual));
// The frame stays hidden behind the loading placeholder until its document is in: an empty frame shows as a white box.
const shown = ref(false);
let stop_observing, transcript, pending_height = null, active_key = "";

const owner = {
  get_slot: () => slot.value,
  get_transcript: () => transcript,
  on_load: () => {
    shown.value = true;
    nextTick(send_theme);
  },
};

function attach_entry(key) {
  if (active_key === key && pool_entry.value) return;
  if (active_key) detach_inline_visual(active_key, owner);
  active_key = key;
  shown.value = false;
  pool_entry.value = attach_inline_visual({
    key,
    visual_id: props.visual.id,
    srcdoc: srcdoc.value,
    title: props.visual.name,
    sandbox: INLINE_VISUAL_SANDBOX,
    height: height.value,
  }, owner);
}

watch(entry_key, (next_key) => {
  if (visible.value && next_key !== active_key) attach_entry(next_key);
});

function send_theme() {
  if (frame.value && panel.value) send_visual_theme(frame.value.contentWindow, inline_visual_theme(panel.value));
}

function apply_height() {
  if (pending_height === null) return;
  height.value = pending_height;
  remember_visual_height(props.visual, pending_height);
  pending_height = null;
  if (pool_entry.value) nextTick(() => pool_entry.value && sync_inline_visual_entry(pool_entry.value));
}

function receive_height(event) {
  if (receive_result(event)) return;
  if (frame.value && event.source === frame.value.contentWindow && typeof event.data?.codiscuss_visual_hover === "boolean") {
    hovered.value = event.data.codiscuss_visual_hover;
    return;
  }
  const input = inline_visual_input(event, frame.value?.contentWindow);
  if (input) {
    panel.value?.dispatchEvent(new CustomEvent("codiscuss-visual-input", { bubbles: true, detail: input }));
    return;
  }
  const measured = inline_visual_height(event, frame.value?.contentWindow);
  if (measured === null) return;
  pending_height = measured;
  if (!transcript?.hasAttribute("data-reader-scrolling")) apply_height();
}

watch(frame, (element, previous, on_cleanup) => {
  if (element) on_cleanup(observe_visual_theme(send_theme));
});

onMounted(() => {
  transcript = panel.value.closest(".channel-transcript");
  transcript?.addEventListener("reader-settled", apply_height);
  window.addEventListener("message", receive_height);
  // If this visual is still warm in the pool (e.g. switching back to a room), re-attach immediately without waiting.
  if (find_inline_visual_entry(entry_key.value)) {
    visible.value = true;
    attach_entry(entry_key.value);
    return;
  }
  // Once shown the frame stays mounted: a remounted frame paints blank until its document renders, which flickers while scrolling.
  stop_observing = observe_inline_visual(panel.value, (in_view) => {
    if (!in_view) return;
    visible.value = true;
    attach_entry(entry_key.value);
    stop_observing?.();
    stop_observing = null;
  });
});
onBeforeUnmount(() => {
  stop_observing?.();
  if (active_key) {
    detach_inline_visual(active_key, owner);
    active_key = "";
  }
  pool_entry.value = null;
  transcript?.removeEventListener("reader-settled", apply_height);
  window.removeEventListener("message", receive_height);
});
</script>

<template>
  <div ref="panel" class="channel-inline-html" :class="{ 'is-hovered': hovered }" :style="{ '--inline-html-height': height + 'px' }">
    <div ref="slot" class="channel-inline-html-slot"></div>
    <PreviewLoading v-if="visible && !shown" class="channel-inline-html-loading" :label="t('正在加载交互式可视化…')" />
  </div>
</template>
