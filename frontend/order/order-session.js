/**
 * The visitor page's state and its calls (B2 §0.6): the page is `<online site>/o/<computer>/<token>` and sends
 * `POST <that address>/api` with `{action: info|redeem|rooms|room-create|room|message}`, answered by the computer through
 * the site's relay. Nothing is injected into the page: the computer and token are read from its own address, so it opens
 * while the computer is offline. The browser never holds the visitor's room credential; the code alone binds its rooms.
 *
 * The service (title, intro) stays in this browser. The code, its room list and the drafts stay there too only when the
 * person chooses to keep the code; otherwise they live in this page and go when it is closed, so a shared computer shows
 * the next person nothing. Messages are never stored: they are read from the computer. A new room or a message is
 * retried under its own number, so the computer never takes it twice.
 */
import { computed, reactive, ref, shallowRef } from "vue";
import { t } from "../i18n.js";

const ADDRESS = /^\/o\/([0-9a-f]{32})\/([A-Za-z0-9_-]{43})\/?$/;
const RETRY_MS = 5_000, RETRY_LIMIT = 5;
// The open room is read again quickly while it works or waits its turn, slowly while idle; the room list less often.
const POLL_BUSY_MS = 4_000, POLL_IDLE_MS = 15_000, POLL_ROOMS_MS = 30_000, POLL_MAX_MS = 60_000;
const READ_LIMIT = 100;

/** The computer and token in this page's address, or null. */
export function read_address(path = location.pathname) {
  const match = ADDRESS.exec(path);
  return match ? { machine: match[1], token: match[2] } : null;
}

