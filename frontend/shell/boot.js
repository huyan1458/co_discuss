/**
 * Thin web shell bootstrapper for AI CoDiscuss (`dist/pages/boot.js`).
 *
 * Flow:
 * 1. Check pairing state (`localStorage["codiscuss-paired"]`) and scanned `#pair=...` links.
 * 2. If unpaired, render the pairing UI directly in the thin shell (WebCrypto device key + WebAuthn
 *    passkey creation + computer HMAC self-proof), then store pairing.
 * 3. Connect to the paired computer over `/api/machines/<id>/relay` and fetch `web-manifest`.
 * 4. Verify the manifest's Ed25519 signature against `OFFICIAL_WEB_PUBLIC_JWK` and pin `manifest_hash`
 *    for this tab (and in Service Worker when available).
 * 5. Preload and verify SHA-256 of the core workspace assets (`index.app.html`, `i18n.js`,
 *    `markdown.css`, `markdown.js`, `backup.js`, `modern.css`, `modern.js`, `app.js`) via 3-tier
 *    resolution: local CAS Cache Storage -> same-origin static probe -> 700 KiB chunked gzip relay pull.
 * 6. Mount the verified workspace DOM and scripts (`window.__CODISCUSS_SHELL_LOADED__ = true`),
 *    with full no-SW memory/Blob fallback for plain-IP or restricted WebView environments.
 */

export const SHELL_VERSION = 1;
export const CAS_CACHE_NAME = "codiscuss-cas-v1";
export const OFFICIAL_WEB_PUBLIC_JWK = {
  kty: "OKP",
  crv: "Ed25519",
  x: "YmVjl4nJ5xfLLn5Y7sPc4p4dNw8qEtAXBnXsuI9Bpr0",
};

const DEVICE_DB = "codiscuss-device";
const PAIRED_KEY = "codiscuss-paired";
const CACHED_MANIFEST_PREFIX = "codiscuss-web-manifest:";
const RELAY_CIPHER_INFO = "codiscuss-relay-v1";
const PASSKEY_TIMEOUT_MS = 60000;
const PAIR_WAIT_MS = 15000;
const RELAY_WAIT_MS = 25000;
const PASSKEY_UNAVAILABLE = new Set(["NotReadableError", "NotSupportedError", "UnknownError"]);

export const CORE_BOOT_FILES = [
  "/index.app.html",
  "/modern.css",
  "/markdown.css",
  "/katex/katex.min.css",
  "/i18n.js",
  "/markdown.js",
  "/backup.js",
  "/app.js",
  "/modern.js",
];

const EN_STRINGS = {
  "正在连接你的电脑…": "Connecting to your computer…",
  "正在核对设备配对与网页版本": "Checking device pairing and web version",
  "正在同步网页资源（{done}/{total}）…": "Syncing web assets ({done}/{total})…",
  "正在读取房间…": "Loading rooms…",
  "配对这台设备": "Pair this device",
  "在电脑本机网页或管理面板“远程访问 → 添加设备”扫码，或在下方输入 6 位 2FA 动态码。": "Scan the QR code from your computer's management panel (Remote access -> Add device), or enter the 6-digit 2FA code below.",
  "在电脑管理面板“远程访问 → 添加设备”打开二维码或查看电脑编号与配对码。": "Open Remote access -> Add device in your computer's management panel to scan or view the computer ID and pairing code.",
  "电脑": "Computer",
  "电脑编号": "Computer ID",
  "32 位电脑编号": "32-hex computer ID",
  "6 位 2FA 动态码": "6-digit 2FA code",
  "配对": "Pair",
  "确认配对": "Confirm pairing",
  "配对中…": "Pairing…",
  "已读取配对二维码，点击下方按钮并完成面容或指纹验证即可连接你的电脑。": "QR code loaded. Tap below and confirm with Face ID, Touch ID, or device lock to connect your computer.",
  "查看或手动修改配对码": "View or edit pairing code manually",
  "扫码": "Scan QR",
  "从相册选择": "Choose photo",
  "从相册选择二维码图片": "Choose QR code image",
  "正在识别图片…": "Reading image…",
  "未在图片中识别到有效的配对二维码": "No valid pairing QR code found in this image",
  "取消": "Cancel",
  "正在打开相机…": "Opening camera…",
  "将二维码放入画面中": "Point the camera at the QR code",
  "相机画面": "Camera preview",
  "无法打开相机：请允许本网站使用相机，或用系统相机扫码": "Could not open camera. Allow camera access for this site or scan with your system camera.",
  "这台设备没有相机，请输入配对码": "No camera detected on this device. Enter the pairing code instead.",
  "重新连接": "Reconnect",
  "解除配对并重新绑定": "Unpair and bind another computer",
  "使用入口内置网页打开": "Open with built-in fallback page",
  "这台电脑当前不在线": "This computer is offline",
  "这台电脑当前不在线（请确认电脑已开机运行，且绑定的是当前网址）": "This computer is offline (make sure it is running and bound to this address)",
  "请确认电脑已开机运行共议服务，且已绑定到当前网址，随后点“重新连接”。": "Make sure your computer is turned on, running CoDiscuss, and bound to this address, then click Reconnect.",
  "入口上还没有绑定电脑": "No computer bound to this entry yet",
  "请先在运行 AI 的电脑上粘贴接入码完成绑定，再来配对手机。": "Paste the access code on your AI computer to bind it first, then pair this device.",
  "网页签名校验未通过，已拒绝执行以保护设备密钥。": "Web bundle signature verification failed; execution refused to protect your device key.",
  "入口引导壳版本过旧，请按部署文档更新入口容器。": "This entry's web shell is outdated. Please update the entry container.",
  "网站给出的电脑身份与配对时不符，已停止连接；请在电脑前重新扫码配对": "The computer identity from the site does not match your pairing. Re-scan at your computer.",
  "电脑编号无效": "Invalid computer ID",
  "请输入 6 位 2FA 动态码": "Enter a 6-digit 2FA code",
  "IP 地址不能使用通行密钥，请在电脑上勾选“免通行密钥”后再试。": "IP addresses cannot use passkeys. Check \"Without passkey\" on your computer and try again.",
  "配对失败": "Pairing failed",
};

function is_english() {
  try {
    const saved = localStorage.getItem("codiscuss.locale");
    if (saved) return saved === "en";
  } catch { /* ignore */ }
  const nav = (typeof navigator !== "undefined" && ((navigator.languages && navigator.languages[0]) || navigator.language)) || "zh-CN";
  return !/^zh\b/i.test(nav);
}

function tr(source, params) {
  const base = is_english() ? (EN_STRINGS[source] || source) : source;
  return params ? base.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : base;
}

export function bytes_to_base64(bytes) {
  const chunk = 0x8000;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (let i = 0; i < view.length; i += chunk) {
    text += String.fromCharCode.apply(null, view.subarray(i, i + chunk));
  }
  return btoa(text);
}

