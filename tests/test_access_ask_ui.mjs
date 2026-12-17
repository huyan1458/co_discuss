import assert from "node:assert/strict";
import test from "node:test";
import { access_choice_checked, access_choices, asks_on_exceed } from "../frontend/member-actions.js";
import { adapter_capabilities } from "../runner/adapters/profiles.mjs";

// Plan 权限模型重构与平台内批准 §4.4: the two ask items open only where the software declares them (`capabilities.ask`).
test("ask items follow the software's declaration and are left out for presets", () => {
  for (const adapter of ["claude", "codex_cli"]) {
    const asks = adapter_capabilities(adapter).ask || [];
    const items = access_choices(adapter);
    for (const level of ["read", "write"]) {
      const item = items.find((option) => option.key === `${level}:ask`);
      assert.ok(item, `${adapter} offers ${level}:ask`);
      assert.deepEqual([item.base, item.ask], [level, true]);
      assert.equal(item.disabled, !asks.includes(level), `${adapter} ${level}:ask follows capabilities.ask`);
    }
    assert.equal(access_choices(adapter, "", "", { ask: false }).some((option) => option.ask), false);
  }
});

test("a choice is checked only by its own level and ask flag", () => {
  const [read, read_ask] = access_choices("claude");
  assert.equal(access_choice_checked(read, "read", false), true);
  assert.equal(access_choice_checked(read, "read", true), false);
  assert.equal(access_choice_checked(read_ask, "read", true), true);
  assert.equal(access_choice_checked(read_ask, "read", undefined), false);
});

test("a new-room card shows the template's default ask unless the member chose for itself", () => {
  assert.equal(asks_on_exceed({ adapter: "claude" }, "write", true), true);
  assert.equal(asks_on_exceed({ adapter: "claude", ask_on_exceed: false }, "write", true), false);
  assert.equal(asks_on_exceed({ adapter: "codex_cli" }, "write", true), (adapter_capabilities("codex_cli").ask || []).includes("write"));
  assert.equal(asks_on_exceed({ adapter: "claude" }, "full", true), false);
  assert.equal(asks_on_exceed({ adapter: "claude" }, "write", false), false);
});