/** An access code as the owner hands it out: groups of four, upper case. */
export function normal_code(value) {
  const plain = String(value || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  return (plain.match(/.{1,4}/g) || []).join("-");
}

const new_id = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const REFUSALS = {
  paused: () => t("服务方暂停了这项服务，暂时不能新开房间或发消息，记录可以查看。"),
  unlisted: () => t("这项服务已下架，只能查看已有记录"),
  code_exhausted: () => t("这个使用码的条数用完了，记录可以查看。"),
  code_expired: () => t("这个使用码的时间到了，记录可以查看。"),
  room_not_found: () => t("找不到这间房间。"),
  room_limit: () => t("这个使用码开着的房间已满，等旧房间空闲一段时间自动存档后再开新房间。"),
  request_conflict: () => t("这条消息和之前用同一编号发出的不一致，请重新发送。"),
};
const refusal_text = (error) => (REFUSALS[error] || (() => t("出错了，请稍后再试。")))();

/** The page's state for one link: the service, the code, its rooms, what was read of each, and what may be sent now. */
export function create_order_session(address) {
  const api = address ? `/o/${address.machine}/${address.token}/api` : "";
  // `unlisted`: the owner took the service down; its codes still read their rooms but open and send nothing (B2 §0.2).
  const link = reactive({ online: null, invalid: !address, paused: false, unlisted: false, mode: "" });
  const job = shallowRef(null), quota = shallowRef(null), rooms = shallowRef([]);
  // What was read of each room: `{ room, messages, executions, earlier }`, by room id; and the sends under way.
  const details = shallowRef(new Map()), sending = shallowRef(new Map());
  const code = ref(""), remember = ref(false), code_error = ref(""), notice = ref(""), redeeming = ref(false), creating = ref(false);
  const drafts = reactive({});
  const clock = ref({ server: Date.now(), local: Date.now() });
  let store_key = "", open_room = "", room_timer = 0, rooms_timer = 0, room_delay = POLL_IDLE_MS;

  // Only the service unless the code is kept: the code, the room list and drafts otherwise stay in this page.
  function save() {
    if (!store_key) return;
    const kept = remember.value && code.value ? { job: job.value, code: code.value, rooms: rooms.value, drafts: { ...drafts } } : { job: job.value };
    try { localStorage.setItem(store_key, JSON.stringify(kept)); } catch { /* Private mode: nothing kept. */ }
  }
  // Kept under the token's hash, never the token itself: other pages on this site cannot read it back.
  async function open_store() {
    if (!address || !crypto.subtle) return {};
    try {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address.token));
      store_key = `codiscuss-order-link:${address.machine}:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      return JSON.parse(localStorage.getItem(store_key) || "{}") || {};
    } catch { return {}; }
  }
  async function call(payload) {
    try {
      const response = await fetch(api, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), cache: "no-store" });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    } catch { return { status: 0, body: {} }; }
  }

  /** Take what every answer carries: the code's quota (its clock calibrates the countdown) and whether the service is paused
   * or unlisted (an unlisted service's quota may still read "active"). */
  function take(body) {
    link.online = true;
    if ("paused" in body) link.paused = Boolean(body.paused);
    if ("unlisted" in body) link.unlisted = Boolean(body.unlisted);
    if (body.quota) {
      quota.value = body.quota;
      if (body.quota.server_time) clock.value = { server: body.quota.server_time, local: Date.now() };
    }
    if (body.rooms) keep_rooms(body.rooms);
    if (body.room) keep_rooms([body.room, ...rooms.value.filter((item) => item.id !== body.room.id)]);
  }
  function keep_rooms(list) {
    rooms.value = [...list].sort((a, b) => (b.last_activity_at || b.created_at || 0) - (a.last_activity_at || a.created_at || 0));
    save();
  }
  function keep_detail(room_id, change) {
    const next = new Map(details.value);
    next.set(room_id, { room: null, messages: [], executions: [], earlier: false, ...next.get(room_id), ...change });
    details.value = next;
  }
  /** Note a refusal: an unreachable computer, a link or code no longer valid, or a reason shown under the box. */
  function refused(answer) {
    const error = answer.body.error;
    if (answer.status === 0 || answer.status === 503) { link.online = false; return; }
    if (answer.status === 404 && !error) { link.invalid = true; return; }
    if (error === "code_invalid") { forget(); code_error.value = t("使用码不对，或已作废。"); return; }
    if (answer.status === 429 || error === "too_many_attempts") { code_error.value = t("错误次数太多，请 10 分钟后再试。"); return; }
    if (error === "paused") link.paused = true;
    if (error === "unlisted") link.unlisted = true;
    if (error === "code_exhausted" || error === "code_expired") quota.value = { ...quota.value, state: "read_only", reason: error };
    notice.value = refusal_text(error);
  }

  const now = () => clock.value.server + (Date.now() - clock.value.local);
  const read_only = computed(() => quota.value?.state === "read_only");

  /** Why nothing may be sent in a room now (empty when it may). */
  function blocked_reason(room_id) {
    if (link.invalid) return t("这个链接已失效，服务可能已下架。");
    if (link.online === false) return t("这台电脑现在不在线，暂时不能发消息。请稍后再打开这个链接。");
    if (!code.value) return t("先输入使用码。");
    if (link.unlisted) return REFUSALS.unlisted();
    if (link.paused) return REFUSALS.paused();
    if (read_only.value) return quota.value.reason === "code_exhausted" ? REFUSALS.code_exhausted() : REFUSALS.code_expired();
    if (room_id && !rooms.value.some((room) => room.id === room_id)) return REFUSALS.room_not_found();
    if (sending.value.has(room_id)) return t("发送中…");
    return "";
  }

  // ---- Reading a room: its details, its latest messages (later ones after what was read) and its work ----
  async function read_room(room_id) {
    if (!code.value || !room_id) return;
    const known = details.value.get(room_id);
    const after = known?.messages.at(-1)?.id;
    const ask = (resource, extra = {}) => call({ action: "room", code: code.value, room_id, resource, ...extra });
    const [room, messages, executions] = await Promise.all([ask("room"), ask("messages", after ? { after, limit: READ_LIMIT } : { limit: READ_LIMIT }),
      ask("executions", { limit: READ_LIMIT })]);
    const failed = [room, messages, executions].find((answer) => answer.status !== 200);
    if (failed) { refused(failed); return; }
    take(room.body);
    const items = messages.body.messages?.items || [];
    const merged = after ? [...known.messages, ...items.filter((item) => item.id > after)] : items;
    // A withdrawal changes an earlier message: the latest page read again replaces what it covers.
    keep_detail(room_id, { room: room.body.room, messages: merged, executions: executions.body.executions?.items || [],
      earlier: after ? known.earlier : Boolean(messages.body.messages?.has_more) });
  }
  /** Read messages before the earliest one read. */
  async function read_earlier(room_id) {
    const known = details.value.get(room_id);
    if (!known?.earlier || !known.messages.length) return;
    const answer = await call({ action: "room", code: code.value, room_id, resource: "messages", before: known.messages[0].id, limit: READ_LIMIT });
    if (answer.status !== 200) { refused(answer); return; }
    take(answer.body);
    keep_detail(room_id, { messages: [...(answer.body.messages?.items || []), ...known.messages], earlier: Boolean(answer.body.messages?.has_more) });
  }

  // ---- Polling the open room and the room list ----
  function busy(room_id) {
    const room = details.value.get(room_id)?.room || rooms.value.find((item) => item.id === room_id);
    return room?.state === "running" || room?.state === "queued" || sending.value.has(room_id);
  }
  function schedule_room(delay) {
    clearTimeout(room_timer);
    if (!open_room || !code.value) return;
    room_timer = setTimeout(async () => {
      await read_room(open_room);
      room_delay = link.online === false ? Math.min(room_delay * 2, POLL_MAX_MS) : busy(open_room) ? POLL_BUSY_MS : POLL_IDLE_MS;
      schedule_room(room_delay);
    }, delay ?? room_delay);
  }
  function schedule_rooms() {
    clearTimeout(rooms_timer);
    if (!code.value) return;
    rooms_timer = setTimeout(async () => { await refresh_rooms(); schedule_rooms(); }, POLL_ROOMS_MS);
  }
  /** The room shown now: read it at once and keep reading it. */
  function watch_room(room_id) {
    open_room = room_id || "";
    room_delay = POLL_IDLE_MS;
    if (open_room) schedule_room(0);
  }
  async function refresh_rooms() {
    if (!code.value) return;
    const answer = await call({ action: "rooms", code: code.value });
    if (answer.status === 200) take(answer.body); else refused(answer);
  }

  // ---- Sending, retried under the same number until the computer confirms ----
  async function confirmed(payload) {
    for (let tries = 0; ; tries += 1) {
      const answer = await call(payload);
      if (answer.status !== 504 && answer.status !== 0) return answer;
      if (tries >= RETRY_LIMIT) { notice.value = t("多次没确认对方收到，请稍后再试。"); return answer; }
      notice.value = t("没确认对方收到，正在用同一编号重试…");
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
  /** Open a new room for this code; returns its id, or "" when refused. */
  async function create_room() {
    if (!code.value || creating.value) return "";
    creating.value = true; notice.value = "";
    const answer = await confirmed({ action: "room-create", code: code.value, request_id: new_id() });
    creating.value = false;
    if (answer.status !== 200) { refused(answer); return ""; }
    notice.value = "";
    take(answer.body);
    return answer.body.room?.id || "";
  }
  /** Send one message to a room (`mentions`: member ids); the draft is cleared once the computer has it. */
  async function post(room_id, text, mentions = []) {
    const value = String(text || "").trim();
    if (!value || !code.value || blocked_reason(room_id)) return false;
    sending.value = new Map(sending.value).set(room_id, value);
    notice.value = "";
    const answer = await confirmed({ action: "message", code: code.value, room_id, request_id: new_id(), text: value, ...(mentions.length ? { mentions } : {}) });
    const rest = new Map(sending.value); rest.delete(room_id); sending.value = rest;
    if (answer.status !== 200) { refused(answer); return false; }
    notice.value = "";
    delete drafts[room_id];
    take(answer.body);
    if (room_id === open_room) schedule_room(0);
    return true;
  }

  // ---- The code ----
  function forget() {
    clearTimeout(room_timer); clearTimeout(rooms_timer);
    code.value = ""; quota.value = null; rooms.value = []; details.value = new Map(); remember.value = false; notice.value = "";
    for (const key of Object.keys(drafts)) delete drafts[key];
    save();
  }
  async function redeem(value) {
    redeeming.value = true;
    const answer = await call({ action: "redeem", code: value });
    redeeming.value = false;
    if (answer.status === 200) {
      code.value = value; code_error.value = ""; notice.value = "";
      take(answer.body);
      save();
      schedule_rooms();
      return true;
    }
    refused(answer);
    if (!link.invalid && link.online !== false && !code_error.value) code_error.value = notice.value || t("出错了，请稍后再试。");
    return false;
  }
  function set_remember(value) { remember.value = value; save(); }
  function set_draft(key, value) { drafts[key] = value; save(); }

  /** Read the service, then a kept code's rooms. */
  async function start() {
    const saved = await open_store();
    if (saved.job) job.value = saved.job;
    if (saved.code) {
      code.value = saved.code; remember.value = true; rooms.value = saved.rooms || [];
      Object.assign(drafts, saved.drafts || {});
    }
    if (!address) return;
    const answer = await call({ action: "info" });
    if (answer.status === 200) {
      link.online = answer.body.online !== false; link.paused = Boolean(answer.body.paused); link.unlisted = Boolean(answer.body.unlisted); link.mode = answer.body.delivery?.mode || "";
      job.value = { title: answer.body.title, intro: answer.body.intro || "" };
      save();
    } else if (answer.status === 404) link.invalid = true;
    else link.online = false;
    // Offline, a kept code still shows its room list; it is read again when the page is next opened.
    if (saved.code && !link.invalid && link.online) await redeem(saved.code);
  }

  return { link, job, quota, rooms, details, sending, code, remember, code_error, notice, redeeming, creating, drafts, read_only, now,
    blocked_reason, read_room, read_earlier, watch_room, refresh_rooms, create_room, post, redeem, forget, set_remember, set_draft, start };
}

/**
 * The code's balance as one line (B2 §0.3): messages left, time left (calibrated to the computer's clock by `now`), a
 * whole stretch not yet started, or read only; a room waiting its turn says so first.
 */
export function quota_line(session, room, format_minutes) {
  const quota = session.quota.value;
  if (!quota) return "";
  let line;
  if (session.link.unlisted) line = t("服务已下架，只能查看");
  else if (session.link.paused) line = t("服务已暂停，只能查看");
  else if (quota.state === "read_only") line = quota.reason === "code_exhausted" ? t("条数已用完，只能查看") : t("时间已到，只能查看");
  else if (quota.mode === "count") line = t("还可发 {count} 条", { count: quota.remaining ?? 0 });
  else if (!quota.started_at) line = t("可用 {span}，从第一条消息起算", { span: format_minutes(Math.ceil((quota.remaining || 0) / 60)) });
  else line = t("还剩 {span}", { span: format_minutes(Math.max(0, Math.ceil(((quota.ends_at || 0) - session.now()) / 60000))) });
  return room?.state === "queued" ? t("排队中 · {line}", { line }) : line;
}
