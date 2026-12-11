/**
 * The page a private order link opens (B2), served by the entry Worker (backend/entry_worker.mjs) from its own address,
 * apart from the online site. It is drawn here, not by the computer, so it still opens while the computer is offline.
 *
 * The page asks `POST <link>/api` with `{action: info|submit|status}` (answered by runner/order_links.mjs through the
 * relay), keeps the job, the draft, the pending request number and the last result in this browser, and shows the
 * result as plain text only. No outside scripts, styles or fonts; every string in both languages.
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
<form id="form" novalidate><div id="fields"></div>
<div class="actions"><button id="submit" type="submit" disabled></button><span id="reason"></span></div></form>
<section id="progress" hidden><h2 id="progress-title"></h2><p id="progress-text"></p></section>
<section id="result" hidden><h2 id="result-title"></h2><div id="result-fields"></div>
<div class="actions"><button id="copy" type="button"></button><button id="download" type="button"></button></div></section>
</main><script src="/o/app.js"></script></body></html>`;

export const ORDER_LINK_CSS = `*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2937;background:#f8fafc;line-height:1.6}
main{max-width:40rem;margin:0 auto;padding:2.5rem 1.25rem 4rem}
h1{font-size:1.35rem;margin:0 0 .25rem}h2{font-size:1.05rem;margin:0 0 .5rem}
#intro{margin:0;color:#4b5563;white-space:pre-wrap}
#notice{margin:1rem 0;padding:.55rem .8rem;border-radius:.5rem;background:#eef2ff;color:#3730a3;min-height:2.6rem}
#notice.warn{background:#fff7ed;color:#9a3412}#notice.bad{background:#fef2f2;color:#991b1b}
label{display:block;font-weight:600;margin:.9rem 0 .3rem}
textarea,input[type=number]{width:100%;font:inherit;padding:.5rem .6rem;border:1px solid #cbd5e1;border-radius:.45rem;background:#fff}
textarea{min-height:6rem;resize:vertical}
.hint{font-weight:400;color:#6b7280;font-size:.85rem;margin-left:.4rem}
.actions{display:flex;gap:.75rem;align-items:center;flex-wrap:wrap;margin-top:1rem}
button{font:inherit;padding:.5rem 1.2rem;border-radius:.45rem;border:1px solid #4f46e5;background:#4f46e5;color:#fff;cursor:pointer}
button:disabled{background:#cbd5e1;border-color:#cbd5e1;color:#f8fafc;cursor:not-allowed}
#copy,#download{background:#fff;color:#4f46e5}
#reason{color:#6b7280;font-size:.9rem}
section{margin-top:1.75rem;padding:1rem 1.1rem;border:1px solid #e2e8f0;border-radius:.6rem;background:#fff}
.field{margin:.75rem 0}.field h3{font-size:.95rem;margin:0 0 .2rem;color:#374151}
.value{margin:0;white-space:pre-wrap;word-break:break-word}ul.value{padding-left:1.2rem}
`;

export const ORDER_LINK_JS = `(function () {
"use strict";
var ZH = /^zh\\b/i.test(navigator.language || "");
var TEXT = {
  submit: ["提交", "Submit"],
  loading: ["正在读取…", "Loading…"],
  remaining: ["今天还可以提交 {n} 次。", "You can submit {n} more time(s) today."],
  none_left: ["今天的次数用完了，明天再来。", "Today's submissions are used up. Come back tomorrow."],
  offline: ["这台电脑现在不在线，暂时不能下单。请稍后再打开这个链接。", "The computer is offline, so new orders are not taken now. Open this link again later."],
  offline_pending: ["电脑暂时离线，单子还在，电脑回来后会继续。", "The computer is offline for now. Your order is kept and will continue when it is back."],
  invalid: ["这个链接已失效。", "This link is no longer valid."],
  unavailable: ["这份活暂时不能接。", "This job cannot be taken right now."],
  busy: ["前面有一单在做，请过几分钟再提交。", "Another order is in progress. Please submit again in a few minutes."],
  bad_input: ["输入不符合要求，请检查后再提交。", "The input does not meet the requirements. Check it and submit again."],
  required: ["请填写：{name}", "Please fill in: {name}"],
  integer: ["{name} 须为整数", "{name} must be a whole number"],
  unknown: ["没确认对方收到，正在用同一编号重试…", "Not confirmed as received; retrying with the same request number…"],
  unknown_stop: ["多次没确认对方收到。稍后重新打开页面，会用同一编号继续。", "Still not confirmed. Open the page again later; it continues with the same request number."],
  error: ["出错了，请稍后再试。", "Something went wrong. Please try again later."],
  in_progress: ["这一单还在做，做完再提交下一单。", "This order is still in progress; submit the next one when it is done."],
  lines: ["每行一项", "One item per line"],
  progress: ["进度", "Progress"],
  result: ["结果", "Result"],
  copy: ["复制", "Copy"],
  copied: ["已复制。", "Copied."],
  download: ["下载 JSON", "Download JSON"],
  received: ["已收到，等待确认后开始做。", "Received. Work starts once it is confirmed."],
  working: ["正在做，通常需要几分钟。这个页面可以关掉，回来再看。", "In progress; this usually takes a few minutes. You can close this page and come back."],
  checking: ["结果在人工复核，复核后会出现在这里。", "The result is being reviewed and will appear here afterwards."],
  done: ["完成。", "Done."],
  declined: ["这一单没有接。", "This order was not taken."],
  failed: ["这一单没有做成。", "This order could not be completed."]
};
function tr(key, params) {
  var text = TEXT[key][ZH ? 0 : 1];
  return text.replace(/\\{(\\w+)\\}/g, function (all, name) { return params && name in params ? String(params[name]) : all; });
}
document.documentElement.lang = ZH ? "zh-CN" : "en";
var parts = location.pathname.split("/");
var api = "/o/" + parts[2] + "/" + parts[3] + "/api";
// Kept under the token's hash, never the token itself: other pages on this address cannot read it back (B2 review F3).
var store_key = "", saved = {};
function save() { if (store_key) try { localStorage.setItem(store_key, JSON.stringify(saved)); } catch (e) { /* Private mode: nothing kept. */ } }
function open_store() {
  if (!window.crypto || !crypto.subtle) return Promise.resolve();
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts[3])).then(function (digest) {
    var hex = Array.prototype.map.call(new Uint8Array(digest), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    store_key = "codiscuss-order-link:" + parts[2] + ":" + hex;
    try { saved = JSON.parse(localStorage.getItem(store_key) || "{}") || {}; } catch (e) { saved = {}; }
  }).catch(function () { /* Nothing kept in this browser. */ });
}
var $ = function (id) { return document.getElementById(id); };
var link = { online: null, invalid: false, remaining: null, blocked: "" };
var timer = null, delay = 15000, unknown_tries = 0;

