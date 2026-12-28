import { markRaw, reactive } from "vue";

// Keep inline visual iframes alive across room switches so returning shows them immediately with their state intact.
// Hidden entries are evicted after 5 minutes idle or when more than 8 hidden frames are kept (LRU).
export const INLINE_VISUAL_POOL_MAX_HIDDEN = 8;
export const INLINE_VISUAL_POOL_IDLE_MS = 5 * 60 * 1000;

export const inline_visual_pool = reactive([]);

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
    if (entry.ready) owner.on_load?.();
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