export function base64_to_bytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytes_to_b64url(bytes) {
  return bytes_to_base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function b64url_to_bytes(text) {
  const base = String(text || "").replaceAll("-", "+").replaceAll("_", "/");
  return base64_to_bytes(base + "=".repeat((4 - (base.length % 4)) % 4));
}

export function to_hex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function canonical_manifest_payload(manifest) {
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

/** Verify Ed25519 signature of `manifest` using WebCrypto and return `{ ok, hash }`. */
export async function verify_manifest_signature(manifest, public_jwk = OFFICIAL_WEB_PUBLIC_JWK, subtle = crypto.subtle) {
  if (!manifest || typeof manifest !== "object" || typeof manifest.signature !== "string" || !manifest.signature) {
    return { ok: false, hash: "" };
  }
  if (manifest.manifest_version !== 1 || !manifest.files || typeof manifest.files !== "object") {
    return { ok: false, hash: "" };
  }
  try {
    const canonical = canonical_manifest_payload(manifest);
    const payload_bytes = new TextEncoder().encode(canonical);
    const key = await subtle.importKey("jwk", public_jwk, { name: "Ed25519" }, false, ["verify"]);
    const valid = await subtle.verify({ name: "Ed25519" }, key, b64url_to_bytes(manifest.signature), payload_bytes);
    if (!valid) return { ok: false, hash: "" };
    const hash = to_hex(await subtle.digest("SHA-256", payload_bytes));
    return { ok: true, hash };
  } catch {
    return { ok: false, hash: "" };
  }
}

export async function verify_asset_sha256(raw_bytes, expected_sha256, subtle = crypto.subtle) {
  const view = raw_bytes instanceof Uint8Array ? raw_bytes : new Uint8Array(raw_bytes);
  const actual = to_hex(await subtle.digest("SHA-256", view));
  return actual === expected_sha256;
}

/**
 * Decompress gzip bytes with a streaming output cap (`max_bytes`).
 * Aborts decompression immediately if the uncompressed stream exceeds `max_bytes` (gzip-bomb defense).
 */
export async function gunzip_bytes(compressed_bytes, max_bytes = Infinity) {
  const view = compressed_bytes instanceof Uint8Array ? compressed_bytes : new Uint8Array(compressed_bytes);
  const stream = new Blob([view]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > max_bytes) {
        await reader.cancel("Gzip output exceeded declared manifest size").catch(() => {});
        throw new Error(`Asset decompressed size exceeded declared limit (${total} > ${max_bytes})`);
      }
      parts.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of parts) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Pull one gzip-chunked asset by `sha256` through `relay_call('web-asset', ...)`, reassemble,
 * decompress, and verify raw `SHA-256` + `size` before returning. Partial/corrupt downloads throw
 * without touching Cache Storage.
 */
export async function pull_chunked_relay_asset(relay_call, sha256, expected_size, { max_retries = 2, subtle = crypto.subtle } = {}) {
  const chunks = [];
  let offset = 0;
  let total = null;

  while (total === null || offset < total) {
    let part = null;
    let last_error = null;
    for (let attempt = 0; attempt <= max_retries; attempt++) {
      try {
        part = await relay_call("web-asset", { sha256, offset, encoding: "gzip" });
        break;
      } catch (err) {
        last_error = err;
        if (attempt === max_retries) throw last_error;
      }
    }
    if (!part || typeof part.data_base64 !== "string" || !Number.isSafeInteger(part.total) || part.total < 0) {
      throw new Error("Invalid web-asset chunk response");
    }
    if (total === null) total = part.total;
    else if (part.total !== total) throw new Error("Asset size changed mid-transfer");

    const bytes = base64_to_bytes(part.data_base64);
    if (total > 0 && bytes.byteLength === 0) throw new Error("Unexpected empty asset chunk");
    chunks.push(bytes);
    offset += bytes.byteLength;
    if (total === 0) break;
  }

  const zipped = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    zipped.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  const max_bytes = Number.isSafeInteger(expected_size) && expected_size >= 0 ? expected_size : Infinity;
  const raw = await gunzip_bytes(zipped, max_bytes);
  if (Number.isSafeInteger(expected_size) && expected_size >= 0 && raw.byteLength !== expected_size) {
    throw new Error(`Asset byte length mismatch (${raw.byteLength} !== ${expected_size})`);
  }
  if (!(await verify_asset_sha256(raw, sha256, subtle))) {
    throw new Error(`Asset SHA-256 verification failed for ${sha256}`);
  }
  return raw;
}

/**
 * Three-tier asset loader for one tab's pinned manifest:
 * 1. Browser CAS cache (`/_cas/<sha256>`)
 * 2. Optional same-origin static probe (`fetch`, verified by SHA-256)
 * 3. Encrypted relay chunked pull (`pull_chunked_relay_asset`)
 */
export function create_tab_asset_session({
  origin,
  manifest,
  manifest_hash,
  cache_store,
  same_origin_fetch = null,
  relay_call,
  subtle = crypto.subtle,
}) {
  const pinned_hash = manifest_hash;
  const pinned_files = structuredClone(manifest.files);
  const inflight = new Map();

  async function read_from_cache(entry) {
    if (!cache_store) return null;
    const hit = await cache_store.match(`${origin}/_cas/${entry.sha256}`);
    if (!hit) return null;
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if (bytes.byteLength !== entry.size || !(await verify_asset_sha256(bytes, entry.sha256, subtle))) {
      await cache_store.delete(`${origin}/_cas/${entry.sha256}`);
      return null;
    }
    return bytes;
  }

  async function write_to_cache(entry, bytes) {
    if (!cache_store) return;
    await cache_store.put(
      `${origin}/_cas/${entry.sha256}`,
      new Response(bytes, { status: 200, headers: { "Content-Type": entry.type || "application/octet-stream" } }),
    );
  }

  async function load_path(pathname) {
    const entry = pinned_files[pathname];
    if (!entry) throw new Error(`Asset ${pathname} not in pinned manifest ${pinned_hash.slice(0, 12)}`);
    if (inflight.has(entry.sha256)) return inflight.get(entry.sha256);

    const task = (async () => {
      const cached = await read_from_cache(entry);
      if (cached) return { bytes: cached, source: "cas", entry };

      if (same_origin_fetch) {
        try {
          const probe = await same_origin_fetch(`${origin}${pathname}?_cas_probe=${entry.sha256.slice(0, 12)}`);
          if (probe?.ok) {
            const bytes = new Uint8Array(await probe.arrayBuffer());
            if (bytes.byteLength === entry.size && (await verify_asset_sha256(bytes, entry.sha256, subtle))) {
              await write_to_cache(entry, bytes);
              return { bytes, source: "static", entry };
            }
          }
        } catch { /* fall back to relay */ }
      }

      const pulled = await pull_chunked_relay_asset(relay_call, entry.sha256, entry.size, { subtle });
      await write_to_cache(entry, pulled);
      return { bytes: pulled, source: "relay", entry };
    })().finally(() => {
      inflight.delete(entry.sha256);
    });

    inflight.set(entry.sha256, task);
    return task;
  }

  return {
    manifest_hash: pinned_hash,
    app_version: manifest.app_version,
    entry_for: (pathname) => pinned_files[pathname] || null,
    load_path,
    load_by_sha256: async (sha256) => {
      const found = Object.entries(pinned_files).find(([, meta]) => meta.sha256 === sha256);
      if (!found) throw new Error(`Hash ${sha256} not in pinned manifest`);
      return load_path(found[0]);
    },
  };
}

/**
 * Verified lazy-asset loader for no-SW fallback mode (plain IP HTTP, restricted WebView, or first visit before SW claim).
 * Loads manifest-pinned assets (`pdf.min.mjs`, `pdf.worker.min.mjs`, `video-compress.js`, etc.) through `session.load_path`,
 * caches their verified `blob:` URLs, and intercepts `window.fetch` for manifest-listed paths (such as `/pdfjs/wasm/*`,
 * `/pdfjs/cmaps/*`, `/pdfjs/standard_fonts/*`) so lazy subresources never fall back to unverified entry static bytes.
 */
export function create_verified_lazy_loader({
  origin,
  session,
  blob_map = new Map(),
  create_object_url = (blob) => URL.createObjectURL(blob),
  import_fn = (url) => import(url),
  native_fetch = typeof fetch === "function" ? fetch.bind(globalThis) : null,
}) {
  const inflight_blobs = new Map();

  function normalize_pathname(specifier) {
    try {
      const parsed = new URL(String(specifier), origin);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) return null;
      return parsed.pathname;
    } catch {
      return null;
    }
  }

  async function resolve_blob_url(specifier) {
    const pathname = normalize_pathname(specifier);
    if (!pathname) return String(specifier);
    if (blob_map.has(pathname)) return blob_map.get(pathname);
    if (inflight_blobs.has(pathname)) return inflight_blobs.get(pathname);

    const task = (async () => {
      const { bytes, entry } = await session.load_path(pathname);
      const url = create_object_url(new Blob([bytes], { type: entry.type || "application/octet-stream" }));
      blob_map.set(pathname, url);
      return url;
    })().finally(() => {
      inflight_blobs.delete(pathname);
    });

    inflight_blobs.set(pathname, task);
    return task;
  }

  async function import_module(specifier) {
    const url = await resolve_blob_url(specifier);
    return import_fn(url);
  }

  async function verified_fetch(input, init) {
    const raw_url = typeof input === "string" || input instanceof URL ? String(input) : input?.url || "";
    const method = (init?.method || (typeof input === "object" && input?.method) || "GET").toUpperCase();
    if (method === "GET" && raw_url) {
      try {
        const parsed = new URL(raw_url, origin);
        if (parsed.origin === origin && !parsed.searchParams.has("_cas_probe") && session.entry_for(parsed.pathname)) {
          const { bytes, entry } = await session.load_path(parsed.pathname);
          return new Response(bytes, {
            status: 200,
            headers: {
              "Content-Type": entry.type || "application/octet-stream",
              "Cache-Control": "no-store",
              "X-CoDiscuss-CAS": entry.sha256,
            },
          });
        }
      } catch (err) {
        return Promise.reject(err);
      }
    }
    if (!native_fetch) throw new Error("fetch unavailable");
    return native_fetch(input, init);
  }

  return {
    blob_map,
    resolve_blob_url,
    import_module,
    verified_fetch,
  };
}

// ---- Browser runtime (runs only in real window context) ----

function device_store(mode, use) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DEVICE_DB, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const tx = opening.result.transaction("keys", mode);
      const req = use(tx.objectStore("keys"));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
}

