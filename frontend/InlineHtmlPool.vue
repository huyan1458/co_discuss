<script setup>
import { onBeforeUnmount, watch } from "vue";
import { clear_inline_visual_pool, compute_visual_clip, inline_visual_pool, register_inline_visual_sync } from "./inline-visual-pool.js";

function hide_entry_el(entry) {
  const el = entry.el;
  if (!el) return;
  const s = el.style;
  s.left = "-99999px";
  s.top = "0px";
  s.width = `${entry.width || 480}px`;
  s.height = `${entry.height || 220}px`;
  s.clipPath = "";
  s.maskImage = "";
  s.webkitMaskImage = "";
  s.opacity = "0";
  s.visibility = "hidden";
  s.pointerEvents = "none";
  s.zIndex = "-1";
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("tabindex", "-1");
}

function stage_entry_el(entry, rect, clip) {
  const el = entry.el;
  if (!el) return;
  // Keep loading frames at their real slot rect with opacity: 0 so Chromium does not throttle their rAF/ResizeObserver.
  const s = el.style;
  s.left = `${rect.left}px`;
  s.top = `${rect.top}px`;
  s.width = `${rect.width}px`;
  s.height = `${rect.height}px`;
  s.clipPath = clip.inset ? `inset(${clip.inset})` : "";
  s.maskImage = "";
  s.webkitMaskImage = "";
  s.opacity = "0";
  s.visibility = "visible";
  s.pointerEvents = "none";
  s.zIndex = "0";
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("tabindex", "-1");
}

function show_entry_el(entry, rect, clip) {
  const el = entry.el;
  if (!el) return;
  const s = el.style;
  s.left = `${rect.left}px`;
  s.top = `${rect.top}px`;
  s.width = `${rect.width}px`;
  s.height = `${rect.height}px`;
  s.clipPath = clip.inset ? `inset(${clip.inset})` : "";
  s.maskImage = clip.mask || "";
  s.webkitMaskImage = clip.mask || "";
  s.opacity = "1";
  s.visibility = "visible";
  s.pointerEvents = clip.interactive === false ? "none" : "auto";
  s.zIndex = "1";
  el.setAttribute("aria-hidden", "false");
  el.removeAttribute("tabindex");
}

function sync_entry(entry) {
  const owner = entry?.owner;
  if (!owner) {
    entry.rect = null;
    entry.clip = null;
    hide_entry_el(entry);
    return false;
  }
  const slot = owner.get_slot?.();
  if (!slot) {
    entry.rect = null;
    entry.clip = { hidden: true };
    hide_entry_el(entry);
    return true;
  }
  const rect = slot.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    entry.rect = null;
    entry.clip = { hidden: true };
    hide_entry_el(entry);
    return true;
  }
  const next = {
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
  entry.width = next.width;
  entry.height = next.height;
  // Fast-path: skip ancestor style walks when completely outside the viewport.
  if (next.top + next.height <= 0 || next.top >= window.innerHeight || next.left + next.width <= 0 || next.left >= window.innerWidth) {
    entry.rect = null;
    entry.clip = { hidden: true };
    hide_entry_el(entry);
    return true;
  }
  const transcript = owner.get_transcript?.();
  const next_clip = compute_visual_clip(slot, transcript, next);
  entry.rect = next;
  entry.clip = next_clip;
  if (next_clip.hidden) hide_entry_el(entry);
  else if (!entry.ready || owner.is_shown?.() === false) stage_entry_el(entry, next, next_clip);
  else show_entry_el(entry, next, next_clip);
  return true;
}

function frame_ref(entry, el) {
  entry.el = el || null;
  if (el) sync_entry(entry);
}

function frame_loaded(entry) {
  entry.ready = true;
  entry.on_load?.(entry);
  sync_entry(entry);
}

let raf = 0;
function sync_rects() {
  let has_active = false;
  for (const entry of inline_visual_pool) {
    if (sync_entry(entry)) has_active = true;
  }
  if (has_active) raf = window.requestAnimationFrame(sync_rects);
  else raf = 0;
}

function start_loop() {
  if (!inline_visual_pool.some(entry => entry.owner)) return;
  if (!raf) sync_rects();
}

const unregister_sync = register_inline_visual_sync(sync_entry);
watch(() => inline_visual_pool.map(entry => Boolean(entry.owner)).join(), () => start_loop(), { flush: "post" });

onBeforeUnmount(() => {
  unregister_sync();
  if (raf) { window.cancelAnimationFrame(raf); raf = 0; }
  clear_inline_visual_pool();
});
</script>

<template>
  <div v-if="inline_visual_pool.length" class="channel-inline-html-pool">
    <iframe v-for="entry in inline_visual_pool" :key="entry.key" :ref="el => frame_ref(entry, el)"
      class="channel-inline-html-pool-frame"
      style="left: -99999px; top: 0px; visibility: hidden; pointer-events: none; z-index: -1;"
      aria-hidden="true"
      tabindex="-1"
      :sandbox="entry.sandbox"
      referrerpolicy="no-referrer"
      :srcdoc="entry.srcdoc"
      :title="entry.title"
      @load="frame_loaded(entry)"></iframe>
  </div>
</template>
