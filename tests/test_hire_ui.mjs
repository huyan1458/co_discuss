import assert from "node:assert/strict";
import test from "node:test";
import { accept_hire_preview, hire_error, hire_preview_ready, parse_hire_text } from "../frontend/external-members.js";
import { code_state, hire_member } from "../frontend/order-links.js";

// The service page copies `<link>#code=<code>`; a borrower may also paste the two apart (plan 官方外部专家租借 M3).
test("hire requests keep the selected API platform without local connection details", () => {
  for (const platform of ["DeepSeek", "Qwen"]) {
    const member = { platform, adapter: "api", model: "shared-model" };
    assert.deepEqual(hire_member({ ...member, base_url: "https://example.test", api_key_ref: "private", session_id: "local" }), member);
  }
});

test("borrowing reads the service link and code from either form the lender hands out", () => {
  const link = "https://relay.example.pages.dev/o/0123456789abcdef0123456789abcdef/tok_abc";
  const code = "Abcd_efgh-1234ijkl";
  assert.deepEqual(parse_hire_text(`${link}#code=${code}`), { service: link, code });
  assert.deepEqual(parse_hire_text(`  ${code}\n${link}/ `), { service: link, code });
  assert.deepEqual(parse_hire_text(link), { service: link, code: "" });
  assert.deepEqual(parse_hire_text("short"), { service: "", code: "" });
});

test("a full lender says when to retry; other refusals keep their reason", () => {
  assert.match(hire_error({ status: 429, retry_after_sec: 125 }), /3/);
  assert.notEqual(hire_error({ status: 429 }), hire_error({ status: 429, retry_after_sec: 60 }));
  assert.notEqual(hire_error({ status: 403 }), hire_error({ status: 504 }));
  assert.equal(hire_error({ status: 500, message: "外部租约验证失败" }), "外部租约验证失败");
});

test("today's used-up budget is told apart from a full lender, before the 429 rule", () => {
  const daily = hire_error({ status: 429, code: "daily_limit" });
  assert.match(daily, /今日额度已用完/);
  assert.notEqual(daily, hire_error({ status: 429, code: "full", retry_after_sec: 60 }));
});

// #34519: a late preview for code A must never let code B be confirmed.
test("a late preview for an earlier code is dropped and confirming stays unavailable", () => {
  const link = "https://relay.example.pages.dev/o/0123456789abcdef0123456789abcdef/tok_abc";
  const card = { draft: { service: link, code: "Code_A_1234567890" }, preview: null };
  const asked = { card, service: card.draft.service, code: card.draft.code };
  const answer = { expert: { name: "Codex", model: "gpt-5.4", minutes: 60 } };
  card.draft = { ...card.draft, code: "Code_B_1234567890" };
  assert.equal(accept_hire_preview(card, asked, answer), null);
  assert.equal(accept_hire_preview({ ...card }, { ...asked, code: card.draft.code }, answer), null, "another card");
  card.preview = { ...answer, service: link, code: "Code_A_1234567890" };
  assert.equal(hire_preview_ready(card), false);
  const fresh = accept_hire_preview(card, { card, service: link, code: card.draft.code }, answer);
  card.preview = fresh;
  assert.equal(hire_preview_ready(card), true);
  card.preview = { ...fresh, full: true, retry_after_sec: 300 };
  assert.equal(hire_preview_ready(card), false);
});

test("a distribution code, which has no count, stays usable", () => {
  assert.equal(code_state({ state: "active", mode: "count", purpose: "distribution", remaining: null }), "active");
  assert.equal(code_state({ state: "active", mode: "count", purpose: "personal", remaining: 0 }), "spent");
});