let cached_device_promise = null;
function get_device_identity() {
  cached_device_promise ||= (async () => {
    let saved = await device_store("readonly", (s) => s.get("device")).catch(() => null);
    if (!saved) {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
      saved = {
        private_key: pair.privateKey,
        public_jwk: { kty, crv, x, y },
        raw: bytes_to_b64url(raw),
        id: Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join(""),
      };
      await device_store("readwrite", (s) => s.put(saved, "device")).catch(() => {});
    }
    return saved;
  })();
  return cached_device_promise;
}

function get_paired_record() {
  try { return JSON.parse(localStorage.getItem(PAIRED_KEY) || "null"); } catch { return null; }
}

async function machine_fingerprint(machine) {
  const ecdh = machine?.public_key, sign = machine?.sign_key;
  if (!ecdh || !sign) return "";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ecdh.x}.${ecdh.y}.${sign.x}.${sign.y}`)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function relay_cipher(private_key, public_jwk) {
  const peer = await crypto.subtle.importKey("jwk", public_jwk, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, private_key, 256);
  const material = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode(RELAY_CIPHER_INFO) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function device_http_credential(machine_id, method, path) {
  const device = await get_device_identity();
  const time = Math.floor(Date.now() / 1000);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, device.private_key, new TextEncoder().encode(`${method}\n${path}\n${time}`));
  return `${machine_id}.${device.id}.${time}.${bytes_to_b64url(sig)}`;
}

async function seal_relay_request(machine, id, request) {
  const encoder = new TextEncoder();
  const body = JSON.stringify({ ...request, machine: machine.id, sent_at: Date.now() });
  let plain = { body };
  if (request.action !== "device-pair") {
    const device = await get_device_identity();
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, device.private_key, encoder.encode(`${id}\n${body}`));
    plain = { body, device_id: device.id, signature: bytes_to_b64url(signature) };
  }
  const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const key = await relay_cipher(ephemeral.privateKey, machine.public_key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(id) }, key, encoder.encode(JSON.stringify(plain)));
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", ephemeral.publicKey);
  return { key, envelope: { key: { kty, crv, x, y }, iv: bytes_to_base64(iv), data: bytes_to_base64(data) } };
}

async function open_relay_response(key, id, sealed) {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64_to_bytes(sealed.iv), additionalData: new TextEncoder().encode(`${id}:response`) },
    key,
    base64_to_bytes(sealed.data),
  );
  const bytes = sealed.encoding === "gzip"
    ? await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()
    : plain;
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function shell_relay_call(machine, action, payload) {
  const id = crypto.randomUUID();
  const path = `/api/machines/${encodeURIComponent(machine.id)}/relay`;
  const { key, envelope } = await seal_relay_request(machine, id, { action, payload, target: "computer" });
  const cred = await device_http_credential(machine.id, "POST", path);
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CoDiscuss-Device": cred },
    body: JSON.stringify({ id, envelope, wait: RELAY_WAIT_MS }),
  });
  const result = await res.json().catch(() => ({}));
  if (res.status === 401) throw Object.assign(new Error("unpaired"), { status: 401 });
  if (!res.ok) throw new Error(result.error || `HTTP ${res.status}`);
  if (result.status === "offline") throw Object.assign(new Error("offline"), { offline: true });
  if (result.status !== "done") throw Object.assign(new Error("timeout"), { offline: true });
  const answer = await open_relay_response(key, id, result.response);
  if (answer.status >= 400) {
    throw Object.assign(new Error(answer.body?.error || "Relay request refused"), { status: answer.status, need: answer.body?.need });
  }
  return answer.body;
}

function device_label() {
  const text = String(navigator.userAgent || "");
  const sys = /iPhone/.test(text) ? "iPhone" : /iPad/.test(text) ? "iPad" : /Android/.test(text) ? "Android"
    : /Windows/.test(text) ? "Windows" : /Mac OS X|Macintosh/.test(text) ? "Mac" : /Linux/.test(text) ? "Linux" : "";
  const br = /Edg\//.test(text) ? "Edge" : /Chrome\//.test(text) ? "Chrome" : /Firefox\//.test(text) ? "Firefox"
    : /Safari\//.test(text) ? "Safari" : "";
  return [sys, br].filter(Boolean).join(" · ") || "Browser";
}

async function pair_in_shell({ machine_id, code, expected_fp }) {
  const id = String(machine_id || "").trim();
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(tr("电脑编号无效"));
  const key_res = await fetch(`/api/guest/${id}/key`);
  const machine = await key_res.json().catch(() => ({}));
  if (!key_res.ok || machine?.id !== id || !machine?.sign_key) throw new Error(tr("电脑编号无效"));

  const normal = String(code || "").trim();
  if (!/^\d{6}$/.test(normal)) throw new Error(tr("请输入 6 位 2FA 动态码"));
  const fp = await machine_fingerprint(machine);
  if (expected_fp && expected_fp !== fp) {
    throw new Error(tr("网站给出的电脑身份与配对时不符，已停止连接；请在电脑前重新扫码配对"));
  }

  const device = await get_device_identity();
  const encoder = new TextEncoder();
  const hmac_key = await crypto.subtle.importKey("raw", encoder.encode(normal), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const pair_ctx = "codiscuss-pair-totp-v1";
  const paired_ctx = "codiscuss-paired-totp-v1";
  const passkey_ctx = "codiscuss-pair-passkey-totp";
  const proof = bytes_to_b64url(await crypto.subtle.sign("HMAC", hmac_key, encoder.encode(`${pair_ctx}\n${machine.id}\n${device.raw}`)));
  const challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${passkey_ctx}\n${normal}\n${device.raw}`)));

  async function send_pair(passkey) {
    const req_id = crypto.randomUUID();
    const { key, envelope } = await seal_relay_request(machine, req_id, {
      action: "device-pair",
      payload: { public_key: device.public_jwk, label: device_label(), proof, passkey, origin: location.origin },
    });
    const pair_res = await fetch(`/api/machines/${encodeURIComponent(machine.id)}/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: req_id, envelope, wait: PAIR_WAIT_MS }),
    });
    const pair_json = await pair_res.json().catch(() => ({}));
    if (!pair_res.ok) throw new Error(pair_json.error || tr("配对失败"));
    if (pair_json.status === "offline") throw Object.assign(new Error(tr("这台电脑当前不在线（请确认电脑已开机运行，且绑定的是当前网址）")), { offline: true });
    if (pair_json.status !== "done") throw new Error(tr("配对失败"));
    return open_relay_response(key, req_id, pair_json.response);
  }

  // Try without passkey first: when the computer allowed "without passkey", pairing succeeds without prompting.
  let answer = await send_pair(null);
  if (answer.status >= 400 && answer.body?.need === "passkey") {
    let refused = null;
    const created = await (typeof navigator.credentials?.create === "function"
      ? navigator.credentials.create({
        publicKey: {
          challenge,
          rp: { id: location.hostname, name: "AI CoDiscuss" },
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: `codiscuss · ${device_label()}`, displayName: `AI CoDiscuss · ${device_label()}` },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
          authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
          attestation: "none",
          timeout: PASSKEY_TIMEOUT_MS,
        },
      })
      : Promise.reject(Object.assign(new Error("passkeys unavailable"), { name: "NotSupportedError" }))
    ).catch((error) => {
      if (PASSKEY_UNAVAILABLE.has(error?.name)) return null;
      if (error?.name === "SecurityError" && /^(?:\d+(?:\.\d+){3}|\[[\da-f:]+\])$/i.test(location.hostname)) {
        refused = error;
        return null;
      }
      if (error?.name !== "NotAllowedError") throw error;
      refused = error;
      return null;
    });
    if (!created) {
      if (refused?.name === "SecurityError") {
        throw new Error(tr("IP 地址不能使用通行密钥，请在电脑上勾选“免通行密钥”后再试。"));
      }
      throw new Error(answer.body?.error || tr("配对失败"));
    }
    const passkey = {
      id: bytes_to_b64url(created.rawId),
      client_data_json: bytes_to_b64url(created.response.clientDataJSON),
      attestation_object: bytes_to_b64url(created.response.attestationObject),
    };
    answer = await send_pair(passkey);
  }
  if (answer.status >= 400) {
    throw new Error(answer.body?.error || tr("配对失败"));
  }
  const vouched = bytes_to_b64url(await crypto.subtle.sign("HMAC", hmac_key, encoder.encode(`${paired_ctx}\n${machine.id}\n${fp}\n${device.raw}`)));
  if (!answer.body?.proof || answer.body.proof !== vouched) {
    throw new Error(tr("网站给出的电脑身份与配对时不符，已停止连接；请在电脑前重新扫码配对"));
  }
  localStorage.setItem(PAIRED_KEY, JSON.stringify({ machine_id: machine.id, fingerprint: fp }));
  return machine;
}

export function parse_scanned_text(text) {
  const input = String(text || "").trim();
  if (!input) return null;
  let fragment = "";
  const hash_idx = input.indexOf("#");
  if (hash_idx >= 0) fragment = input.slice(hash_idx + 1);
  else if (/(?:^|&)pair=/.test(input)) fragment = input;
  if (fragment) {
    const code = (fragment.match(/(?:^|&)pair=(\d{6})(?:&|$)/) || [])[1];
    if (!code) return null;
    const params = new URLSearchParams(fragment);
    const machine = (params.get("machine") || "").trim();
    const fp = (fragment.match(/(?:^|&)fp=([0-9a-f]{32})/) || [])[1] || "";
    return { code: code.toUpperCase(), machine, fp };
  }
  if (/^\d{6}$/.test(input)) {
    return { code: input.toUpperCase(), machine: "", fp: "" };
  }
  return null;
}

function parse_scanned_hash() {
  return parse_scanned_text(location.hash || "");
}

async function ensure_service_worker() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    return reg.active || navigator.serviceWorker.controller || reg.installing || reg.waiting;
  } catch {
    return null;
  }
}

function send_sw_message(worker, message) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve({ ok: false, error: "sw_timeout" }), 5000);
    channel.port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data || { ok: false });
    };
    worker.postMessage(message, [channel.port2]);
  });
}

async function fallback_to_builtin_page() {
  if (typeof navigator !== "undefined" && navigator.serviceWorker?.controller) {
    await send_sw_message(navigator.serviceWorker.controller, { type: "codiscuss-unpin-client" });
  }
  const res = await fetch("/index.app.html", { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  mount_workspace_html(html, null);
}

/**
 * Wrap `window.Worker` for this tab so any same-origin HTTP(S) dedicated Worker (`pdf.worker.min.mjs`,
 * `/office/xlsx.js`, PPTX render workers, etc.) carries `?_sw_m=<manifest_hash>&_sw_c=<client_id>`
 * on its script URL. Non-HTTP(S) URLs (`blob:` used by `web/backup.js` ZIP worker, `data:`, etc.)
 * and cross-origin URLs are returned verbatim.
 */
export function stamp_worker_script_url(script_url, base_origin, manifest_hash, client_id = "") {
  try {
    const raw = String(script_url);
    // `blob:https://origin/uuid` shares `parsed.origin === base_origin` in browsers,
    // but appending query parameters invalidates `URL.createObjectURL` lookup.
    if (/^(?:blob|data|javascript|about):/i.test(raw)) return script_url;
    const parsed = new URL(raw, base_origin);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== base_origin) {
      return script_url;
    }
    parsed.searchParams.set("_sw_m", manifest_hash);
    if (client_id) parsed.searchParams.set("_sw_c", client_id);
    return parsed.href;
  } catch {
    return script_url;
  }
}

