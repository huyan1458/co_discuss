/**
 * Client-side reactive state and helpers for independent multi-turn side chats (`/btw`, `/side`).
 * Side chats live in a separate right split pane (or tab on narrow screens), never write to the main transcript,
 * and never trigger main room executions.
 */
import { reactive } from "vue";
import { cache_scope } from "./latest-guard.js";

const ACTIVE_EXECUTION_STATUSES = new Set(["dispatched", "started"]);
const SIDE_CHAT_COMMAND_RE = /^\s*\/(btw|side)(?:\s+([\s\S]*))?$/i;

export const side_chat_state = reactive({
  room_key: "",
  active_id: null,
  open_ids: [],
  chats: [],
  loading: false,
  list_loaded: false,
});

const sessions = new Map();
const detail_inflight = new Map();
let draft_seq = 0;

/** Whether a tab id represents a local unsent draft that has not been persisted or forked yet. */
export function is_draft_side_chat_id(id) {
  return typeof id === "string" && id.startsWith("draft:");
}

export function side_room_key(view) {
  return JSON.stringify([cache_scope(view), view?.room?.id]);
}

/** Return the per-room in-memory cache so switching tabs or reopening never wipes existing data. */
export function side_chat_session(key) {
  if (!sessions.has(key)) {
    sessions.set(key, reactive({
      chats: [],
      open_ids: [],
      active_id: null,
      details: new Map(),
      drafts: new Map(),
      sending: new Map(),
      loaded: false,
      float_dismissed: false,
    }));
  }
  return sessions.get(key);
}

/** Reset memory caches in unit tests only. */
export function _reset_side_chat_sessions_for_test() {
  sessions.clear();
  detail_inflight.clear();
  draft_seq = 0;
  side_chat_state.room_key = "";
  side_chat_state.active_id = null;
  side_chat_state.open_ids = [];
  side_chat_state.chats = [];
  side_chat_state.loading = false;
  side_chat_state.list_loaded = false;
}

/** Sync top-level reactive pointers to a room session without clearing cached entries. */
export function sync_side_chat_state(key) {
  const session = side_chat_session(key);
  side_chat_state.room_key = key;
  side_chat_state.chats = session.chats;
  side_chat_state.open_ids = session.open_ids;
  side_chat_state.active_id = session.active_id;
  side_chat_state.list_loaded = session.loaded;
  return session;
}

/**
 * Parse `/btw <question>` or `/side <question>` from the main composer.
 * Returns `{ command: "btw"|"side", question }` or `null` for normal messages.
 */
export function parse_side_chat_command(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.match(SIDE_CHAT_COMMAND_RE);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    question: (match[2] || "").trim(),
  };
}

/** Pick the anchor member for a new side chat (explicit member > host > first runner > first member). */
export function resolve_side_chat_parent(room, preferred_name = "") {
  const members = (room?.free?.members || []).filter((item) => item && item.status !== "removed");
  if (!members.length) return null;
  if (preferred_name) {
    const chosen = members.find((item) => item.name === preferred_name);
    if (chosen) return chosen;
  }
  const host_name = room?.free?.host;
  if (host_name) {
    const host = members.find((item) => item.name === host_name);
    if (host) return host;
  }
  return members.find((item) => item.access === "runner") || members[0];
}

/**
 * Decide whether a member can branch a side chat right now.
 * Blocks when the member has no completed reply yet and its first turn is currently running.
 */
