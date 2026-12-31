import { ref } from "vue";

const STORAGE_KEY = "codiscuss.perf-debug";
const MAX_FRAME_SAMPLES = 600;
const FRAME_WINDOW_MS = 3000;
const SPARK_SAMPLES = 60;
const MAX_LOG_ENTRIES = 2000;
const FRAME_SPIKE_MS = 25;
const DOM_POLL_MS = 2000;
const STD_REFRESH_RATES = [60, 75, 90, 120, 144, 165, 240];

function read_saved() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

const initial = read_saved();
export const perf_debug_enabled = ref(Boolean(initial.enabled));
export const perf_debug_corner = ref(initial.corner === "top-left" ? "top-left" : "top-right");
export const perf_debug_mode = ref(initial.mode === "full" ? "full" : "compact");
export const perf_debug_recording = ref(false);
export const perf_debug_log_count = ref(0);

function save_prefs() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      enabled: perf_debug_enabled.value,
      corner: perf_debug_corner.value,
      mode: perf_debug_mode.value,
    }));
  } catch {
    // Storage may be blocked in private contexts.
  }
}

export function enable_perf_debug_from_url() {
  perf_debug_enabled.value = true;
  save_prefs();
}

export function set_perf_debug_enabled(value) {
  const next = Boolean(value);
  if (perf_debug_enabled.value === next) return;
  perf_debug_enabled.value = next;
  if (!next) perf_debug_recording.value = false;
  save_prefs();
}

export function set_perf_debug_corner(corner) {
  perf_debug_corner.value = corner === "top-left" ? "top-left" : "top-right";
  save_prefs();
}

export function set_perf_debug_mode(mode) {
  perf_debug_mode.value = mode === "full" ? "full" : "compact";
  save_prefs();
}

// High-frequency raw state stays outside Vue reactivity so sampling never triggers component renders.
const frame_ring = new Float64Array(MAX_FRAME_SAMPLES);
const frame_ts_ring = new Float64Array(MAX_FRAME_SAMPLES);
let frame_cursor = 0;
let frame_filled = 0;
export const spark_ring = new Float64Array(SPARK_SAMPLES);
let spark_cursor = 0;

let log_entries = [];
let session_started_at = 0;
let record_started_at = 0;

export const metrics = {
  fps: 0,
  low_fps: 0,
  refresh_hz: 0,
  samples: 0,
  p50: 0,
  p95: 0,
  p99: 0,
  max: 0,
  drop8: 0,
  drop16: 0,
  long_count: 0,
  long_max: 0,
  loaf_count: 0,
  loaf_max: 0,
  cls: 0,
  dom_nodes: 0,
  running_anims: 0,
  heap_mb: 0,
  effects: "full",
  scrolling: false,
  gliding: false,
  last_blocker: "",
  view_publishes: 0,
};