function install_tab_worker_pin(manifest_hash, get_client_id) {
  if (typeof window === "undefined" || typeof window.Worker !== "function" || window.__CODISCUSS_WORKER_WRAPPED__) return;
  const NativeWorker = window.Worker;
  function PinnedWorker(scriptURL, options) {
    const stamped = stamp_worker_script_url(scriptURL, location.origin, manifest_hash, get_client_id());
    return new NativeWorker(stamped, options);
  }
  PinnedWorker.prototype = NativeWorker.prototype;
  Object.setPrototypeOf(PinnedWorker, NativeWorker);
  window.Worker = PinnedWorker;
  window.__CODISCUSS_WORKER_WRAPPED__ = true;
}

function strip_query(url_attr) {
  return String(url_attr || "").split("?")[0];
}

const SHELL_OVERLAY_TIMEOUT_MS = 12000;
export const CONNECTING_REVEAL_DELAY_MS = 180;
export const CONNECTING_MIN_VISIBLE_MS = 1000;

/**
 * Delay showing the "Connecting..." shell screen so cache-hit fast paths never flash it,
 * and once shown (or already visible from an older entry HTML), hold it for at least `min_visible_ms`.
 */
export function create_connecting_display({
  delay_ms = CONNECTING_REVEAL_DELAY_MS,
  min_visible_ms = CONNECTING_MIN_VISIBLE_MS,
  already_visible = false,
  on_reveal = () => {},
  now = () => Date.now(),
  set_timer = setTimeout,
  clear_timer = clearTimeout,
} = {}) {
  let shown_at = already_visible ? now() : null;
  let timer = 0;
  let cancelled = false;

  const cancel = () => {
    cancelled = true;
    if (timer) {
      clear_timer(timer);
      timer = 0;
    }
  };

  const reveal_now = () => {
    if (cancelled || shown_at !== null) return;
    if (timer) {
      clear_timer(timer);
      timer = 0;
    }
    shown_at = now();
    on_reveal();
  };

  const schedule = () => {
    if (cancelled || shown_at !== null || timer) return;
    if (delay_ms <= 0) {
      reveal_now();
      return;
    }
    timer = set_timer(() => {
      timer = 0;
      if (cancelled || shown_at !== null) return;
      shown_at = now();
      on_reveal();
    }, delay_ms);
  };

  const remaining_ms = () => {
    if (shown_at === null) return 0;
    return Math.max(0, min_visible_ms - (now() - shown_at));
  };

  const wait_before_mount = async () => {
    cancel();
    const wait_ms = remaining_ms();
    if (wait_ms > 0) {
      await new Promise((resolve) => set_timer(resolve, wait_ms));
    }
  };

  return { schedule, cancel, reveal_now, remaining_ms, wait_before_mount, is_visible: () => shown_at !== null };
}

/**
 * Rewrite `:root` selectors for Shadow DOM host usage so compound selectors like
 * `:root[data-mode=dark]` become valid `:host([data-mode=dark])` instead of invalid `:host[data-mode=dark]`.
 * @param {string} css
 * @returns {string}
 */
