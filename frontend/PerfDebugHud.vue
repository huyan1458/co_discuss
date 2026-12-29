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
const GRAPH_W = 236;
const GRAPH_H = 36;
const GRAPH_MAX_MS = 34;

const notify = inject("discussion", null)?.bridge?.notify;

const canvas_el = ref(null);
const fps_el = ref(null);
const mini_frm_el = ref(null);
const badge_el = ref(null);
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

function is_light_theme() {
  return document.documentElement.dataset.theme === "channel-light";
}

function fps_tone(fps) {
  const light = is_light_theme();
  if (!fps) return light ? "#475569" : "#cbd5e1";
  if (fps >= 55) return light ? "#15803d" : "#4ade80";
  if (fps >= 30) return light ? "#b45309" : "#fbbf24";
  return light ? "#be123c" : "#fb7185";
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
  const y_of = (ms) => h - Math.min(1, ms / GRAPH_MAX_MS) * (h - 4) - 2;

  ctx.strokeStyle = light ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h - 0.5);
  ctx.lineTo(w, h - 0.5);
  ctx.stroke();

  ctx.setLineDash([2, 3]);
  ctx.strokeStyle = light ? "rgba(21, 128, 61, 0.35)" : "rgba(74, 222, 128, 0.32)";
  ctx.beginPath();
  ctx.moveTo(0, Math.round(y_of(6.94)) + 0.5);
  ctx.lineTo(w, Math.round(y_of(6.94)) + 0.5);
  ctx.stroke();

  ctx.strokeStyle = light ? "rgba(180, 83, 9, 0.35)" : "rgba(251, 191, 36, 0.32)";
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

  const stroke = metrics.p95 > 16.8
    ? (light ? "#be123c" : "#fb7185")
    : metrics.p95 > 8.4
      ? (light ? "#b45309" : "#fbbf24")
      : (light ? "#0284c7" : "#38bdf8");

  ctx.beginPath();
  ctx.moveTo(pts[0][0], h - 1);
  for (const [x, y] of pts) ctx.lineTo(x, y);
  ctx.lineTo(pts[pts.length - 1][0], h - 1);
  ctx.closePath();
  const fill = ctx.createLinearGradient(0, 0, 0, h);
  fill.addColorStop(0, light ? "rgba(2, 132, 199, 0.22)" : "rgba(56, 189, 248, 0.26)");
  fill.addColorStop(1, "rgba(56, 189, 248, 0.01)");
  ctx.fillStyle = fill;
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.4;
  ctx.lineJoin = "round";
  ctx.stroke();
}

