<script setup>
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";
import {
  clear_perf_stats,
  download_perf_json,
  format_perf_summary,
  metrics,
  perf_debug_corner,
  perf_debug_log_count,
  perf_debug_mode,
  perf_debug_recording,
  set_perf_debug_corner,
  set_perf_debug_enabled,
  set_perf_debug_mode,
  spark_cursor_index,
  spark_ring,
  start_perf_monitor,
  stop_perf_monitor,
  toggle_perf_recording,
} from "./perf-debug.js";

const UI_FLUSH_MS = 250;
const GRAPH_W = 104;
const GRAPH_H = 18;
const GRAPH_MAX_MS = 34;

const notify = inject("discussion", null)?.bridge?.notify;
const menu_open = ref(false);
const anchor_style = ref(null);

const canvas_el = ref(null);
const fps_el = ref(null);
const low_el = ref(null);
const p95_el = ref(null);
const max_el = ref(null);
const lng_el = ref(null);
const dom_el = ref(null);
const ani_el = ref(null);

let ui_timer = 0;
let anchor_ro = null;
let anchor_target = null;

/** Pin the HUD inside the middle conversation column (below topbar/tabs, clear of both sidebars). */
function sync_anchor() {
  const topbar = document.querySelector(".channel-topbar");
  if (!topbar) {
    anchor_style.value = null;
    return;
  }
  const rect = topbar.getBoundingClientRect();
  if (!rect.width || !rect.height) {
    anchor_style.value = null;
    return;
  }
  const gap = window.innerWidth > 640 ? 12 : 10;
  const top = Math.max(gap, Math.round(rect.bottom + gap));
  if (perf_debug_corner.value === "top-right") {
    const right = Math.max(gap, Math.round(window.innerWidth - rect.right + gap));
    anchor_style.value = { top: `${top}px`, right: `${right}px`, left: "auto" };
  } else {
    const left = Math.max(gap, Math.round(rect.left + gap));
    anchor_style.value = { top: `${top}px`, left: `${left}px`, right: "auto" };
  }
}

function observe_anchor() {
  if (typeof ResizeObserver !== "function") return;
  const topbar = document.querySelector(".channel-topbar");
  if (!topbar || topbar === anchor_target) return;
  anchor_ro?.disconnect();
  anchor_target = topbar;
  anchor_ro = new ResizeObserver(sync_anchor);
  anchor_ro.observe(topbar);
  const rail = document.getElementById("channel-member-rail");
  if (rail) anchor_ro.observe(rail);
  const shell = document.querySelector(".channel-shell");
  if (shell) anchor_ro.observe(shell);
}

function is_light_theme() {
  return document.documentElement.dataset.theme === "channel-light";
}

function fps_tone_level(fps, hz) {
  if (fps < 30) return 2;
  const warn_floor = hz >= 90 ? Math.max(55, Math.round(hz * 0.65)) : 55;
  if (fps < warn_floor) return 1;
  return 0;
}

function tone_color(level) {
  const light = is_light_theme();
  if (level >= 2) return light ? "#be123c" : "#fb7185";
  if (level === 1) return light ? "#b45309" : "#fbbf24";
  return light ? "#0f172a" : "#f1f5f9";
}

function fps_tone(fps, has_sample = false, hz = 0) {
  const light = is_light_theme();
  if (!has_sample) return light ? "#475569" : "#e2e8f0";
  return tone_color(fps_tone_level(fps, hz));
}