export function rewrite_root_for_shadow_host(css) {
  return String(css || "").replace(
    /:root((?:\[[^\]]*\]|[.#][a-zA-Z0-9_-]+|:[a-zA-Z-]+(?:\([^)]*\))?)+)?/g,
    (_match, qualifiers) => (qualifiers ? `:host(${qualifiers})` : ":host"),
  );
}

/**
 * Lift the active shell entry screen into a Shadow DOM fixed overlay so workspace styles and body
 * replacement do not tear down or flash while scripts execute.
 * @returns {HTMLElement|null}
 */
function preserve_shell_overlay() {
  if (document.documentElement.classList.contains("shell-booting")) return null;
  const entry = document.querySelector("main.entry");
  if (!entry || !document.getElementById("shell-progress")) return null;
  const fill = document.getElementById("shell-progress-fill");
  if (fill) fill.style.width = "100%";

  const overlay = document.createElement("div");
  overlay.id = "codiscuss-shell-overlay";
  const theme = document.documentElement.dataset.theme;
  const mode = document.documentElement.dataset.mode;
  if (theme) overlay.dataset.theme = theme;
  if (mode) overlay.dataset.mode = mode;
  overlay.style.cssText = "position:fixed;inset:0;z-index:99999;background:var(--bg,#121416);";

  const shadow = overlay.attachShadow({ mode: "open" });
  const shell_css = rewrite_root_for_shadow_host(
    [...document.head.querySelectorAll("style")]
      .map((s) => s.textContent || "")
      .join("\n"),
  );
  const style_el = document.createElement("style");
  style_el.textContent = `${shell_css}\n:host{display:block;position:fixed;inset:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}\n.entry{width:100%;height:100%;min-height:100%}`;
  shadow.append(style_el, entry);
  document.body.append(overlay);

  let finished = false;
  let timer = 0;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    window.__CODISCUSS_SHELL_OVERLAY_ACTIVE__ = false;
    window.dispatchEvent(new Event("codiscuss-shell-overlay-done"));
    const bar_fill = shadow.getElementById("shell-progress-fill");
    if (bar_fill) bar_fill.style.width = "100%";
    // Remove without crossfading so two loading screens never ghost over each other.
    overlay.style.pointerEvents = "none";
    overlay.remove();
    if (window.__CODISCUSS_SHELL_OVERLAY__?.finish === finish) {
      delete window.__CODISCUSS_SHELL_OVERLAY__;
    }
  };
  timer = setTimeout(finish, SHELL_OVERLAY_TIMEOUT_MS);
  window.__CODISCUSS_SHELL_OVERLAY_ACTIVE__ = true;
  window.__CODISCUSS_SHELL_OVERLAY__ = { finish };
  return overlay;
}

/**
 * Replace the thin shell document with the verified `index.app.html` DOM and execute scripts in order.
 * When `blob_map` is provided (no-SW fallback mode), asset URLs are mapped to verified in-memory Blob URLs.
 */
function mount_workspace_html(html_text, blob_map) {
  stop_active_scan();
  last_shell_render = null;
  window.__CODISCUSS_SHELL_LOADED__ = blob_map !== undefined && blob_map !== null ? "memory" : (blob_map === null ? "builtin" : "sw");
  const overlay = preserve_shell_overlay();
  const parsed = new DOMParser().parseFromString(html_text, "text/html");

  document.documentElement.removeAttribute("data-mode");
  for (const attr of parsed.documentElement.attributes) {
    if (attr.name !== "data-theme") document.documentElement.setAttribute(attr.name, attr.value);
  }
  document.title = parsed.title || document.title;

  // Remove shell styles
  for (const node of [...document.head.querySelectorAll("style")]) node.remove();

  // Mount head links & inline styles (skip scripts for ordered execution)
  for (const node of [...parsed.head.children]) {
    const tag = node.tagName.toLowerCase();
    if (tag === "title" || tag === "meta") continue;
    if (tag === "link") {
      const rel = (node.getAttribute("rel") || "").toLowerCase();
      if (rel === "modulepreload") continue;
      const href = strip_query(node.getAttribute("href"));
      const copy = document.createElement("link");
      for (const a of node.attributes) copy.setAttribute(a.name, a.value);
      if (blob_map && blob_map.has(href)) copy.href = blob_map.get(href);
      else if (href) copy.href = href;
      document.head.append(copy);
    } else if (tag === "style") {
      const copy = document.createElement("style");
      copy.textContent = node.textContent;
      document.head.append(copy);
    }
  }

  // Replace body children while keeping the shell overlay intact in place so its animations never restart.
  const imported = [...parsed.body.childNodes].map((n) => document.importNode(n, true));
  if (overlay && overlay.parentNode === document.body) {
    for (const child of [...document.body.childNodes]) {
      if (child !== overlay) child.remove();
    }
    for (const node of imported) document.body.insertBefore(node, overlay);
  } else {
    document.body.replaceChildren(...imported);
  }

  if (blob_map) {
    window.__CODISCUSS_MODERN_SRC__ = blob_map.get("/modern.js") || "/modern.js";
  }

  // Execute classic scripts sequentially (`i18n.js` -> `markdown.js` -> `backup.js` -> `app.js`),
  // then synthesize DOMContentLoaded if the document was already interactive/complete.
  const scripts = [...parsed.head.querySelectorAll("script"), ...parsed.body.querySelectorAll("script")];
  (async () => {
    for (const original of scripts) {
      const src = strip_query(original.getAttribute("src"));
      if (!src) {
        // Viewport helper script
        const inline = document.createElement("script");
        inline.textContent = original.textContent;
        document.head.append(inline);
        continue;
      }
      await new Promise((resolve, reject) => {
        const s = document.createElement("script");
        if (original.type) s.type = original.type;
        if (original.id) s.id = original.id;
        s.src = (blob_map && blob_map.get(src)) || src;
        s.async = false;
        s.onload = () => resolve();
        s.onerror = () => reject(new Error(`Failed to load ${src}`));
        document.head.append(s);
      });
    }
    if (document.readyState !== "loading") {
      document.dispatchEvent(new Event("DOMContentLoaded", { bubbles: true }));
    }
    // Dismiss the shell overlay right after scripts mount instead of waiting for room API calls,
    // so the real workspace renders immediately from cache or shows its own subtle loading state.
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => window.__CODISCUSS_SHELL_OVERLAY__?.finish?.());
    } else {
      window.__CODISCUSS_SHELL_OVERLAY__?.finish?.();
    }
  })();
}

const ALERT_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/></svg>';
const SCAN_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M7 12h10"/></svg>';

let active_scan_stop = null;
let last_shell_render = null;

function stop_active_scan() {
  if (active_scan_stop) {
    const fn = active_scan_stop;
    active_scan_stop = null;
    fn();
  }
}

const PHOTO_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-4.5-4.5L7 19"/></svg>';
const MAX_QR_SCAN_SIDE = 1280;

function read_source_size(source) {
  const width = source?.videoWidth || source?.naturalWidth || source?.width || 0;
  const height = source?.videoHeight || source?.naturalHeight || source?.height || 0;
  return { width, height };
}

async function create_qr_decoder() {
  if (typeof BarcodeDetector === "function") {
    try {
      const supported = typeof BarcodeDetector.getSupportedFormats === "function"
        ? await BarcodeDetector.getSupportedFormats()
        : ["qr_code"];
      if (supported.includes("qr_code")) {
        const detector = new BarcodeDetector({ formats: ["qr_code"] });
        return async (source) => {
          const hits = await detector.detect(source).catch(() => []);
          return hits?.[0]?.rawValue || "";
        };
      }
    } catch { /* fall through to jsQR */ }
  }
  const mod = await import("/qr-decode.js");
  const jsQR = mod.default || mod;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  return async (source) => {
    const raw = read_source_size(source);
    if (!raw.width || !raw.height) return "";
    const scale = Math.min(1, MAX_QR_SCAN_SIDE / Math.max(raw.width, raw.height));
    const width = Math.max(1, Math.round(raw.width * scale));
    const height = Math.max(1, Math.round(raw.height * scale));
    canvas.width = width;
    canvas.height = height;
    context.drawImage(source, 0, 0, width, height);
    const found = jsQR(context.getImageData(0, 0, width, height).data, width, height, { inversionAttempts: "attemptBoth" });
    return found?.data || "";
  };
}

function load_image_from_file(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("image_load_failed"));
    };
    img.src = url;
  });
}

function reveal_shell_chrome() {
  if (typeof document !== "undefined") {
    document.documentElement.classList.remove("shell-booting");
  }
}

