import { markRaw, reactive } from "vue";

// Keep inline visual iframes alive across room switches so returning shows them immediately with their state intact.
// Hidden entries are evicted after 5 minutes idle or when more than 8 hidden frames are kept (LRU).
export const INLINE_VISUAL_POOL_MAX_HIDDEN = 8;
export const INLINE_VISUAL_POOL_IDLE_MS = 5 * 60 * 1000;

export const inline_visual_pool = reactive([]);
let sync_entry_callback = null;

export function register_inline_visual_sync(fn) {
  sync_entry_callback = fn;
  return () => { if (sync_entry_callback === fn) sync_entry_callback = null; };
}

export function sync_inline_visual_entry(entry) {
  sync_entry_callback?.(entry);
}

export function hash_inline_visual(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

function clear_timer(entry) {
  if (entry?.evict_timer) {
    window.clearTimeout(entry.evict_timer);
    entry.evict_timer = 0;
  }
}

export function evict_inline_visual(key) {
  const index = inline_visual_pool.findIndex(entry => entry.key === key);
  if (index < 0) return;
  const [entry] = inline_visual_pool.splice(index, 1);
  clear_timer(entry);
  entry.owner = null;
  entry.el = null;
}

export function trim_hidden_inline_visuals() {
  const hidden = inline_visual_pool.filter(entry => !entry.owner);
  if (hidden.length <= INLINE_VISUAL_POOL_MAX_HIDDEN) return;
  hidden.sort((a, b) => a.last_used - b.last_used);
  const remove = hidden.length - INLINE_VISUAL_POOL_MAX_HIDDEN;
  for (let index = 0; index < remove; index++) evict_inline_visual(hidden[index].key);
}

export function schedule_inline_visual_evict(entry) {
  if (!entry || entry.evict_timer) return;
  entry.evict_timer = window.setTimeout(() => {
    entry.evict_timer = 0;
    if (!entry.owner) evict_inline_visual(entry.key);
  }, INLINE_VISUAL_POOL_IDLE_MS);
}

export function find_inline_visual_entry(key) {
  return inline_visual_pool.find(entry => entry.key === key) || null;
}

/**
 * Attach an InlineHtmlFrame owner to a pooled iframe entry, creating it if absent.
 * Returns the reactive pool entry.
 */
export function attach_inline_visual(spec, owner) {
  let entry = find_inline_visual_entry(spec.key);
  if (!entry) {
    // Evict older entries belonging to the same visual ID if its content changed.
    for (let index = inline_visual_pool.length - 1; index >= 0; index--) {
      if (inline_visual_pool[index].visual_id === spec.visual_id && inline_visual_pool[index].key !== spec.key) {
        evict_inline_visual(inline_visual_pool[index].key);
      }
    }
    const raw_owner = markRaw(owner);
    entry = reactive({
      key: spec.key,
      visual_id: spec.visual_id,
      srcdoc: spec.srcdoc,
      title: spec.title,
      sandbox: spec.sandbox,
      ready: false,
      painted: false,
      last_used: Date.now(),
      evict_timer: 0,
      owner: raw_owner,
      el: null,
      rect: null,
      clip: null,
      width: 480,
      height: spec.height || 220,
      on_load: owner.on_load,
    });
    inline_visual_pool.push(entry);
  } else {
    clear_timer(entry);
    entry.last_used = Date.now();
    entry.owner = markRaw(owner);
    entry.on_load = owner.on_load;
    if (entry.ready) owner.on_load?.(entry);
  }
  return entry;
}

export function detach_inline_visual(key, owner) {
  const entry = find_inline_visual_entry(key);
  if (!entry || entry.owner !== owner) return;
  entry.owner = null;
  entry.on_load = null;
  entry.rect = null;
  entry.clip = null;
  entry.last_used = Date.now();
  sync_entry_callback?.(entry);
  schedule_inline_visual_evict(entry);
  trim_hidden_inline_visuals();
}

export function clear_inline_visual_pool() {
  for (const entry of inline_visual_pool.splice(0)) {
    clear_timer(entry);
    entry.owner = null;
    entry.el = null;
  }
}

/**
 * Compute clip-path inset, interactivity, and optional bottom fade mask for a pooled iframe
 * relative to `rect`, intersecting every clipping ancestor (e.g. folded answer cards with
 * overflow: hidden) up to `transcript`.
 */
export function compute_visual_clip(slot, transcript, rect, get_style = el => window.getComputedStyle(el)) {
  let visible_top = rect.top;
  let visible_right = rect.left + rect.width;
  let visible_bottom = rect.top + rect.height;
  let visible_left = rect.left;
  let interactive = true;
  let mask_bottom = null;

  let current = slot?.parentElement || null;
  while (current) {
    const style = get_style(current);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") {
      return { hidden: true };
    }
    if (style.pointerEvents === "none") interactive = false;
    const is_transcript = current === transcript;
    const clip_x = is_transcript || (style.overflowX && style.overflowX !== "visible");
    const clip_y = is_transcript || (style.overflowY && style.overflowY !== "visible");
    if (clip_x || clip_y) {
      const bounds = current.getBoundingClientRect();
      if (clip_y) {
        visible_top = Math.max(visible_top, bounds.top);
        if (bounds.bottom < visible_bottom) {
          visible_bottom = bounds.bottom;
          const has_mask = (style.maskImage && style.maskImage !== "none") || (style.webkitMaskImage && style.webkitMaskImage !== "none");
          if (has_mask) mask_bottom = bounds.bottom - rect.top;
        }
      }
      if (clip_x) {
        visible_left = Math.max(visible_left, bounds.left);
        visible_right = Math.min(visible_right, bounds.right);
      }
      if (visible_bottom <= visible_top || visible_right <= visible_left) {
        return { hidden: true };
      }
    }
    if (is_transcript) break;
    current = current.parentElement;
  }

  const top = Math.max(0, Math.round(visible_top - rect.top));
  const right = Math.max(0, Math.round(rect.left + rect.width - visible_right));
  const bottom = Math.max(0, Math.round(rect.top + rect.height - visible_bottom));
  const left = Math.max(0, Math.round(visible_left - rect.left));
  if (top + bottom >= rect.height || left + right >= rect.width) {
    return { hidden: true };
  }
  const inset = (top || right || bottom || left) ? `${top}px ${right}px ${bottom}px ${left}px` : "";
  const mask = mask_bottom !== null
    ? `linear-gradient(to bottom, #000 ${Math.max(0, Math.round(mask_bottom - 48))}px, transparent ${Math.round(mask_bottom)}px)`
    : "";
  return { hidden: false, inset, interactive, mask };
}
