// Shared by the experience page and the confirmation card under a message: the memory expiry marker and document names.
import { t } from "./i18n.js";
import { calendar_day } from "./timezone.js";

// A memory line ends with 〔至 YYYY-MM-DD〕 (that day included).
const EXPIRY_MARK = /\s*〔至\s*(\d{4}-\d{2}-\d{2})〕\s*$/;
export const MEMORY_DAYS = 14;
export const MEMORY_RENEW_DAYS = [7, 14, 30];

export const memory_expiry = line => String(line || "").match(EXPIRY_MARK)?.[1] || "";
export const memory_body = line => String(line || "").replace(EXPIRY_MARK, "");
export const with_expiry = (line, day) => day ? `${memory_body(line)} 〔至 ${day}〕` : memory_body(line);
/** The new deadline: `days` from today (defaults to MEMORY_DAYS). */
export const renewed_day = (days = MEMORY_DAYS) => calendar_day(Date.now() + days * 86400000);
/** Compact month/day label from a YYYY-MM-DD expiry string. */
export const short_expiry_day = day => {
  const [, month, date] = String(day || "").split("-");
  return month && date ? `${Number(month)}/${Number(date)}` : String(day || "");
};

export const document_label = name => name === "memory" ? t("记忆") : t("策略");

/** Where a proposal lands, from its closed line range; an insert has start = end + 1. */
export function range_label({ start, end }) {
  if (start > end) return t("插在第 {line} 行前", { line: start });
  return start === end ? t("第 {line} 行", { line: start }) : t("第 {start}–{end} 行", { start, end });
}

/** The document's lines with their 1-based numbers; an empty document has none. */
export const numbered_lines = text => text ? String(text).split("\n").map((line, index) => ({ no: index + 1, text: line })) : [];
