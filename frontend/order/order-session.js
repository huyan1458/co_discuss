/**
 * The order page's state and its calls (B2 §0 “对方页面与域名”): the page is `<online site>/o/<computer>/<token>` and
 * sends `POST <that address>/api` with `{action: info|redeem|submit|followup|continue|status}`, answered by
 * runner/order_links.mjs through the site's relay. Nothing is injected into the page: the computer and token are read
 * from its own address, so it opens while the computer is offline.
 *
 * The service (title, intro) stays in this browser. The code, the records, the drafts and a request not yet confirmed
 * stay there too only when the person chooses to keep the code; otherwise they live in this page and go when it is
 * closed, so a shared computer shows the next person nothing. A request is retried under its own number, so the
 * computer never takes it twice.
 */
import { computed, reactive, ref, shallowRef } from "vue";
import { t } from "../i18n.js";

const ADDRESS = /^\/o\/([0-9a-f]{32})\/([A-Za-z0-9_-]{43})\/?$/;
const POLL_FIRST_MS = 15_000, POLL_MAX_MS = 60_000, POLL_GROWTH = 1.5;
const RETRY_MS = 5_000, RETRY_LIMIT = 5;
export const ACTIVE = new Set(["received", "working", "checking", "held"]);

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

// An order's state is its latest turn's; a follow-up judged to be another job leaves the order as it was.
export function order_state(order) {
  const turns = (order.turns || []).filter((turn) => !(turn.seq > 0 && turn.state === "declined"));
  return turns.length ? turns.at(-1).state : "received";
}
const order_time = (order) => order.turns?.[0]?.created_at || 0;

/**
 * Records as threads: an order and the orders continuing it, oldest first inside, newest thread first. A thread acts
 * through its latest order (follow up on it, or continue from it).
 */
export function threads_of(orders) {
  const by_id = new Map(orders.map((order) => [order.order_id, order]));
  const root_of = (order) => { let current = order; while (current.continues && by_id.has(current.continues)) current = by_id.get(current.continues); return current.order_id; };
  const groups = new Map();
  for (const order of [...orders].sort((left, right) => order_time(left) - order_time(right))) {
    const root = root_of(order);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(order);
  }
  return [...groups.entries()].map(([id, list]) => ({ id, orders: list, latest: list.at(-1), state: order_state(list.at(-1)),
    started: order_time(list[0]), updated: Math.max(...list.flatMap((order) => (order.turns || []).map((turn) => turn.finished_at || turn.created_at || 0))) }))
    .sort((left, right) => right.started - left.started);
}

const REFUSALS = {
  paused: () => t("房主暂停了这项服务，暂时不能提交、追问或继续，请稍后再来。"),
  busy: () => t("前面有一单在做，请过几分钟再提交。"),
  no_credits: () => t("这个使用码的次数用完了。"),
  invalid_input: () => t("输入不符合要求，请检查后再提交。"),
  unavailable: () => t("这份活暂时不能接。"),
  order_running: () => t("上一单还在做，做完再提交。"),
  no_followups: () => t("这一次的追问用完了；要接着做，点“继续”。"),
  not_delivered: () => t("这一单没有交付，不能追问；可以点“继续”重新做。"),
  room_gone: () => t("这一单不能再继续了。"),
  daily_limit: () => t("这个使用码今天没接或没做成的次数已满，明天再试。"),
};

