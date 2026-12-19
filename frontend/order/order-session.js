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
import { keep_page_locale, locale, set_page_locale, t } from "../i18n.js";

const ADDRESS = /^\/o\/([0-9a-f]{32})\/([A-Za-z0-9_-]{43})\/?$/;
const RETRY_MS = 5_000, RETRY_LIMIT = 5;
// The open room is read again quickly while it works or waits its turn, slowly while idle; the room list less often.
const POLL_BUSY_MS = 4_000, POLL_IDLE_MS = 15_000, POLL_ROOMS_MS = 30_000, POLL_MAX_MS = 60_000;
const READ_LIMIT = 100;
// Attachments (B2 §0.6a item 2): sent in 64 KiB parts of the file's bytes, three parts on the way at a time for the whole
// page; at most 20 MiB a file (the owner may allow less, the computer says so) and five files a message.
export const UPLOAD_PART_BYTES = 64 * 1024;
export const UPLOAD_FILE_BYTES = 20 * 1024 * 1024;
export const UPLOAD_FILES_PER_MESSAGE = 5;
const UPLOAD_PARALLEL = 3;
const BASE64_SLICE = 0x2000;

/** The computer and token in this page's address, or null. */
export function read_address(path = location.pathname) {
  const match = ADDRESS.exec(path);
  return match ? { machine: match[1], token: match[2] } : null;
}

/**
 * The access code a link from "复制链接加码" carries as `#code=…` (the fragment never reaches a server), taken out of the
 * address at once so it is not left in history or copied on; the rest of the address stays. "" when there is none.
 */