function render_pairing_screen(root, scanned, on_paired) {
  reveal_shell_chrome();
  stop_active_scan();
  last_shell_render = () => render_pairing_screen(root, scanned, on_paired);
  root.innerHTML = "";

  let current_scanned = scanned ? { ...scanned } : null;
  const has_camera = Boolean(typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia);
  const is_touch_device = Boolean(
    typeof window !== "undefined"
    && (window.matchMedia?.("(pointer: coarse)")?.matches || window.matchMedia?.("(hover: none)")?.matches)
  );
  const show_scan = has_camera && is_touch_device;

  const head_row = document.createElement("div");
  head_row.className = "shell-head-row";
  const h1 = document.createElement("h1");
  h1.textContent = tr("配对这台设备");
  const has_scanned_pair = Boolean(current_scanned?.machine && current_scanned?.code);
  const scan_btn = document.createElement("button");
  scan_btn.type = "button";
  scan_btn.className = "shell-secondary shell-scan-btn";
  scan_btn.innerHTML = `${SCAN_ICON_SVG}<span>${tr("扫码")}</span>`;
  scan_btn.hidden = !show_scan || has_scanned_pair;
  scan_btn.title = tr("扫码");
  head_row.append(h1, scan_btn);

  const desc = document.createElement("p");
  desc.className = "sub";
  desc.textContent = has_scanned_pair
    ? tr("已读取配对二维码，点击下方按钮并完成面容或指纹验证即可连接你的电脑。")
    : tr("在电脑本机网页或管理面板“远程访问 → 添加设备”扫码，或在下方输入 6 位 2FA 动态码。");

  const notice = document.createElement("p");
  notice.className = "notice";
  notice.setAttribute("role", "alert");
  notice.hidden = true;
  const notice_text = document.createElement("span");
  notice.innerHTML = ALERT_ICON_SVG;
  notice.append(notice_text);
  const show_error = (msg) => {
    notice_text.textContent = msg;
    notice.hidden = !msg;
  };

  const scan_box = document.createElement("div");
  scan_box.className = "shell-scan";
  scan_box.hidden = true;
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.setAttribute("aria-label", tr("相机画面"));
  const scan_status = document.createElement("p");
  scan_status.className = "shell-scan-status";
  scan_status.setAttribute("role", "status");
  scan_status.textContent = tr("正在打开相机…");
  const scan_actions = document.createElement("div");
  scan_actions.className = "shell-scan-actions";
  const scan_album_btn = document.createElement("button");
  scan_album_btn.type = "button";
  scan_album_btn.className = "shell-secondary";
  scan_album_btn.innerHTML = `${PHOTO_ICON_SVG}<span>${tr("从相册选择")}</span>`;
  const cancel_scan_btn = document.createElement("button");
  cancel_scan_btn.type = "button";
  cancel_scan_btn.className = "shell-secondary";
  cancel_scan_btn.textContent = tr("取消");
  scan_actions.append(scan_album_btn, cancel_scan_btn);
  scan_box.append(video, scan_status, scan_actions);

  const album_input = document.createElement("input");
  album_input.type = "file";
  album_input.accept = "image/*";
  album_input.hidden = true;

  const form = document.createElement("form");
  const machine_label = document.createElement("label");
  const machine_title = document.createElement("span");
  machine_title.textContent = tr("电脑编号");
  const machine_wrap = document.createElement("span");
  machine_wrap.className = "field";
  const machine_input = document.createElement("input");
  machine_input.placeholder = tr("32 位电脑编号");
  machine_input.autocomplete = "off";
  machine_input.autocapitalize = "none";
  machine_input.spellcheck = false;
  machine_input.value = current_scanned?.machine || "";
  machine_wrap.append(machine_input);
  machine_label.append(machine_title, machine_wrap);

  const code_label = document.createElement("label");
  const code_title = document.createElement("span");
  code_title.textContent = tr("6 位 2FA 动态码");
  const code_wrap = document.createElement("span");
  code_wrap.className = "field";
  const code_input = document.createElement("input");
  code_input.className = "is-code";
  code_input.inputMode = "numeric";
  code_input.placeholder = "123456";
  code_input.autocomplete = "one-time-code";
  code_input.spellcheck = false;
  code_input.value = current_scanned?.code || "";
  code_wrap.append(code_input);
  code_label.append(code_title, code_wrap);

  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "submit";
  const spinner = document.createElement("i");
  spinner.className = "spinner";
  spinner.setAttribute("aria-hidden", "true");
  const submit_label = document.createElement("span");
  submit_label.textContent = has_scanned_pair ? tr("确认配对") : tr("配对");
  submit.append(spinner, submit_label);

  const manual_toggle = document.createElement("button");
  manual_toggle.type = "button";
  manual_toggle.className = "shell-secondary";
  manual_toggle.textContent = tr("查看或手动修改配对码");
  manual_toggle.hidden = !has_scanned_pair;
  if (has_scanned_pair) {
    machine_label.hidden = true;
    code_label.hidden = true;
  }
  manual_toggle.addEventListener("click", () => {
    machine_label.hidden = false;
    code_label.hidden = false;
    manual_toggle.hidden = true;
  });

  const album_btn = document.createElement("button");
  album_btn.type = "button";
  album_btn.className = "shell-secondary shell-album-btn";
  album_btn.innerHTML = `${PHOTO_ICON_SVG}<span>${tr("从相册选择二维码图片")}</span>`;
  album_btn.hidden = has_scanned_pair;

  const help = document.createElement("p");
  help.className = "help";
  help.textContent = tr("在电脑管理面板“远程访问 → 添加设备”打开二维码或查看电脑编号与配对码。");

  form.append(machine_label, code_label, submit, album_btn, manual_toggle, album_input);

  async function do_pair() {
    show_error("");
    submit.disabled = true;
    submit_label.textContent = tr("配对中…");
    try {
      const machine = await pair_in_shell({
        machine_id: machine_input.value,
        code: code_input.value,
        expected_fp: current_scanned?.machine === machine_input.value.trim() ? current_scanned?.fp : "",
      });
      if (scanned) history.replaceState(null, "", `${location.pathname}${location.search}`);
      await on_paired(machine);
    } catch (err) {
      show_error(err.message || tr("配对失败"));
      submit.disabled = false;
      submit_label.textContent = has_scanned_pair ? tr("确认配对") : tr("配对");
    }
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    do_pair();
  });

  async function start_scan() {
    if (!has_camera) return;
    stop_active_scan();
    show_error("");
    scan_btn.disabled = true;
    scan_box.hidden = false;
    scan_status.textContent = tr("正在打开相机…");
    let stopped = false;
    let stream = null;
    let raf_id = 0;

    const cleanup = () => {
      stopped = true;
      if (raf_id) cancelAnimationFrame(raf_id);
      stream?.getTracks().forEach((track) => track.stop());
      stream = null;
      video.srcObject = null;
      scan_box.hidden = true;
      scan_btn.disabled = !has_camera;
    };
    active_scan_stop = cleanup;

    try {
      const [opened, decode] = await Promise.all([
        navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false }),
        create_qr_decoder(),
      ]);
      if (stopped) {
        opened.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = opened;
      video.srcObject = stream;
      await video.play().catch(() => {});
      if (stopped) return;
      scan_status.textContent = tr("将二维码放入画面中");

      const tick = async () => {
        if (stopped) return;
        try {
          const text = await decode(video);
          const parsed = parse_scanned_text(text);
          if (parsed) {
            stop_active_scan();
            current_scanned = parsed;
            if (parsed.machine) machine_input.value = parsed.machine;
            code_input.value = parsed.code;
            do_pair();
            return;
          }
        } catch { /* keep scanning */ }
        if (!stopped) raf_id = requestAnimationFrame(tick);
      };
      raf_id = requestAnimationFrame(tick);
    } catch {
      if (stopped) return;
      stop_active_scan();
      show_error(tr("无法打开相机：请允许本网站使用相机，或用系统相机扫码"));
    }
  }

  async function scan_image_file(file) {
    if (!file) return;
    stop_active_scan();
    show_error("");
    album_btn.disabled = true;
    const prev_label = album_btn.querySelector("span")?.textContent || "";
    const label_el = album_btn.querySelector("span");
    if (label_el) label_el.textContent = tr("正在识别图片…");
    try {
      const [img, decode] = await Promise.all([
        load_image_from_file(file),
        create_qr_decoder(),
      ]);
      const text = await decode(img);
      const parsed = parse_scanned_text(text);
      if (!parsed) {
        show_error(tr("未在图片中识别到有效的配对二维码"));
        return;
      }
      current_scanned = parsed;
      if (parsed.machine) machine_input.value = parsed.machine;
      code_input.value = parsed.code;
      do_pair();
    } catch {
      show_error(tr("未在图片中识别到有效的配对二维码"));
    } finally {
      album_btn.disabled = false;
      if (label_el) label_el.textContent = prev_label || tr("从相册选择二维码图片");
      album_input.value = "";
    }
  }

  scan_btn.addEventListener("click", () => start_scan());
  scan_album_btn.addEventListener("click", () => album_input.click());
  album_btn.addEventListener("click", () => album_input.click());
  album_input.addEventListener("change", () => {
    const file = album_input.files?.[0];
    if (file) scan_image_file(file);
  });
  cancel_scan_btn.addEventListener("click", () => stop_active_scan());

  if (show_scan && navigator.mediaDevices?.enumerateDevices) {
    navigator.mediaDevices.enumerateDevices().then((devices) => {
      if (!devices.some((d) => d.kind === "videoinput")) {
        scan_btn.hidden = true;
      }
    }).catch(() => {});
  }

  root.append(head_row, desc, notice, scan_box, form, help);
}

