<script setup>
import { inject, onBeforeUnmount, onMounted, ref } from "vue";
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
const GRAPH_W = 196;
const GRAPH_H = 30;
const GRAPH_MAX_MS = 34;

const notify = inject("discussion", null)?.bridge?.notify;

const canvas_el = ref(null);
const fps_el = ref(null);
const mini_frm_el = ref(null);
const mini_lng_el = ref(null);
const frm_el = ref(null);
const max_el = ref(null);
const drp_el = ref(null);
const lng_el = ref(null);
const mem_el = ref(null);
const dom_el = ref(null);
const gfx_el = ref(null);
const state_el = ref(null);
const blocker_el = ref(null);

let ui_timer = 0;

function fps_tone(fps) {
  if (!fps) return "#cbd5e1";
  if (fps >= 55) return "#4ade80";
  if (fps >= 30) return "#fbbf24";
  return "#fb7185";
}

// Classic RTSS / Afterburner-style frametime line graph with subtle translucent area fill.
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

  const y_of = (ms) => h - Math.min(1, ms / GRAPH_MAX_MS) * (h - 3) - 1.5;

  // Baseline + 144Hz (6.94ms) & 60Hz (16.67ms) hairline ticks
  ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h - 0.5);
  ctx.lineTo(w, h - 0.5);
  ctx.stroke();

  ctx.setLineDash([2, 3]);
  ctx.strokeStyle = "rgba(74, 222, 128, 0.35)";
  ctx.beginPath();
  ctx.moveTo(0, Math.round(y_of(6.94)) + 0.5);
  ctx.lineTo(w, Math.round(y_of(6.94)) + 0.5);
  ctx.stroke();

  ctx.strokeStyle = "rgba(251, 191, 36, 0.35)";
  ctx.beginPath();
  ctx.moveTo(0, Math.round(y_of(16.67)) + 0.5);
  ctx.lineTo(w, Math.round(y_of(16.67)) + 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  const len = spark_ring.length;
  const start = spark_cursor_index();
  const step = w / (len - 1);
  const pts = [];
  for (let i = 0; i < len; i++) {
    const dt = spark_ring[(start + i) % len];
    if (dt > 0) pts.push([i * step, y_of(dt), dt]);
  }
  if (pts.length < 2) return;

  ctx.beginPath();
  ctx.moveTo(pts[0][0], h - 1);
  for (const [x, y] of pts) ctx.lineTo(x, y);
  ctx.lineTo(pts[pts.length - 1][0], h - 1);
  ctx.closePath();
  const fill = ctx.createLinearGradient(0, 0, 0, h);
  fill.addColorStop(0, "rgba(56, 189, 248, 0.32)");
  fill.addColorStop(1, "rgba(56, 189, 248, 0.02)");
  ctx.fillStyle = fill;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.strokeStyle = metrics.p95 > 16.8 ? "#fb7185" : metrics.p95 > 8.4 ? "#fbbf24" : "#38bdf8";
  ctx.lineWidth = 1.25;
  ctx.lineJoin = "round";
  ctx.stroke();
}

// Write straight to textContent at 4 Hz so the OSD never triggers Vue re-renders while scrolling.
function flush_hud() {
  const color = fps_tone(metrics.fps);
  if (fps_el.value) {
    fps_el.value.textContent = metrics.fps ? `${metrics.fps}` : "--";
    fps_el.value.style.color = color;
  }
  if (mini_frm_el.value) mini_frm_el.value.textContent = metrics.p95 ? `${metrics.p95}ms` : "--";
  if (mini_lng_el.value) mini_lng_el.value.textContent = `${metrics.long_count}`;
  if (perf_debug_mode.value !== "full") return;

  if (frm_el.value) frm_el.value.textContent = `${metrics.p50} / ${metrics.p95} ms`;
  if (max_el.value) max_el.value.textContent = `${metrics.max} ms`;
  if (drp_el.value) drp_el.value.textContent = `${metrics.drop8} / ${metrics.drop16}`;
  if (lng_el.value) lng_el.value.textContent = `${metrics.long_count} · ${metrics.long_max}ms`;
  if (mem_el.value) mem_el.value.textContent = metrics.heap_mb ? `${metrics.heap_mb} MB` : "—";
  if (dom_el.value) dom_el.value.textContent = `${metrics.dom_nodes} / ${metrics.running_anims}`;
  if (gfx_el.value) gfx_el.value.textContent = `${metrics.effects === "reduced" ? t("精简") : t("完整")} · ${metrics.view_publishes}`;
  if (state_el.value) {
    const tags = [];
    if (metrics.scrolling) tags.push(t("滚动中"));
    if (metrics.gliding) tags.push(t("滑行中"));
    state_el.value.textContent = `${tags.length ? tags.join("/") : t("静止")} · ${metrics.cls}`;
  }
  if (blocker_el.value) {
    blocker_el.value.textContent = metrics.last_blocker || "";
  }
  draw_graph();
}