export function take_code_fragment(loc = globalThis.location, hist = globalThis.history) {
  if (!loc?.hash) return "";
  const params = new URLSearchParams(loc.hash.slice(1));
  if (!params.has("code")) return "";
  const value = normal_code(params.get("code"));
  params.delete("code");
  const rest = params.toString();
  try { hist?.replaceState(hist.state, "", `${loc.pathname}${loc.search}${rest ? `#${rest}` : ""}`); } catch { /* the address stays as it is */ }
  return value;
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
  too_large: () => t("文件超过了这项服务允许的大小。"),
  upload_limit: () => t("这个使用码今天上传的附件已达上限，明天再试。"),
  too_many_uploads: () => t("同时上传的文件太多，等前面的传完再试。"),
  storage_full: () => t("对方电脑空间不足，暂时不能上传。"),
  invalid_input: () => t("附件没能随消息发出，请移除后重新添加。"),
  service_busy: () => t("服务当前繁忙，本次未扣减额度，请稍后再试"),
  service_maintenance: () => t("服务维护中，暂不可借用"),
};

/** A part of a file as base64, built in slices so a 64 KiB part never meets the argument limit of a call. */
function base64_of(bytes) {
  let text = "";
  for (let start = 0; start < bytes.length; start += BASE64_SLICE) text += String.fromCharCode(...bytes.subarray(start, start + BASE64_SLICE));
  return btoa(text);
}
const refusal_text = (error) => (REFUSALS[error] || (() => t("出错了，请稍后再试。")))();

/** The page's state for one link: the service, the code, its rooms, what was read of each, and what may be sent now. */
export function create_order_session(address, { prefill = "" } = {}) {
  const api = address ? `/o/${address.machine}/${address.token}/api` : "";
  // `unlisted`: the owner took the service down; its codes still read their rooms but open and send nothing (B2 §0.2).
  const link = reactive({ online: null, invalid: !address, paused: false, unlisted: false, mode: "" });
  const job = shallowRef(null), quota = shallowRef(null), rooms = shallowRef([]);
  // What was read of each room: `{ room, messages, executions, earlier }`, by room id; and the sends under way.
  const details = shallowRef(new Map()), sending = shallowRef(new Map());
  const code = ref(""), remember = ref(false), code_error = ref(""), notice = ref(""), redeeming = ref(false), creating = ref(false);
  const drafts = reactive({});
  // The files picked for each room's next message: `{ key, name, size, sent, state: uploading|done|failed, id, error }`.
  const uploads = reactive({});
  let upload_slots = UPLOAD_PARALLEL;
  const slot_waiters = [];
  const clock = ref({ server: Date.now(), local: Date.now() });
  let store_key = "", open_room = "", room_timer = 0, rooms_timer = 0, room_delay = POLL_IDLE_MS;

  // Only the service unless the code is kept: the code, the room list and drafts otherwise stay in this page.
  // A code from the link leaves what this browser kept alone until it is taken ("开始") or "记住" is ticked.
  let store_held = Boolean(prefill);
  function save() {
    if (!store_key || store_held) return;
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
    const error = answer.body?.error;
    if (error === "service_busy" || error === "service_maintenance") {
      if (answer.body?.quota) quota.value = answer.body.quota;
      notice.value = refusal_text(error);
      return;
    }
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

  // ---- Attachments: each file in parts, under an upload id of its own; the computer answers what it still lacks ----
  async function slot() {
    if (upload_slots > 0) { upload_slots -= 1; return; }
    await new Promise((resolve) => slot_waiters.push(resolve));
  }
  function release() {
    const next = slot_waiters.shift();
    if (next) next(); else upload_slots += 1;
  }
  /** Send one part, retried under the same number while its answer is unknown; null when the file was taken away. */
  async function send_part(room_id, item, file, upload_id, index, total) {
    await slot();
    try {
      if (item.removed) return null;
      const bytes = new Uint8Array(await file.slice(index * UPLOAD_PART_BYTES, (index + 1) * UPLOAD_PART_BYTES).arrayBuffer());
      const payload = { action: "upload", code: code.value, room_id, upload_id, index, total, size: file.size, file_name: item.name, data: base64_of(bytes) };
      for (let tries = 0; ; tries += 1) {
        const answer = await call(payload);
        if ((answer.status !== 504 && answer.status !== 0) || tries >= RETRY_LIMIT || item.removed) return answer;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    } finally { release(); }
  }
  async function upload(room_id, item, file) {
    const upload_id = new_id();
    const total = Math.max(1, Math.ceil(file.size / UPLOAD_PART_BYTES));
    let pending = [...Array(total).keys()];
    while (pending.length && !item.removed) {
      const queue = [...pending];
      let lacking = [];
      pending = [];
      const worker = async () => {
        for (let index = queue.shift(); index !== undefined && !item.removed; index = queue.shift()) {
          const answer = await send_part(room_id, item, file, upload_id, index, total);
          if (!answer || item.state !== "uploading") return;
          if (answer.status !== 200) {
            item.state = "failed";
            item.error = answer.status === 0 || answer.status === 504 ? t("多次没确认对方收到，请稍后再试。") : refusal_text(answer.body.error);
            if (answer.status !== 413 && answer.body.error !== "too_many_uploads" && answer.body.error !== "storage_full") refused(answer);
            return;
          }
          if (answer.body.attachment) { item.id = answer.body.attachment.id; item.sent = file.size; item.state = "done"; return; }
          item.sent = Math.min(file.size, (answer.body.received || 0) * UPLOAD_PART_BYTES);
          // The latest answer has seen the most parts arrive; what it lacks is what to send again.
          lacking = answer.body.missing || [];
        }
      };
      await Promise.all(Array.from({ length: UPLOAD_PARALLEL }, worker));
      if (item.state !== "uploading") return;
      // Parts still lacking after every part was sent once (one lost on the way): send just those again.
      pending = lacking;
    }
    if (item.state === "uploading" && !item.removed) { item.state = "failed"; item.error = t("出错了，请稍后再试。"); }
  }
  /** Add files to a room's next message; returns why some were left out, or "". */
  function add_files(room_id, files) {
    const list = uploads[room_id] || (uploads[room_id] = []);
    const reasons = [];
    for (const file of files) {
      if (list.length >= UPLOAD_FILES_PER_MESSAGE) { reasons.push(t("每条消息最多带 {count} 个附件。", { count: UPLOAD_FILES_PER_MESSAGE })); break; }
      if (file.size > UPLOAD_FILE_BYTES) { reasons.push(t("{name} 超过 20 MiB，不能上传。", { name: file.name })); continue; }
      const item = reactive({ key: new_id(), name: file.name || "file", size: file.size, sent: 0, state: "uploading", id: "", error: "", removed: false });
      list.push(item);
      upload(room_id, item, file);
    }
    return reasons.join(" ");
  }
  function remove_file(room_id, key) {
    const list = uploads[room_id] || [];
    const item = list.find((entry) => entry.key === key);
    if (item) item.removed = true;
    uploads[room_id] = list.filter((entry) => entry.key !== key);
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
    const files = uploads[room_id] || [];
    if (files.some((item) => item.state !== "done")) return false;
    const attachment_ids = files.map((item) => item.id);
    if ((!value && !attachment_ids.length) || !code.value || blocked_reason(room_id)) return false;
    sending.value = new Map(sending.value).set(room_id, value);
    notice.value = "";
    const answer = await confirmed({ action: "message", code: code.value, room_id, request_id: new_id(), text: value, ...(mentions.length ? { mentions } : {}),
      ...(attachment_ids.length ? { attachment_ids } : {}) });
    const rest = new Map(sending.value); rest.delete(room_id); sending.value = rest;
    if (answer.status !== 200) { refused(answer); return false; }
    notice.value = "";
    delete drafts[room_id];
    delete uploads[room_id];
    take(answer.body);
    if (room_id === open_room) schedule_room(0);
    return true;
  }

  // ---- The code ----
  function forget() {
    clearTimeout(room_timer); clearTimeout(rooms_timer);
    code.value = ""; quota.value = null; rooms.value = []; details.value = new Map(); remember.value = false; notice.value = "";
    for (const key of Object.keys(drafts)) delete drafts[key];
    try { if (store_key) sessionStorage.removeItem(`${store_key}:reload`); } catch { /* nothing was kept */ }
    save();
  }
  async function redeem(value) {
    redeeming.value = true;
    const answer = await call({ action: "redeem", code: value });
    redeeming.value = false;
    if (answer.status === 200) {
      store_held = false;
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
  function set_remember(value) {
    store_held = false;
    remember.value = value; save();
    if (value) keep_page_locale();
  }
  /** Switch the page language. The page reloads, so a code not kept rides over the reload in this tab's storage and is
   * taken out at once by `start`; nothing of it stays behind. */
  function switch_locale(locale_code) {
    // Choosing the language already shown reloads nothing, so nothing is carried.
    if (locale_code === locale) return;
    if (code.value && !remember.value && store_key) {
      try { sessionStorage.setItem(`${store_key}:reload`, JSON.stringify({ code: code.value, drafts: { ...drafts } })); } catch { /* the code is asked again */ }
    }
    set_page_locale(locale_code, remember.value);
  }
  function set_draft(key, value) { drafts[key] = value; save(); }
  /** Open the page again for another link to this service pasted into this tab (only `#code=` differs): the reload
   * goes through `start` as a freshly opened link does, and the unsent drafts ride over it in this tab's storage. */
  function reopen() {
    if (store_key) {
      try { sessionStorage.setItem(`${store_key}:reload`, JSON.stringify({ drafts: { ...drafts } })); } catch { /* drafts stay in the remembered store, if any */ }
    }
    location.reload();
  }

  /** Read the service, then a kept code's rooms. */
  async function start() {
    const saved = await open_store();
    let carried = {};
    try {
      carried = JSON.parse(sessionStorage.getItem(`${store_key}:reload`) || "{}") || {};
      sessionStorage.removeItem(`${store_key}:reload`);
    } catch { /* nothing carried */ }
    if (saved.job) job.value = saved.job;
    // A code handed in the link is the one meant now: it waits in the box for "开始", and no code kept from before
    // (in this browser, or over a language switch) opens rooms meanwhile.
    if (prefill) saved.code = carried.code = "";
    if (!saved.code) Object.assign(drafts, carried.drafts || {});
    if (!saved.code && carried.code) code.value = carried.code;
    if (saved.code) {
      code.value = saved.code; remember.value = true; rooms.value = saved.rooms || [];
      Object.assign(drafts, saved.drafts || {});
    }
    if (!address) return;
    const answer = await call({ action: "info" });
    if (answer.status === 200) {
      link.online = answer.body.online !== false; link.paused = Boolean(answer.body.paused); link.unlisted = Boolean(answer.body.unlisted); link.mode = answer.body.delivery?.mode || "";
      // `members`: who works in this service's rooms, shown on the entry page before a code (labels and the host mark only).
      const members = Array.isArray(answer.body.members) ? answer.body.members.filter((item) => item && typeof item.label === "string" && item.label)
        .map((item) => ({ label: item.label, host: item.role === "host" })) : [];
      job.value = { title: answer.body.title, intro: answer.body.intro || "", contact: answer.body.contact || "", members };
      save();
    } else if (answer.status === 404) link.invalid = true;
    else link.online = false;
    // Offline, a kept code still shows its room list; it is read again when the page is next opened.
    const kept = saved.code || carried.code;
    if (kept && !link.invalid && link.online) await redeem(kept);
  }

  return { link, job, quota, rooms, details, sending, code, remember, code_error, notice, redeeming, creating, drafts, uploads, read_only, now, prefill,
    blocked_reason, add_files, remove_file, read_room, read_earlier, watch_room, refresh_rooms, create_room, post, redeem, forget, set_remember, set_draft, switch_locale, reopen, start };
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

// Little left (B2 §0.6a): ten minutes of a started clock, or three messages; both show in the warning colour.
const LOW_MINUTES = 10;
const LOW_MESSAGES = 3;

/** Whether the code is about to run out: shown in the warning colour in the header and the rail. */
export function quota_low(session) {
  const quota = session.quota.value;
  if (!quota || quota.state === "read_only" || session.link.unlisted || session.link.paused) return false;
  if (quota.mode === "count") return (quota.remaining ?? 0) <= LOW_MESSAGES;
  return Boolean(quota.started_at) && (quota.ends_at || 0) - session.now() <= LOW_MINUTES * 60_000;
}

/**
 * The rail's balance in two lines (B2 §0.6a): what is left, then when the code stops working; read only has its reason
 * and no second line, and a room waiting its turn says so first.
 */
export function quota_rows(session, room, format_minutes, format_time) {
  const quota = session.quota.value;
  if (!quota) return { first: "", second: "" };
  const queued = (line) => room?.state === "queued" ? t("排队中 · {line}", { line }) : line;
  if (session.link.unlisted || session.link.paused || quota.state === "read_only") return { first: queued(quota_line(session, null, format_minutes)), second: "" };
  const time = quota.expires_at ? format_time(quota.expires_at) : "";
  if (quota.mode === "count") return { first: queued(quota.remaining === 1 ? t("剩 1 条") : t("剩 {count} 条", { count: quota.remaining ?? 0 })), second: time && t("{time} 到期", { time }) };
  if (!quota.started_at) return { first: queued(t("可用 {span}", { span: format_minutes(Math.ceil((quota.remaining || 0) / 60)) })),
    second: time && t("从第一条消息起算，须在 {time} 前开始", { time }) };
  return { first: queued(t("剩 {span}", { span: format_minutes(Math.max(0, Math.ceil(((quota.ends_at || 0) - session.now()) / 60000))) })),
    second: time && t("{time} 到期", { time }) };
}
