/**
 * Interface language runtime, built as the classic script web/i18n.js so web/app.js, the workspace and the admin
 * panel share one copy. Chinese source text is the key: `t("刷新")` returns the English entry when the page language
 * is English, and the Chinese text itself when the entry is missing, so an untranslated string never breaks the page.
 * Dictionaries live in frontend/locales/<language>/*.json, one file per area so several people can translate at once.
 */
const STORAGE_KEY = "codiscuss.locale";
export { calendar_day, display_timezone, format_datetime, local_midnight, on_timezone_change, set_timezone, system_timezone, timezone_offset,
  timezone_preference } from "./timezone-runtime.js";
const SOURCE_LOCALE = "zh-CN";
const SUPPORTED_LOCALES = [
  { code: "zh-CN", label: "中文" },
  { code: "en", label: "English" },
];

const english_files = import.meta.glob("./locales/en/*.json", { eager: true, import: "default" });
const DICTIONARIES = { en: Object.assign({}, ...Object.values(english_files)) };

/** The saved choice, else Chinese for Chinese browsers and English for everyone else. */
function detect_locale() {
  let saved = "";
  // On a visitor page (`/o/…`) its choice for this tab only (set_page_locale) comes before one kept in the browser; the
  // owner's own pages on the same site never read it.
  const visitor_page = typeof location !== "undefined" && /^\/o\//.test(location.pathname);
  try { saved = (visitor_page && sessionStorage.getItem(STORAGE_KEY)) || localStorage.getItem(STORAGE_KEY) || ""; } catch { /* storage blocked: fall back to the browser */ }
  if (SUPPORTED_LOCALES.some((item) => item.code === saved)) return saved;
  const preferred = (navigator.languages && navigator.languages[0]) || navigator.language || "";
  return /^zh\b/i.test(preferred) ? SOURCE_LOCALE : "en";
}

export const locale = detect_locale();
const dictionary = DICTIONARIES[locale] || {};

/**
 * Translate one interface string.
 *
 * @param {string} source Chinese source text, also the dictionary key; `{name}` marks a parameter.
 * @param {Object} [params] Values for the `{name}` placeholders.
 * @returns {string} The text in the page language.
 */
export function t(source, params) {
  const text = dictionary[source] || source;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
}

/** Save the choice and reload, so every part of the page renders in the new language at once. */
export function set_locale(code) {
  if (!SUPPORTED_LOCALES.some((item) => item.code === code) || code === locale) return;
  try { localStorage.setItem(STORAGE_KEY, code); localStorage.setItem(STORAGE_KEY + ".pending", code); } catch { /* storage blocked: the choice lasts this page only */ }
  location.reload();
}

/**
 * A visitor page's language switch (B2 §0.6a item 4): kept in the browser only when the visitor keeps the code, else for
 * this tab alone, then the page reloads in the new language.
 */
export function set_page_locale(code, keep) {
  if (!SUPPORTED_LOCALES.some((item) => item.code === code) || code === locale) return;
  try {
    if (keep) { localStorage.setItem(STORAGE_KEY, code); sessionStorage.removeItem(STORAGE_KEY); } else sessionStorage.setItem(STORAGE_KEY, code);
  } catch { /* storage blocked: the page stays in its language */ }
  location.reload();
}

/** Keep a visitor's tab-only language choice in the browser once the visitor keeps the code. */
export function keep_page_locale() {
  try {
    const chosen = sessionStorage.getItem(STORAGE_KEY);
    if (chosen) { localStorage.setItem(STORAGE_KEY, chosen); sessionStorage.removeItem(STORAGE_KEY); }
  } catch { /* storage blocked */ }
}

/** Seed a paired computer once, then update it only after an explicit language switch. */
export async function sync_channel_locale(saved, save) {
  let pending;
  try { pending = localStorage.getItem(STORAGE_KEY + ".pending"); } catch { /* storage unavailable */ }
  if (pending && pending !== locale) return;
  if ((!saved || pending) && saved !== locale) await save({ channel_locale: locale, channel_locale_default: !pending });
  if (pending && localStorage.getItem(STORAGE_KEY + ".pending") === pending) localStorage.removeItem(STORAGE_KEY + ".pending");
}

export const locales = SUPPORTED_LOCALES;

if (typeof document !== "undefined") document.documentElement.lang = locale;

// The address fragment as the page loaded, before web/app.js rewrites the address when it opens a room: an invitation
// handed over as #join=… is read from here by the workspace (external-members.js take_join_fragment). Only a join
// fragment is kept, and the workspace deletes it once read.
if (typeof location !== "undefined" && /(?:^#|&)join=/.test(location.hash || "")) globalThis.codiscuss_initial_hash = location.hash;
