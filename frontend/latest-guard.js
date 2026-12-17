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