let fps_window_start = 0;
let fps_window_frames = 0;
let raf_id = 0;
let last_frame_ts = 0;
let last_dom_poll = 0;
let was_hidden = false;
let observers = [];
let running = false;
let view_listener = null;
let click_listener = null;
let pointerdown_listener = null;
let pointerup_listener = null;
let keydown_listener = null;
let visibility_listener = null;
let last_pointerdown = null;
let last_pointerup = null;
const view_source_counts = new Map();
const INPUT_ORIGIN_MAX_AGE_MS = 800;
const INPUT_RESET_KEYS = new Set(["Enter", " ", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Tab"]);

function collect_dom_snapshot() {
  const dom_nodes = document.getElementsByTagName("*").length;
  let running_anims = 0;
  const anim_map = new Map();
  try {
    const anims = document.getAnimations?.({ subtree: true }) || [];
    for (let i = 0; i < anims.length; i++) {
      const anim = anims[i];
      if (anim.playState !== "running") continue;
      running_anims++;
      const name = anim.animationName || anim.transitionProperty || anim.constructor?.name || "anim";
      anim_map.set(name, (anim_map.get(name) || 0) + 1);
    }
  } catch {
    running_anims = 0;
  }
  const anims_top = [...anim_map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => `${name}x${count}`);
  return { dom_nodes, running_anims, anims_top };
}

function current_context() {
  const root = document.documentElement;
  let room = "";
  try {
    room = new URLSearchParams(location.search).get("room") || "";
  } catch { /* ignore */ }
  return {
    room,
    effects: root.dataset.effects || "full",
    scrolling: root.hasAttribute("data-reader-scrolling"),
    gliding: root.hasAttribute("data-send-gliding"),
  };
}

function push_log(kind, dur, detail = "", meta = null) {
  if (!perf_debug_recording.value) return;
  const entry = {
    t: Math.round(performance.now() - record_started_at),
    kind,
    ...(typeof dur === "number" ? { dur: +dur.toFixed(2) } : {}),
    ...(detail ? { detail } : {}),
    ...(meta ? { meta } : {}),
    ...current_context(),
  };
  if (log_entries.length >= MAX_LOG_ENTRIES) log_entries.shift();
  log_entries.push(entry);
  if ((log_entries.length & 7) === 0 || log_entries.length === 1 || log_entries.length === MAX_LOG_ENTRIES) {
    perf_debug_log_count.value = log_entries.length;
  }
}

export function mark_perf(name, dur, detail = "", meta = null) {
  if (!running) return;
  push_log(name, dur, detail, meta);
}

export function is_perf_recording() {
  return running && perf_debug_recording.value;
}

function input_info(event) {
  const target = event.target instanceof Element ? event.target.closest("button, [role='tab'], [role='menuitem'], a, .channel-room-row") : null;
  if (!target || target.closest(".perf-hud, .perf-hud-menu")) return null;
  const label = (target.getAttribute("aria-label") || target.textContent || target.className || "").trim().replace(/\s+/g, " ").slice(0, 48);
  const tab_el = target.closest("[role='tab']");
  const room_row = target.closest(".channel-room-row");
  const kind = tab_el || target.closest(".channel-tabbar") ? "tab"
    : room_row || target.closest(".channel-room-select, .moss-window") ? "room"
      : "other";
  const target_id = kind === "room"
    ? String(room_row?.dataset?.dragRoom || "")
    : kind === "tab"
      ? String(tab_el?.getAttribute("data-value") || tab_el?.id?.match(/-trigger-(.+)$/)?.[1] || "")
      : "";
  return label ? { label, kind, target_id } : null;
}

function matches_interaction_target(entry, kind, target_id) {
  if (!entry || entry.kind !== kind) return false;
  if (!target_id) return true;
  if (entry.target_id) return entry.target_id === target_id;
  return false;
}

export function start_perf_interaction(kind, target = "", target_id = "") {
  if (!is_perf_recording()) return null;
  const now = performance.now();
  const match_down = last_pointerdown && now - last_pointerdown.ts <= INPUT_ORIGIN_MAX_AGE_MS
    && matches_interaction_target(last_pointerdown, kind, target_id);
  const raw_up_ok = last_pointerup && now - last_pointerup.ts <= INPUT_ORIGIN_MAX_AGE_MS
    && matches_interaction_target(last_pointerup, kind, target_id);
  // Ignore any pointerup older than the latest pointerdown so a previous click never leaks into the next.
  const match_up = Boolean(raw_up_ok && (!last_pointerdown || last_pointerup.ts >= last_pointerdown.ts));
  const pd = match_down ? last_pointerdown.ts : null;
  const pu = match_up ? last_pointerup.ts : null;
  // Consume matched input timestamps so an earlier click never bleeds into a subsequent interaction.
  if (match_down) last_pointerdown = null;
  if (match_up) last_pointerup = null;
  // Prefer pointerup/pointerdown as the origin so highlight latency includes blocked event handlers.
  const origin = pu != null ? pu : pd != null ? pd : now;
  return { kind, target, origin, pointerdown_at: pd, pointerup_at: pu, started_at: now };
}

export function mark_perf_phase(trace, name, detail = "", extra = null) {
  if (!trace || !is_perf_recording()) return;
  const now = performance.now();
  const meta = {
    ...(trace.pointerdown_at != null ? { since_pointerdown: +(now - trace.pointerdown_at).toFixed(2) } : {}),
    ...(trace.pointerup_at != null ? { since_pointerup: +(now - trace.pointerup_at).toFixed(2) } : {}),
    since_handler: +(now - trace.started_at).toFixed(2),
    ...(extra || {}),
  };
  push_log(name, now - trace.origin, detail || trace.target, meta);
}

function poll_dom_stats(now) {
  if (now - last_dom_poll < DOM_POLL_MS) return;
  last_dom_poll = now;
  metrics.dom_nodes = document.getElementsByTagName("*").length;
  try {
    const anims = document.getAnimations?.({ subtree: true }) || [];
    let active = 0;
    for (let i = 0; i < anims.length; i++) {
      if (anims[i].playState === "running") active++;
    }
    metrics.running_anims = active;
  } catch {
    metrics.running_anims = 0;
  }
  const mem = performance.memory;
  metrics.heap_mb = mem?.usedJSHeapSize ? +(mem.usedJSHeapSize / (1024 * 1024)).toFixed(1) : 0;
  metrics.effects = document.documentElement.dataset.effects || "full";
}

function snap_refresh_hz(hz) {
  for (let i = 0; i < STD_REFRESH_RATES.length; i++) {
    const rate = STD_REFRESH_RATES[i];
    if (Math.abs(hz - rate) <= rate * 0.1) return rate;
  }
  return Math.max(60, Math.min(240, Math.round(hz)));
}

function compute_frame_percentiles(now) {
  if (frame_filled === 0) {
    metrics.samples = 0;
    metrics.p50 = 0;
    metrics.p95 = 0;
    metrics.p99 = 0;
    metrics.max = 0;
    metrics.low_fps = 0;
    return;
  }
  const cutoff = now - FRAME_WINDOW_MS;
  const active = [];
  for (let i = 0; i < frame_filled; i++) {
    const dt = frame_ring[i];
    const ts = frame_ts_ring[i];
    // Always retain the most recent spike if a stall exceeded FRAME_WINDOW_MS.
    if (dt > 0 && (ts >= cutoff || dt >= FRAME_WINDOW_MS)) active.push(dt);
  }
  if (!active.length) {
    for (let i = 0; i < frame_filled; i++) {
      if (frame_ring[i] > 0) active.push(frame_ring[i]);
    }
  }
  const count = active.length;
  metrics.samples = count;
  if (!count) return;
  active.sort((a, b) => a - b);
  metrics.p50 = +active[Math.min(count - 1, Math.floor(count * 0.5))].toFixed(1);
  metrics.p95 = +active[Math.min(count - 1, Math.floor(count * 0.95))].toFixed(1);
  metrics.p99 = +active[Math.min(count - 1, Math.floor(count * 0.99))].toFixed(1);
  metrics.max = +active[count - 1].toFixed(1);

  // Industry-standard 1% Low FPS: 1000 / mean(slowest 1% of frames, at least 1 frame).
  // Unlike raw P99, this captures a single severe hitch inside a high-refresh window.
  const worst_count = Math.max(1, Math.ceil(count * 0.01));
  let worst_sum = 0;
  for (let i = count - worst_count; i < count; i++) worst_sum += active[i];
  const worst_avg = worst_sum / worst_count;
  metrics.low_fps = worst_avg > 0 ? Math.min(999, Math.round(1000 / worst_avg)) : 0;

  // Estimate monitor refresh rate from the 20th-percentile frame interval so jank never lowers the baseline.
  if (count >= 20) {
    const fast_dt = active[Math.floor(count * 0.2)];
    if (fast_dt > 0 && fast_dt <= 19) {
      const candidate = snap_refresh_hz(1000 / fast_dt);
      if (candidate > metrics.refresh_hz) metrics.refresh_hz = candidate;
    }
  }
}

function on_frame(now) {
  if (!running) return;
  if (document.hidden) {
    was_hidden = true;
    last_frame_ts = 0;
    fps_window_start = 0;
    fps_window_frames = 0;
    raf_id = requestAnimationFrame(on_frame);
    return;
  }
  if (was_hidden) {
    was_hidden = false;
    last_frame_ts = now;
    fps_window_start = now;
    fps_window_frames = 0;
    raf_id = requestAnimationFrame(on_frame);
    return;
  }
  if (last_frame_ts > 0) {
    const dt = now - last_frame_ts;
    // Only background tabs are skipped above via visibilitychange; visible stalls >= 1s must be recorded honestly.
    if (dt > 0) {
      frame_ring[frame_cursor] = dt;
      frame_ts_ring[frame_cursor] = now;
      frame_cursor = (frame_cursor + 1) % MAX_FRAME_SAMPLES;
      if (frame_filled < MAX_FRAME_SAMPLES) frame_filled++;

      spark_ring[spark_cursor] = dt;
      spark_cursor = (spark_cursor + 1) % SPARK_SAMPLES;

      if (dt > 8.4) metrics.drop8++;
      if (dt > 16.8) metrics.drop16++;
      if (dt >= FRAME_SPIKE_MS) {
        push_log("frame-spike", dt, "", null);
      }

      fps_window_frames++;
      const span = now - fps_window_start;
      if (span >= 500) {
        metrics.fps = Math.round((fps_window_frames * 1000) / span);
        fps_window_start = now;
        fps_window_frames = 0;
        compute_frame_percentiles(now);
      }
    }
  } else {
    fps_window_start = now;
  }
  last_frame_ts = now;
  const root = document.documentElement;
  metrics.scrolling = root.hasAttribute("data-reader-scrolling");
  metrics.gliding = root.hasAttribute("data-send-gliding");
  metrics.effects = root.dataset.effects || "full";
  poll_dom_stats(now);
  raf_id = requestAnimationFrame(on_frame);
}

function short_script_name(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url, location.href);
    const base = parsed.pathname.split("/").pop() || parsed.hostname;
    return base;
  } catch {
    return String(url).split("/").pop() || "";
  }
}