function flip_corner() {
  set_perf_debug_corner(perf_debug_corner.value === "top-right" ? "top-left" : "top-right");
}

function switch_mode(next) {
  set_perf_debug_mode(next);
  window.requestAnimationFrame(flush_hud);
}

function toggle_mode() {
  switch_mode(perf_debug_mode.value === "full" ? "compact" : "full");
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

onMounted(() => {
  start_perf_monitor();
  flush_hud();
  ui_timer = window.setInterval(flush_hud, UI_FLUSH_MS);
});

onBeforeUnmount(() => {
  if (ui_timer) { window.clearInterval(ui_timer); ui_timer = 0; }
  stop_perf_monitor();
});
</script>

<template>
  <aside
    class="perf-osd"
    :class="[`is-${perf_debug_corner}`, `is-${perf_debug_mode}`, { 'is-recording': perf_debug_recording }]"
    :aria-label="t('性能调试悬浮窗')"
  >
    <!-- Compact: single whisper-light RTSS telemetry line -->
    <div v-if="perf_debug_mode === 'compact'" class="perf-osd-compact">
      <button type="button" class="perf-osd-line-btn" :title="t('切到完整模式')" @click="toggle_mode">
        <span v-if="perf_debug_recording" class="perf-osd-dot" :aria-label="t('正在记录性能日志')" />
        <span class="perf-osd-tag is-fps">FPS</span><span ref="fps_el" class="perf-osd-val is-hero">--</span>
        <span class="perf-osd-tag is-frm">P95</span><span ref="mini_frm_el" class="perf-osd-val">--</span>
        <span class="perf-osd-tag is-lng">LNG</span><span ref="mini_lng_el" class="perf-osd-val">0</span>
      </button>
      <div class="perf-osd-hover-tools">
        <button type="button" class="is-rec-btn" :class="{ 'is-on': perf_debug_recording }" :title="perf_debug_recording ? t('停止 ({count})', { count: perf_debug_log_count }) : t('记录日志')" @click="toggle_perf_recording">●</button>
        <button type="button" :title="perf_debug_corner === 'top-right' ? t('切到左上角') : t('切到右上角')" @click="flip_corner">{{ perf_debug_corner === 'top-right' ? '↖' : '↗' }}</button>
        <button type="button" :title="t('切到完整模式')" @click="toggle_mode">+</button>
        <button type="button" :title="t('关闭性能调试')" @click="set_perf_debug_enabled(false)">×</button>
      </div>
    </div>

    <!-- Full: classic MSI Afterburner / RTSS stacked readout + frametime graph -->
    <template v-else>
      <div class="perf-osd-top">
        <span class="perf-osd-title">
          <span v-if="perf_debug_recording" class="perf-osd-dot" :aria-label="t('正在记录性能日志')" />
          <span class="perf-osd-tag is-fps">FPS</span>
          <span ref="fps_el" class="perf-osd-val is-hero-lg">--</span>
        </span>
        <div class="perf-osd-hover-tools is-full-tools">
          <button type="button" :class="{ 'is-active': perf_debug_mode === 'compact' }" :title="t('切到精简模式')" @click="switch_mode('compact')">−</button>
          <button type="button" :title="perf_debug_corner === 'top-right' ? t('切到左上角') : t('切到右上角')" @click="flip_corner">{{ perf_debug_corner === 'top-right' ? '↖' : '↗' }}</button>
          <button type="button" :title="t('关闭性能调试')" @click="set_perf_debug_enabled(false)">×</button>
        </div>
      </div>

      <dl class="perf-osd-rows">
        <div><dt class="perf-osd-tag is-frm">FRM</dt><dd ref="frm_el" class="perf-osd-val">--</dd></div>
        <div><dt class="perf-osd-tag is-frm">MAX</dt><dd ref="max_el" class="perf-osd-val">--</dd></div>
        <div><dt class="perf-osd-tag is-drp">DRP</dt><dd ref="drp_el" class="perf-osd-val">0 / 0</dd></div>
        <div><dt class="perf-osd-tag is-lng">LNG</dt><dd ref="lng_el" class="perf-osd-val">0 · 0ms</dd></div>
        <div><dt class="perf-osd-tag is-mem">MEM</dt><dd ref="mem_el" class="perf-osd-val">—</dd></div>
        <div><dt class="perf-osd-tag is-dom">DOM</dt><dd ref="dom_el" class="perf-osd-val">--</dd></div>
        <div><dt class="perf-osd-tag is-gfx">GFX</dt><dd ref="gfx_el" class="perf-osd-val">--</dd></div>
        <div><dt class="perf-osd-tag is-gfx">CLS</dt><dd ref="state_el" class="perf-osd-val">--</dd></div>
      </dl>

      <canvas ref="canvas_el" class="perf-osd-graph" width="196" height="30" aria-hidden="true" />
      <div v-if="true" ref="blocker_el" class="perf-osd-blocker" />

      <div class="perf-osd-actions">
        <button type="button" :class="{ 'is-on': perf_debug_recording }" @click="toggle_perf_recording">
          <span v-if="perf_debug_recording" class="perf-osd-dot" />
          {{ perf_debug_recording ? t("停止 ({count})", { count: perf_debug_log_count }) : t("记录") }}
        </button>
        <button type="button" @click="handle_copy">{{ t("摘要") }}</button>
        <button type="button" @click="handle_export">{{ t("JSON") }}</button>
        <button type="button" @click="clear_perf_stats">{{ t("清空") }}</button>
      </div>
    </template>
  </aside>
</template>

<style scoped>
/* MSI Afterburner / RTSS OSD aesthetic: transparent at rest, crisp outlined tabular telemetry,
   no backdrop-filter so the overlay never distorts or slows the metrics it measures. */
.perf-osd {
  position: fixed;
  top: 10px;
  z-index: 120;
  padding: 4px 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
  background: rgba(10, 12, 18, 0.74);
  color: rgba(248, 250, 252, 0.96);
  font: 600 11px/1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.92), 0 0 1px rgba(0, 0, 0, 0.85);
  contain: layout style paint;
  user-select: none;
  transition: background-color 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
.perf-osd.is-top-right { right: 12px; }
.perf-osd.is-top-left { left: 12px; }
.perf-osd.is-full { width: 214px; padding: 6px 9px 7px; }
.perf-osd:hover,
.perf-osd:focus-within {
  background: rgba(10, 12, 18, 0.9);
  border-color: rgba(255, 255, 255, 0.18);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}

/* Color-coded Afterburner-style telemetry labels */
.perf-osd-tag { font-weight: 700; letter-spacing: 0.04em; font-size: 9.5px; }
.perf-osd-tag.is-fps { color: #fb923c; }
.perf-osd-tag.is-frm { color: #38bdf8; }
.perf-osd-tag.is-drp { color: #c084fc; }
.perf-osd-tag.is-lng { color: #fb7185; }
.perf-osd-tag.is-mem { color: #34d399; }
.perf-osd-tag.is-dom { color: #93c5fd; }
.perf-osd-tag.is-gfx { color: #cbd5e1; }

.perf-osd-val { color: rgba(248, 250, 252, 0.96); font-weight: 600; }
.perf-osd-val.is-hero { font-size: 13px; margin-right: 4px; }
.perf-osd-val.is-hero-lg { font-size: 19px; line-height: 1; letter-spacing: -0.02em; }

/* Compact single-line pill */
.perf-osd-compact { display: flex; align-items: center; gap: 6px; }
.perf-osd-line-btn {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-shadow: inherit;
  cursor: pointer;
}
.perf-osd-line-btn .perf-osd-val:not(.is-hero) { margin-right: 4px; font-size: 10.5px; }

/* Controls stay tucked away at rest and fade in gently on hover */
.perf-osd-hover-tools {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  opacity: 0;
  max-width: 0;
  overflow: hidden;
  pointer-events: none;
  transition: opacity 0.14s ease, max-width 0.16s ease;
}
.perf-osd:hover .perf-osd-hover-tools,
.perf-osd:focus-within .perf-osd-hover-tools,
.perf-osd.is-recording .perf-osd-hover-tools {
  opacity: 1;
  max-width: 96px;
  pointer-events: auto;
}
.perf-osd-hover-tools.is-full-tools { max-width: 72px; }
.perf-osd-hover-tools button {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: rgba(226, 232, 240, 0.8);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}
.perf-osd-hover-tools button:hover { background: rgba(255, 255, 255, 0.14); color: #fff; }
.is-rec-btn { font-size: 8px !important; color: rgba(226, 232, 240, 0.5) !important; }
.is-rec-btn.is-on { color: #fb7185 !important; }

/* Full stacked readout */
.perf-osd-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 4px;
}
.perf-osd-title { display: inline-flex; align-items: baseline; gap: 5px; }

.perf-osd-rows { display: grid; gap: 1px; margin: 0; }
.perf-osd-rows > div {
  display: grid;
  grid-template-columns: 30px minmax(0, 1fr);
  align-items: baseline;
  gap: 6px;
}
.perf-osd-rows dd {
  margin: 0;
  text-align: right;
  font-size: 10.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.perf-osd-graph {
  display: block;
  width: 100%;
  height: 30px;
  margin-top: 5px;
}
.perf-osd-blocker {
  min-height: 13px;
  margin-top: 2px;
  color: rgba(251, 146, 60, 0.92);
  font-size: 9px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Action row hides cleanly at rest so the OSD feels like pure floating telemetry */
.perf-osd-actions {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 3px;
  margin-top: 0;
  max-height: 0;
  opacity: 0;
  overflow: hidden;
  pointer-events: none;
  transition: opacity 0.14s ease, max-height 0.16s ease, margin-top 0.16s ease;
}
.perf-osd:hover .perf-osd-actions,
.perf-osd:focus-within .perf-osd-actions,
.perf-osd.is-recording .perf-osd-actions {
  margin-top: 5px;
  max-height: 24px;
  opacity: 1;
  pointer-events: auto;
}
.perf-osd-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 20px;
  padding: 0 3px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.06);
  color: rgba(241, 245, 249, 0.92);
  font-size: 9.5px;
  text-shadow: none;
  cursor: pointer;
  white-space: nowrap;
}
.perf-osd-actions button:hover { background: rgba(255, 255, 255, 0.16); color: #fff; }
.perf-osd-actions button.is-on {
  grid-column: span 2;
  border-color: rgba(251, 113, 133, 0.6);
  background: rgba(251, 113, 133, 0.2);
  color: #ffe4e6;
}

.perf-osd-dot {
  display: inline-block;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #fb7185;
  box-shadow: 0 0 6px rgba(251, 113, 133, 0.85);
  flex-shrink: 0;
}

/* Light theme: crisp dark text with subtle light halo so transparent OSD stays legible */
:global(:root[data-theme="channel-light"]) .perf-osd {
  background: rgba(255, 255, 255, 0.8);
  border-color: rgba(15, 23, 42, 0.12);
  color: rgba(15, 23, 42, 0.95);
  text-shadow: 0 1px 2px rgba(255, 255, 255, 0.95), 0 0 1px rgba(255, 255, 255, 0.9);
}
:global(:root[data-theme="channel-light"]) .perf-osd:hover,
:global(:root[data-theme="channel-light"]) .perf-osd:focus-within {
  background: rgba(255, 255, 255, 0.94);
  border-color: rgba(15, 23, 42, 0.14);
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
}
:global(:root[data-theme="channel-light"]) .perf-osd-val { color: rgba(15, 23, 42, 0.95); }
:global(:root[data-theme="channel-light"]) .perf-osd-tag.is-fps { color: #c2410c; }
:global(:root[data-theme="channel-light"]) .perf-osd-tag.is-frm { color: #0369a1; }
:global(:root[data-theme="channel-light"]) .perf-osd-tag.is-drp { color: #7e22ce; }
:global(:root[data-theme="channel-light"]) .perf-osd-tag.is-lng { color: #be123c; }
:global(:root[data-theme="channel-light"]) .perf-osd-tag.is-mem { color: #047857; }
:global(:root[data-theme="channel-light"]) .perf-osd-tag.is-dom { color: #1d4ed8; }
:global(:root[data-theme="channel-light"]) .perf-osd-tag.is-gfx { color: #475569; }
:global(:root[data-theme="channel-light"]) .perf-osd-blocker { color: #c2410c; }
:global(:root[data-theme="channel-light"]) .perf-osd-hover-tools button,
:global(:root[data-theme="channel-light"]) .perf-osd-actions button {
  color: rgba(15, 23, 42, 0.85);
  border-color: rgba(15, 23, 42, 0.14);
  background: rgba(15, 23, 42, 0.04);
}
:global(:root[data-theme="channel-light"]) .perf-osd-hover-tools button:hover,
:global(:root[data-theme="channel-light"]) .perf-osd-actions button:hover {
  background: rgba(15, 23, 42, 0.1);
  color: #0f172a;
}

@media (max-width: 640px) {
  .perf-osd { top: 8px; }
  .perf-osd.is-top-right { right: 8px; }
  .perf-osd.is-top-left { left: 8px; }
  .perf-osd.is-full { width: min(214px, calc(100vw - 16px)); }
  /* Touch devices have no hover: keep controls reachable cleanly. */
  .perf-osd-hover-tools { opacity: 1; max-width: 96px; pointer-events: auto; }
  .perf-osd-actions { margin-top: 5px; max-height: 24px; opacity: 1; pointer-events: auto; }
}
</style>