function render_offline_or_error(root, title, detail, { on_retry, allow_builtin = false, allow_unpair = false }) {
  reveal_shell_chrome();
  stop_active_scan();
  last_shell_render = () => render_offline_or_error(root, title, detail, { on_retry, allow_builtin, allow_unpair });
  root.innerHTML = "";
  const h1 = document.createElement("h1");
  h1.textContent = title;
  const p = document.createElement("p");
  p.className = "sub";
  p.textContent = detail;
  const actions = document.createElement("div");
  actions.className = "shell-actions";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "submit";
  retry.textContent = tr("重新连接");
  retry.onclick = on_retry;
  actions.append(retry);
  if (allow_unpair) {
    const unpair = document.createElement("button");
    unpair.type = "button";
    unpair.className = "shell-secondary";
    unpair.textContent = tr("解除配对并重新绑定");
    unpair.onclick = () => {
      try { localStorage.removeItem(PAIRED_KEY); } catch { /* ignore */ }
      boot_browser();
    };
    actions.append(unpair);
  }
  if (allow_builtin) {
    const builtin = document.createElement("button");
    builtin.type = "button";
    builtin.className = "shell-secondary";
    builtin.textContent = tr("使用入口内置网页打开");
    builtin.onclick = () => fallback_to_builtin_page();
    actions.append(builtin);
  }
  root.append(h1, p, actions);
}

function cached_manifest_key(machine_id) {
  return `${CACHED_MANIFEST_PREFIX}${machine_id}`;
}

function read_cached_manifest(machine_id) {
  if (!machine_id) return null;
  try {
    const raw = localStorage.getItem(cached_manifest_key(machine_id));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function save_cached_manifest(machine_id, manifest) {
  if (!machine_id || !manifest) return;
  try {
    localStorage.setItem(cached_manifest_key(machine_id), JSON.stringify(manifest));
  } catch {}
}

function clear_cached_manifest(machine_id) {
  if (!machine_id) return;
  try {
    localStorage.removeItem(cached_manifest_key(machine_id));
  } catch {}
}

async function mount_verified_session({ manifest, verified, sw, session, native_fetch, loaded_core }) {
  let sw_ready = false;
  let active_client_id = "";
  if (sw) {
    const pin_to_worker = async (target_worker) => {
      if (!target_worker) return null;
      const res = await send_sw_message(target_worker, { type: "codiscuss-pin-manifest", manifest });
      if (res?.ok && res.client_id) active_client_id = res.client_id;
      return res;
    };

    navigator.serviceWorker.addEventListener("message", async (event) => {
      const msg = event.data || {};
      if (msg.type !== "codiscuss-fetch-asset") return;
      const reply_target = event.source || navigator.serviceWorker.controller || sw;
      try {
        const loaded = await session.load_by_sha256(msg.sha256);
        const copy = loaded.bytes.slice();
        reply_target?.postMessage({ type: "codiscuss-asset-result", request_id: msg.request_id, ok: true, bytes: copy.buffer }, [
          copy.buffer,
        ]);
      } catch (err) {
        reply_target?.postMessage({ type: "codiscuss-asset-result", request_id: msg.request_id, ok: false, error: err.message });
      }
    });

    // Re-pin this tab's locked manifest immediately if a new Service Worker activates and claims clients.
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      const ctrl = navigator.serviceWorker.controller;
      if (ctrl) pin_to_worker(ctrl);
    });

    const pinned = await pin_to_worker(navigator.serviceWorker.controller || sw);
    sw_ready = Boolean(pinned?.ok && navigator.serviceWorker.controller);
    if (sw_ready) {
      install_tab_worker_pin(verified.hash, () => active_client_id);
    }
  }

  const app_html = new TextDecoder().decode(loaded_core.get("/index.app.html").bytes);
  if (sw_ready) {
    const icon_versions = {};
    for (const [asset_path, entry] of Object.entries(manifest.files || {})) {
      if (asset_path.startsWith("/icons/") && typeof entry?.sha256 === "string" && entry.sha256.length >= 12) {
        icon_versions[asset_path] = entry.sha256.slice(0, 12);
      }
    }
    window.__CODISCUSS_ICON_VERSIONS__ = icon_versions;
    mount_workspace_html(app_html, undefined);
  } else {
    // No-SW memory/Blob fallback (plain IP HTTP, restricted WebView, or first-load before SW controller claims).
    // Known boundary: native HTML/CSS subresource loads (`<img>` for `/icons/*` and `@font-face` for KaTeX `.woff2`)
    // bypass `window.fetch` and go straight to the entry origin; we intentionally avoid preloading ~1.2 MB of
    // portraits/fonts over relay before mount in fallback mode.
    const blob_map = new Map();
    for (const [path, { bytes, entry }] of loaded_core.entries()) {
      if (path === "/index.app.html") continue;
      blob_map.set(path, URL.createObjectURL(new Blob([bytes], { type: entry.type || "application/octet-stream" })));
    }
    const lazy_loader = create_verified_lazy_loader({
      origin: location.origin,
      session,
      blob_map,
      native_fetch,
    });
    window.__CODISCUSS_IMPORT_ASSET__ = lazy_loader.import_module;
    window.__CODISCUSS_RESOLVE_ASSET_URL__ = lazy_loader.resolve_blob_url;
    window.fetch = lazy_loader.verified_fetch;
    mount_workspace_html(app_html, blob_map);
  }
}

async function load_core_from_cas_only({ manifest, manifest_hash, cache_store }) {
  if (!cache_store) return null;
  const cache_session = create_tab_asset_session({
    origin: location.origin,
    manifest,
    manifest_hash,
    cache_store,
    same_origin_fetch: async () => {
      throw new Error("cache-only");
    },
    relay_call: async () => {
      throw new Error("cache-only");
    },
  });
  const core_paths = CORE_BOOT_FILES.filter((p) => cache_session.entry_for(p));
  if (!core_paths.length || !cache_session.entry_for("/index.app.html")) return null;
  const loaded_core = new Map();
  try {
    await Promise.all(
      core_paths.map(async (p) => {
        loaded_core.set(p, await cache_session.load_path(p));
      }),
    );
    return loaded_core;
  } catch {
    return null;
  }
}

async function revalidate_cached_manifest_in_background({ paired, cached_hash, cache_store, native_fetch }) {
  try {
    const key_res = await native_fetch(`/api/guest/${encodeURIComponent(paired.machine_id)}/key`).catch(() => null);
    if (!key_res || key_res.status === 404) {
      clear_cached_manifest(paired.machine_id);
      return;
    }
    const machine = await key_res.json().catch(() => null);
    if (!machine?.public_key || !machine?.sign_key) return;
    if (paired.fingerprint && (await machine_fingerprint(machine)) !== paired.fingerprint) {
      localStorage.removeItem(PAIRED_KEY);
      clear_cached_manifest(paired.machine_id);
      return;
    }
    const relay_call = (action, payload) => shell_relay_call(machine, action, payload);
    const manifest_resp = await relay_call("web-manifest", {});
    const next_manifest = manifest_resp?.manifest;
    if (!next_manifest || Number(next_manifest.min_shell_version) > SHELL_VERSION) return;
    const next_verified = await verify_manifest_signature(next_manifest, OFFICIAL_WEB_PUBLIC_JWK);
    if (!next_verified.ok) return;
    save_cached_manifest(paired.machine_id, next_manifest);
    if (next_verified.hash === cached_hash) return;
    // Warm the new version's core files into CAS cache so the next open/reload is also instant.
    const next_session = create_tab_asset_session({
      origin: location.origin,
      manifest: next_manifest,
      manifest_hash: next_verified.hash,
      cache_store,
      same_origin_fetch: (url) => native_fetch(url, { cache: "no-store" }),
      relay_call,
    });
    const core_paths = CORE_BOOT_FILES.filter((p) => next_session.entry_for(p));
    await Promise.all(core_paths.map((p) => next_session.load_path(p).catch(() => null)));
  } catch (err) {
    if (err?.status === 401 || err?.need === "pairing") {
      localStorage.removeItem(PAIRED_KEY);
      clear_cached_manifest(paired.machine_id);
    }
  }
}

