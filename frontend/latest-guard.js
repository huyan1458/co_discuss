/**
 * Minimal per-key request generation guard and read-only cache scope helper.
 * Used across frontend views/dialogs so stale async responses are discarded consistently without a cache framework.
 */

/** Create a per-key generation counter (`next` starts a new read/action, `is_current` checks if it is still latest). */
export function create_latest_guard() {
  const generations = new Map();
  let epoch = 0;
  return {
    next(key = "") {
      const value = (generations.get(key) || 0) + 1;
      generations.set(key, value);
      return { epoch, value };
    },
    is_current(token, key = "") {
      return Boolean(token) && token.epoch === epoch && generations.get(key) === token.value;
    },
    invalidate(key = "") {
      generations.set(key, (generations.get(key) || 0) + 1);
    },
    invalidate_all() {
      epoch += 1;
      generations.clear();
    },
  };
}

/** Stable scope string (`origin|machine|account`) for isolating browser storage and resetting memory caches on switch. */
export function cache_scope(view) {
  const origin = typeof location !== "undefined" ? location.origin : "";
  const machine = view?.launch?.relay?.id || (view?.launch?.remote ? "remote" : "local");
  const account = view?.entry_account || (view?.admin?.logged_in ? view.admin.profile?.username || "signed-in" : "");
  return `${origin}|${machine}|${account}`;
}

const SOFTWARE_CACHE_KEY = "codiscuss.agent-software-cache";
const SOFTWARE_CACHE_LIMIT = 4;
let software_memory_scope = "";
let software_memory_snapshot = null;
let software_preloaded_scope = "";
let software_inflight = null;

function software_cache_entries(storage) {
  try {
    const parsed = JSON.parse(storage.getItem(SOFTWARE_CACHE_KEY) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The last software list saved for this site and computer, or null when missing or unreadable. */
export function read_software_cache(scope, storage = globalThis.localStorage) {
  if (!scope || !storage) return null;
  const data = software_cache_entries(storage)[scope]?.data;
  return Array.isArray(data?.items) ? data : null;
}

function persist_software_cache(storage, entries) {
  const save = () => storage.setItem(SOFTWARE_CACHE_KEY, JSON.stringify(entries));
  try { save(); return; } catch { /* quota or private mode */ }
  try { storage.removeItem(SOFTWARE_CACHE_KEY); save(); } catch { /* this visit keeps it in memory */ }
}

/** Remember one computer's software list. A full store keeps only this list so the next visit can still open it. */
export function write_software_cache(scope, snapshot, storage = globalThis.localStorage) {
  if (!scope || !storage || !Array.isArray(snapshot?.items)) return;
  const entries = software_cache_entries(storage);
  entries[scope] = { at: Date.now(), data: snapshot };
  const extra = Object.entries(entries).sort((left, right) => (left[1]?.at || 0) - (right[1]?.at || 0)).slice(0, -SOFTWARE_CACHE_LIMIT);
  for (const [key] of extra) delete entries[key];
  persist_software_cache(storage, entries);
}

/** Read the session memory copy first, then browser storage, for the active computer scope. */
export function read_software_snapshot(scope, storage = globalThis.localStorage) {
  if (!scope) return null;
  if (software_memory_scope === scope && Array.isArray(software_memory_snapshot?.items)) return software_memory_snapshot;
  return read_software_cache(scope, storage);
}

/** Update both session memory and browser storage for the active computer scope. */
export function write_software_snapshot(scope, snapshot, storage = globalThis.localStorage) {
  if (!scope || !Array.isArray(snapshot?.items)) return;
  software_memory_scope = scope;
  software_memory_snapshot = snapshot;
  write_software_cache(scope, snapshot, storage);
}

/**
 * Fetch the AI software list once per computer scope in the background, sharing any in-flight request with the
 * Settings panel so opening Settings → AI 软件 never waits on a duplicate round-trip.
 */
export function preload_software_cache(bridge, scope, { force = false, storage = globalThis.localStorage } = {}) {
  if (!scope || typeof bridge?.local_request !== "function") return null;
  if (software_inflight?.scope === scope) return software_inflight.promise;
  if (!force && software_preloaded_scope === scope && software_memory_scope === scope && Array.isArray(software_memory_snapshot?.items)) {
    return Promise.resolve(software_memory_snapshot);
  }
  const promise = Promise.resolve(bridge.local_request("agent-software", {})).then((result) => {
    if (Array.isArray(result?.items)) {
      write_software_snapshot(scope, result, storage);
      software_preloaded_scope = scope;
    }
    return result;
  });
  const entry = { scope, promise };
  software_inflight = entry;
  promise.catch(() => {}).finally(() => { if (software_inflight === entry) software_inflight = null; });
  return promise;
}
