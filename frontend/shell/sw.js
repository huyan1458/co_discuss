/**
 * Thin web shell Service Worker for AI CoDiscuss.
 *
 * Security & Isolation Invariants:
 * 1. Manifest signature verification UNCONDITIONALLY uses the embedded `OFFICIAL_WEB_PUBLIC_JWK`
 *    (never a caller-supplied or cached `public_jwk`), preventing unverified pages on the same origin
 *    (such as `/o/`, `/guest/`, `/join`) from registering self-signed manifests.
 * 2. There is NO global `default_manifest_hash`: every browser tab (`clientId`) and dedicated Web Worker
 *    must resolve to its own explicitly pinned `manifest_hash` (persisted in `META_CACHE_NAME` across
 *    SW restarts/evictions). Any unpinned client (including `/o/`, `/guest/`, `/join`, or built-in
 *    fallback pages) is completely bypassed so its static subresources (`?v=...`) go straight to network.
 * 3. Dedicated Workers (`pdf.worker.min.mjs`, `/office/` workers) carry `?_sw_m=<manifest_hash>` stamped
 *    by the owning tab's `Worker` constructor wrapper in `boot.js`. On first script fetch or subresource
 *    fetch, the Worker's `clientId` (or referrer's `_sw_m`) is bound to that exact `manifest_hash` and
 *    its parent tab `ownerClientId` (persisted in `META_CACHE_NAME`), so lazy WASM/cmaps/fonts/chunks
 *    never cross-contaminate across two tabs running different versions, even after SW restart.
 */

export const SHELL_VERSION = 1;
export const CAS_CACHE_NAME = "codiscuss-cas-v1";
export const META_CACHE_NAME = "codiscuss-shell-meta-v1";
export const WORKER_MANIFEST_PARAM = "_sw_m";
export const PIN_STALE_TTL_MS = 24 * 60 * 60 * 1000;

export const OFFICIAL_WEB_PUBLIC_JWK = Object.freeze({
  kty: "OKP",
  crv: "Ed25519",
  x: "YmVjl4nJ5xfLLn5Y7sPc4p4dNw8qEtAXBnXsuI9Bpr0",
});

// Public/shell paths that always bypass workspace asset interception.
const BYPASS_PREFIXES = ["/api/", "/o/", "/guest/", "/cloud-share/"];
const BYPASS_EXACT = new Set(["/api", "/join", "/join.html", "/boot.js", "/sw.js", "/robots.txt", "/404.html"]);
const SHA256_HEX = /^[0-9a-f]{64}$/;

function to_hex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