export function can_create_side_chat(room, parent_member, messages = []) {
  if (!parent_member) return { ok: false, fork_after_message_id: null, reason: "no_member" };
  const member_name = parent_member.name;
  const withdrawn = new Set(
    (Array.isArray(messages) ? messages : [])
      .filter((msg) => msg?.withdrawn)
      .map((msg) => msg.id),
  );
  const executions = (room?.free?.executions || []).filter((item) => item && item.member === member_name);
  const completed_answer_ids = executions
    .filter((item) => item.status === "completed" && item.answer_id && !withdrawn.has(item.answer_id))
    .map((item) => item.answer_id);
  if (!completed_answer_ids.length && Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg?.author === member_name && msg.id && !msg.withdrawn && msg.kind === "chat") {
        completed_answer_ids.push(msg.id);
      }
    }
  }
  if (completed_answer_ids.length) {
    return {
      ok: true,
      fork_after_message_id: Math.max(...completed_answer_ids),
      reason: "",
    };
  }
  const first_turn_running = executions.some((item) => ACTIVE_EXECUTION_STATUSES.has(item.status))
    || Boolean(parent_member.execution && ACTIVE_EXECUTION_STATUSES.has(parent_member.execution.status));
  if (first_turn_running) {
    return { ok: false, fork_after_message_id: null, reason: "first_turn_running" };
  }
  return { ok: true, fork_after_message_id: null, reason: "" };
}

/**
 * Resolve the latest non-withdrawn member answer card for `/btw` and `/side` quick commands.
 * Returns `{ member, message_id }` when found, otherwise `null`.
 */
export function resolve_latest_member_answer(room, messages = []) {
  const members = (room?.free?.members || []).filter((item) => item && item.status !== "removed");
  if (!members.length) return null;
  const by_name = new Map(members.map((item) => [item.name, item]));
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || msg.withdrawn || !msg.author || msg.author === "用户" || msg.kind === "receipt") continue;
    const member = by_name.get(msg.author);
    if (member && msg.id) return { member, message_id: msg.id };
  }
  const completed = (room?.free?.executions || [])
    .filter((item) => item && item.status === "completed" && item.answer_id && by_name.has(item.member))
    .sort((a, b) => b.answer_id - a.answer_id);
  if (completed.length) {
    return { member: by_name.get(completed[0].member), message_id: completed[0].answer_id };
  }
  return null;
}

/** Build the compact one-line mode/base status label shown at the top of a side chat pane. */
export function side_chat_status_label(chat, t) {
  if (!chat) return "";
  const mode_label = chat.is_draft ? t("待发送") : (chat.mode === "native" ? t("原生分叉") : t("文本交接"));
  if (chat.fork_after_message_id) {
    return t("基于 #{id} · {mode}", { id: chat.fork_after_message_id, mode: mode_label });
  }
  return mode_label;
}

/** Short label for a side chat tab pill. */
export function side_chat_tab_title(chat, t) {
  const title = (chat?.title || "").trim();
  if (title) return title.length > 20 ? `${title.slice(0, 19)}…` : title;
  const first_q = (chat?.messages?.[0]?.text || "").trim();
  if (first_q) return first_q.length > 16 ? `${first_q.slice(0, 15)}…` : first_q;
  if (chat?.is_draft) {
    return chat.fork_after_message_id ? t("侧聊草稿 #{id}", { id: chat.fork_after_message_id }) : t("新侧聊");
  }
  return chat?.id ? t("侧聊 #{id}", { id: chat.id }) : t("新侧聊");
}

function upsert_chat_summary(session, summary) {
  if (!summary || summary.id == null) return;
  const index = session.chats.findIndex((item) => item.id === summary.id);
  if (index >= 0) {
    const merged = { ...session.chats[index], ...summary };
    session.chats.splice(index, 1, merged);
  } else {
    session.chats.unshift(summary);
  }
}

function ensure_open_tab(session, id, activate = true) {
  if (id == null) return;
  if (!session.open_ids.includes(id)) session.open_ids.push(id);
  if (activate) session.active_id = id;
  session.float_dismissed = false;
}

/** Whether a side chat is a real persisted chat that has actually sent at least one message. */
function is_real_sent_side_chat(session, id) {
  if (id == null || is_draft_side_chat_id(id)) return false;
  const detail = session.details?.get(id);
  if (detail?.is_draft) return false;
  const summary = (Array.isArray(session.chats) ? session.chats : []).find((item) => item.id === id);
  const message_count = detail?.messages ? detail.messages.length : (summary?.message_count ?? 0);
  return message_count > 0;
}

/**
 * Decide what the floating side chat capsule should show, or `null` when it must stay hidden.
 * Unsent drafts and empty side chats never create a floating capsule.
 */
