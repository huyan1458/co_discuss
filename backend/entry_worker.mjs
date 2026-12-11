import { read_relay_region, relay_in_region } from "./worker.mjs";
import { RELAY_HOSTED_CLOUD_SHARE, cloud_share_not_found } from "./cloud_share_routes.mjs";
import { ORDER_LINK_CSP, ORDER_LINK_CSS, ORDER_LINK_HTML, ORDER_LINK_JS } from "./order_link_page.mjs";
/**
 * The hosted accounts' sign-in entry over the online relay: a Worker on a workers.dev address of its own that hands each
 * request to a computer's relay (backend/updates.mjs, `MachineRelay`), which passes it to that computer's sign-in entry
 * and streams the answer back. Accounts need no domain of the owner's: the address is the Worker's own.
 *
 * It must not share an origin with the online site, where the administrator's paired devices keep their keys: a page of a
 * hosted account (with its users' and AIs' content) on that origin could use those keys. Here it reads, keeps and decides
 * nothing; signing in, sessions and protection stay with the computer's entry.
 *
 * Which computer: the link the owner hands out carries it (`?m=<computer id>`); it is kept in a cookie of this address,
 * and every later request goes to that computer.
 */

const CACHE_SECONDS = 30;
const CACHE_LIMIT = 512;
const relay_caches = new WeakMap();

/** Cache each computer's resolved relay briefly within this Worker isolate. */
async function entry_relay(env, machine) {
  let cache = relay_caches.get(env);
  if (!cache) {
    cache = new Map();
    relay_caches.set(env, cache);
  }
  const now = Date.now();
  const cached = cache.get(machine);
  if (cached?.expires > now) return relay_in_region(env.RELAY, machine, cached.region);
  const region = await read_relay_region(env, machine);
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(machine, { region, expires: now + CACHE_SECONDS * 1000 });
  return relay_in_region(env.RELAY, machine, region);
}

const MACHINE_PATTERN = /^[0-9a-f]{32}$/;
const MACHINE_COOKIE = "codiscuss_machine";
const MACHINE_COOKIE_SECONDS = 365 * 24 * 3600;
// The computer advertises its current limit via its authenticated relay connection.
import policy from './attachment_policy.json' with { type: 'json' };
// Headers the relay sets itself or that describe only this hop.
const DROPPED_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "content-length",
  "x-forwarded-proto", "x-forwarded-for", "x-forwarded-host", "x-real-ip"]);

const PAGE_ENGLISH = {
  "链接不完整": "Incomplete link",
  "请使用为你开通服务的人发给你的完整链接。": "Use the complete link sent by the person who set up your access.",
  "文件太大": "File too large",
  "请求超过当前附件上限。": "The request exceeds the current attachment limit.",
};
/** Standalone pages have no UI runtime; select their language from the browser request. */
function page(request, status, title, text) {
  const chinese = /^zh\b/i.test(request.headers.get("Accept-Language") || "zh");
  const heading = chinese ? title : PAGE_ENGLISH[title], body = chinese ? text : PAGE_ENGLISH[text];
  return new Response(`<!doctype html><html lang="${chinese ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#374151"><h1 style="font-size:1.3rem">${heading}</h1><p>${body}</p></body></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Vary: "Accept-Language" } });
}
/** Keep the Chinese JSON error for older callers and expose its translation template. */
function entry_error(template, params = {}) {
  return { error: template.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match), error_text: { template, params } };
}

function machine_cookie(request) {
  const match = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${MACHINE_COOKIE}=([0-9a-f]{32})`));
  return match ? match[1] : "";
}

/** A hosted file share selects its account and computer without a sign-in or tracking cookie. */
async function fetch_cloud_share(request, env, path) {
  const match = RELAY_HOSTED_CLOUD_SHARE.exec(path);
  if (request.method !== "GET" || request.body || (request.headers.get("Content-Length") ?? "0") !== "0" ||
      request.headers.has("Transfer-Encoding") || !match || !env.RELAY) return cloud_share_not_found();
  const [, machine, account, token, code] = match;
  const relay = await entry_relay(env, machine);
  const language = request.headers.get("Accept-Language") || "zh";
  const path_on_computer = "/cloud-share/" + account + "/" + token + (code ? "/" + code : "");
  const meta = encodeURIComponent(JSON.stringify({ method: "GET", path: path_on_computer,
    headers: [["accept-language", language]] }));
  return relay.fetch("https://relay.internal/", { method: "POST", headers: {
    "X-Relay-Role": "entry", "X-Entry-Request": meta, "Accept-Language": language,
  } });
}

// A private order link (B2): /o/<computer>/<token>, its page's API below it, and the page's own script and style.
const ORDER_LINK = /^\/o\/([0-9a-f]{32})\/([A-Za-z0-9_-]{43})(\/api)?\/?$/;
const ORDER_LINK_BODY_BYTES = 96 * 1024;
// The token is in the address: no referrer, no index, no framing.
const ORDER_LINK_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY" };

/**
 * Serve a private order link: the page and its files from here (they open while the computer is offline), and the
 * page's requests to the computer as an isolated relay call. Writes come only from this address's own page.
 */
