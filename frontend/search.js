// Helpers for the room's find bar (RoomFindBar.vue), which searches this room (`/api/rooms/{room}/search`) or every room
// (`/api/search`) with the same box and switches.

/** Highlight names registered with the CSS Custom Highlight API; channel.css styles them. */
const HIGHLIGHT_ALL = "codiscuss-find";
const HIGHLIGHT_CURRENT = "codiscuss-find-current";
// Characters a whole-word match may not touch, for every script (`\b` in JavaScript only knows ASCII letters).
const WORD_EDGE = "[\\p{L}\\p{N}_]";

/** The query string both search endpoints take. */
export function search_params(query, options, extra = {}) {
  const params = new URLSearchParams({ q: query, case: options.case ? "1" : "0", word: options.word ? "1" : "0", regex: options.regex ? "1" : "0" });
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return params.toString();
}

/**
 * The same search as a JavaScript pattern, used only to mark matches on screen; the site's answer decides what matches.
 * In plain mode the words split on whitespace each match on their own (the site wants all of them in one field, in any
 * order), so every word is marked; longer words come first so one inside another is not cut short. Whole-word and
 * regex modes keep the whole text as one phrase or expression, as the site does.
 * Returns null when the text is empty or the pattern is one JavaScript cannot read (Python syntax it lacks).
 */
export function search_pattern(query, options) {
  const text = String(query || "");
  const escape = (term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let body;
  if (options.regex) body = text;
  else if (options.word) body = `(?<!${WORD_EDGE})(?:${escape(text)})(?!${WORD_EDGE})`;
  else body = [...new Set(text.split(/\s+/u).filter(Boolean))].sort((a, b) => b.length - a.length).map(escape).join("|");
  if (!text || !body) return null;
  try { return new RegExp(body, `gu${options.case ? "" : "i"}`); }
  catch { return null; }
}

/**
 * The parts of the transcript the site matched in the room on screen: a matched message's card, the attachment list of
 * a message matched by a file name, a run's process notes or failure card. Marks go only there, so a row holding just
 * one of several words is left unmarked. Elements inside another listed one are dropped.
 */
export function match_elements(root, matches) {
  if (!root) return [];
  const found = new Set();
  const add = (selector) => { for (const element of root.querySelectorAll(selector)) found.add(element); };
  for (const match of matches) {
    const message = CSS.escape(String(match.message_id ?? ""));
    if (match.kind === "message") add(`[data-message-id="${message}"]`);
    else if (match.kind === "attachment") add(`[data-message-id="${message}"] .message-attachments`);
    else if (match.kind === "execution") {
      const run = CSS.escape(String(match.execution_id ?? ""));
      add(`.channel-execution-notes[data-execution-id="${run}"], [id="failed-${run}"]`);
    }
  }
  return [...found].filter((element) => {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (found.has(parent)) return false;
      if (parent === root) break;
    }
    return true;
  });
}

/** Split a snippet into plain and matched pieces from the site's `[start, end]` ranges. */
export function snippet_parts(snippet, ranges) {
  const text = String(snippet || "");
  const parts = [];
  let at = 0;
  for (const [start, end] of [...(ranges || [])].sort((a, b) => a[0] - b[0])) {
    if (start < at || end <= start) continue;
    if (start > at) parts.push({ text: text.slice(at, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

/** Whether this browser can mark text without changing the page (CSS Custom Highlight API). */
const can_highlight = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";

/**
 * Mark every match inside the given parts of the transcript's rows, the current row's ones in the stronger colour. The marks are
 * ranges over the existing text, so the transcript's own rendering is untouched.
 */
export function paint_matches(scopes, pattern, current_row) {
  if (!can_highlight) return;
  const all = [], current = [];
  for (const root of pattern ? scopes : []) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.nodeValue.trim() && node.parentElement?.closest("[data-transcript-row]") && !node.parentElement.closest("button, [aria-hidden='true']")
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const in_current = current_row != null && node.parentElement.closest("[data-transcript-row]")?.dataset.transcriptRow === String(current_row);
      pattern.lastIndex = 0;
      for (const match of node.nodeValue.matchAll(pattern)) {
        if (!match[0]) continue;
        const range = new Range();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        (in_current ? current : all).push(range);
      }
    }
  }
  CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...all));
  CSS.highlights.set(HIGHLIGHT_CURRENT, new Highlight(...current));
}

/** Remove the marks when the find bar is cleared or leaves the page. */
export function clear_matches() {
  if (!can_highlight) return;
  CSS.highlights.delete(HIGHLIGHT_ALL);
  CSS.highlights.delete(HIGHLIGHT_CURRENT);
}