export function side_chat_float_target(session, { is_share = false, pane_visible = false } = {}) {
  if (!session || is_share || pane_visible || session.float_dismissed) return null;
  const open_ids = (Array.isArray(session.open_ids) ? session.open_ids : [])
    .filter((id) => is_real_sent_side_chat(session, id));
  const sent_chats = (Array.isArray(session.chats) ? session.chats : [])
    .filter((item) => is_real_sent_side_chat(session, item?.id));
  let target_id = null;
  if (session.active_id != null && open_ids.includes(session.active_id)) {
    target_id = session.active_id;
  } else if (open_ids.length) {
    target_id = open_ids[open_ids.length - 1];
  } else if (sent_chats.length && sent_chats[0]?.id != null) {
    target_id = sent_chats[0].id;
  }
  if (target_id == null) return null;
  const chat = session.details?.get(target_id) || sent_chats.find((item) => item.id === target_id) || { id: target_id };
  const count = open_ids.length || sent_chats.length;
  return { id: target_id, chat, count };
}

/**
 * Dismiss the floating capsule: clear open tabs (dropping unsent drafts with 0 network requests)
 * while keeping persisted history side chats intact on the server.
 */
export function dismiss_side_chat_float({ key = side_chat_state.room_key } = {}) {
  const session = side_chat_session(key);
  const previous_open = [...session.open_ids];
  session.open_ids.splice(0, session.open_ids.length);
  session.active_id = null;
  session.float_dismissed = true;
  for (const id of previous_open) {
    const detail = session.details.get(id);
    if (detail?.is_draft || is_draft_side_chat_id(id)) {
      session.details.delete(id);
      session.drafts.delete(id);
      session.sending.delete(id);
    }
  }
  sync_side_chat_state(key);
  return { dismissed: true };
}

function request_api(bridge, path, payload) {
  if (typeof bridge?.request === "function") return bridge.request(path, payload);
  throw new Error("Side chat API bridge is unavailable");
}

/** Fetch the room's side chat list while keeping existing open tabs, messages, and drafts intact. */
export async function load_side_chats(bridge, room_id, { key = side_chat_state.room_key, parent_member_id = null } = {}) {
  const session = sync_side_chat_state(key);
  side_chat_state.loading = !session.loaded;
  try {
    const query = parent_member_id ? `?parent_member_id=${encodeURIComponent(parent_member_id)}` : "";
    const result = typeof bridge?.read_side_chats === "function"
      ? await bridge.read_side_chats(room_id, parent_member_id ? { parent_member_id } : undefined)
      : await request_api(bridge, `/api/rooms/${encodeURIComponent(room_id)}/side-chats${query}`);
    const list = Array.isArray(result?.side_chats) ? result.side_chats : [];
    session.chats = list.map((item) => {
      const existing = session.chats.find((prev) => prev.id === item.id);
      return existing ? { ...existing, ...item } : item;
    });
    session.loaded = true;
    // Restore active tab if none is open yet and list has entries.
    if (!session.open_ids.length && session.chats.length && session.active_id == null) {
      session.open_ids.push(session.chats[0].id);
      session.active_id = session.chats[0].id;
    }
    sync_side_chat_state(key);
    return session.chats;
  } finally {
    side_chat_state.loading = false;
  }
}

/** Fetch full messages and context metadata for a single side chat, deduplicating concurrent reads by id. */
export async function load_side_chat_detail(bridge, room_id, side_chat_id, { key = side_chat_state.room_key } = {}) {
  if (!room_id || side_chat_id == null) return null;
  const session = side_chat_session(key);
  if (is_draft_side_chat_id(side_chat_id)) return session.details.get(side_chat_id) || null;
  const inflight_key = `${key}\0${room_id}\0${side_chat_id}`;
  if (detail_inflight.has(inflight_key)) return detail_inflight.get(inflight_key);
  let pending;
  try {
    pending = typeof bridge?.read_side_chat === "function"
      ? bridge.read_side_chat(room_id, side_chat_id)
      : request_api(bridge, `/api/rooms/${encodeURIComponent(room_id)}/side-chats/${side_chat_id}`);
  } catch (error) {
    return Promise.reject(error);
  }
  const promise = Promise.resolve(pending)
    .then((detail) => {
      if (detail && detail.id != null) {
        session.details.set(detail.id, detail);
        upsert_chat_summary(session, { ...detail, messages: undefined });
        sync_side_chat_state(key);
      }
      return detail;
    })
    .finally(() => {
      detail_inflight.delete(inflight_key);
    });
  detail_inflight.set(inflight_key, promise);
  return promise;
}