function b64url_to_bytes(text) {
  const base = String(text || "").replaceAll("-", "+").replaceAll("_", "/");
  const padded = base + "=".repeat((4 - (base.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function canonical_manifest_payload_sw(manifest) {
  const sorted_files = {};
  for (const key of Object.keys(manifest.files || {}).sort()) {
    const entry = manifest.files[key];
    sorted_files[key] = {
      sha256: String(entry.sha256),
      size: Number(entry.size),
      type: String(entry.type),
    };
  }
  return JSON.stringify({
    manifest_version: Number(manifest.manifest_version),
    app_version: String(manifest.app_version),
    min_shell_version: Number(manifest.min_shell_version),
    relay_protocol: Number(manifest.relay_protocol ?? 1),
    files: sorted_files,
  });
}

/**
 * Verify a manifest strictly against `public_jwk` (defaults to `OFFICIAL_WEB_PUBLIC_JWK`).
 * At runtime in the Service Worker, callers cannot supply a key (`create_sw_runtime` pins its `public_jwk` at construction).
 */
export async function verify_manifest_sw(manifest, public_jwk = OFFICIAL_WEB_PUBLIC_JWK) {
  if (!manifest || typeof manifest !== "object" || typeof manifest.signature !== "string" || !manifest.signature) {
    return { ok: false, hash: "" };
  }
  if (manifest.manifest_version !== 1 || !manifest.files || typeof manifest.files !== "object") {
    return { ok: false, hash: "" };
  }
  try {
    const payload_text = canonical_manifest_payload_sw(manifest);
    const payload_bytes = new TextEncoder().encode(payload_text);
    const key = await crypto.subtle.importKey("jwk", public_jwk, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "Ed25519" }, key, b64url_to_bytes(manifest.signature), payload_bytes);
    if (!valid) return { ok: false, hash: "" };
    const hash = to_hex(await crypto.subtle.digest("SHA-256", payload_bytes));
    return { ok: true, hash };
  } catch {
    return { ok: false, hash: "" };
  }
}

export async function verify_bytes_sha256(bytes, expected_hex) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const actual = to_hex(await crypto.subtle.digest("SHA-256", view));
  return actual === expected_hex;
}

function asset_cache_control(lookup_path, entry, url) {
  const version = url?.searchParams?.get("v") || "";
  const is_immutable_asset = lookup_path.startsWith("/icons/")
    || (lookup_path.startsWith("/katex/fonts/") && lookup_path.endsWith(".woff2"));
  if (
    is_immutable_asset
    && /^[0-9a-f]{12,64}$/.test(version)
    && typeof entry?.sha256 === "string"
    && entry.sha256.startsWith(version)
  ) {
    return "private, max-age=31536000, immutable";
  }
  return "no-store";
}

function should_bypass_pathname(pathname) {
  if (BYPASS_EXACT.has(pathname)) return true;
  return BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function extract_manifest_param(url_or_string) {
  if (!url_or_string) return "";
  try {
    const u = typeof url_or_string === "string" ? new URL(url_or_string) : url_or_string;
    const val = u.searchParams.get(WORKER_MANIFEST_PARAM) || "";
    return SHA256_HEX.test(val) ? val : "";
  } catch {
    return "";
  }
}

function extract_owner_client_param(url_or_string) {
  if (!url_or_string) return "";
  try {
    const u = typeof url_or_string === "string" ? new URL(url_or_string) : url_or_string;
    return u.searchParams.get("_sw_c") || "";
  } catch {
    return "";
  }
}

/**
 * Create an isolated Service Worker controller instance.
 * Exported so unit tests can instantiate fresh SW states (and simulate SW restarts over shared Cache Storage)
 * and drive real `handle_message` / `handle_fetch` lifecycles directly.
 */
export function create_sw_runtime({
  origin,
  caches_api = typeof caches !== "undefined" ? caches : null,
  clients_api = typeof self !== "undefined" ? self.clients : null,
  network_fetch = (req, init) => fetch(req, init),
  relay_timeout_ms = 60000,
  public_jwk = OFFICIAL_WEB_PUBLIC_JWK,
} = {}) {
  const trusted_public_jwk = Object.freeze({ ...public_jwk });
  // In-memory hot caches (backed by META_CACHE_NAME across SW restarts).
  const manifests = new Map(); // manifest_hash -> manifest
  const client_pins = new Map(); // client_id -> { hash, owner_id, at }
  const pending_relay_fetches = new Map();

  const cas_url = (sha256) => `${origin}/_cas/${sha256}`;
  const manifest_meta_url = (hash) => `${origin}/_meta/manifest/${hash}`;
  const client_meta_url = (client_id) => `${origin}/_meta/client/${encodeURIComponent(client_id)}`;

  async function save_manifest_meta(hash, manifest) {
    manifests.set(hash, manifest);
    if (!caches_api) return;
    const meta = await caches_api.open(META_CACHE_NAME);
    await meta.put(
      manifest_meta_url(hash),
      new Response(JSON.stringify(manifest), { headers: { "Content-Type": "application/json" } }),
    );
  }

  async function load_manifest_by_hash(hash) {
    if (!hash || !SHA256_HEX.test(hash)) return null;
    if (manifests.has(hash)) return manifests.get(hash);
    if (!caches_api) return null;
    try {
      const meta = await caches_api.open(META_CACHE_NAME);
      const hit = await meta.match(manifest_meta_url(hash));
      if (!hit) return null;
      const manifest = await hit.json();
      // Always re-verify with embedded trusted public key on restore from Cache Storage.
      const verified = await verify_manifest_sw(manifest, trusted_public_jwk);
      if (!verified.ok || verified.hash !== hash) {
        await meta.delete(manifest_meta_url(hash));
        return null;
      }
      manifests.set(hash, manifest);
      return manifest;
    } catch {
      return null;
    }
  }

  async function save_client_pin(client_id, hash, owner_id = "") {
    if (!client_id || !hash) return;
    const record = { hash, owner_id: owner_id || client_id, at: Date.now() };
    client_pins.set(client_id, record);
    if (!caches_api) return;
    const meta = await caches_api.open(META_CACHE_NAME);
    await meta.put(
      client_meta_url(client_id),
      new Response(JSON.stringify(record), { headers: { "Content-Type": "application/json" } }),
    );
  }

  async function delete_client_pin(client_id) {
    if (!client_id) return;
    client_pins.delete(client_id);
    if (!caches_api) return;
    try {
      const meta = await caches_api.open(META_CACHE_NAME);
      await meta.delete(client_meta_url(client_id));
    } catch { /* ignore */ }
  }

  async function load_client_pin(client_id) {
    if (!client_id) return null;
    if (client_pins.has(client_id)) return client_pins.get(client_id);
    if (!caches_api) return null;
    try {
      const meta = await caches_api.open(META_CACHE_NAME);
      const hit = await meta.match(client_meta_url(client_id));
      if (!hit) return null;
      const record = await hit.json();
      if (!record || !SHA256_HEX.test(record.hash || "")) return null;
      client_pins.set(client_id, record);
      return record;
    } catch {
      return null;
    }
  }

  async function prune_stale_pins({ max_age_ms = PIN_STALE_TTL_MS, now = Date.now() } = {}) {
    if (!clients_api || typeof clients_api.matchAll !== "function") return 0;
    let live_clients;
    try {
      live_clients = await clients_api.matchAll({ type: "all", includeUncontrolled: true });
    } catch {
      return 0;
    }
    const live_ids = new Set(Array.from(live_clients || [], (c) => c?.id).filter(Boolean));
    const prefix = `${origin}/_meta/client/`;
    const candidates = new Map(); // client_id -> record | null

    for (const [cid, record] of client_pins.entries()) {
      candidates.set(cid, record);
    }

    let meta = null;
    if (caches_api) {
      try {
        meta = await caches_api.open(META_CACHE_NAME);
        if (typeof meta.keys === "function") {
          for (const req of await meta.keys()) {
            const req_url = typeof req === "string" ? req : req?.url || "";
            if (!req_url.startsWith(prefix)) continue;
            const cid = decodeURIComponent(req_url.slice(prefix.length));
            if (cid && !candidates.has(cid)) {
              const hit = await meta.match(req_url);
              const record = hit ? await hit.json().catch(() => null) : null;
              candidates.set(cid, record);
            }
          }
        }
      } catch { /* fail safe: skip persistent scan */ }
    }

    let removed = 0;
    for (const [cid, record] of candidates.entries()) {
      // Never evict an active tab/worker, or a dedicated worker whose owning window tab is still alive.
      if (live_ids.has(cid) || (record?.owner_id && live_ids.has(record.owner_id))) continue;
      const pin_age = now - (Number(record?.at) || 0);
      if (pin_age < max_age_ms) continue;
      await delete_client_pin(cid);
      removed += 1;
    }
    return removed;
  }

  async function read_cas(entry, cache_control = "no-store") {
    if (!caches_api) return null;
    const cache = await caches_api.open(CAS_CACHE_NAME);
    const hit = await cache.match(cas_url(entry.sha256));
    if (!hit) return null;
    const buf = await hit.arrayBuffer();
    if (buf.byteLength !== entry.size || !(await verify_bytes_sha256(buf, entry.sha256))) {
      await cache.delete(cas_url(entry.sha256));
      return null;
    }
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": entry.type || "application/octet-stream",
        "Cache-Control": cache_control,
        "X-CoDiscuss-CAS": entry.sha256,
      },
    });
  }

  async function write_cas(entry, raw_bytes) {
    const view = raw_bytes instanceof Uint8Array ? raw_bytes : new Uint8Array(raw_bytes);
    if (view.byteLength !== entry.size || !(await verify_bytes_sha256(view, entry.sha256))) {
      throw new Error(`SHA-256 mismatch for ${entry.sha256}`);
    }
    if (caches_api) {
      const cache = await caches_api.open(CAS_CACHE_NAME);
      await cache.put(
        cas_url(entry.sha256),
        new Response(view, {
          status: 200,
          headers: { "Content-Type": entry.type || "application/octet-stream" },
        }),
      );
    }
  }

  async function try_same_origin_static(pathname, entry, cache_control = "no-store") {
    const target = `${origin}${pathname}?_cas_probe=${entry.sha256.slice(0, 12)}`;
    try {
      const response = await network_fetch(target, { cache: "no-store" });
      if (!response?.ok) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== entry.size) return null;
      if (!(await verify_bytes_sha256(bytes, entry.sha256))) return null;
      await write_cas(entry, bytes);
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": entry.type || "application/octet-stream",
          "Cache-Control": cache_control,
          "X-CoDiscuss-CAS": entry.sha256,
        },
      });
    } catch {
      return null;
    }
  }

  function ask_window_client_for_asset(client, sha256) {
    return new Promise((resolve, reject) => {
      const request_id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending_relay_fetches.delete(request_id);
        reject(new Error("Relay asset fetch timed out"));
      }, relay_timeout_ms);
      pending_relay_fetches.set(request_id, {
        resolve: (bytes) => {
          clearTimeout(timer);
          resolve(bytes);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      client.postMessage({ type: "codiscuss-fetch-asset", request_id, sha256 });
    });
  }

  /** Find a live WindowClient pinned to `manifest_hash` (preferring `preferred_client_id`). */
  async function find_relay_window_client(manifest_hash, preferred_client_id) {
    if (!clients_api) return null;
    if (preferred_client_id) {
      const direct = await clients_api.get(preferred_client_id);
      if (direct && (!direct.type || direct.type === "window")) return direct;
    }
    if (typeof clients_api.matchAll === "function") {
      const windows = await clients_api.matchAll({ type: "window", includeUncontrolled: true });
      for (const win of windows) {
        const pin = await load_client_pin(win.id);
        if (pin?.hash === manifest_hash) return win;
      }
    }
    return null;
  }

  async function resolve_asset(pathname, entry, manifest_hash, owner_client_id, cache_control = "no-store") {
    const cached = await read_cas(entry, cache_control);
    if (cached) return cached;

    const same_origin = await try_same_origin_static(pathname, entry, cache_control);
    if (same_origin) return same_origin;

    const win_client = await find_relay_window_client(manifest_hash, owner_client_id);
    if (win_client) {
      try {
        const raw_bytes = await ask_window_client_for_asset(win_client, entry.sha256);
        await write_cas(entry, raw_bytes);
        return new Response(raw_bytes, {
          status: 200,
          headers: {
            "Content-Type": entry.type || "application/octet-stream",
            "Cache-Control": cache_control,
            "X-CoDiscuss-CAS": entry.sha256,
          },
        });
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * Resolve which pinned manifest applies to an incoming fetch event:
   * - Explicit `?_sw_m=<hash>` on Worker script URL (or on `request.referrer` for Worker sub-requests
   *   like `.wasm`, cmaps, fonts, module chunks), also binding the Worker's own `clientId` / `resultingClientId`
   *   so subsequent Worker fetches without query params stay locked to the same manifest!
   * - Direct `clientId` lookup in `client_pins` / `META_CACHE_NAME` (only for tabs explicitly pinned by `boot.js`).
   * - Otherwise `null`: unpinned pages (`/o/`, `/guest/`, `/join`, built-in fallback) are NEVER intercepted!
   */
  async function resolve_request_pin(request, url, client_id, resulting_client_id) {
    const explicit_hash = extract_manifest_param(url) || extract_manifest_param(request.referrer);
    const explicit_owner = extract_owner_client_param(url) || extract_owner_client_param(request.referrer);

    if (explicit_hash) {
      const owner_pin = client_id ? await load_client_pin(client_id) : null;
      const owner_id = explicit_owner || owner_pin?.owner_id || client_id || "";
      // Bind resulting worker client (for main worker script load) or current worker client (for subresources).
      if (resulting_client_id) {
        await save_client_pin(resulting_client_id, explicit_hash, owner_id);
      } else if (client_id && !owner_pin) {
        await save_client_pin(client_id, explicit_hash, owner_id);
      }
      return { hash: explicit_hash, owner_id };
    }

    if (client_id) {
      return load_client_pin(client_id);
    }
    return null;
  }

  async function handle_message(data, source_client_id = "") {
    const msg = data || {};

    if (msg.type === "codiscuss-pin-manifest") {
      // Strictly verify with embedded trusted Ed25519 key; ignore any msg.public_jwk.
      const verified = await verify_manifest_sw(msg.manifest, trusted_public_jwk);
      if (!verified.ok) {
        return { ok: false, error: "invalid_manifest_signature" };
      }
      const cid = source_client_id || "";
      if (!cid) {
        return { ok: false, error: "missing_client_id" };
      }
      await save_manifest_meta(verified.hash, msg.manifest);
      await save_client_pin(cid, verified.hash, cid);
      return { ok: true, manifest_hash: verified.hash, client_id: cid, shell_version: SHELL_VERSION };
    }

    if (msg.type === "codiscuss-unpin-client") {
      const cid = source_client_id || "";
      if (cid) await delete_client_pin(cid);
      return { ok: true };
    }

    if (msg.type === "codiscuss-put-cas") {
      try {
        await write_cas(msg.entry, new Uint8Array(msg.bytes));
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }

    if (msg.type === "codiscuss-asset-result") {
      const pending = pending_relay_fetches.get(msg.request_id);
      if (pending) {
        pending_relay_fetches.delete(msg.request_id);
        if (msg.ok && msg.bytes) pending.resolve(new Uint8Array(msg.bytes));
        else pending.reject(new Error(msg.error || "Relay asset fetch failed"));
      }
      return { ok: true };
    }

    return { ok: false, error: "unknown_message" };
  }

  /**
   * Evaluate a fetch event. Returns a `Promise<Response>` when intercepted for a pinned client,
   * or `null` when the request must bypass the Service Worker and go directly to the network.
   */
  function match_fetch({ request, clientId = "", resultingClientId = "" }) {
    if (request.method !== "GET") return null;
    const url = new URL(request.url);
    if (url.origin !== origin) return null;
    if (should_bypass_pathname(url.pathname)) return null;
    if (url.searchParams.has("_cas_probe")) return null;

    // Fast synchronous bypass for subresources loaded from public/unpinned pages (`/o/`, `/guest/`, `/join`).
    if (request.referrer) {
      try {
        const ref = new URL(request.referrer);
        if (ref.origin === origin && should_bypass_pathname(ref.pathname)) return null;
      } catch { /* ignore malformed referrer */ }
    }

    // Navigation requests (/, /r/<room>, /index.html, /o/..., /guest/...) always bypass to let the entry
    // serve the thin shell (or public page). Do NOT delete `clientId`'s pin here: per Fetch spec, a navigate
    // event's `clientId` identifies the initiating page (which may still be active), not the new document.
    // Orphaned pins are cleaned up later by `prune_stale_pins()` after confirming they are no longer live.
    if (request.mode === "navigate" && url.pathname !== "/index.app.html") {
      return null;
    }

    return (async () => {
      const pin = await resolve_request_pin(request, url, clientId, resultingClientId);
      // Unpinned clients (`/o/`, `/guest/`, `/join`, or built-in fallback) completely bypass SW interception!
      if (!pin) return network_fetch(request);

      const manifest = await load_manifest_by_hash(pin.hash);
      // Never fall back to unverified entry static bytes when a pinned client's manifest is missing/tampered or lacks the asset.
      if (!manifest) {
        return new Response("Pinned web manifest unavailable", {
          status: 502,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const lookup_path = url.pathname === "/" ? "/index.app.html" : url.pathname;
      const entry = manifest.files?.[lookup_path];
      if (!entry) {
        return new Response(`Web asset not in pinned manifest: ${lookup_path}`, {
          status: 404,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const cache_control = asset_cache_control(lookup_path, entry, url);
      const resolved = await resolve_asset(lookup_path, entry, pin.hash, pin.owner_id, cache_control);
      if (resolved) return resolved;
      return new Response("Pinned web asset unavailable", {
        status: 502,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    })();
  }

  return {
    handle_message,
    match_fetch,
    prune_stale_pins,
    _state: { manifests, client_pins },
  };
}

if (typeof self !== "undefined" && typeof self.addEventListener === "function" && self.registration) {
  const runtime = create_sw_runtime({
    origin: self.location.origin,
    caches_api: typeof caches !== "undefined" ? caches : null,
    clients_api: self.clients,
    network_fetch: (req, init) => fetch(req, init),
  });

  self.addEventListener("install", () => {
    self.skipWaiting();
  });

  self.addEventListener("activate", (event) => {
    event.waitUntil(
      self.clients.claim().then(() => runtime.prune_stale_pins()).catch(() => {}),
    );
  });

  self.addEventListener("message", (event) => {
    const reply = (payload) => event.ports?.[0]?.postMessage(payload);
    event.waitUntil(
      runtime.handle_message(event.data, event.source?.id || "").then(reply, (err) => {
        reply({ ok: false, error: err?.message || "sw_message_error" });
      }),
    );
  });

  self.addEventListener("fetch", (event) => {
    const handled = runtime.match_fetch({
      request: event.request,
      clientId: event.clientId || "",
      resultingClientId: event.resultingClientId || "",
    });
    if (handled) event.respondWith(handled);
  });
}