async function fetch_order_link(request, env, url) {
  if (url.pathname === "/o/app.js" || url.pathname === "/o/app.css") {
    const script = url.pathname.endsWith(".js");
    return new Response(script ? ORDER_LINK_JS : ORDER_LINK_CSS, { headers: { ...ORDER_LINK_HEADERS,
      "Content-Type": script ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  }
  const match = ORDER_LINK.exec(url.pathname);
  if (!match) return new Response(null, { status: 404, headers: ORDER_LINK_HEADERS });
  const [, machine, token, api] = match;
  if (!api) {
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...ORDER_LINK_HEADERS, Allow: "GET" } });
    return new Response(ORDER_LINK_HTML, { headers: { ...ORDER_LINK_HEADERS, "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": ORDER_LINK_CSP } });
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...ORDER_LINK_HEADERS, Allow: "POST" } });
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return Response.json({ error: "origin_not_allowed" }, { status: 403, headers: ORDER_LINK_HEADERS });
  if (!(request.headers.get("Content-Type") || "").startsWith("application/json")) return Response.json({ error: "invalid_request" }, { status: 415, headers: ORDER_LINK_HEADERS });
  if (Number(request.headers.get("Content-Length") || 0) > ORDER_LINK_BODY_BYTES) return Response.json({ error: "too_large" }, { status: 413, headers: ORDER_LINK_HEADERS });
  const text = await request.text();
  if (text.length > ORDER_LINK_BODY_BYTES) return Response.json({ error: "too_large" }, { status: 413, headers: ORDER_LINK_HEADERS });
  let payload;
  try { payload = JSON.parse(text); } catch { return Response.json({ error: "invalid_request" }, { status: 400, headers: ORDER_LINK_HEADERS }); }
  if (!env.RELAY) return Response.json({ error: "computer_offline" }, { status: 503, headers: ORDER_LINK_HEADERS });
  const relay = await entry_relay(env, machine);
  const answer = await relay.fetch("https://relay.internal/", { method: "POST", headers: { "X-Relay-Role": "order_link", "Content-Type": "application/json" },
    body: JSON.stringify({ token, payload }) });
  return new Response(answer.body, { status: answer.status, headers: { ...ORDER_LINK_HEADERS, "Content-Type": "application/json" } });
}

export default {
  async fetch(request, env) {
    try { return await forward_entry(request, env); }
    catch (error) {
      if (error.status !== 503) throw error;
      return Response.json({ error: error.message, error_text: error.error_text }, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
  }
};

async function forward_entry(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/o/")) return fetch_order_link(request, env, url);
    if (url.pathname === "/cloud-share" || url.pathname.startsWith("/cloud-share/"))
      return fetch_cloud_share(request, env, url.pathname);
    // Whether a computer is connected, for its owner's panel: `/_codiscuss/status?machine=<id>`.
    if (url.pathname === "/_codiscuss/status") {
      const machine = url.searchParams.get("machine") || "";
      if (!MACHINE_PATTERN.test(machine)) return Response.json(entry_error("电脑编号无效"), { status: 400 });
      const answer = await (await entry_relay(env, machine)).fetch("https://relay.internal/", { headers: { "X-Relay-Role": "entry-status" } });
      return Response.json({ service: "codiscuss-entry", online: (await answer.json()).online }, { headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
    }
    // The link handed out: keep its computer and continue without it in the address.
    const asked = url.searchParams.get("m");
    if (asked !== null) {
      if (!MACHINE_PATTERN.test(asked)) return page(request, 404, "链接不完整", "请使用为你开通服务的人发给你的完整链接。");
      url.searchParams.delete("m");
      return new Response(null, { status: 302, headers: { Location: `${url.pathname}${url.search}`,
        "Set-Cookie": `${MACHINE_COOKIE}=${asked}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${MACHINE_COOKIE_SECONDS}`, "Cache-Control": "no-store" } });
    }
    const machine = machine_cookie(request);
    if (!machine) return page(request, 404, "链接不完整", "请使用为你开通服务的人发给你的完整链接。");
    const relay = await entry_relay(env, machine);
    const length = Number(request.headers.get("Content-Length") || 0);
    if (length > policy.entry_overhead_mib * 1024 * 1024) {
      const status = await relay.fetch("https://relay.internal/", { headers: { "X-Relay-Role": "entry-status" } });
      const limit = (await status.json()).limit_mib ?? policy.default_mib;
      if (length > (limit + policy.entry_overhead_mib) * 1024 * 1024)
        return page(request, 413, "文件太大", "请求超过当前附件上限。");
    }
    // The browser's own host, which the entry compares a page's Origin with, from the address itself.
    const headers = [...request.headers].filter(([name]) => !DROPPED_HEADERS.has(name) && name !== "host" && !name.startsWith("cf-")).concat([["host", url.host]]);
    const meta = encodeURIComponent(JSON.stringify({ method: request.method, path: `${url.pathname}${url.search}`, headers }));
    const streamed = !["GET", "HEAD"].includes(request.method);
    return relay.fetch("https://relay.internal/", { method: "POST", headers: { "X-Relay-Role": "entry", "X-Entry-Request": meta, "Accept-Language": request.headers.get("Accept-Language") || "zh" },
      ...(streamed ? { body: request.body, duplex: "half" } : {}) });
}
