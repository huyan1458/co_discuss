import { nextTick, ref, watch } from "vue";

/**
 * Mount a visible prefix immediately and append one batch per frame. Measure through Vue's
 * patch, leaving half the 4 ms target for style/layout. A new source or unmount cancels growth.
 */
export function use_frame_limit(total, identity, first, max_batch, name) {
  const limit = ref(0);
  watch([total, identity], ([size, key], previous, on_cleanup) => {
    limit.value = Math.min(size, previous.length && previous[1] === key ? Math.max(first, limit.value) : first);
    if (limit.value >= size) return;
    let batch = Math.min(4, max_batch), cancelled = false;
    // Give the initial update its own paint, even if it ran just before rAF.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(grow); });
    on_cleanup(() => { cancelled = true; cancelAnimationFrame(frame); });
    async function grow() {
      const start = performance.now();
      limit.value = Math.min(size, limit.value + batch);
      await nextTick();
      if (cancelled) return;
      const cost = performance.now() - start;
      if (is_perf_recording() && start >= record_started_at) {
        const stats = patch_stats[name] ??= { batches: 0, max_ms: 0, over_4ms: 0 };
        stats.batches++;
        stats.max_ms = Math.max(stats.max_ms, cost);
        if (cost > PATCH_BUDGET_MS) stats.over_4ms++;
      }
      if (limit.value >= size) return;
      const target = PATCH_BUDGET_MS / 2;
      batch = Math.max(1, Math.min(max_batch, batch * 2, Math.floor(batch * target / Math.max(cost, 0.1))));
      frame = requestAnimationFrame(grow);
    }
  }, { immediate: true });
  return limit;
}

const STORAGE_KEY = "codiscuss.perf-debug";
const MAX_FRAME_SAMPLES = 600;
const FRAME_WINDOW_MS = 3000;
const SPARK_SAMPLES = 60;
const MAX_LOG_ENTRIES = 2000;
const FRAME_SPIKE_MS = 25;
// Work targets only. rAF includes the wait for VSync and cannot tell how much of
// that interval the main thread used (especially on a 60 Hz display).
const MAIN_BUDGET_MS = { 144: 6.9, 165: 6 };
const PATCH_BUDGET_MS = 4;
let patch_stats = Object.create(null);
// Inclusive cadence bins. Allow timestamp jitter above the physical 6.06, 6.94
// and 8.33 ms periods. Keep drop8/drop16 on their original, independent cutoffs.
const RAF_CADENCE_MS = { 165: 6.4, 144: 7.3, 120: 8.6 };
const RAF_UPPER_MS = [RAF_CADENCE_MS[165], RAF_CADENCE_MS[144], RAF_CADENCE_MS[120], 12, 16.8, 25];
const DROP8_MS = 8.4, DROP16_MS = 16.8;
const RAF_JITTER_MS = 0.35;
const CALIBRATION_FRAMES = 20;
const RAF_CONTEXT_SIZE = 2048;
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
let stopped_summary = null;
let interaction_id = 0;
const raf_bins = new Uint32Array(RAF_UPPER_MS.length + 1);
const raf_context = new Array(RAF_CONTEXT_SIZE);
let context_count = 0, recorded_frames = 0, saved_through = 0, keep_through = 0;
let slow_frames = 0;
// Before calibration use a 60 Hz allowance instead of calling every 60 Hz frame slow.
let slow_threshold = 1000 / 60 + RAF_JITTER_MS;

// Read the two preceding intervals from the rolling series. Overlapping windows share
// rows. The ring is independent of the event log and doesn't trigger Vue updates.
function record_interval(dt) {
  let bin = 0;
  while (bin < RAF_UPPER_MS.length && dt > RAF_UPPER_MS[bin] + 1e-6) bin++;
  raf_bins[bin]++;
  const id = ++recorded_frames;
  // Retain the calibration samples too: a short interaction immediately after
  // Record can finish before we have an estimate for this display.
  if (frame_filled <= CALIBRATION_FRAMES) keep_through = Math.max(keep_through, id);
  const slow = dt > slow_threshold + 1e-6;
  if (slow) {
    keep_through = id + 2;
    slow_frames++;
  }
  if (id > keep_through) return;
  for (let back = Math.min(2, frame_filled - 1, id - saved_through - 1); back >= 0; back--) {
    const pos = (frame_cursor + MAX_FRAME_SAMPLES - 1 - back) % MAX_FRAME_SAMPLES;
    const slot = context_count++ % RAF_CONTEXT_SIZE;
    const row = raf_context[slot] ??= {};
    row.frame = id - back;
    row.t = frame_ts_ring[pos] - record_started_at;
    row.dt = frame_ring[pos];
    row.calibrating = frame_filled <= CALIBRATION_FRAMES;
    row.slow = !back && slow;
    row.threshold_ms = row.slow ? +slow_threshold.toFixed(2) : null;
  }
  saved_through = id;
}