function attach_observers() {
  if (typeof PerformanceObserver === "undefined") return;
  try {
    const long_obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        metrics.long_count++;
        if (entry.duration > metrics.long_max) metrics.long_max = +entry.duration.toFixed(1);
        const attr = entry.attribution?.[0];
        const detail = attr ? `${attr.name || "script"} (${attr.containerType || ""})` : entry.name;
        if (entry.duration >= 50 && !metrics.last_blocker) {
          metrics.last_blocker = `longtask ${Math.round(entry.duration)} ms`;
        }
        push_log("longtask", entry.duration, detail);
      }
    });
    long_obs.observe({ type: "longtask", buffered: false });
    observers.push(long_obs);
  } catch { /* unsupported */ }

  try {
    const loaf_obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        metrics.loaf_count++;
        const blocking = entry.blockingDuration || 0;
        if (entry.duration > metrics.loaf_max) metrics.loaf_max = +entry.duration.toFixed(1);
        const scripts = (entry.scripts || [])
          .slice()
          .sort((a, b) => (b.duration || 0) - (a.duration || 0))
          .slice(0, 3)
          .map((s) => ({
            fn: s.sourceFunctionName || "(anon)",
            file: short_script_name(s.sourceURL),
            invoker: s.invoker || "",
            dur: +(s.duration || 0).toFixed(1),
          }));
        const top = scripts[0];
        if (top && entry.duration >= 35) {
          metrics.last_blocker = `${top.fn || top.invoker || "loaf"} @ ${top.file} (${Math.round(entry.duration)} ms)`;
        }
        push_log("loaf", entry.duration, top ? `${top.fn} @ ${top.file}` : entry.name, { blocking: +blocking.toFixed(1), scripts });
      }
    });
    loaf_obs.observe({ type: "long-animation-frame", buffered: false });
    observers.push(loaf_obs);
  } catch { /* unsupported outside Chromium 123+ */ }

  try {
    const cls_obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        metrics.cls = +(metrics.cls + (entry.value || 0)).toFixed(4);
        const first = entry.sources?.[0]?.node;
        const detail = first ? String(first.className || first.tagName || "").slice(0, 60) : "";
        push_log("layout-shift", (entry.value || 0) * 1000, detail, { value: +Number(entry.value || 0).toFixed(4) });
      }
    });
    cls_obs.observe({ type: "layout-shift", buffered: false });
    observers.push(cls_obs);
  } catch { /* unsupported */ }
}