function notice(text, level) { var node = $("notice"); node.textContent = text; node.className = level || ""; }
function new_id() {
  var bytes = new Uint8Array(16); crypto.getRandomValues(bytes);
  return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
}
function call(payload) {
  return fetch(api, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), cache: "no-store" })
    .then(function (response) { return response.json().catch(function () { return {}; }).then(function (body) { return { status: response.status, body: body }; }); },
      function () { return { status: 0, body: {} }; });
}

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
    label.textContent = name; label.htmlFor = "f-" + name;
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
    if (!value) { problem = tr("required", { name: name }); return; }
    if (type === "integer") { if (!/^-?\\d+$/.test(value)) problem = tr("integer", { name: name }); else input[name] = Number(value); }
    else if (type === "string[]") input[name] = value.split(/\\r?\\n/).map(function (line) { return line.trim(); }).filter(Boolean);
    else input[name] = node.value;
  });
  return problem ? { problem: problem } : { input: input };
}

function update_button() {
  var reason = "";
  if (link.invalid) reason = tr("invalid");
  else if (!saved.job) reason = tr("loading");
  else if (link.online === false) reason = tr("offline");
  else if (saved.pending) reason = tr("in_progress");
  else if (link.blocked) reason = link.blocked;
  else if (link.remaining === 0) reason = tr("none_left");
  $("submit").disabled = Boolean(reason) || link.online !== true;
  $("submit").title = reason;
  $("reason").textContent = link.online === true || link.invalid ? reason : "";
}
function show_state() {
  if (link.invalid) notice(tr("invalid"), "bad");
  else if (link.online === false) notice(saved.pending ? tr("offline_pending") : tr("offline"), "warn");
  else if (link.blocked) notice(link.blocked, "warn");
  else if (link.remaining !== null) notice(link.remaining > 0 ? tr("remaining", { n: link.remaining }) : tr("none_left"), link.remaining > 0 ? "" : "warn");
  update_button();
}

function show_progress(state) {
  var box = $("progress");
  if (!state) { box.hidden = true; return; }
  box.hidden = false; $("progress-title").textContent = tr("progress"); $("progress-text").textContent = tr(state);
}
function show_result() {
  var last = saved.last, box = $("result");
  if (!last) { box.hidden = true; return; }
  box.hidden = false; $("result-title").textContent = tr("result");
  var holder = $("result-fields"); holder.textContent = "";
  Object.keys(last).forEach(function (name) {
    var field = document.createElement("div"), heading = document.createElement("h3"), value = last[name], body;
    field.className = "field"; heading.textContent = name; field.appendChild(heading);
    if (Array.isArray(value)) {
      body = document.createElement("ul");
      value.forEach(function (item) { var li = document.createElement("li"); li.textContent = String(item); body.appendChild(li); });
    } else { body = document.createElement("p"); body.textContent = String(value); }
    body.className = "value"; field.appendChild(body); holder.appendChild(field);
  });
}