function interval_report() {
  const count = Math.min(context_count, RAF_CONTEXT_SIZE);
  return {
    upper_ms: [...RAF_UPPER_MS, null], counts: Array.from(raf_bins), samples: recorded_frames,
    cadence_upper_ms: { ...RAF_CADENCE_MS }, drop8_ms: DROP8_MS, drop16_ms: DROP16_MS,
    slow: slow_frames, omitted: context_count - count,
    context: Array.from({ length: count }, (_, i) => {
      const row = raf_context[(context_count - count + i) % RAF_CONTEXT_SIZE];
      return { ...row, t: +row.t.toFixed(2), dt: +row.dt.toFixed(2) };
    }),
  };
}

export const metrics = {
  longtask_supported: false,
  loaf_supported: false,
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
let dom_timer = 0, dom_idle = 0;
let last_snapshot = null;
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
  return { kind, target, origin, pointerdown_at: pd, pointerup_at: pu, started_at: now, interaction_id: ++interaction_id };
}

export function mark_perf_phase(trace, name, detail = "", extra = null) {
  if (!trace || !is_perf_recording() || trace.started_at < record_started_at) return;
  const now = performance.now();
  const meta = {
    interaction_id: trace.interaction_id,
    start_ms: +(trace.origin - record_started_at).toFixed(2),
    ...(trace.pointerdown_at != null ? { since_pointerdown: +(now - trace.pointerdown_at).toFixed(2) } : {}),
    ...(trace.pointerup_at != null ? { since_pointerup: +(now - trace.pointerup_at).toFixed(2) } : {}),
    since_handler: +(now - trace.started_at).toFixed(2),
    ...(extra || {}),
  };
  push_log(name, now - trace.origin, detail || trace.target, meta);
}

function schedule_dom_poll(delay = 0) {
  if (!running || document.hidden || dom_timer || dom_idle) return;
  dom_timer = window.setTimeout(() => {
    dom_timer = 0;
    if (window.requestIdleCallback) dom_idle = window.requestIdleCallback(poll_dom_stats, { timeout: DOM_POLL_MS });
    else poll_dom_stats();
  }, delay);
}

function poll_dom_stats() {
  dom_idle = 0;
  if (!running || document.hidden) return;
  last_snapshot = { ...collect_dom_snapshot(), at: performance.now() };
  metrics.dom_nodes = last_snapshot.dom_nodes;
  metrics.running_anims = last_snapshot.running_anims;
  const mem = performance.memory;
  metrics.heap_mb = mem?.usedJSHeapSize ? +(mem.usedJSHeapSize / (1024 * 1024)).toFixed(1) : 0;
  metrics.effects = document.documentElement.dataset.effects || "full";
  schedule_dom_poll(DOM_POLL_MS);
}

// Called synchronously by highlight/ready markers. Never force layout in their rAF.
function cached_snapshot() {
  if (!last_snapshot) return { dom_nodes: null, running_anims: null, anims_top: [], snapshot_age_ms: null };
  const { at, ...snapshot } = last_snapshot;
  return { ...snapshot, snapshot_age_ms: Math.round(performance.now() - at) };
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
  if (count >= CALIBRATION_FRAMES) {
    const fast_dt = active[Math.floor(count * 0.2)];
    if (fast_dt > 0 && fast_dt <= 19) {
      const candidate = snap_refresh_hz(1000 / fast_dt);
      if (candidate >= metrics.refresh_hz) {
        metrics.refresh_hz = candidate;
        // A measured ~7.6 ms cadence can snap to 144 Hz. Do not treat that
        // steady cadence as a series of misses merely because of rounding.
        const nominal = RAF_CADENCE_MS[candidate] ?? 1000 / candidate + RAF_JITTER_MS;
        slow_threshold = fast_dt > nominal ? fast_dt + RAF_JITTER_MS : nominal;
      }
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

      if (dt > DROP8_MS + 1e-6) metrics.drop8++;
      if (dt > DROP16_MS + 1e-6) metrics.drop16++;
      if (perf_debug_recording.value) record_interval(dt);
      // Preserve the legacy marker once per run, even under sustained 40 Hz throttling.
      if (dt >= FRAME_SPIKE_MS && (frame_filled < 2 || frame_ring[(frame_cursor + MAX_FRAME_SAMPLES - 2) % MAX_FRAME_SAMPLES] < FRAME_SPIKE_MS)) {
        push_log("frame-spike", dt, "", null);
      }

      fps_window_frames++;
      const span = now - fps_window_start;
      if (frame_filled === CALIBRATION_FRAMES && span < 500) compute_frame_percentiles(now);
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
  metrics.longtask_supported = metrics.loaf_supported = false;
  if (typeof PerformanceObserver === "undefined") return;
  const supported = PerformanceObserver.supportedEntryTypes || [];
  if (supported.includes("longtask")) try {
    const long_obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.startTime < record_started_at) continue;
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
    metrics.longtask_supported = true;
  } catch { /* unsupported */ }

  if (supported.includes("long-animation-frame")) try {
    const loaf_obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.startTime < record_started_at) continue;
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
    metrics.loaf_supported = true;
  } catch { /* unsupported outside Chromium 123+ */ }

  if (supported.includes("layout-shift")) try {
    const cls_obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.startTime < record_started_at || entry.hadRecentInput) continue;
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
  reset_window();
  schedule_dom_poll();
  was_hidden = Boolean(document.hidden);
  attach_observers();

  visibility_listener = () => {
    was_hidden = true;
    if (!document.hidden) {
      reset_window();
      schedule_dom_poll();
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
    snapshot: cached_snapshot,
    metrics,
    export_json: build_perf_report,
  };
  raf_id = requestAnimationFrame(on_frame);
}

export function stop_perf_monitor() {
  if (!running) return;
  running = false;
  window.clearTimeout(dom_timer);
  if (dom_idle) window.cancelIdleCallback(dom_idle);
  dom_timer = dom_idle = 0;
  last_snapshot = null;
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
    compute_frame_percentiles(performance.now());
    stopped_summary = current_summary();
    perf_debug_recording.value = false;
    perf_debug_log_count.value = log_entries.length;
    return false;
  }
  clear_perf_stats();
  perf_debug_recording.value = true;
  push_log("record-start", undefined, "", {
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    ua: navigator.userAgent,
    ...cached_snapshot(),
  });
  perf_debug_log_count.value = log_entries.length;
  return true;
}

