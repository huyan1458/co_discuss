import assert from "node:assert/strict";
import test from "node:test";
import { accept_hire_preview, hire_error, hire_preview_ready, parse_hire_text } from "../frontend/external-members.js";
import { code_state, hire_draft, hire_isolation, hire_jev_mode, hire_member, order_links_state, set_hire_jev } from "../frontend/order-links.js";

test("Jev defaults to logging and saves each choice only for the selected service", async t => {
  const previous = order_links_state.links;
  t.after(() => { order_links_state.links = previous; });
  order_links_state.links = [{ link_id: "a", hire: {} }, { link_id: "b", hire: {} }];
  const [first, second] = order_links_state.links;
  assert.equal(hire_jev_mode(first), "record");
  for (const [mode, enabled, block] of [["block", true, true], ["off", false, false], ["record", true, false]]) {
    const saving = set_hire_jev({ local_request: async (action, body) => {
      assert.equal(action, "order-link-jev");
      assert.deepEqual(body, { link_id: "b", jev: { enabled, block } });
      return { link: { link_id: "b", hire: { jev: body.jev } } };
    } }, "b", mode);
    assert.equal(hire_jev_mode(second), mode);
    assert.equal(hire_jev_mode(first), "record");
    await saving;
    assert.equal(hire_jev_mode(second), mode);
  }
  const failed = set_hire_jev({ local_request: async () => { throw new Error("offline"); } }, "b", "off");
  assert.equal(hire_jev_mode(second), "off");
  await assert.rejects(failed, /offline/);
  assert.equal(hire_jev_mode(second), "record");
});

test("a key-only API preset gets its provider model without sending local connection details", () => {
  const provider = { base_url: "https://example.test", api_protocol: "openai", models: ["default-model"], api_key_ref: "private" };
  const preset = { name: "Qwen-review", label: "Reviewer", system_prompt: "Review changes" };
  const card = hire_draft("Qwen", undefined, preset, "Qwen", provider);
  assert.deepEqual(hire_member(card), { platform: "Qwen", adapter: "api", label: "Reviewer", model: "default-model",
    prompt: "Review changes", effort: "", service_tier: "" });
  assert.equal(card.api_key_ref, undefined);
  assert.equal(hire_draft("Qwen", {}, { ...preset, model: "chosen" }, "Qwen", provider).model, "chosen");
  assert.equal(hire_draft("Qwen", undefined, preset, "Qwen"), null);
});

test("lending requires explicit isolation approval, lists all failures and ignores advisory caveats", () => {
  const check = { ready: true, checks: [], setup: { guarantees: { caveats: ["no_secret_filter"] } } };
  assert.equal(hire_isolation(check).ok, false);
  const missing = ["web_no_ssrf_guard", "not_verified"];
  check.checks.push({ item: "isolation", ok: false, missing });
  assert.deepEqual(hire_isolation(check), { ok: false, missing });
  check.checks[0].ok = true;
  assert.equal(hire_isolation(check).ok, false);
  check.checks[0].missing = [];
  assert.equal(hire_isolation(check).ok, true);
});

test("a loan copies the preset into an editable card and sends only its public configuration fields", () => {
  const profile = { adapter: "codex_cli", model: "other", executable: "local-path", api_key_ref: "secret", system_prompt: "private" };
  const preset = Object.freeze({ name: "Codex-review", label: "Reviewer", model: "review-model", effort: "high",
    service_tier: "priority", system_prompt: "Review changes", project_root: "local-path" });
  const card = hire_draft("Codex", profile, preset);
  const expected = { platform: "Codex", adapter: "codex_cli", label: "Reviewer", model: "review-model", effort: "high",
    service_tier: "priority", prompt: "Review changes" };
  assert.deepEqual(hire_member(card), expected);
  card.system_prompt = "Check tests";
  card.effort = "medium";
  assert.deepEqual(hire_member(card), { ...expected, effort: "medium", prompt: "Check tests" });
  assert.equal(preset.system_prompt, "Review changes");
});

test("switching presets on the same platform resets omitted choices and preserves an API's required model", () => {
  const profile = { adapter: "api", model: "api-default", effort: "high", service_tier: "priority", system_prompt: "private" };
  const preset = { name: "Qwen-review" };
  assert.deepEqual(hire_member(hire_draft("Qwen", profile, preset)), {
    platform: "Qwen", adapter: "api", label: "Qwen-review", model: "api-default", effort: "", service_tier: "",
  });
  assert.equal(hire_draft("Codex", { ...profile, adapter: "codex_cli" }, { name: "Codex-review" }).model, "");
});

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