/**
 * Open a local-only draft side chat tab without creating a DB record or triggering a fork.
 * The real side chat is created lazily when the user sends the first message.
 */
export function open_side_chat_draft(payload, { key = side_chat_state.room_key, activate = true } = {}) {
  const session = side_chat_session(key);
  const id = `draft:${++draft_seq}`;
  const draft_chat = {
    id,
    is_draft: true,
    room_id: payload.room_id || "",
    parent_member_id: payload.parent_member_id,
    parent_member_label: payload.parent_member_label || "",
    fork_after_message_id: payload.fork_after_message_id ?? null,
    mode: payload.mode || "portable",
    fallback_reason: payload.fallback_reason || "",
    title: payload.title || "",
    status: "active",
    message_count: 0,
    messages: [],
  };
  session.details.set(id, draft_chat);
  ensure_open_tab(session, id, activate);
  sync_side_chat_state(key);
  return draft_chat;
}

/** Create a new independent side chat, open its tab, and store its initial detail in cache. */
export async function create_side_chat(bridge, room_id, payload, { key = side_chat_state.room_key, activate = true } = {}) {
  const session = side_chat_session(key);
  const body = {
    parent_member_id: payload.parent_member_id,
    mode: payload.mode || "portable",
    ...(payload.fork_after_message_id != null ? { fork_after_message_id: payload.fork_after_message_id } : {}),
    ...(payload.title ? { title: payload.title } : {}),
    ...(payload.fallback_reason ? { fallback_reason: payload.fallback_reason } : {}),
    ...(payload.parent_session_id ? { parent_session_id: payload.parent_session_id } : {}),
  };
  const created = typeof bridge?.create_side_chat === "function"
    ? await bridge.create_side_chat(room_id, body)
    : await request_api(bridge, `/api/rooms/${encodeURIComponent(room_id)}/side-chats`, body);
  if (created && created.id != null) {
    session.details.set(created.id, created);
    upsert_chat_summary(session, { ...created, messages: undefined });
    ensure_open_tab(session, created.id, activate);
    sync_side_chat_state(key);
  }
  return created;
}

/** Switch to or open the side chat pane without wiping cached tabs. */
export function open_side_chat(act, { side_chat_id = null, view = null, key = "", open_split = null } = {}) {
  const snapshot = view || (typeof window !== "undefined" ? window.discuss_view?.snapshot() : null);
  const resolved_key = key || side_room_key(snapshot);
  const session = sync_side_chat_state(resolved_key);
  if (side_chat_id != null) {
    ensure_open_tab(session, side_chat_id, true);
    sync_side_chat_state(resolved_key);
  }
  if (typeof open_split === "function") {
    open_split();
    return;
  }
  if (typeof document !== "undefined") {
    document.dispatchEvent(new CustomEvent("discuss:open-side-chat", { detail: { side_chat_id } }));
    return;
  }
  if (typeof act === "function" && snapshot?.split !== "side_chat") {
    act("split", "side_chat");
  }
}

/** Select an already-open tab (or open it if not yet in open_ids). */
export function select_side_chat_tab(side_chat_id, { key = side_chat_state.room_key } = {}) {
  const session = side_chat_session(key);
  ensure_open_tab(session, side_chat_id, true);
  sync_side_chat_state(key);
}

/**
 * Send a question into a side chat with optimistic UI and idempotent submission_id.
 * If the target is a local draft, creates the real side chat first and swaps the tab ID in place.
 */
