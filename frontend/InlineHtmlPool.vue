<script setup>
import { onBeforeUnmount, watch } from "vue";
import { clear_inline_visual_pool, inline_visual_pool } from "./inline-visual-pool.js";

function frame_ref(entry, el) {
  entry.el = el || null;
}

function frame_loaded(entry) {
  entry.ready = true;
  entry.on_load?.();
}

function frame_style(entry) {
  const rect = entry.rect;
  const clip = entry.clip;
  if (entry.owner && entry.ready && rect && !clip?.hidden) {
    return {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      clipPath: clip?.inset ? `inset(${clip.inset})` : undefined,
      visibility: "visible",
      pointerEvents: "auto",
      zIndex: "1",
    };
  }
  return {
    left: "-99999px",
    top: "0px",
    width: `${entry.width || 480}px`,
    height: `${entry.height || 220}px`,
    clipPath: undefined,
    visibility: "hidden",
    pointerEvents: "none",
    zIndex: "-1",
  };
}

let raf = 0;
function sync_rects() {
  let has_active = false;
  for (const entry of inline_visual_pool) {
    const owner = entry.owner;
    if (!owner) {
      entry.rect = null;
      entry.clip = null;
      continue;
    }
    has_active = true;
    const slot = owner.get_slot?.();
    if (!slot) {
      entry.rect = null;
      entry.clip = { hidden: true };
      continue;
    }
    const rect = slot.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      entry.rect = null;
      entry.clip = { hidden: true };
      continue;
    }
    const next = {
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    entry.width = next.width;
    entry.height = next.height;
    const prev = entry.rect;
    if (!prev || prev.left !== next.left || prev.top !== next.top || prev.width !== next.width || prev.height !== next.height) {
      entry.rect = next;
    }
    const transcript = owner.get_transcript?.();
    if (transcript) {
      const bounds = transcript.getBoundingClientRect();
      const top = Math.max(0, Math.round(bounds.top - next.top));
      const right = Math.max(0, Math.round(next.left + next.width - bounds.right));
      const bottom = Math.max(0, Math.round(next.top + next.height - bounds.bottom));
      const left = Math.max(0, Math.round(bounds.left - next.left));
      if (top + bottom >= next.height || left + right >= next.width) {
        entry.clip = { hidden: true };
      } else {
        const inset = (top || right || bottom || left) ? `${top}px ${right}px ${bottom}px ${left}px` : "";
        if (!entry.clip || entry.clip.hidden || entry.clip.inset !== inset) {
          entry.clip = { hidden: false, inset };
        }
      }
    } else if (!entry.clip || entry.clip.hidden || entry.clip.inset) {
      entry.clip = { hidden: false, inset: "" };
    }
  }
  if (has_active) raf = window.requestAnimationFrame(sync_rects);
  else raf = 0;
}

function start_loop() {
  if (!inline_visual_pool.some(entry => entry.owner)) return;
  if (!raf) sync_rects();
}

watch(() => inline_visual_pool.map(entry => Boolean(entry.owner)).join(), () => start_loop(), { flush: "post" });

onBeforeUnmount(() => {
  if (raf) { window.cancelAnimationFrame(raf); raf = 0; }
  clear_inline_visual_pool();
});
</script>

<template>
  <Teleport to="body">
    <div v-if="inline_visual_pool.length" class="channel-inline-html-pool">
      <iframe v-for="entry in inline_visual_pool" :key="entry.key" :ref="el => frame_ref(entry, el)"
        class="channel-inline-html-pool-frame"
        :style="frame_style(entry)"
        :aria-hidden="!(entry.owner && entry.ready && !entry.clip?.hidden)"
        :tabindex="entry.owner && entry.ready && !entry.clip?.hidden ? undefined : -1"
        :sandbox="entry.sandbox"
        referrerpolicy="no-referrer"
        :srcdoc="entry.srcdoc"
        :title="entry.title"
        @load="frame_loaded(entry)"></iframe>
    </div>
  </Teleport>
</template>