export function start_perf_monitor() {
  if (running) return;
  running = true;
  session_started_at = Date.now();
  last_frame_ts = 0;
  last_dom_poll = 0;
  was_hidden = Boolean(document.hidden);
  fps_window_start = 0;
  fps_window_frames = 0;
  attach_observers();

  visibility_listener = () => {
    if (document.hidden) {
      was_hidden = true;
      last_frame_ts = 0;
      fps_window_start = 0;
      fps_window_frames = 0;
    } else {
      was_hidden = true;
    }
  };
  document.addEventListener("visibilitychange", visibility_listener);

  view_listener = (event) => {
    metrics.view_publishes++;
    if (!perf_debug_recording.value) return;
    const reason = String(event?.detail?.reason || "").slice(0, 64);
    if (reason) view_source_counts.set(reason, (view_source_counts.get(reason) || 0) + 1);
    push_log("view-publish", undefined, reason);
  };
  document.addEventListener("discuss:view", view_listener);

  pointerdown_listener = (event) => {
    if (!perf_debug_recording.value) return;
    const info = input_info(event);
    if (!info) return;
    last_pointerdown = { ts: performance.now(), ...info };
    // A new pointerdown invalidates any earlier pointerup from a previous interaction.
    last_pointerup = null;
  };
  document.addEventListener("pointerdown", pointerdown_listener, { capture: true, passive: true });

  pointerup_listener = (event) => {
    if (!perf_debug_recording.value) return;
    const info = input_info(event);
    if (!info) return;
    last_pointerup = { ts: performance.now(), ...info };
  };
  document.addEventListener("pointerup", pointerup_listener, { capture: true, passive: true });

  keydown_listener = (event) => {
    if (!perf_debug_recording.value) return;
    if (INPUT_RESET_KEYS.has(event.key)) {
      last_pointerdown = null;
      last_pointerup = null;
    }
  };
  document.addEventListener("keydown", keydown_listener, { capture: true, passive: true });

  click_listener = (event) => {
    if (!perf_debug_recording.value) return;
    const info = input_info(event);
    if (info) push_log("action", undefined, info.label);
  };
  document.addEventListener("click", click_listener, { capture: true, passive: true });

  window.__codiscuss_perf = {
    get recording() { return perf_debug_recording.value; },
    mark: mark_perf,
    snapshot: collect_dom_snapshot,
    metrics,
    export_json: build_perf_report,
  };
  raf_id = requestAnimationFrame(on_frame);
}

