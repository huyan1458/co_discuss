/**
 * The page a room's public order link opens (B2 §10), served by the entry Worker (backend/entry_worker.mjs) from its
 * own address, apart from the online site. It is drawn here, not by the computer, so it still opens while the computer
 * is offline.
 *
 * The person enters the access code (使用码) the owner gave them; the page then shows what is left on it and their records, and
 * sends `POST <link>/api` with `{action: info|redeem|submit|followup|continue|status}` (answered by
 * runner/order_links.mjs through the relay). The job (title, intro, fields) stays in this browser. The code, the
 * records, the draft and any request not yet confirmed stay there too only when the person chooses to keep the code;
 * otherwise they live in this page and go when it is closed, so a shared computer shows the next person nothing. A
 * request is retried under its own number, so it is never taken twice. Results are shown as plain text only. No outside scripts, styles or fonts; every string in both
 * languages.
 */

export const ORDER_LINK_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The page itself; the language is chosen in the browser, so one copy serves everyone. */
export const ORDER_LINK_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>CoDiscuss</title><link rel="stylesheet" href="/o/app.css"></head>
<body><main>
<header><h1 id="title">&nbsp;</h1><p id="intro"></p></header>
<p id="notice" role="status">&nbsp;</p>
<section id="code-box"><h2 id="code-title"></h2>
<form id="code-form" novalidate><div class="row"><input id="code" autocomplete="off" spellcheck="false" maxlength="24">
<button id="redeem" type="submit"></button><button id="forget" type="button" class="plain"></button></div>
<label class="check"><input id="remember" type="checkbox"><span id="remember-text"></span></label></form>
<p id="balance" class="muted">&nbsp;</p></section>
<section id="new-box"><h2 id="new-title"></h2>
<form id="form" novalidate><div id="fields"></div>
<div class="actions"><button id="submit" type="submit" disabled></button><span id="reason" class="muted"></span></div></form></section>
<section id="records-box"><h2 id="records-title"></h2><div id="records"></div></section>
</main><script src="/o/app.js"></script></body></html>`;

export const ORDER_LINK_CSS = `*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2937;background:#f8fafc;line-height:1.6}
main{max-width:42rem;margin:0 auto;padding:2.5rem 1.25rem 4rem}
h1{font-size:1.35rem;margin:0 0 .25rem}h2{font-size:1.05rem;margin:0 0 .6rem}
#intro{margin:0;color:#4b5563;white-space:pre-wrap}
#notice{margin:1rem 0;padding:.55rem .8rem;border-radius:.5rem;background:#eef2ff;color:#3730a3;min-height:2.6rem}
#notice.warn{background:#fff7ed;color:#9a3412}#notice.bad{background:#fef2f2;color:#991b1b}#notice.idle{background:transparent}
section{margin-top:1.25rem;padding:1rem 1.1rem;border:1px solid #e2e8f0;border-radius:.6rem;background:#fff}
label{display:block;font-weight:600;margin:.9rem 0 .3rem}
label.check{display:flex;gap:.4rem;align-items:center;font-weight:400;margin:.6rem 0 0;color:#4b5563;font-size:.9rem}
textarea,input[type=number],#code{width:100%;font:inherit;padding:.5rem .6rem;border:1px solid #cbd5e1;border-radius:.45rem;background:#fff}
#code{flex:1 1 14rem;width:auto;min-width:0;font-family:ui-monospace,monospace;letter-spacing:.05em;text-transform:uppercase}
textarea{min-height:5.5rem;resize:vertical}
textarea:disabled,input:disabled{background:#f1f5f9;color:#94a3b8}
.row{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap}
.hint{font-weight:400;color:#6b7280;font-size:.85rem;margin-left:.4rem}
.muted{color:#6b7280;font-size:.9rem;margin:.6rem 0 0}
.actions{display:flex;gap:.75rem;align-items:center;flex-wrap:wrap;margin-top:.9rem}
button{font:inherit;padding:.45rem 1.1rem;border-radius:.45rem;border:1px solid #4f46e5;background:#4f46e5;color:#fff;cursor:pointer}
button.plain{background:#fff;color:#4f46e5}
button:disabled{background:#cbd5e1;border-color:#cbd5e1;color:#f8fafc;cursor:not-allowed}
.record{border-top:1px solid #e2e8f0;padding:.9rem 0 .2rem}.record:first-child{border-top:0;padding-top:0}
.record-head{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;font-weight:600}
.tag{font-size:.8rem;font-weight:500;padding:0 .5rem;border-radius:999px;background:#eef2ff;color:#3730a3}
.tag.done{background:#ecfdf5;color:#065f46}.tag.stop{background:#f1f5f9;color:#475569}
.turn{margin:.6rem 0 0;padding-left:.8rem;border-left:3px solid #e2e8f0}
.turn h3{font-size:.85rem;margin:0;color:#6b7280;font-weight:600}
.value{margin:.2rem 0 0;white-space:pre-wrap;word-break:break-word}ul.value{padding-left:1.2rem}
.field{margin:.5rem 0}.field h4{font-size:.9rem;margin:0;color:#374151}
.result{margin-top:.4rem;padding:.4rem .7rem;border-radius:.45rem;background:#f8fafc}
.more{margin-top:.8rem;display:grid;gap:.45rem}
@media (max-width:30rem){#notice{min-height:4.3rem}#balance{min-height:3.2em}#reason{flex-basis:100%;min-height:3.2em}}
`;

export const ORDER_LINK_JS = `(function () {
"use strict";
var ZH = /^zh\\b/i.test(navigator.language || "");
var TEXT = {
  loading: ["正在读取…", "Loading…"],
  code_title: ["使用码", "Access code"],
  code_hint: ["输入房主发给你的使用码", "Enter the access code the owner gave you"],
  redeem: ["确定", "OK"],
  forget: ["换一个码", "Use another code"],
  remember: ["在这个浏览器记住使用码和记录", "Remember the code and records in this browser"],
  balance: ["剩余 {n} 次，{date} 到期。每次可追问 {f} 次。", "{n} use(s) left, expires {date}. Up to {f} follow-up(s) each time."],
  expired_code: ["这个使用码已过期，剩余次数已作废；记录保留 30 天，可以查看和下载。", "This access code has expired and its remaining uses are void; the records are kept for 30 days and can be read and downloaded."],
  expired_on: ["已于 {date} 过期。", "Expired on {date}."],
  balance_time_new: ["使用时间 {span}，第一单运行起算，须在 {date} 前开始用。单个任务最长 {limit}。", "{span} of use from when your first order starts running; start by {date}. Each task runs at most {limit}."],
  balance_time: ["剩余使用时间 {span}，{date} 结束。单个任务最长 {limit}。", "{span} of use left, ending {date}. Each task runs at most {limit}."],
  expired_time: ["使用时间已于 {date} 结束。", "Your time of use ended {date}."],
  finishing: ["使用时间已到，正在完成最后一单。", "Your time is up; the last order is being finished."],
  span_days: ["{d} 天 {h} 小时", "{d} d {h} h"],
  span_hours: ["{h} 小时 {m} 分钟", "{h} h {m} min"],
  span_minutes: ["{m} 分钟", "{m} min"],
  span_day: ["{d} 天", "{d} d"],
  span_hour: ["{h} 小时", "{h} h"],
  code_invalid: ["使用码不对，或已作废。", "The access code is wrong or no longer valid."],
  too_many: ["错误次数太多，请 10 分钟后再试。", "Too many wrong attempts. Try again in 10 minutes."],
  daily_limit: ["这个使用码今天没接或没做成的次数已满，明天再试。", "This access code has had too many declined or failed requests today. Try again tomorrow."],
  need_code: ["先输入使用码。", "Enter an access code first."],
  new_title: ["新需求", "New request"],
  submit: ["提交", "Submit"],
  charge_hint: ["交付成功才扣 1 次；没做成或没接不扣。", "A use is taken only when delivery succeeds; nothing is taken if it is not done or not taken."],
  charge_hint_time: ["使用时间内生成和追问不限次数，一次只做一单。", "Unlimited requests and follow-ups while your time lasts, one at a time."],
  records_title: ["我的记录", "My records"],
  records_empty: ["输入使用码后，这里显示你提交过的需求和结果。", "Once you enter an access code, your requests and results show here."],
  no_records: ["还没有记录。", "No records yet."],
  offline: ["这台电脑现在不在线，暂时不能提交。请稍后再打开这个链接。", "The computer is offline, so nothing can be submitted now. Open this link again later."],
  offline_pending: ["电脑暂时离线，单子还在，电脑回来后会继续。", "The computer is offline for now. Your order is kept and continues when it is back."],
  invalid: ["这个链接已失效，服务可能已下架。", "This link no longer works; the service may have been unlisted."],
  paused: ["房主暂停了这项服务，暂时不能提交、追问或继续，请稍后再来。", "The owner has paused this service; nothing can be submitted, followed up or continued for now. Please come back later."],
  unavailable: ["这份活暂时不能接。", "This job cannot be taken right now."],
  busy: ["前面有一单在做，请过几分钟再提交。", "Another order is in progress. Please try again in a few minutes."],
  no_credits: ["这个使用码的次数用完了。", "This access code has no uses left."],
  in_progress: ["上一单还在做，做完再提交。", "Your last order is still in progress; submit again when it is done."],
  bad_input: ["输入不符合要求，请检查后再提交。", "The input does not meet the requirements. Check it and submit again."],
  required: ["请填写：{name}", "Please fill in: {name}"],
  integer: ["{name} 须为整数", "{name} must be a whole number"],
  unknown: ["没确认对方收到，正在用同一编号重试…", "Not confirmed as received; retrying with the same request number…"],
  unknown_stop: ["多次没确认对方收到。稍后重新打开页面，会用同一编号继续。", "Still not confirmed. Open the page again later; it continues with the same request number."],
  error: ["出错了，请稍后再试。", "Something went wrong. Please try again later."],
  lines: ["每行一项", "One item per line"],
  request: ["需求", "Request"],
  continued: ["继续", "Continue"],
  followup_n: ["追问 {n}", "Follow-up {n}"],
  result: ["结果", "Result"],
  received: ["已收到，等待确认后开始做。", "Received. Work starts once it is confirmed."],
  working: ["正在做，通常需要几分钟。这个页面可以关掉，回来再看。", "In progress; this usually takes a few minutes. You can close this page and come back."],
  checking: ["结果在人工复核，复核后会出现在这里。", "The result is being reviewed and will appear here afterwards."],
  done: ["完成", "Done"],
  declined: ["没有接", "Not taken"],
  short_received: ["已收到", "Received"],
  short_working: ["在做", "In progress"],
  short_checking: ["在复核", "Under review"],
  declined_followup: ["这次追问和原需求不是同一件事，没有接；不占追问次数。", "This follow-up is not about the same job, so it was not taken; it does not count."],
  failed: ["没有做成，不扣次数", "Not completed; no use was taken"],
  short_failed: ["没做成", "Not completed"],
  followup_box: ["追问（还剩 {n} 次）", "Follow up ({n} left)"],
  followup_box_time: ["追问（使用时间内不限次数）", "Follow up (unlimited while your time lasts)"],
  followup_none: ["这一次的追问用完了；要接着做，点“继续”。", "No follow-ups left for this one; to keep going, use Continue."],
  followup_wait: ["这一单做完后才能追问。", "You can follow up once this order is done."],
  not_delivered: ["这一单没有交付，不能追问；可以点“继续”重新做。", "This one was not delivered, so it cannot be followed up; use Continue to try again."],
  cannot_continue: ["这一单不能再继续了。", "This one cannot be continued any more."],
  ask: ["追问", "Follow up"],
  continue_box: ["继续：在原来的基础上接着做，交付成功扣 1 次，追问次数重新算。", "Continue: keep working on this; a use is taken when it is delivered, and follow-ups start over."],
  continue_btn: ["继续", "Continue"],
  continue_box_time: ["继续：在原来的基础上接着做，使用时间内不另外计次。", "Continue: keep working on this; it costs nothing extra while your time lasts."],
  empty_text: ["请先写下要追问或继续的内容。", "Write what you want to ask or continue with first."],
  copy: ["复制", "Copy"],
  copied: ["已复制。", "Copied."],
  download: ["下载 JSON", "Download JSON"],
  download_all: ["下载全部记录", "Download all records"]
};
function tr(key, params) {
  var text = TEXT[key][ZH ? 0 : 1];
  return text.replace(/\\{(\\w+)\\}/g, function (all, name) { return params && name in params ? String(params[name]) : all; });
}
document.documentElement.lang = ZH ? "zh-CN" : "en";
var parts = location.pathname.split("/");
var api = "/o/" + parts[2] + "/" + parts[3] + "/api";
// Kept under the token's hash, never the token itself: other pages on this address cannot read it back.
var store_key = "", saved = {};
// Only the job unless the code is kept: the code, records, draft and unconfirmed request otherwise stay in this page.
function save() {
  if (!store_key) return;
  try { localStorage.setItem(store_key, JSON.stringify(saved.code ? saved : { job: saved.job })); } catch (e) { /* Private mode: nothing kept. */ }
}
function open_store() {
  if (!window.crypto || !crypto.subtle) return Promise.resolve();
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts[3])).then(function (digest) {
    var hex = Array.prototype.map.call(new Uint8Array(digest), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    store_key = "codiscuss-order-link:" + parts[2] + ":" + hex;
    try { saved = JSON.parse(localStorage.getItem(store_key) || "{}") || {}; } catch (e) { saved = {}; }
  }).catch(function () { /* Nothing kept in this browser. */ });
}
var $ = function (id) { return document.getElementById(id); };
// The code is held here for this visit; it is written to the browser only when the person chooses to.
var code = "";
var link = { online: null, invalid: false, paused: false, followups: 3, delivery: null, blocked: "" };
var account = null; // { mode, remaining, minutes, started_at, timeout_minutes, finishing, expires_at, expired }
var timer = null, delay = 15000, unknown_tries = 0;
var ACTIVE = { received: 1, working: 1, checking: 1, held: 1 };

function notice(text, level) { var node = $("notice"); node.textContent = text || "\\u00a0"; node.className = text ? level || "" : "idle"; }
function new_id() {
  var bytes = new Uint8Array(16); crypto.getRandomValues(bytes);
  return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
}
function call(payload) {
  return fetch(api, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), cache: "no-store" })
    .then(function (response) { return response.json().catch(function () { return {}; }).then(function (body) { return { status: response.status, body: body }; }); },
      function () { return { status: 0, body: {} }; });
}
function day(value) { var date = new Date(value); return isNaN(date) ? "" : date.toLocaleDateString(ZH ? "zh-CN" : "en"); }
function moment(value) {
  var date = new Date(value);
  return isNaN(date) ? "" : date.toLocaleString(ZH ? "zh-CN" : "en", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
// A stretch of minutes in the two largest units.
function span(minutes) {
  var total = Math.max(0, Math.ceil(Number(minutes) || 0)), d = Math.floor(total / 1440), h = Math.floor(total % 1440 / 60), m = total % 60;
  if (d) return h ? tr("span_days", { d: d, h: h }) : tr("span_day", { d: d });
  return h ? (m ? tr("span_hours", { h: h, m: m }) : tr("span_hour", { h: h })) : tr("span_minutes", { m: m });
}
// A service by time: the code carries minutes of use from its first request instead of a number of uses (B2 §0).
function by_time() { return account ? account.mode === "time" : Boolean(link.delivery && link.delivery.mode === "time"); }
function normal_code(value) {
  var plain = String(value || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  return plain.match(/.{1,4}/g) ? plain.match(/.{1,4}/g).join("-") : "";
}

// ---- The job and its form ----
function render_job() {
  var job = saved.job;
  document.title = job ? job.title : "CoDiscuss";
  $("title").textContent = job ? job.title : "\\u00a0";
  $("intro").textContent = job ? job.intro || "" : "";
  var box = $("fields");
  if (!job || box.dataset.ready) return;
  box.dataset.ready = "1";
  Object.keys(job.input_fields).forEach(function (name) {
    var type = job.input_fields[name], label = document.createElement("label"), input;
    label.textContent = name === "request" ? tr("request") : name; label.htmlFor = "f-" + name;
    if (type === "string[]") { var hint = document.createElement("span"); hint.className = "hint"; hint.textContent = tr("lines"); label.appendChild(hint); }
    if (type === "boolean") { input = document.createElement("input"); input.type = "checkbox"; }
    else if (type === "integer") { input = document.createElement("input"); input.type = "number"; input.step = "1"; }
    else input = document.createElement("textarea");
    input.id = "f-" + name; input.name = name;
    var draft = (saved.draft || {})[name];
    if (draft !== undefined) { if (type === "boolean") input.checked = Boolean(draft); else input.value = draft; }
    input.addEventListener("input", keep_draft); input.addEventListener("change", keep_draft);
    box.appendChild(label); box.appendChild(input);
  });
}
function keep_draft() {
  var draft = {};
  Object.keys(saved.job.input_fields).forEach(function (name) {
    var node = $("f-" + name); draft[name] = node.type === "checkbox" ? node.checked : node.value;
  });
  saved.draft = draft; save();
}
function read_input() {
  var input = {}, problem = "";
  Object.keys(saved.job.input_fields).forEach(function (name) {
    if (problem) return;
    var type = saved.job.input_fields[name], node = $("f-" + name);
    if (type === "boolean") { input[name] = node.checked; return; }
    var value = node.value.trim();
    if (!value) { problem = tr("required", { name: name === "request" ? tr("request") : name }); return; }
    if (type === "integer") { if (!/^-?\\d+$/.test(value)) problem = tr("integer", { name: name }); else input[name] = Number(value); }
    else if (type === "string[]") input[name] = value.split(/\\r?\\n/).map(function (line) { return line.trim(); }).filter(Boolean);
    else input[name] = node.value;
  });
  return problem ? { problem: problem } : { input: input };
}

// ---- What may be done now, and why not ----
function records() { return saved.records || []; }
// An order's state is its latest turn's; it started with its first turn.
// A follow-up judged to be another job leaves the order as it was, so it does not count.
function order_state(order) {
  var turns = (order.turns || []).filter(function (turn) { return !(turn.seq > 0 && turn.state === "declined"); });
  return turns.length ? turns[turns.length - 1].state : "received";
}
function order_time(order) { return (order.turns && order.turns[0] && order.turns[0].created_at) || 0; }
function running() { return records().some(function (order) { return ACTIVE[order_state(order)]; }) || Boolean(saved.pending); }
function blocked_reason(uses) {
  if (link.invalid) return tr("invalid");
  if (link.online === false) return tr("offline");
  if (!saved.job) return tr("loading");
  if (!code || !account) return tr("need_code");
  if (account.expired) return account.finishing ? tr("finishing") : tr("expired_code");
  if (link.paused) return tr("paused");
  if (running()) return tr("in_progress");
  if (uses && !by_time() && account.remaining <= 0) return tr("no_credits");
  return "";
}
function balance_text() {
  if (!account) return "\\u00a0";
  if (account.mode !== "time") return account.expired ? tr("expired_on", { date: day(account.expires_at) })
    : tr("balance", { n: account.remaining, date: day(account.expires_at), f: link.followups });
  var limit = span(account.timeout_minutes || (link.delivery && link.delivery.timeout_minutes));
  if (account.expired) return tr(account.started_at ? "expired_time" : "expired_on", { date: moment(account.expires_at) });
  if (!account.started_at) return tr("balance_time_new", { span: span(account.minutes), date: day(account.expires_at), limit: limit });
  return tr("balance_time", { span: span((account.expires_at - Date.now()) / 60000), date: moment(account.expires_at), limit: limit });
}
function update_controls() {
  var reason = blocked_reason(true) || link.blocked;
  $("submit").disabled = Boolean(reason) || link.online !== true;
  $("submit").title = reason; $("reason").textContent = reason || tr(by_time() ? "charge_hint_time" : "charge_hint");
  $("redeem").disabled = link.invalid || Boolean(code) || !$("code").value.trim();
  $("forget").disabled = !code;
  $("code").disabled = Boolean(code);
  $("remember").checked = Boolean(saved.code);
  $("balance").textContent = balance_text();
  render_records();
}
function show_state() {
  if (link.invalid) notice(tr("invalid"), "bad");
  else if (link.online === false) notice(running() ? tr("offline_pending") : tr("offline"), "warn");
  else if (link.paused) notice(tr("paused"), "warn");
  else if (link.blocked) notice(link.blocked, "warn");
  else if (account && account.expired) notice(account.finishing ? tr("finishing") : tr("expired_code"), "warn");
  else if (!code) notice(tr("code_hint"));
  else notice("");
  update_controls();
}

// ---- Records ----
function field_list(value) {
  var holder = document.createElement("div");
  // One field (the request, a follow-up's text, the delivered document) reads as its value alone.
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1) value = value[Object.keys(value)[0]];
  if (value && typeof value === "object" && !Array.isArray(value)) {
    Object.keys(value).forEach(function (name) {
      var field = document.createElement("div"), heading = document.createElement("h4");
      field.className = "field"; heading.textContent = name; field.appendChild(heading);
      field.appendChild(plain(value[name])); holder.appendChild(field);
    });
  } else holder.appendChild(plain(value));
  return holder;
}
function plain(value) {
  var body;
  if (Array.isArray(value)) {
    body = document.createElement("ul");
    value.forEach(function (item) { var li = document.createElement("li"); li.textContent = typeof item === "object" ? JSON.stringify(item) : String(item); body.appendChild(li); });
  } else { body = document.createElement("p"); body.textContent = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value, null, 2) : String(value); }
  body.className = "value";
  return body;
}
function button(text, handler, plain_style) {
  var node = document.createElement("button"); node.type = "button"; node.textContent = text;
  if (plain_style) node.className = "plain";
  node.addEventListener("click", handler); return node;
}
function download(name, value) {
  var url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  var anchor = document.createElement("a"); anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}
function turn_title(turn) {
  return turn.seq > 0 ? tr("followup_n", { n: turn.seq }) : turn.kind === "continue" ? tr("continued") : tr("request");
}
// A short word for a state: the tag of a record and the heading of each of its turns.
function short_state(state) {
  if (state === "held" || state === "checking") return tr("short_checking");
  if (state === "received" || state === "done" || state === "declined") return tr(state === "received" ? "short_received" : state);
  return tr(state === "failed" ? "short_failed" : "short_working");
}
function turn_state(turn) {
  return turn.state === "declined" && turn.seq > 0 ? tr("declined_followup") : short_state(turn.state);
}
function render_turn(turn) {
  var box = document.createElement("div"), heading = document.createElement("h3");
  box.className = "turn"; heading.textContent = turn_title(turn) + " · " + turn_state(turn); box.appendChild(heading);
  box.appendChild(field_list(turn.input !== undefined ? turn.input : turn.text));
  if (turn.result) {
    var result = document.createElement("div"); result.className = "result";
    var label = document.createElement("h4"); label.textContent = tr("result"); result.appendChild(label);
    result.appendChild(field_list(turn.result));
    var actions = document.createElement("div"); actions.className = "actions";
    actions.appendChild(button(tr("copy"), function () { navigator.clipboard.writeText(JSON.stringify(turn.result, null, 2)).then(function () { notice(tr("copied")); }); }, true));
    actions.appendChild(button(tr("download"), function () { download("result.json", turn.result); }, true));
    result.appendChild(actions); box.appendChild(result);
  }
  return box;
}
function render_more(order) {
  var more = document.createElement("div"); more.className = "more";
  var live = ACTIVE[order_state(order)], left = Number(order.followups_left) || 0, unlimited = by_time();
  var follow_reason = (live && !link.invalid && link.online !== false ? tr("followup_wait") : "") || blocked_reason(false)
    || (order.can_followup ? "" : !unlimited && left <= 0 ? tr("followup_none") : order_state(order) !== "done" ? tr("not_delivered") : tr("paused"));
  var continue_reason = blocked_reason(true) || (order.can_continue ? "" : tr("cannot_continue"));
  var label = document.createElement("label"); label.textContent = unlimited ? tr("followup_box_time") : tr("followup_box", { n: left });
  var text = document.createElement("textarea"); text.value = (saved.notes || {})[order.order_id] || "";
  text.addEventListener("input", function () { saved.notes = saved.notes || {}; saved.notes[order.order_id] = text.value; save(); });
  text.disabled = Boolean(follow_reason) && Boolean(continue_reason);
  label.htmlFor = text.id = "t-" + order.order_id;
  var actions = document.createElement("div"); actions.className = "actions";
  var ask = button(tr("ask"), function () { send_more("followup", order, text.value); });
  ask.disabled = Boolean(follow_reason); ask.title = follow_reason;
  var go_on = button(tr("continue_btn"), function () { send_more("continue", order, text.value); }, true);
  go_on.disabled = Boolean(continue_reason) || live; go_on.title = continue_reason;
  var why = document.createElement("span"); why.className = "muted"; why.textContent = follow_reason || tr(unlimited ? "continue_box_time" : "continue_box");
  actions.appendChild(ask); actions.appendChild(go_on); actions.appendChild(why);
  more.appendChild(label); more.appendChild(text); more.appendChild(actions);
  return more;
}
function render_records() {
  var holder = $("records"); holder.textContent = "";
  var list = records();
  if (!code && !list.length) { holder.appendChild(plain(tr("records_empty"))); return; }
  if (!list.length) { holder.appendChild(plain(tr("no_records"))); return; }
  list.forEach(function (order) {
    var box = document.createElement("article"), head = document.createElement("div"), tag = document.createElement("span");
    box.className = "record"; head.className = "record-head";
    var state = order_state(order);
    head.appendChild(document.createTextNode(day(order_time(order))));
    tag.className = "tag" + (state === "done" ? " done" : ACTIVE[state] ? "" : " stop");
    tag.textContent = short_state(state);
    head.appendChild(tag); box.appendChild(head);
    // What is happening now, in a sentence, for the order still in progress or the one that ended without a result.
    if (ACTIVE[state] || state === "failed") box.appendChild(plain(tr(state === "held" ? "checking" : TEXT[state] ? state : "working")));
    (order.turns || []).forEach(function (turn) { box.appendChild(render_turn(turn)); });
    // Every record can be continued from (B2 §0 #31004); the computer says which may still follow up or continue.
    if (!(account && account.expired)) box.appendChild(render_more(order));
    holder.appendChild(box);
  });
  holder.appendChild(button(tr("download_all"), function () { download("records.json", list); }, true));
}
function newest_first(list) { return list.slice().sort(function (a, b) { return order_time(b) - order_time(a); }); }
function keep_order(order) {
  var list = records().filter(function (item) { return item.order_id !== order.order_id; });
  list.unshift(order);
  saved.records = newest_first(list); save();
}

// ---- Talking to the computer ----
function refused(answer) {
  var error = answer.body.error;
  if (answer.status === 503 && error === "computer_offline") { link.online = false; return; }
  if (error === "link_invalid") { link.invalid = true; return; }
  if (error === "code_invalid") { forget(); notice(tr("code_invalid"), "bad"); return "shown"; }
  if (error === "code_expired") {
    // Time ran out: the records still come, so the last order's result arrives while it is finishing.
    if (account) { account.expired = true; account.finishing = Boolean(answer.body.finishing); }
    if (answer.body.orders) { saved.records = newest_first(answer.body.orders); save(); }
    return;
  }
  if (error === "daily_limit") { link.blocked = tr("daily_limit"); return; }
  if (answer.status === 429 || error === "too_many_attempts") { notice(tr("too_many"), "bad"); return "shown"; }
  link.blocked = tr({ paused: "paused", busy: "busy", no_credits: "no_credits", invalid_input: "bad_input", unavailable: "unavailable", order_running: "in_progress",
    no_followups: "followup_none", not_delivered: "not_delivered", room_gone: "cannot_continue" }[error] || "error");
  if (error === "paused") { link.paused = true; link.blocked = ""; }
}
function settle(body) {
  var order = body.order || body;
  if (order && order.order_id) keep_order(order);
  if (typeof body.remaining === "number" && account) account.remaining = body.remaining;
  // A code by time starts counting on its first request: read it again for when its time ends.
  if (account && account.mode === "time" && !account.started_at && code) redeem(code);
  show_state();
  if (running()) schedule();
}
function schedule() {
  clearTimeout(timer);
  timer = setTimeout(poll, delay);
  delay = Math.min(Math.round(delay * 1.5), 60000);
}
function poll() {
  if (saved.pending) { send_pending(); return; }
  var live = records().filter(function (order) { return ACTIVE[order_state(order)]; });
  if (!live.length || !code) return;
  call({ action: "status", code: code, order_id: live[0].order_id }).then(function (answer) {
    if (answer.status === 200) { link.online = true; settle(answer.body); return; }
    if (refused(answer) !== "shown") show_state();
    if (!link.invalid) schedule();
  });
}
function send_pending() {
  var pending = saved.pending;
  if (!code) return;
  call(Object.assign({}, pending.payload, { code: code })).then(function (answer) {
    if (answer.status === 200) { unknown_tries = 0; link.online = true; delay = 15000; saved.pending = null; save(); settle(answer.body); return; }
    if (answer.status === 504 || answer.status === 0) {
      unknown_tries += 1;
      if (unknown_tries <= 5) { notice(tr("unknown"), "warn"); setTimeout(send_pending, 5000); }
      else { notice(tr("unknown_stop"), "bad"); update_controls(); }
      return;
    }
    // Refused before it was taken: nothing was used, the text stays where it was typed.
    saved.pending = null; save();
    if (refused(answer) !== "shown") show_state();
  });
}
function send(action, payload) {
  if (!code) return;
  link.blocked = ""; unknown_tries = 0; delay = 15000;
  payload.action = action; payload.request_id = new_id();
  // Kept without the code, which is written to the browser only when the person chose to keep it; added when sent.
  saved.pending = { payload: payload }; save(); update_controls(); send_pending();
}
function send_more(action, order, text) {
  var value = String(text || "").trim();
  if (!value) { notice(tr("empty_text"), "warn"); return; }
  if (saved.notes) delete saved.notes[order.order_id];
  send(action, { order_id: order.order_id, text: value });
}
function redeem(value) {
  return call({ action: "redeem", code: value }).then(function (answer) {
    var body = answer.body;
    if (answer.status === 200 || (body.error === "code_expired" && body.orders)) {
      code = value; link.online = true;
      account = { mode: body.mode || "count", remaining: Number(body.remaining) || 0, minutes: body.minutes || 0, started_at: body.started_at || null,
        timeout_minutes: body.timeout_minutes || null, finishing: Boolean(body.finishing), expires_at: body.expires_at,
        expired: Boolean(body.expired) || body.error === "code_expired" };
      if ($("remember").checked) saved.code = value;
      saved.records = newest_first(body.orders || []);
      save(); show_state();
      if (saved.pending) send_pending();
      else if (running()) schedule();
      return;
    }
    if (refused(answer) !== "shown") show_state();
  });
}
function forget() {
  code = ""; account = null; clearTimeout(timer);
  delete saved.code; saved.records = []; save();
  $("code").value = ""; show_state();
}

$("code-form").addEventListener("submit", function (event) {
  event.preventDefault();
  var value = normal_code($("code").value);
  if (value) { $("code").value = value; redeem(value); }
});
$("code").addEventListener("input", update_controls);
$("forget").addEventListener("click", forget);
$("remember").addEventListener("change", function () {
  if ($("remember").checked && code) saved.code = code; else delete saved.code;
  save();
});
$("form").addEventListener("submit", function (event) {
  event.preventDefault();
  if ($("submit").disabled) return;
  var read = read_input();
  if (read.problem) { notice(read.problem, "warn"); return; }
  send("submit", { input: read.input });
});

$("code-title").textContent = tr("code_title"); $("code").placeholder = "XXXX-XXXX-XXXX-XXXX"; $("code").setAttribute("aria-label", tr("code_hint"));
$("redeem").textContent = tr("redeem"); $("forget").textContent = tr("forget"); $("remember-text").textContent = tr("remember");
$("new-title").textContent = tr("new_title"); $("submit").textContent = tr("submit"); $("records-title").textContent = tr("records_title");
notice(tr("loading")); update_controls();
open_store().then(function () {
  render_job(); update_controls();
  return call({ action: "info" });
}).then(function (answer) {
  if (answer.status === 200) {
    link.online = true; link.paused = Boolean(answer.body.paused);
    if (typeof answer.body.followups === "number") link.followups = answer.body.followups;
    if (answer.body.delivery) link.delivery = answer.body.delivery;
    var changed = !saved.job || JSON.stringify(saved.job.input_fields) !== JSON.stringify(answer.body.input_fields);
    saved.job = { title: answer.body.title, intro: answer.body.intro, input_fields: answer.body.input_fields };
    if (changed) { saved.draft = {}; $("fields").textContent = ""; delete $("fields").dataset.ready; }
    save(); render_job();
  } else if (answer.status === 404) link.invalid = true;
  else link.online = false;
  show_state();
  // A kept code reads the records again; a request never confirmed goes again under its own number once it is read.
  if (saved.code && !link.invalid) { $("code").value = saved.code; if (link.online) redeem(saved.code); }
});
})();
`;