function reset_window() {
  last_frame_ts = fps_window_start = fps_window_frames = 0;
  slow_threshold = 1000 / 60 + RAF_JITTER_MS;
  keep_through = 0;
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
}

export function clear_perf_stats() {
  reset_window();
  stopped_summary = null;
  patch_stats = Object.create(null);
  raf_bins.fill(0);
  context_count = recorded_frames = saved_through = slow_frames = interaction_id = 0;
  last_pointerdown = last_pointerup = null;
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

function current_summary() {
  return {
    ...metrics,
    ...cached_snapshot(),
    ...(!metrics.longtask_supported ? { long_count: null, long_max: null } : {}),
    ...(!metrics.loaf_supported ? { loaf_count: null, loaf_max: null } : {}),
    view_sources: top_view_sources(),
  };
}

export function build_perf_report() {
  return {
    generated_at: new Date().toISOString(),
    session_started_at: session_started_at ? new Date(session_started_at).toISOString() : null,
    url: location.href,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    effects: document.documentElement.dataset.effects || "full",
    user_agent: navigator.userAgent,
    summary: stopped_summary ? { ...stopped_summary } : current_summary(),
    main_thread_budget_ms: { ...MAIN_BUDGET_MS },
    // Measured Vue commits only. Layout and paint still need a browser trace.
    vue_patch: { budget_ms: PATCH_BUDGET_MS, groups: Object.fromEntries(Object.entries(patch_stats).map(([key, stats]) => [key, { ...stats }])) },
    raf: interval_report(),
    log_count: log_entries.length,
    entries: log_entries.slice(),
  };
}

export function format_perf_summary() {
  const stats = stopped_summary || current_summary();
  const long = stats.longtask_supported ? `${stats.long_count} (max ${stats.long_max} ms)` : "n/a";
  const loaf = stats.loaf_supported ? `${stats.loaf_count} (max ${stats.loaf_max} ms)` : "n/a";
  const top_events = log_entries
    .filter((item) => item.kind === "loaf" || item.kind === "longtask" || item.kind === "frame-spike" || item.kind === "nav-open" || item.kind === "room-switch" || item.kind === "room-highlight" || item.kind === "room-ready" || item.kind === "tab-highlight" || item.kind === "tab-ready" || item.kind === "grow-rows" || item.kind === "grow-turns" || item.kind === "private-mount")
    .slice()
    .sort((a, b) => (b.dur || 0) - (a.dur || 0))
    .slice(0, 8);
  const sources = top_view_sources(5);
  const lines = [
    `CoDiscuss Perf (${window.innerWidth}x${window.innerHeight} @ ${window.devicePixelRatio || 1}x, effects=${stats.effects}${stats.refresh_hz ? `, ~${stats.refresh_hz}Hz` : ""})`,
    `FPS: ${stats.fps} | 1% Low: ${stats.low_fps} | P50/P95/P99/Max: ${stats.p50}/${stats.p95}/${stats.p99}/${stats.max} ms (3s window)`,
    `Drops: >8.4ms ${stats.drop8}, >16.8ms ${stats.drop16} | LongTasks: ${long} | LoAF: ${loaf}`,
    `DOM: ${stats.dom_nodes ?? "n/a"} | Anims: ${stats.running_anims ?? "n/a"} | CLS: ${stats.cls} | Heap: ${stats.heap_mb ? `${stats.heap_mb} MB` : "n/a"} | view-publish: ${stats.view_publishes}`,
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