async function boot_browser() {
  const root = document.getElementById("codiscuss-shell-root");
  if (!root) return;
  stop_active_scan();
  last_shell_render = null;

  const init_title = document.getElementById("shell-title");
  const init_detail = document.getElementById("shell-detail");
  if (init_title) init_title.textContent = tr("正在连接你的电脑…");
  if (init_detail) init_detail.textContent = tr("正在核对设备配对与网页版本");

  // Bind tokens (#codiscuss-bind=...) or legacy connect links use the built-in workspace controller directly.
  if ((location.hash || "").includes("codiscuss-bind=") || (location.hash || "").includes("codiscuss-connect=")) {
    await fallback_to_builtin_page();
    return;
  }

  const connecting_display = create_connecting_display({
    already_visible: !document.documentElement.classList.contains("shell-booting"),
    on_reveal: () => reveal_shell_chrome(),
  });
  connecting_display.schedule();

  const set_progress = (pct, detail) => {
    const fill = document.getElementById("shell-progress-fill");
    const sub = document.getElementById("shell-detail");
    if (fill) fill.style.width = `${pct}%`;
    if (sub && detail) sub.textContent = detail;
  };

  const scanned = parse_scanned_hash();
  const paired = get_paired_record();
  if (scanned) {
    connecting_display.cancel();
    render_pairing_screen(root, scanned, () => boot_browser());
    return;
  }

  const native_fetch = typeof fetch === "function" ? fetch.bind(globalThis) : null;
  const cache_store = typeof caches !== "undefined" ? await caches.open(CAS_CACHE_NAME).catch(() => null) : null;

  // Fast path: if already paired with an Ed25519-verified manifest and every core file in local CAS cache,
  // mount the workspace immediately with zero network wait, then revalidate in the background.
  const cached_manifest = paired?.machine_id ? read_cached_manifest(paired.machine_id) : null;
  if (cached_manifest && Number(cached_manifest.min_shell_version) <= SHELL_VERSION && cache_store) {
    const cached_verified = await verify_manifest_signature(cached_manifest, OFFICIAL_WEB_PUBLIC_JWK);
    if (cached_verified.ok) {
      const loaded_core = await load_core_from_cas_only({
        manifest: cached_manifest,
        manifest_hash: cached_verified.hash,
        cache_store,
      });
      if (loaded_core) {
        const sw = await ensure_service_worker();
        let resolved_relay = null;
        const lazy_relay = async (action, payload) => {
          if (!resolved_relay) {
            const key_res = await native_fetch(`/api/guest/${encodeURIComponent(paired.machine_id)}/key`).catch(() => null);
            const machine = key_res && key_res.ok ? await key_res.json().catch(() => null) : null;
            if (!machine?.public_key || !machine?.sign_key) throw new Error("Computer offline");
            if (paired.fingerprint && (await machine_fingerprint(machine)) !== paired.fingerprint) {
              localStorage.removeItem(PAIRED_KEY);
              clear_cached_manifest(paired.machine_id);
              throw new Error("Computer identity mismatch");
            }
            resolved_relay = (a, p) => shell_relay_call(machine, a, p);
          }
          return resolved_relay(action, payload);
        };
        const session = create_tab_asset_session({
          origin: location.origin,
          manifest: cached_manifest,
          manifest_hash: cached_verified.hash,
          cache_store,
          same_origin_fetch: (url) => native_fetch(url, { cache: "no-store" }),
          relay_call: lazy_relay,
        });
        await connecting_display.wait_before_mount();
        await mount_verified_session({ manifest: cached_manifest, verified: cached_verified, sw, session, native_fetch, loaded_core });
        void revalidate_cached_manifest_in_background({ paired, cached_hash: cached_verified.hash, cache_store, native_fetch });
        return;
      }
    } else {
      clear_cached_manifest(paired.machine_id);
    }
  }

  const admin = await fetch("/api/admin").then((r) => r.json()).catch(() => null);
  if (admin && !admin.registered) {
    connecting_display.cancel();
    render_offline_or_error(
      root,
      tr("入口上还没有绑定电脑"),
      tr("请先在运行 AI 的电脑上粘贴接入码完成绑定，再来配对手机。"),
      { on_retry: () => boot_browser(), allow_builtin: true },
    );
    return;
  }

  if (!paired?.machine_id) {
    connecting_display.cancel();
    render_pairing_screen(root, null, () => boot_browser());
    return;
  }

  set_progress(25, tr("正在核对设备配对与网页版本"));

  // Verify the paired computer's public key fingerprint against the entry before sending any relay call.
  const key_res = await fetch(`/api/guest/${encodeURIComponent(paired.machine_id)}/key`).catch(() => null);
  if (!key_res || key_res.status === 404) {
    connecting_display.cancel();
    render_pairing_screen(root, null, () => boot_browser());
    return;
  }
  const machine = await key_res.json().catch(() => null);
  if (!machine?.public_key || !machine?.sign_key) {
    connecting_display.cancel();
    render_offline_or_error(root, tr("这台电脑当前不在线"), tr("请确认电脑已开机运行共议服务，且已绑定到当前网址，随后点“重新连接”。"), {
      on_retry: () => boot_browser(),
      allow_unpair: true,
    });
    return;
  }
  if (paired.fingerprint && (await machine_fingerprint(machine)) !== paired.fingerprint) {
    connecting_display.cancel();
    localStorage.removeItem(PAIRED_KEY);
    render_offline_or_error(
      root,
      tr("配对这台设备"),
      tr("网站给出的电脑身份与配对时不符，已停止连接；请在电脑前重新扫码配对"),
      { on_retry: () => boot_browser() },
    );
    return;
  }

  const relay_call = (action, payload) => shell_relay_call(machine, action, payload);

  let manifest_resp;
  try {
    manifest_resp = await relay_call("web-manifest", {});
  } catch (err) {
    connecting_display.cancel();
    if (err.status === 401 || err.need === "pairing") {
      localStorage.removeItem(PAIRED_KEY);
      render_pairing_screen(root, null, () => boot_browser());
      return;
    }
    if (err.offline) {
      render_offline_or_error(
        root,
        tr("这台电脑当前不在线"),
        tr("请确认电脑已开机运行共议服务，且已绑定到当前网址，随后点“重新连接”。"),
        { on_retry: () => boot_browser(), allow_builtin: true, allow_unpair: true },
      );
      return;
    }
    // An older computer before `web-manifest` existed: fall back cleanly to built-in page (which shows version mismatch notice).
    await fallback_to_builtin_page();
    return;
  }

  const manifest = manifest_resp?.manifest;
  if (Number(manifest?.min_shell_version) > SHELL_VERSION) {
    connecting_display.cancel();
    render_offline_or_error(root, "CoDiscuss", tr("入口引导壳版本过旧，请按部署文档更新入口容器。"), {
      on_retry: () => boot_browser(),
      allow_builtin: true,
    });
    return;
  }

  const verified = await verify_manifest_signature(manifest, OFFICIAL_WEB_PUBLIC_JWK);
  if (!verified.ok) {
    connecting_display.cancel();
    render_offline_or_error(root, "CoDiscuss", tr("网页签名校验未通过，已拒绝执行以保护设备密钥。"), {
      on_retry: () => boot_browser(),
    });
    return;
  }

  save_cached_manifest(paired.machine_id, manifest);
  const sw = await ensure_service_worker();
  const session = create_tab_asset_session({
    origin: location.origin,
    manifest,
    manifest_hash: verified.hash,
    cache_store,
    same_origin_fetch: (url) => native_fetch(url, { cache: "no-store" }),
    relay_call,
  });

  const core_paths = CORE_BOOT_FILES.filter((p) => session.entry_for(p));
  let done = 0;
  const loaded_core = new Map();
  try {
    await Promise.all(
      core_paths.map(async (p) => {
        const item = await session.load_path(p);
        loaded_core.set(p, item);
        done += 1;
        set_progress(30 + Math.round((done / core_paths.length) * 65), tr("正在同步网页资源（{done}/{total}）…", { done, total: core_paths.length }));
      }),
    );
  } catch (err) {
    connecting_display.cancel();
    render_offline_or_error(root, "CoDiscuss", err.message || "Failed to load web bundle", {
      on_retry: () => boot_browser(),
    });
    return;
  }

  await connecting_display.wait_before_mount();
  await mount_verified_session({ manifest, verified, sw, session, native_fetch, loaded_core });
}

if (typeof window !== "undefined" && typeof document !== "undefined" && document.getElementById("codiscuss-shell-root")) {
  window.addEventListener("codiscuss-locale-change", () => {
    if (last_shell_render) last_shell_render();
  });
  boot_browser();
}