function compact_num(n) {
  if (!n) return "0";
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

function draw_graph() {
  const canvas = canvas_el.value;
  if (!canvas || perf_debug_mode.value !== "full") return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = GRAPH_W;
  const h = GRAPH_H;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const light = is_light_theme();
  const y_of = (ms) => h - Math.min(1, ms / GRAPH_MAX_MS) * (h - 3) - 1.5;

  ctx.lineWidth = 1;
  ctx.strokeStyle = light ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.12)";
  ctx.beginPath();
  ctx.moveTo(0, h - 0.5);
  ctx.lineTo(w, h - 0.5);
  ctx.stroke();

  ctx.setLineDash([2, 2]);
  ctx.strokeStyle = light ? "rgba(194, 85, 10, 0.42)" : "rgba(240, 138, 56, 0.36)";
  ctx.beginPath();
  ctx.moveTo(0, Math.round(y_of(16.67)) + 0.5);
  ctx.lineTo(w, Math.round(y_of(16.67)) + 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  const len = spark_ring.length;
  const start = spark_cursor_index();
  const step = w / (len - 1);
  const pts = [];
  const clipped = [];
  for (let i = 0; i < len; i++) {
    const dt = spark_ring[(start + i) % len];
    if (dt > 0) {
      const x = i * step;
      const y = y_of(dt);
      pts.push([x, y]);
      if (dt >= GRAPH_MAX_MS) clipped.push([x, y]);
    }
  }
  if (pts.length < 2) return;

  const low_lvl = metrics.samples > 0 ? fps_tone_level(metrics.low_fps, metrics.refresh_hz) : 0;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.strokeStyle = low_lvl >= 2 || metrics.p95 > 16.8
    ? (light ? "#be123c" : "#fb7185")
    : low_lvl === 1 || metrics.p95 > 8.4
      ? (light ? "#b45309" : "#fbbf24")
      : (light ? "#c2550a" : "#f08a38");
  ctx.lineWidth = 1.35;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  if (clipped.length) {
    ctx.fillStyle = light ? "#be123c" : "#fb7185";
    for (let i = 0; i < clipped.length; i++) {
      ctx.beginPath();
      ctx.arc(clipped[i][0], clipped[i][1], 1.6, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function flush_hud() {
  const has_sample = metrics.samples > 0;
  const fps = metrics.fps;
  const low_fps = metrics.low_fps;
  const hz = metrics.refresh_hz;
  if (fps_el.value) {
    fps_el.value.textContent = has_sample ? `${fps}` : "--";
    // In compact pill mode, color by the worse of current FPS and 1% Low so jank never hides behind a 130+ avg.
    const pill_lvl = perf_debug_mode.value === "compact" && has_sample
      ? Math.max(fps_tone_level(fps, hz), fps_tone_level(low_fps, hz))
      : fps_tone_level(fps, hz);
    fps_el.value.style.color = has_sample ? tone_color(pill_lvl) : fps_tone(fps, false, hz);
  }
  if (perf_debug_mode.value !== "full") return;

  if (low_el.value) {
    low_el.value.textContent = has_sample ? `${low_fps}` : "--";
    low_el.value.style.color = fps_tone(low_fps, has_sample, hz);
  }
  if (p95_el.value) p95_el.value.textContent = metrics.p95 ? `${Math.round(metrics.p95)}ms` : "--";
  if (max_el.value) {
    max_el.value.textContent = metrics.max ? `${Math.round(metrics.max)}ms` : "--";
    max_el.value.classList.toggle("is-alert", metrics.max >= 50);
  }
  if (lng_el.value) {
    lng_el.value.textContent = `${metrics.long_count}`;
    lng_el.value.classList.toggle("is-alert", metrics.long_count > 0);
  }
  if (dom_el.value) dom_el.value.textContent = compact_num(metrics.dom_nodes);
  if (ani_el.value) ani_el.value.textContent = `${metrics.running_anims}`;
  draw_graph();
}

function open_osd() {
  set_perf_debug_mode("full");
  window.requestAnimationFrame(flush_hud);
}

function collapse_osd() {
  menu_open.value = false;
  set_perf_debug_mode("compact");
  window.requestAnimationFrame(flush_hud);
}

function flip_corner() {
  set_perf_debug_corner(perf_debug_corner.value === "top-right" ? "top-left" : "top-right");
}

function on_reader_scrolling(event) {
  if (event?.detail && menu_open.value) {
    menu_open.value = false;
  }
}

function handle_export() {
  download_perf_json();
  notify?.("info", t("已导出性能日志 JSON"));
}

async function handle_copy() {
  const text = format_perf_summary();
  try {
    await navigator.clipboard.writeText(text);
    notify?.("info", t("已复制性能摘要"));
  } catch {
    notify?.("warning", t("复制失败，请改用导出 JSON"));
  }
}

const menu_content = computed(() => ({
  align: perf_debug_corner.value === "top-right" ? "end" : "start",
  sideOffset: 6,
  collisionPadding: 10,
}));

const menu_items = computed(() => [
  [
    {
      label: perf_debug_recording.value
        ? t("停止 ({count})", { count: perf_debug_log_count.value })
        : t("记录"),
      icon: perf_debug_recording.value ? "i-lucide-square" : "i-lucide-circle-dot",
      color: perf_debug_recording.value ? "error" : undefined,
      onSelect: toggle_perf_recording,
    },
    {
      label: t("摘要"),
      icon: "i-lucide-copy",
      onSelect: handle_copy,
    },
    {
      label: t("JSON"),
      icon: "i-lucide-download",
      onSelect: handle_export,
    },
    {
      label: t("清空"),
      icon: "i-lucide-trash-2",
      onSelect: clear_perf_stats,
    },
  ],
  [
    {
      label: perf_debug_corner.value === "top-right" ? t("换到左侧") : t("换到右侧"),
      icon: perf_debug_corner.value === "top-right" ? "i-lucide-panel-left" : "i-lucide-panel-right",
      onSelect: flip_corner,
    },
    {
      label: t("收起"),
      icon: "i-lucide-minimize-2",
      onSelect: collapse_osd,
    },
    {
      label: t("关闭"),
      icon: "i-lucide-x",
      color: "error",
      onSelect: () => {
        menu_open.value = false;
        set_perf_debug_enabled(false);
      },
    },
  ],
]);

function on_view_event() {
  if (!anchor_target?.isConnected) {
    observe_anchor();
    sync_anchor();
  }
}

watch(perf_debug_corner, () => {
  sync_anchor();
});

onMounted(() => {
  start_perf_monitor();
  flush_hud();
  observe_anchor();
  sync_anchor();
  ui_timer = window.setInterval(flush_hud, UI_FLUSH_MS);
  window.addEventListener("discuss:reader-scrolling", on_reader_scrolling);
  window.addEventListener("resize", sync_anchor);
  document.addEventListener("discuss:view", on_view_event);
});

onBeforeUnmount(() => {
  if (ui_timer) { window.clearInterval(ui_timer); ui_timer = 0; }
  anchor_ro?.disconnect();
  anchor_ro = null;
  anchor_target = null;
  window.removeEventListener("discuss:reader-scrolling", on_reader_scrolling);
  window.removeEventListener("resize", sync_anchor);
  document.removeEventListener("discuss:view", on_view_event);
  stop_perf_monitor();
});
</script>

<template>
  <Teleport to="body">
    <aside
      class="perf-hud"
      :class="[`is-${perf_debug_corner}`, `is-${perf_debug_mode}`, { 'is-recording': perf_debug_recording }]"
      :style="anchor_style"
      :aria-label="t('性能调试悬浮窗')"
    >
      <!-- Compact FPS chip using CoDiscuss's native elevated surface -->
      <button
        v-if="perf_debug_mode === 'compact'"
        type="button"
        class="perf-pill"
        :title="t('切到完整模式')"
        :aria-label="t('切到完整模式')"
        @click="open_osd"
      >
        <span v-if="perf_debug_recording" class="perf-dot" :aria-label="t('正在记录性能日志')" />
        <span ref="fps_el" class="perf-pill-fps">--</span>
      </button>

      <!-- Compact native-surface telemetry panel; tapping opens the native CoDiscuss UDropdownMenu -->
      <UDropdownMenu
        v-else
        v-model:open="menu_open"
        :modal="false"
        :items="menu_items"
        :content="menu_content"
        :ui="{ content: 'channel-menu perf-hud-menu' }"
      >
        <button
          type="button"
          class="perf-osd-panel"
          :aria-expanded="menu_open"
          :aria-label="t('性能调试悬浮窗')"
        >
          <span class="perf-osd-grid">
            <span class="perf-lbl"><span v-if="perf_debug_recording" class="perf-dot" />FPS</span>
            <span ref="fps_el" class="perf-val is-fps">--</span>
            <span class="perf-lbl">LOW</span>
            <span ref="low_el" class="perf-val is-fps">--</span>
            <span class="perf-lbl">P95</span>
            <span ref="p95_el" class="perf-val">--</span>
            <span class="perf-lbl">MAX</span>
            <span ref="max_el" class="perf-val">--</span>
            <span class="perf-lbl">LNG</span>
            <span ref="lng_el" class="perf-val">0</span>
            <span class="perf-lbl">DOM</span>
            <span ref="dom_el" class="perf-val">--</span>
            <span class="perf-lbl">ANI</span>
            <span ref="ani_el" class="perf-val">0</span>
          </span>
          <canvas ref="canvas_el" class="perf-graph" width="104" height="18" aria-hidden="true" />
        </button>
      </UDropdownMenu>
    </aside>
  </Teleport>
</template>

<style scoped>
/* Native CoDiscuss surface + subtle hairline border + crisp monospace RTSS rows. Zero gradients, zero backdrop-filter. */
.perf-hud {
  --perf-bg: rgba(43, 45, 49, 0.94);
  --perf-border: rgba(255, 255, 255, 0.12);
  --perf-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
  --perf-lbl: #f08a38;
  --perf-val: #f1f5f9;
  --perf-bad: #fb7185;
  position: fixed;
  z-index: 9990;
  display: flex;
  flex-direction: column;
  pointer-events: auto;
  user-select: none;
  contain: layout style paint;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
}
.perf-hud.is-top-right { top: 10px; right: 10px; align-items: flex-end; }
.perf-hud.is-top-left { top: 10px; left: 10px; align-items: flex-start; }

.perf-pill,
.perf-osd-panel {
  border: 1px solid var(--perf-border);
  background: var(--perf-bg);
  box-shadow: var(--perf-shadow);
  color: var(--perf-val);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

.perf-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 30px;
  height: 22px;
  padding: 0 6px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1;
}
.perf-pill-fps { font-size: 11.5px; line-height: 1; }

.perf-osd-panel {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px 5px;
  border-radius: 8px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.25;
}
.perf-hud.is-top-right .perf-osd-panel { align-items: flex-end; text-align: right; }
.perf-hud.is-top-left .perf-osd-panel { align-items: flex-start; text-align: left; }

.perf-osd-grid {
  display: grid;
  grid-template-columns: auto auto;
  column-gap: 10px;
  row-gap: 1.5px;
  align-items: baseline;
  width: 100%;
}
.perf-lbl {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--perf-lbl);
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
}
.perf-hud.is-top-right .perf-lbl { justify-content: flex-start; }
.perf-hud.is-top-left .perf-lbl { justify-content: flex-start; }
.perf-val {
  color: var(--perf-val);
  font-size: 10.5px;
  font-weight: 600;
  text-align: right;
  white-space: nowrap;
}
.perf-val.is-fps { font-size: 12px; font-weight: 700; line-height: 1.05; }
.perf-val.is-alert { color: var(--perf-bad); }

.perf-graph {
  display: block;
  width: 104px;
  height: 18px;
}

.perf-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #fb7185;
  flex-shrink: 0;
  animation: perf-pulse 1.2s ease-in-out infinite;
}
@keyframes perf-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

/* Mobile / touch: sit cleanly below the topbar and tab row so it never covers tab labels. */
@media (max-width: 640px), (pointer: coarse) {
  .perf-hud.is-top-right { top: 90px; right: 10px; }
  .perf-hud.is-top-left { top: 90px; left: 10px; }
  .perf-pill { min-width: 32px; height: 24px; padding: 0 7px; font-size: 12px; }
  .perf-pill-fps { font-size: 12px; }
}
</style>

<style>
/* Unscoped light theme tokens + menu stacking above the HUD portal. */
:root[data-theme="channel-light"] .perf-hud {
  --perf-bg: rgba(255, 255, 255, 0.95);
  --perf-border: rgba(15, 23, 42, 0.12);
  --perf-shadow: 0 4px 14px rgba(15, 23, 42, 0.1);
  --perf-lbl: #c2550a;
  --perf-val: #0f172a;
  --perf-bad: #be123c;
}
.perf-hud-menu {
  z-index: 9995 !important;
  min-width: 164px !important;
}
</style>
