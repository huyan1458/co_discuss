import assert from "node:assert/strict";
import test from "node:test";

import { cache_health, model_price, resolve_ttl } from "../frontend/cache-health.js";

const NOW = 1_800_000_000;
const usage = (context_used, ago) => ({ context_used, updated_at: NOW - ago });

test("TTL comes from the model family before the vendor prefix and the software", () => {
  assert.equal(resolve_ttl("openrouter/deepseek/deepseek-v4-pro", "claude", {}).seconds, 3600);
  assert.equal(resolve_ttl("google/claude-opus-5-5", "antigravity", {}).family, "claude");
  assert.equal(resolve_ttl("google/some-new-model", "claude", {}).seconds, 600);
  assert.equal(resolve_ttl("", "antigravity_cli", {}).seconds, 600);
  assert.equal(resolve_ttl("", "api", {}).seconds, 300);
  assert.equal(resolve_ttl("claude-opus-5-5", "claude", { claude: 60 }).seconds, 3600);
});

test("five states: disabled, running, warm, expiring, cold", () => {
  const claude = { model: "claude-opus-5-5", software: "claude", overrides: {} };
  assert.equal(cache_health(usage(3000, 10), claude, NOW).state, "disabled");
  assert.equal(cache_health({ context_used: 50000 }, claude, NOW).state, "disabled");
  assert.equal(cache_health(usage(50000, 9999), { ...claude, execution: { status: "started" } }, NOW).state, "running");
  assert.deepEqual([cache_health(usage(50000, 100), claude, NOW).state, cache_health(usage(50000, 100), claude, NOW).remaining], ["warm", 200]);
  // 5-minute TTL: expiring from min(60s, 75s) left.
  assert.equal(cache_health(usage(50000, 239), claude, NOW).state, "warm");
  assert.equal(cache_health(usage(50000, 240), claude, NOW).state, "expiring");
  assert.equal(cache_health(usage(50000, 300), claude, NOW).state, "cold");
  // The later of the usage report and the execution's end starts the countdown.
  assert.equal(cache_health(usage(50000, 400), { ...claude, execution: { status: "completed", finished_at: NOW - 30 } }, NOW).remaining, 270);
});

test("cold resend difference uses the input and cache-read rates; private names get no price", () => {
  const health = cache_health(usage(1_000_000, 10), { model: "claude-opus-5-5", software: "claude", overrides: {} }, NOW);
  assert.ok(Math.abs(health.extra_usd - 3.8) < 1e-9);
  assert.equal(health.large, true);
  for (const name of ["ollama/llama-4", "custom/gpt-6-sol", "<synthetic>", "unknown", "deepseek-v4-flash:free", ""]) assert.equal(model_price(name), null, name);
  assert.equal(cache_health(usage(50000, 10), { model: "custom/gpt-6-sol", software: "codex_cli", overrides: {} }, NOW).extra_usd, null);
});