// Write straight to textContent at 4 Hz so sampling never triggers Vue re-renders while scrolling.
function flush_hud() {
  const color = fps_tone(metrics.fps);
  if (fps_el.value) {
    fps_el.value.textContent = metrics.fps ? `${metrics.fps}` : "--";
    fps_el.value.style.color = color;
  }
  if (mini_frm_el.value) {
    mini_frm_el.value.textContent = metrics.p95 ? `${Math.round(metrics.p95)}ms` : "--";
  }
  if (perf_debug_mode.value !== "full") return;

  if (badge_el.value) {
    const mode_label = metrics.effects === "reduced" ? t("精简") : t("完整");
    badge_el.value.textContent = perf_debug_recording.value
      ? t("记录中")
      : `${mode_label} · ${metrics.view_publishes}`;
  }
  if (frm_el.value) frm_el.value.textContent = `${metrics.p50} / ${metrics.p95}`;
  if (max_el.value) max_el.value.textContent = `${metrics.max}ms`;
  if (drp_el.value) drp_el.value.textContent = `${metrics.drop8} / ${metrics.drop16}`;
  if (lng_el.value) lng_el.value.textContent = `${metrics.long_count} · ${metrics.long_max}ms`;
  if (mem_el.value) mem_el.value.textContent = metrics.heap_mb ? `${metrics.heap_mb} MB` : "—";
  if (dom_el.value) dom_el.value.textContent = `${metrics.dom_nodes} / ${metrics.running_anims}`;
  if (gfx_el.value) gfx_el.value.textContent = metrics.effects === "reduced" ? t("精简") : t("完整");
  if (state_el.value) {
    const tags = [];
    if (metrics.scrolling) tags.push(t("滚动中"));
    if (metrics.gliding) tags.push(t("滑行中"));
    state_el.value.textContent = `${tags.length ? tags.join("/") : t("静止")} · ${metrics.cls}`;
  }
  if (blocker_el.value) {
    blocker_el.value.textContent = metrics.last_blocker || "";
    blocker_el.value.hidden = !metrics.last_blocker;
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
  <Teleport to="body">
    <aside
      class="perf-hud"
      :class="[`is-${perf_debug_corner}`, `is-${perf_debug_mode}`, { 'is-recording': perf_debug_recording }]"
      :aria-label="t('性能调试悬浮窗')"
    >
      <!-- Plan A resting state: pure numeric pill, zero cramped icon buttons, sits below the mobile topbar. -->
      <button
        v-if="perf_debug_mode === 'compact'"
        type="button"
        class="perf-pill"
        :title="t('切到完整模式')"
        :aria-label="t('切到完整模式')"
        @click="switch_mode('full')"
      >
        <span v-if="perf_debug_recording" class="perf-dot" :aria-label="t('正在记录性能日志')" />
        <span ref="fps_el" class="perf-pill-fps">--</span>
        <span class="perf-pill-sep" aria-hidden="true">·</span>
        <span ref="mini_frm_el" class="perf-pill-ms">--</span>
      </button>

      <!-- Plan A expanded control card: high-opacity solid surface (no backdrop-filter), clear text controls. -->
      <div v-else class="perf-card">
        <header class="perf-head">
          <div class="perf-hero">
            <span v-if="perf_debug_recording" class="perf-dot" :aria-label="t('正在记录性能日志')" />
            <span class="perf-hero-tag">FPS</span>
            <span ref="fps_el" class="perf-hero-val">--</span>
          </div>
          <span ref="badge_el" class="perf-chip" :class="{ 'is-rec': perf_debug_recording }">{{ t("完整") }}</span>
        </header>

        <dl class="perf-grid">
          <div><dt>FRM</dt><dd ref="frm_el">--</dd></div>
          <div><dt>MAX</dt><dd ref="max_el">--</dd></div>
          <div><dt>DRP</dt><dd ref="drp_el">0 / 0</dd></div>
          <div><dt>LNG</dt><dd ref="lng_el">0 · 0ms</dd></div>
          <div><dt>DOM</dt><dd ref="dom_el">--</dd></div>
          <div><dt>MEM</dt><dd ref="mem_el">—</dd></div>
          <div><dt>GFX</dt><dd ref="gfx_el">--</dd></div>
          <div><dt>CLS</dt><dd ref="state_el">--</dd></div>
        </dl>

        <canvas ref="canvas_el" class="perf-graph" width="236" height="36" aria-hidden="true" />
        <p ref="blocker_el" class="perf-blocker" hidden />

        <div class="perf-actions">
          <button type="button" class="is-rec" :class="{ 'is-on': perf_debug_recording }" @click="toggle_perf_recording">
            <span v-if="perf_debug_recording" class="perf-dot" />
            {{ perf_debug_recording ? t("停止 ({count})", { count: perf_debug_log_count }) : t("记录") }}
          </button>
          <button type="button" @click="handle_copy">{{ t("摘要") }}</button>
          <button type="button" @click="handle_export">{{ t("JSON") }}</button>
          <button type="button" @click="clear_perf_stats">{{ t("清空") }}</button>
        </div>

        <footer class="perf-footer">
          <button type="button" @click="flip_corner">{{ perf_debug_corner === "top-right" ? t("换到左侧") : t("换到右侧") }}</button>
          <button type="button" @click="switch_mode('compact')">{{ t("收起") }}</button>
          <button type="button" class="is-danger" @click="set_perf_debug_enabled(false)">{{ t("关闭悬浮窗") }}</button>
        </footer>
      </div>
    </aside>
  </Teleport>
</template>

<style scoped>
/* No backdrop-filter so the overlay never distorts or slows the metrics it measures. */
.perf-hud {
  position: fixed;
  z-index: 9990;
  pointer-events: auto;
  user-select: none;
  contain: layout style paint;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
}
.perf-hud.is-top-right { top: 10px; right: 12px; }
.perf-hud.is-top-left { top: 10px; left: 12px; }

/* Resting pure numeric pill */
.perf-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: rgba(17, 20, 28, 0.94);
  color: #f8fafc;
  font: 600 12px/1 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: border-color 0.15s ease, transform 0.12s ease;
}
.perf-pill:hover { border-color: rgba(255, 255, 255, 0.26); }
.perf-pill:active { transform: scale(0.97); }
.perf-pill-fps { font-weight: 700; font-size: 12.5px; }
.perf-pill-sep { opacity: 0.4; }
.perf-pill-ms { color: #cbd5e1; font-size: 11.5px; font-weight: 500; }

/* Expanded solid control card */
.perf-card {
  width: 264px;
  padding: 12px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 14px;
  background: rgba(20, 23, 32, 0.97);
  color: #f1f5f9;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.44);
}
.perf-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.perf-hero { display: inline-flex; align-items: baseline; gap: 6px; }
.perf-hero-tag { font-size: 10.5px; font-weight: 700; letter-spacing: 0.05em; color: #fb923c; }
.perf-hero-val { font-size: 24px; font-weight: 700; line-height: 1; letter-spacing: -0.02em; }
.perf-chip {
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  color: #cbd5e1;
  font-family: var(--font-sans, system-ui, sans-serif);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.2;
}
.perf-chip.is-rec {
  background: rgba(244, 63, 94, 0.22);
  color: #fecdd3;
}

.perf-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 5px 14px;
  margin: 0 0 10px;
}
.perf-grid > div {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  padding-bottom: 4px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  min-width: 0;
}
.perf-grid dt { font-size: 10px; font-weight: 600; color: #94a3b8; letter-spacing: 0.03em; flex-shrink: 0; }
.perf-grid dd {
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  color: #f8fafc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.perf-graph {
  display: block;
  width: 100%;
  height: 36px;
  margin-bottom: 8px;
}
.perf-blocker {
  margin: 0 0 8px;
  padding: 4px 7px;
  border-radius: 6px;
  background: rgba(251, 146, 60, 0.12);
  color: #fdba74;
  font-size: 10.5px;
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.perf-actions {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  margin-bottom: 8px;
}
.perf-hud.is-recording .perf-actions {
  grid-template-columns: minmax(0, 1.45fr) repeat(3, minmax(0, 1fr));
}
.perf-actions button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 32px;
  padding: 0 4px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
  font-family: var(--font-sans, system-ui, sans-serif);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  -webkit-tap-highlight-color: transparent;
}
.perf-actions button:hover { background: rgba(255, 255, 255, 0.14); }
.perf-actions button.is-rec.is-on {
  border-color: rgba(251, 113, 133, 0.5);
  background: rgba(244, 63, 94, 0.24);
  color: #ffe4e6;
}

.perf-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.perf-footer button {
  padding: 4px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #94a3b8;
  font-family: var(--font-sans, system-ui, sans-serif);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.perf-footer button:hover { background: rgba(255, 255, 255, 0.07); color: #f1f5f9; }
.perf-footer button.is-danger { color: #fb7185; }
.perf-footer button.is-danger:hover { background: rgba(244, 63, 94, 0.14); color: #fecdd3; }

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
  50% { opacity: 0.4; }
}

/* Touch / mobile: pill sits cleanly below the 44px topbar & modal close button; expanded card docks at the bottom for thumb use. */
@media (max-width: 640px), (pointer: coarse) {
  .perf-hud.is-compact.is-top-right { top: 52px; right: 10px; }
  .perf-hud.is-compact.is-top-left { top: 52px; left: 10px; }
  .perf-pill { height: 32px; padding: 0 12px; font-size: 12.5px; }

  .perf-hud.is-full,
  .perf-hud.is-full.is-top-right,
  .perf-hud.is-full.is-top-left {
    top: auto;
    left: 10px;
    right: 10px;
    bottom: max(12px, env(safe-area-inset-bottom));
  }
  .perf-card {
    width: auto;
    padding: 14px 14px 10px;
    border-radius: 16px;
  }
  .perf-hero-val { font-size: 26px; }
  .perf-grid { gap: 6px 16px; }
  .perf-grid dd { font-size: 11.5px; }
  .perf-actions { gap: 7px; }
  .perf-actions button { height: 38px; border-radius: 9px; font-size: 13px; }
  .perf-footer { padding-top: 8px; }
  .perf-footer button { min-height: 36px; padding: 6px 10px; font-size: 13px; }
}
</style>

<style>
/* Unscoped light theme overrides keyed by `.perf-hud` so Vite/Vue keeps the exact `:root[data-theme="channel-light"]` selector. */
:root[data-theme="channel-light"] .perf-hud .perf-pill {
  background: rgba(255, 255, 255, 0.96);
  border-color: rgba(15, 23, 42, 0.12);
  color: #0f172a;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.1);
}
:root[data-theme="channel-light"] .perf-hud .perf-pill-ms { color: #475569; }
:root[data-theme="channel-light"] .perf-hud .perf-card {
  background: rgba(255, 255, 255, 0.98);
  border-color: rgba(15, 23, 42, 0.12);
  color: #0f172a;
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.16);
}
:root[data-theme="channel-light"] .perf-hud .perf-hero-tag { color: #c2410c; }
:root[data-theme="channel-light"] .perf-hud .perf-chip { background: rgba(15, 23, 42, 0.06); color: #475569; }
:root[data-theme="channel-light"] .perf-hud .perf-chip.is-rec { background: rgba(225, 29, 72, 0.12); color: #be123c; }
:root[data-theme="channel-light"] .perf-hud .perf-grid > div { border-bottom-color: rgba(15, 23, 42, 0.08); }
:root[data-theme="channel-light"] .perf-hud .perf-grid dt { color: #64748b; }
:root[data-theme="channel-light"] .perf-hud .perf-grid dd { color: #0f172a; }
:root[data-theme="channel-light"] .perf-hud .perf-blocker { background: rgba(194, 65, 12, 0.08); color: #c2410c; }
:root[data-theme="channel-light"] .perf-hud .perf-actions button {
  background: rgba(15, 23, 42, 0.05);
  border-color: rgba(15, 23, 42, 0.1);
  color: #0f172a;
}
:root[data-theme="channel-light"] .perf-hud .perf-actions button:hover { background: rgba(15, 23, 42, 0.09); }
:root[data-theme="channel-light"] .perf-hud .perf-actions button.is-rec.is-on {
  background: rgba(225, 29, 72, 0.12);
  border-color: rgba(225, 29, 72, 0.35);
  color: #be123c;
}
:root[data-theme="channel-light"] .perf-hud .perf-footer { border-top-color: rgba(15, 23, 42, 0.08); }
:root[data-theme="channel-light"] .perf-hud .perf-footer button { color: #475569; }
:root[data-theme="channel-light"] .perf-hud .perf-footer button:hover { background: rgba(15, 23, 42, 0.05); color: #0f172a; }
:root[data-theme="channel-light"] .perf-hud .perf-footer button.is-danger { color: #be123c; }
</style>