export function stop_perf_monitor() {
  if (!running) return;
  running = false;
  if (raf_id) { cancelAnimationFrame(raf_id); raf_id = 0; }
  for (const obs of observers) {
    try { obs.disconnect(); } catch { /* ignore */ }
  }
  observers = [];
  if (view_listener) { document.removeEventListener("discuss:view", view_listener); view_listener = null; }
  if (pointerdown_listener) { document.removeEventListener("pointerdown", pointerdown_listener, { capture: true }); pointerdown_listener = null; }
  if (pointerup_listener) { document.removeEventListener("pointerup", pointerup_listener, { capture: true }); pointerup_listener = null; }
  if (keydown_listener) { document.removeEventListener("keydown", keydown_listener, { capture: true }); keydown_listener = null; }
  if (click_listener) { document.removeEventListener("click", click_listener, { capture: true }); click_listener = null; }
  if (visibility_listener) { document.removeEventListener("visibilitychange", visibility_listener); visibility_listener = null; }
  last_pointerdown = null;
  last_pointerup = null;
  delete window.__codiscuss_perf;
}

export function toggle_perf_recording() {
  if (perf_debug_recording.value) {
    perf_debug_recording.value = false;
    perf_debug_log_count.value = log_entries.length;
    return false;
  }
  log_entries = [];
  view_source_counts.clear();
  record_started_at = performance.now();
  perf_debug_recording.value = true;
  const snap = collect_dom_snapshot();
  metrics.dom_nodes = snap.dom_nodes;
  metrics.running_anims = snap.running_anims;
  push_log("record-start", undefined, "", {
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    ua: navigator.userAgent,
    dom_nodes: snap.dom_nodes,
    running_anims: snap.running_anims,
    anims_top: snap.anims_top,
  });
  perf_debug_log_count.value = log_entries.length;
  return true;
}