function settle(view) {
  if (view.state === "done") { saved.last = view.result || null; saved.pending = null; show_progress("done"); }
  else if (view.state === "declined" || view.state === "failed") { saved.pending = null; show_progress(view.state); }
  else { saved.pending.state = view.state; show_progress(view.state); }
  if (typeof view.remaining === "number") link.remaining = view.remaining;
  save(); show_result(); show_state();
  if (saved.pending) schedule();
}
function schedule() {
  clearTimeout(timer);
  timer = setTimeout(poll, delay);
  delay = Math.min(Math.round(delay * 1.5), 60000);
}
function poll() {
  if (!saved.pending) return;
  call({ action: "status", request_id: saved.pending.request_id }).then(function (answer) {
    if (answer.status === 200) { link.online = true; settle(answer.body); return; }
    if (answer.status === 404 && answer.body.error === "link_invalid") { link.invalid = true; show_state(); return; }
    // The computer never took it (it went offline first): send it again under the same number.
    if (answer.status === 404) { submit_pending(); return; }
    if (answer.status === 503 && answer.body.error === "computer_offline") link.online = false;
    show_state(); schedule();
  });
}

function submit_pending() {
  var pending = saved.pending;
  call({ action: "submit", request_id: pending.request_id, input: pending.input }).then(function (answer) {
    var error = answer.body.error;
    if (answer.status === 200) { unknown_tries = 0; link.online = true; delay = 15000; settle(answer.body); return; }
    if (answer.status === 504 || answer.status === 0) {
      unknown_tries += 1;
      if (unknown_tries <= 5) { notice(tr("unknown"), "warn"); setTimeout(submit_pending, 5000); }
      else { notice(tr("unknown_stop"), "bad"); update_button(); }
      return;
    }
    // Refused before it became an order: nothing was taken, the input stays in the form.
    saved.pending = null; save(); show_progress(null);
    if (answer.status === 503 && error === "computer_offline") link.online = false;
    else if (answer.status === 404) link.invalid = true;
    else if (answer.status === 429) link.remaining = 0;
    else if (answer.status === 409 && error === "busy") link.blocked = tr("busy");
    else if (answer.status === 503) link.blocked = tr("unavailable");
    else if (answer.status === 400) link.blocked = tr("bad_input");
    else link.blocked = tr("error");
    show_state();
  });
}

$("form").addEventListener("submit", function (event) {
  event.preventDefault();
  if ($("submit").disabled) return;
  var read = read_input();
  if (read.problem) { notice(read.problem, "warn"); return; }
  link.blocked = ""; unknown_tries = 0;
  saved.pending = { request_id: new_id(), input: read.input, state: "received" };
  save(); show_progress("received"); update_button(); submit_pending();
});
$("copy").addEventListener("click", function () {
  navigator.clipboard.writeText(JSON.stringify(saved.last, null, 2)).then(function () { notice(tr("copied")); });
});
$("download").addEventListener("click", function () {
  var url = URL.createObjectURL(new Blob([JSON.stringify(saved.last, null, 2)], { type: "application/json" }));
  var anchor = document.createElement("a"); anchor.href = url; anchor.download = "result.json"; anchor.click();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
});

$("submit").textContent = tr("submit"); $("copy").textContent = tr("copy"); $("download").textContent = tr("download");
notice(tr("loading")); update_button();
open_store().then(function () {
render_job(); show_result(); show_progress(saved.pending ? saved.pending.state : null); update_button();
return call({ action: "info" });
}).then(function (answer) {
  if (answer.status === 200) {
    link.online = true; link.remaining = answer.body.remaining;
    var changed = !saved.job || JSON.stringify(saved.job.input_fields) !== JSON.stringify(answer.body.input_fields);
    saved.job = { title: answer.body.title, intro: answer.body.intro, input_fields: answer.body.input_fields };
    if (changed) { saved.draft = {}; $("fields").textContent = ""; delete $("fields").dataset.ready; }
    save(); render_job();
  } else if (answer.status === 404) link.invalid = true;
  else link.online = false;
  show_state();
  // A pending order is asked for again under its own number: the computer answers the order it already has, or takes
  // one that never reached it.
  if (saved.pending && link.online) submit_pending();
  else if (saved.pending) schedule();
});
})();
`;
