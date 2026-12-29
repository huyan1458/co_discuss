<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { file_preview, put_visual_result } from "./file-preview.js";
import { INLINE_VISUAL_SANDBOX, STATIC_VISUAL_BASE_CSS, VISUAL_RESULT_LIMIT, inline_visual_document, inline_visual_height, inline_visual_input, inline_visual_theme, observe_inline_visual, observe_visual_theme, parse_static_visual, remember_visual_height, remembered_visual_height, send_visual_theme, visual_result } from "./inline-visual.js";
import PreviewLoading from "./loading/PreviewLoading.vue";
import { t } from "./i18n.js";

const props = defineProps({ visual: { type: Object, required: true } });
const notify = inject("discussion", null)?.bridge?.notify;
// A panel that submits in a loop only keeps replacing its own quote; the notice is shown at most this often.
const RESULT_NOTICE_INTERVAL_MS = 1500;
let last_result_notice = 0;
const panel = ref(null), frame = ref(null), static_host = ref(null);
const visible = ref(false);
const hovered = ref(false);
// Scriptless static visuals render natively inside an isolated Shadow DOM so iOS Safari text selection works normally.
const static_visual = computed(() => parse_static_visual(props.visual.source));
let shadow_root = null;
function apply_static_theme() {
  if (!static_host.value || !panel.value) return;
  const theme = inline_visual_theme(panel.value);
  for (const [key, value] of Object.entries(theme)) static_host.value.style.setProperty(key, value);
}
function render_static_visual() {
  const data = static_visual.value;
  if (!data || !static_host.value) return;
  shadow_root ??= static_host.value.attachShadow({ mode: "open" });
  const base_css = document.createElement("style");
  base_css.textContent = STATIC_VISUAL_BASE_CSS;
  const extra_css = data.styles.length ? document.createElement("style") : null;
  if (extra_css) extra_css.textContent = data.styles.join("\n");
  const wrapper = document.createElement("div");
  wrapper.innerHTML = data.html;
  shadow_root.replaceChildren(base_css, ...(extra_css ? [extra_css] : []), wrapper);
  apply_static_theme();
}
watch([static_visual, static_host], render_static_visual, { flush: "post" });
watch(static_host, (element, previous, on_cleanup) => {
  if (element) on_cleanup(observe_visual_theme(apply_static_theme));
});
// The opaque frame may not get a leave when the pointer moves directly into the parent.
watch(hovered, (inside, previous, on_cleanup) => {
  if (!inside) return;
  const clear = () => { hovered.value = false; };
  document.addEventListener("pointerover", clear, true);
  on_cleanup(() => document.removeEventListener("pointerover", clear, true));
});
const srcdoc = computed(() => static_visual.value ? "" : inline_visual_document(props.visual.source, true, { submit: file_preview.visual_results }));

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
// Keep the loading placeholder over the frame until its first valid height arrives (or a short fallback),
// so the user never sees a blank flash or a 220px -> full-height jump.
const shown = ref(false);
let loaded = false, has_height = false, reveal_timer = 0;
function clear_reveal() {
  if (reveal_timer) { window.clearTimeout(reveal_timer); reveal_timer = 0; }
}
function finish_reveal() {
  clear_reveal();
  shown.value = true;
}
watch(srcdoc, () => {
  clear_reveal();
  loaded = false;
  has_height = false;
  shown.value = false;
});
let stop_observing, transcript, pending_height = null;

function frame_loaded() {
  loaded = true;
  send_theme();
  if (has_height) finish_reveal();
  else if (!reveal_timer) reveal_timer = window.setTimeout(finish_reveal, 600);
}

function send_theme() {
  if (frame.value && panel.value) send_visual_theme(frame.value.contentWindow, inline_visual_theme(panel.value));
}

function apply_height() {
  if (pending_height === null) return;
  has_height = true;
  height.value = pending_height;
  remember_visual_height(props.visual, pending_height);
  pending_height = null;
  nextTick(() => {
    transcript?.dispatchEvent(new CustomEvent("codiscuss-visual-resized"));
    if (loaded && !shown.value) finish_reveal();
  });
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
  if (measured === null || (!has_height && measured <= 1)) return;
  pending_height = measured;
  if (!transcript?.hasAttribute("data-reader-scrolling")) apply_height();
}

watch(frame, (element, previous, on_cleanup) => {
  if (element) on_cleanup(observe_visual_theme(send_theme));
});

onMounted(() => {
  if (static_visual.value) {
    render_static_visual();
    return;
  }
  transcript = panel.value.closest(".channel-transcript");
  transcript?.addEventListener("reader-settled", apply_height);
  window.addEventListener("message", receive_height);
  // Once shown the frame stays mounted: a remounted frame paints blank until its document renders, which flickers while scrolling.
  stop_observing = observe_inline_visual(panel.value, (in_view) => {
    if (!in_view) return;
    visible.value = true;
    stop_observing?.();
    stop_observing = null;
  });
});
onBeforeUnmount(() => {
  clear_reveal();
  stop_observing?.();
  transcript?.removeEventListener("reader-settled", apply_height);
  window.removeEventListener("message", receive_height);
});
</script>

<template>
  <div ref="panel" class="channel-inline-html" :class="{ 'is-hovered': hovered, 'is-static': Boolean(static_visual) }" :style="static_visual ? undefined : { '--inline-html-height': height + 'px' }">
    <div v-if="static_visual" ref="static_host" class="channel-inline-html-static"></div>
    <template v-else>
      <iframe v-if="visible" ref="frame" :class="{ 'is-waiting': !shown }" :sandbox="INLINE_VISUAL_SANDBOX" referrerpolicy="no-referrer"
        :srcdoc="srcdoc" :title="visual.name" @load="frame_loaded"></iframe>
      <PreviewLoading v-if="visible && !shown" class="channel-inline-html-loading" :label="t('正在加载交互式可视化…')" />
    </template>
  </div>
</template>