/** The page's state for one link: what it knows of the service, the code, the records and what may be done now. */
export function create_order_session(address) {
  const api = address ? `/o/${address.machine}/${address.token}/api` : "";
  const link = reactive({ online: null, invalid: !address, paused: false, followups: 3, delivery: null, blocked: "" });
  const job = shallowRef(null), account = shallowRef(null), orders = shallowRef([]), pending = shallowRef(null);
  const code = ref(""), remember = ref(false), code_error = ref(""), notice = ref(""), redeeming = ref(false);
  const drafts = reactive({});
  let store_key = "", timer = 0, delay = POLL_FIRST_MS, tries = 0;

  // Only the service unless the code is kept: the code, records, drafts and unconfirmed request otherwise stay here.
  function save() {
    if (!store_key) return;
    const kept = remember.value && code.value
      ? { job: job.value, code: code.value, records: orders.value, drafts: { ...drafts }, pending: pending.value } : { job: job.value };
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

  const by_time = computed(() => account.value ? account.value.mode === "time" : link.delivery?.mode === "time");
  const running = computed(() => orders.value.some((order) => ACTIVE.has(order_state(order))) || Boolean(pending.value));
  const threads = computed(() => threads_of(orders.value));

  /** Why nothing new may be sent now (empty when it may); `uses` adds the checks of an action that takes a use. */
  function blocked_reason(uses) {
    if (link.invalid) return t("这个链接已失效，服务可能已下架。");
    if (link.online === false) return running.value ? t("电脑暂时离线，单子还在，电脑回来后会继续。") : t("这台电脑现在不在线，暂时不能提交。请稍后再打开这个链接。");
    if (!code.value || !account.value) return t("先输入使用码。");
    if (account.value.expired) return account.value.finishing ? t("使用时间已到，正在完成最后一单。") : t("这个使用码已过期，剩余次数已作废；记录保留 30 天，可以查看和下载。");
    if (link.paused) return REFUSALS.paused();
    if (running.value) return REFUSALS.order_running();
    if (uses && !by_time.value && account.value.remaining <= 0) return REFUSALS.no_credits();
    // A refusal of the last request (busy, today's limit…) is only shown: the next try may pass.
    return "";
  }

  // ---- Answers ----
  function keep_orders(list) { orders.value = list; save(); }
  function keep_order(order) { keep_orders([...orders.value.filter((item) => item.order_id !== order.order_id), order]); }
  function forget() {
    clearTimeout(timer);
    code.value = ""; account.value = null; orders.value = []; pending.value = null; remember.value = false; link.blocked = "";
    for (const key of Object.keys(drafts)) delete drafts[key];
    save();
  }
  /** Note a refusal; returns true when it was shown where the code is typed. */
  function refused(answer) {
    const error = answer.body.error;
    if (answer.status === 503 && error === "computer_offline") { link.online = false; return false; }
    if (error === "link_invalid") { link.invalid = true; return false; }
    if (error === "code_invalid") { forget(); code_error.value = t("使用码不对，或已作废。"); return true; }
    if (answer.status === 429 && error !== "daily_limit" || error === "too_many_attempts") { code_error.value = t("错误次数太多，请 10 分钟后再试。"); return true; }
    if (error === "code_expired") {
      // Time ran out: the records still come, so the last order's result arrives while it is finishing.
      if (account.value) account.value = { ...account.value, expired: true, finishing: Boolean(answer.body.finishing) };
      if (answer.body.orders) keep_orders(answer.body.orders);
      return false;
    }
    if (error === "paused") { link.paused = true; link.blocked = ""; return false; }
    link.blocked = (REFUSALS[error] || (() => t("出错了，请稍后再试。")))();
    return false;
  }
  function settle(body) {
    const order = body.order || body;
    if (order?.order_id) keep_order(order);
    if (typeof body.remaining === "number" && account.value) account.value = { ...account.value, remaining: body.remaining };
    // A code by time starts counting on its first request: read it again for when its time ends.
    if (account.value?.mode === "time" && !account.value.started_at && code.value) redeem(code.value);
    if (running.value) schedule();
  }

  // ---- Polling while something runs, slower each time ----
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(poll, delay);
    delay = Math.min(Math.round(delay * POLL_GROWTH), POLL_MAX_MS);
  }
  async function poll() {
    if (pending.value) return send_pending();
    const live = orders.value.filter((order) => ACTIVE.has(order_state(order)));
    if (!live.length || !code.value) return;
    const answer = await call({ action: "status", code: code.value, order_id: live[0].order_id });
    if (answer.status === 200) { link.online = true; settle(answer.body); return; }
    refused(answer);
    if (!link.invalid) schedule();
  }

  // ---- Sending ----
  async function send_pending() {
    if (!pending.value || !code.value) return;
    notice.value = "";
    const answer = await call({ ...pending.value, code: code.value });
    if (answer.status === 200) {
      tries = 0; link.online = true; delay = POLL_FIRST_MS; pending.value = null; save(); settle(answer.body); return;
    }
    if (answer.status === 504 || answer.status === 0) {
      tries += 1;
      if (tries <= RETRY_LIMIT) { notice.value = t("没确认对方收到，正在用同一编号重试…"); setTimeout(send_pending, RETRY_MS); }
      else notice.value = t("多次没确认对方收到。稍后重新打开页面，会用同一编号继续。");
      return;
    }
    // Refused before it was taken: nothing was used, and the text goes back where it was typed.
    const sent = pending.value;
    pending.value = null;
    const key = sent.action === "submit" ? "new" : sent.order_id;
    if (!drafts[key]) drafts[key] = sent.text ?? sent.input?.request ?? "";
    save();
    refused(answer);
  }
  /** Send one request (`submit` with the request, or `followup` / `continue` on an order); the draft is cleared once sent. */
  function send(action, text, order_id) {
    const value = String(text || "").trim();
    if (!value || !code.value) return false;
    link.blocked = ""; tries = 0; delay = POLL_FIRST_MS;
    pending.value = action === "submit" ? { action, request_id: new_id(), input: { request: value } } : { action, request_id: new_id(), order_id, text: value };
    delete drafts[action === "submit" ? "new" : order_id];
    save();
    send_pending();
    return true;
  }

  // ---- The code ----
  async function redeem(value) {
    redeeming.value = true;
    const answer = await call({ action: "redeem", code: value });
    redeeming.value = false;
    const body = answer.body;
    if (answer.status === 200 || (body.error === "code_expired" && body.orders)) {
      code.value = value; code_error.value = ""; link.online = true;
      account.value = { mode: body.mode || "count", remaining: Number(body.remaining) || 0, minutes: body.minutes || 0, started_at: body.started_at || null,
        timeout_minutes: body.timeout_minutes || null, finishing: Boolean(body.finishing), expires_at: body.expires_at,
        expired: Boolean(body.expired) || body.error === "code_expired" };
      keep_orders(body.orders || []);
      if (pending.value) send_pending();
      else if (running.value) schedule();
      return true;
    }
    if (answer.status === 0 || answer.status === 503) link.online = false;
    if (!refused(answer) && !link.invalid && link.online !== false) code_error.value = t("出错了，请稍后再试。");
    return false;
  }
  function set_remember(value) { remember.value = value; save(); }
  function set_draft(key, value) { drafts[key] = value; save(); }

  /** Read the service, then a kept code's records; a request never confirmed goes again under its own number. */
  async function start() {
    const saved = await open_store();
    if (saved.job) job.value = saved.job;
    if (saved.code) {
      code.value = saved.code; remember.value = true; orders.value = saved.records || []; pending.value = saved.pending || null;
      Object.assign(drafts, saved.drafts || {});
    }
    if (!address) return;
    const answer = await call({ action: "info" });
    if (answer.status === 200) {
      link.online = true; link.paused = Boolean(answer.body.paused);
      if (typeof answer.body.followups === "number") link.followups = answer.body.followups;
      link.delivery = answer.body.delivery || null;
      job.value = { title: answer.body.title, intro: answer.body.intro || "" };
      save();
    } else if (answer.status === 404) link.invalid = true;
    else link.online = false;
    // Offline, a kept code still shows its records; it is read again when the page is next opened.
    if (saved.code && !link.invalid && link.online) await redeem(saved.code);
  }

  return { link, job, account, orders, threads, pending, code, remember, code_error, notice, redeeming, drafts, by_time, running,
    blocked_reason, redeem, forget, send, set_remember, set_draft, start, followups: computed(() => link.followups) };
}