export function clear_perf_stats() {
  frame_ring.fill(0);
  frame_ts_ring.fill(0);
  spark_ring.fill(0);
  frame_cursor = 0;
  frame_filled = 0;
  spark_cursor = 0;
  metrics.fps = 0;
  metrics.low_fps = 0;
  metrics.refresh_hz = 0;
  metrics.samples = 0;
  metrics.p50 = 0;
  metrics.p95 = 0;
  metrics.p99 = 0;
  metrics.max = 0;
  metrics.drop8 = 0;
  metrics.drop16 = 0;
  metrics.long_count = 0;
  metrics.long_max = 0;
  metrics.loaf_count = 0;
  metrics.loaf_max = 0;
  metrics.cls = 0;
  metrics.last_blocker = "";
  metrics.view_publishes = 0;
  log_entries = [];
  view_source_counts.clear();
  record_started_at = performance.now();
  perf_debug_log_count.value = 0;
}

export function spark_cursor_index() {
  return spark_cursor;
}

function top_view_sources(limit = 8) {
  return [...view_source_counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([source, count]) => ({ source, count }));
}

export function build_perf_report() {
  const snap = collect_dom_snapshot();
  return {
    generated_at: new Date().toISOString(),
    session_started_at: session_started_at ? new Date(session_started_at).toISOString() : null,
    url: location.href,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    effects: document.documentElement.dataset.effects || "full",
    user_agent: navigator.userAgent,
    summary: {
      ...metrics,
      dom_nodes: snap.dom_nodes,
      running_anims: snap.running_anims,
      anims_top: snap.anims_top,
      view_sources: top_view_sources(),
    },
    log_count: log_entries.length,
    entries: log_entries.slice(),
  };
}

export function format_perf_summary() {
  const top_events = log_entries
    .filter((item) => item.kind === "loaf" || item.kind === "longtask" || item.kind === "frame-spike" || item.kind === "nav-open" || item.kind === "room-switch" || item.kind === "room-highlight" || item.kind === "room-ready" || item.kind === "tab-highlight" || item.kind === "tab-ready" || item.kind === "grow-rows" || item.kind === "grow-turns" || item.kind === "private-mount")
    .slice()
    .sort((a, b) => (b.dur || 0) - (a.dur || 0))
    .slice(0, 8);
  const sources = top_view_sources(5);
  const lines = [
    `CoDiscuss Perf (${window.innerWidth}x${window.innerHeight} @ ${window.devicePixelRatio || 1}x, effects=${metrics.effects}${metrics.refresh_hz ? `, ~${metrics.refresh_hz}Hz` : ""})`,
    `FPS: ${metrics.fps} | 1% Low: ${metrics.low_fps} | P50/P95/P99/Max: ${metrics.p50}/${metrics.p95}/${metrics.p99}/${metrics.max} ms (3s window)`,
    `Drops: >8.3ms ${metrics.drop8}, >16.7ms ${metrics.drop16} | LongTasks: ${metrics.long_count} (max ${metrics.long_max} ms) | LoAF: ${metrics.loaf_count} (max ${metrics.loaf_max} ms)`,
    `DOM: ${metrics.dom_nodes} | Anims: ${metrics.running_anims} | CLS: ${metrics.cls} | Heap: ${metrics.heap_mb ? `${metrics.heap_mb} MB` : "n/a"} | view-publish: ${metrics.view_publishes}`,
  ];
  if (sources.length) {
    lines.push(`View sources: ${sources.map((s) => `${s.source}x${s.count}`).join(", ")}`);
  }
  if (top_events.length) {
    lines.push("Top spikes:");
    for (const item of top_events) {
      const ctx = [item.scrolling ? "scrolling" : "", item.gliding ? "gliding" : ""].filter(Boolean).join(",");
      lines.push(`- [${item.t}ms] ${item.kind} ${item.dur ?? ""}ms${item.detail ? ` ${item.detail}` : ""}${ctx ? ` (${ctx})` : ""}`);
    }
  }
  return lines.join("\n");
}

export function download_perf_json() {
  const report = build_perf_report();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `codiscuss-perf-${stamp}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