export async function send_side_chat_message(bridge, room_id, side_chat_id, text, { submission_id = "", key = side_chat_state.room_key } = {}) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return null;
  const session = side_chat_session(key);
  let target_id = side_chat_id;
  const maybe_draft = session.details.get(side_chat_id);
  if (maybe_draft?.is_draft || is_draft_side_chat_id(side_chat_id)) {
    const draft_meta = maybe_draft || {};
    session.sending.set(side_chat_id, true);
    try {
      const created = await create_side_chat(bridge, room_id, {
        parent_member_id: draft_meta.parent_member_id,
        mode: draft_meta.mode || "portable",
        ...(draft_meta.fork_after_message_id != null ? { fork_after_message_id: draft_meta.fork_after_message_id } : {}),
        ...(draft_meta.title ? { title: draft_meta.title } : {}),
        ...(draft_meta.fallback_reason ? { fallback_reason: draft_meta.fallback_reason } : {}),
      }, { key, activate: false });
      target_id = created.id;
      const open_idx = session.open_ids.indexOf(side_chat_id);
      if (open_idx >= 0) {
        const dup_idx = session.open_ids.indexOf(target_id);
        if (dup_idx >= 0 && dup_idx !== open_idx) session.open_ids.splice(dup_idx, 1);
        const replaced_idx = session.open_ids.indexOf(side_chat_id);
        if (replaced_idx >= 0) session.open_ids.splice(replaced_idx, 1, target_id);
      }
      if (session.active_id === side_chat_id) session.active_id = target_id;
      if (session.drafts.has(side_chat_id)) {
        session.drafts.set(target_id, session.drafts.get(side_chat_id));
        session.drafts.delete(side_chat_id);
      }
      session.details.delete(side_chat_id);
      session.sending.delete(side_chat_id);
      sync_side_chat_state(key);
    } catch (error) {
      session.sending.set(side_chat_id, false);
      throw error;
    }
  }
  const sub_id = submission_id || `side-${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;
  const existing_detail = session.details.get(target_id) || { id: target_id, messages: [] };
  const messages = Array.isArray(existing_detail.messages) ? [...existing_detail.messages] : [];
  const optimistic = {
    id: `temp-${sub_id}`,
    side_chat_id: target_id,
    role: "user",
    text: cleaned,
    reply: "",
    status: "pending",
    reason: "",
    submission_id: sub_id,
    created_at: Math.floor(Date.now() / 1000),
    updated_at: Math.floor(Date.now() / 1000),
    optimistic: true,
  };
  const next_detail = { ...existing_detail, messages: [...messages, optimistic] };
  session.details.set(target_id, next_detail);
  session.sending.set(target_id, true);
  sync_side_chat_state(key);

  try {
    const saved = typeof bridge?.send_side_chat_message === "function"
      ? await bridge.send_side_chat_message(room_id, target_id, cleaned, sub_id)
      : await request_api(bridge, `/api/rooms/${encodeURIComponent(room_id)}/side-chats/${target_id}/messages`, {
        text: cleaned,
        submission_id: sub_id,
      });
    const current_detail = session.details.get(target_id) || { id: target_id, messages: [] };
    const replaced = current_detail.messages.map((item) => item.submission_id === sub_id ? saved : item);
    session.details.set(target_id, {
      ...current_detail,
      messages: replaced,
      message_count: Math.max(current_detail.message_count || 0, replaced.filter((m) => !m.optimistic).length),
    });
    const summary = session.chats.find((item) => item.id === target_id);
    if (summary) upsert_chat_summary(session, { ...summary, message_count: session.details.get(target_id).message_count, updated_at: saved?.updated_at || summary.updated_at });
    sync_side_chat_state(key);
    return saved;
  } catch (error) {
    const current_detail = session.details.get(target_id);
    if (current_detail) {
      const rolled = current_detail.messages.filter((item) => item.submission_id !== sub_id);
      session.details.set(target_id, { ...current_detail, messages: rolled });
    }
    sync_side_chat_state(key);
    throw error;
  } finally {
    session.sending.set(target_id, false);
  }
}

/** Request stopping a pending or running side chat message. */
export async function stop_side_chat_message(bridge, room_id, side_chat_id, message_id, { key = side_chat_state.room_key } = {}) {
  const session = side_chat_session(key);
  const result = typeof bridge?.stop_side_chat_message === "function"
    ? await bridge.stop_side_chat_message(room_id, side_chat_id, message_id)
    : await request_api(bridge, `/api/rooms/${encodeURIComponent(room_id)}/side-chats/${side_chat_id}/messages/${message_id}`, {
      action: "stop",
    });
  if (result?.message) {
    const detail = session.details.get(side_chat_id);
    if (detail) {
      const updated = (detail.messages || []).map((item) => item.id === result.message.id ? result.message : item);
      session.details.set(side_chat_id, { ...detail, ...(result.side_chat || {}), messages: updated });
    }
  }
  if (result?.side_chat) upsert_chat_summary(session, result.side_chat);
  sync_side_chat_state(key);
  return result;
}

/**
 * Close one side chat tab immediately. Draft tabs are dropped purely in memory (0 network requests).
 * Persisted empty side chats are deleted on the backend with `?only_if_unused=1`.
 */
export async function close_side_chat(bridge, room_id, side_chat_id, { key = side_chat_state.room_key, delete_unused = true } = {}) {
  const session = side_chat_session(key);
  const detail = session.details.get(side_chat_id);
  const is_draft = Boolean(detail?.is_draft) || is_draft_side_chat_id(side_chat_id);
  const idx = session.open_ids.indexOf(side_chat_id);
  if (idx >= 0) {
    session.open_ids.splice(idx, 1);
    if (session.active_id === side_chat_id) {
      const next = session.open_ids[Math.min(idx, session.open_ids.length - 1)] ?? null;
      session.active_id = next;
    }
  }
  if (is_draft) {
    session.details.delete(side_chat_id);
    session.drafts.delete(side_chat_id);
    session.sending.delete(side_chat_id);
    sync_side_chat_state(key);
    return { closed: true, deleted: true, draft: true };
  }
  const summary = session.chats.find((item) => item.id === side_chat_id);
  const message_count = detail?.messages ? detail.messages.length : (summary?.message_count ?? 0);
  sync_side_chat_state(key);

  if (!delete_unused || message_count > 0 || !room_id || side_chat_id == null) {
    return { closed: true, deleted: false };
  }
  try {
    if (typeof bridge?.delete_side_chat === "function") {
      await bridge.delete_side_chat(room_id, side_chat_id, { only_if_unused: true });
    } else if (typeof bridge?.request_delete === "function") {
      await bridge.request_delete(`/api/rooms/${encodeURIComponent(room_id)}/side-chats/${side_chat_id}?only_if_unused=1`);
    }
    session.chats = session.chats.filter((item) => item.id !== side_chat_id);
    session.details.delete(side_chat_id);
    session.drafts.delete(side_chat_id);
    sync_side_chat_state(key);
    return { closed: true, deleted: true };
  } catch (error) {
    // 409 means another tab/runner added a message; 404 means it is already gone.
    if (error?.status === 409) return { closed: true, deleted: false, kept: true };
    if (error?.status === 404) {
      session.chats = session.chats.filter((item) => item.id !== side_chat_id);
      session.details.delete(side_chat_id);
      sync_side_chat_state(key);
      return { closed: true, deleted: true };
    }
    throw error;
  }
}

/**
 * Quote an assistant answer from a side chat into the main room composer as a draft excerpt.
 * NEVER sends the message automatically.
 */
export function quote_to_main_composer(text, { side_chat = null, room_id = "", shown_room_id = "", add_excerpt = null, label = "" } = {}) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return null;
  const source_label = label || (side_chat?.id ? `侧聊 #${side_chat.id}` : "侧聊");
  const excerpt = {
    name: source_label,
    message_id: side_chat?.fork_after_message_id || null,
    path: side_chat?.id ? `#side-${side_chat.id}` : "#side",
    text: cleaned,
    comment: "",
    side_chat_id: side_chat?.id ?? null,
  };
  if (typeof add_excerpt === "function") {
    add_excerpt(room_id, shown_room_id || room_id, [excerpt]);
  }
  return excerpt;
}
