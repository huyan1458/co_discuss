/**
 * How warm a member's prompt cache probably still is, and what letting it go cold would cost on the next turn.
 *
 * Providers keep a session's prompt cache for a few minutes after its last request; a turn after that resends the whole
 * context at the full input price instead of the cached one. Nothing reports when a provider evicts it, so this is an
 * estimate from typical TTLs: the model family first (a `openrouter/deepseek/...` or `google/claude-...` name still
 * names its real maker), then the vendor prefix, then the member's software. Users can override the TTL per family
 * or turn the hint off; both live in this browser only.
 *
 * States: `disabled` (too small a context or no report time), `running` (a turn is live, the cache is in use), `warm`,
 * `expiring` (at most min(60s, ttl×25%) left) and `cold` (idle for the whole TTL).
 */
import { ref } from "vue";

const MINUTE = 60;
const MIN_CONTEXT_TOKENS = 4000;
export const LARGE_CONTEXT_TOKENS = 120000;
const EXPIRING_MAX_SECONDS = 60;
const EXPIRING_SHARE = 0.25;
const STORAGE_KEY = "codiscuss.cache_health";
const LIVE = ["dispatched", "started"];

// Model families, matched anywhere in the model name; the first hit wins. Minutes of a typical cache TTL.
const FAMILIES = [
  { id: "deepseek", pattern: /deepseek/i, minutes: 60 },
  { id: "gemini", pattern: /gemini|orchestrator-\(/i, minutes: 10 },
  { id: "claude", pattern: /claude|fable|opus|sonnet|haiku/i, minutes: 5 },
  { id: "openai", pattern: /gpt|(^|\/)o\d|codex/i, minutes: 5 },
  { id: "qwen", pattern: /qwen/i, minutes: 5 },
  { id: "glm", pattern: /glm/i, minutes: 5 },
  { id: "kimi", pattern: /kimi|moonshot/i, minutes: 5 },
  { id: "grok", pattern: /grok/i, minutes: 5 },
  { id: "doubao", pattern: /doubao|seed/i, minutes: 5 },
  { id: "minimax", pattern: /minimax/i, minutes: 5 },
  { id: "mistral", pattern: /mistral|codestral|devstral/i, minutes: 5 },
  { id: "nova", pattern: /nova/i, minutes: 5 },
  { id: "llama", pattern: /llama/i, minutes: 5 },
];
// Vendor prefixes for names no family matched.
const VENDORS = { anthropic: "claude", openai: "openai", google: "gemini", deepseek: "deepseek", "x-ai": "grok", xai: "grok",
  alibaba: "qwen", qwen: "qwen", zhipu: "glm", "z-ai": "glm", moonshot: "kimi", moonshotai: "kimi", bytedance: "doubao",
  minimax: "minimax", mistral: "mistral", mistralai: "mistral", amazon: "nova", meta: "llama", "meta-llama": "llama" };
// The member's software, last: what its default model usually is.
const SOFTWARE = { claude: "claude", codex: "openai", codex_cli: "openai", antigravity: "gemini", antigravity_cli: "gemini",
  deepseek_harness: "deepseek", grok_cli: "grok", doubao: "doubao" };
const DEFAULT_FAMILY = { id: "default", minutes: 5 };

// Names that are private, local or internal: a price would be a guess, so none is given (same rule as backend/pricing.py).
const PRIVATE_PREFIX = /^(ollama|vllm|lmstudio|custom|group|private|local)\//i;
const PRIVATE_NAME = /^(orchestrator|synthetic|<synthetic>|unknown)$|[:-]free$/i;

// USD per million tokens, from backend/pricing_snapshot.json; only the two rates the cold-resend difference needs.
// The first matching pattern wins, so more specific names come first.
const PRICES = [
  [/claude-opus-5-5|opus-5\.5/i, { input: 4, cache_read: 0.2 }],
  [/claude-opus-5|opus-5/i, { input: 5, cache_read: 0.5 }],
  [/claude-sonnet-5-5|sonnet-5\.5/i, { input: 2, cache_read: 0.1 }],
  [/claude-sonnet-5|sonnet-5/i, { input: 2, cache_read: 0.2 }],
  [/claude-haiku-5-5|haiku-5\.5/i, { input: 0.1, cache_read: 0.01 }],
  [/claude-fable-5-2|fable-5\.2|^fable$/i, { input: 8, cache_read: 0.2 }],
  [/claude-fable-5-1|fable-5\.1/i, { input: 10, cache_read: 0.25 }],
  [/claude-fable-5|fable-5/i, { input: 10, cache_read: 1 }],
  [/gpt-6\.[23]-astra/i, { input: 8, cache_read: 0.4 }],
  [/gpt-6-astra/i, { input: 10, cache_read: 1 }],
  [/gpt-6\.[12]-sol/i, { input: 2, cache_read: 0.1 }],
  [/gpt-6-sol/i, { input: 2, cache_read: 0.2 }],
  [/gpt-6\.1-terra/i, { input: 1, cache_read: 0.05 }],
  [/gpt-6-luna/i, { input: 0.1, cache_read: 0.01 }],
  [/gemini-4-(argon|carbon)|orchestrator-\((argon|carbon)\)/i, { input: 4, cache_read: 0.2 }],
  [/gemini-4-neon|orchestrator-\(neon\)/i, { input: 3, cache_read: 0.15 }],
  [/gemini-4-hydrogen|orchestrator-\(hydrogen\)/i, { input: 1.5, cache_read: 0.075 }],
  [/deepseek-v4-pro/i, { input: 0.66, cache_read: 0.022 }],
  [/deepseek-v4\.1-flash/i, { input: 0.3, cache_read: 0.006 }],
  [/deepseek-v4-flash/i, { input: 0.15, cache_read: 0.003 }],
];

/** The cache family and TTL in seconds for a model and software, after the user's override. */
export function resolve_ttl(model, software, overrides = settings.value.ttl) {
  const name = String(model || "").trim();
  const by_name = name && FAMILIES.find((family) => family.pattern.test(name));
  const vendor = !by_name && name.includes("/") ? VENDORS[name.split("/")[0].toLowerCase()] : "";
  const family_id = by_name?.id || vendor || SOFTWARE[software] || DEFAULT_FAMILY.id;
  const family = FAMILIES.find((item) => item.id === family_id) || DEFAULT_FAMILY;
  const custom = Number(overrides?.[family.id]);
  const minutes = Number.isFinite(custom) && custom > 0 ? custom : family.minutes;
  return { family: family.id, seconds: minutes * MINUTE, auto_seconds: family.minutes * MINUTE, custom: minutes !== family.minutes };
}

/** `{input, cache_read}` USD per million tokens for a model, or null where it is unknown or must not be guessed. */
export function model_price(model) {
  const name = String(model || "").trim();
  if (!name || PRIVATE_PREFIX.test(name) || PRIVATE_NAME.test(name)) return null;
  return PRICES.find(([pattern]) => pattern.test(name))?.[1] || null;
}

/**
 * The cache state of one member at `now` (seconds).
 * @param {object} usage - `free.members[].usage`: `context_used`, `updated_at`.
 * @param {object} options - `model`, `software`, `execution` (`status`, `finished_at`), `overrides`.
 * @returns {{state: string, remaining: number, ttl: object, tokens: number, price: object|null, extra_usd: number|null, large: boolean}}
 */
export function cache_health(usage, { model, software, execution, overrides } = {}, now = Date.now() / 1000) {
  const tokens = Number(usage?.context_used) || 0;
  const ttl = resolve_ttl(model, software, overrides);
  const price = model_price(model);
  // Cold, the whole context is read again at the input price instead of the cache-read one.
  const extra_usd = price ? tokens * (price.input - price.cache_read) / 1e6 : null;
  const base = { remaining: 0, ttl, tokens, price, extra_usd, large: tokens >= LARGE_CONTEXT_TOKENS };
  if (LIVE.includes(execution?.status)) return { ...base, state: tokens >= MIN_CONTEXT_TOKENS ? "running" : "disabled" };
  // The last request was at the end of the last turn: the later of the usage report and the execution's end.
  const last = Math.max(Number(usage?.updated_at) || 0, Number(execution?.finished_at) || 0);
  if (tokens < MIN_CONTEXT_TOKENS || !last) return { ...base, state: "disabled" };
  const remaining = Math.max(0, Math.round(last + ttl.seconds - now));
  const state = remaining <= 0 ? "cold" : remaining <= Math.min(EXPIRING_MAX_SECONDS, ttl.seconds * EXPIRING_SHARE) ? "expiring" : "warm";
  return { ...base, state, remaining };
}

function read_settings() {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) || "{}") || {};
    return { enabled: saved.enabled !== false, ttl: saved.ttl && typeof saved.ttl === "object" ? saved.ttl : {} };
  } catch {
    return { enabled: true, ttl: {} };
  }
}

/** `{enabled, ttl: {family: minutes}}`, shared by every meter on the page. */
export const settings = ref(read_settings());

/** Merge a change into the settings and keep it in this browser. */
export function save_settings(change) {
  settings.value = { ...settings.value, ...change };
  try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(settings.value)); } catch { /* storage full or blocked */ }
}

/** Set (minutes) or clear (null) one family's TTL override. */
export function set_family_ttl(family, minutes) {
  const ttl = { ...settings.value.ttl };
  if (minutes) ttl[family] = minutes; else delete ttl[family];
  save_settings({ ttl });
}

// One shared second clock while any meter shows a countdown.
export const clock = ref(Date.now() / 1000);
let timer = null, users = 0;
/** Start the shared clock for one user; returns the function that releases it. */
export function use_clock() {
  users += 1;
  if (!timer) timer = setInterval(() => {
    if (typeof document !== "undefined" && document.documentElement?.hasAttribute?.("data-reader-scrolling")) return;
    clock.value = Date.now() / 1000;
  }, 1000);
  clock.value = Date.now() / 1000;
  return () => {
    users -= 1;
    if (users <= 0 && timer) { clearInterval(timer); timer = null; users = 0; }
  };
}
