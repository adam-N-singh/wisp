import assert from "node:assert/strict";
import { test } from "node:test";
import { contextWindow, lookupWindow, WINDOWS } from "../../src/box/models/windows";
import { DEFAULT_MODELS, PROVIDER_IDS } from "../../src/shared/model";

test("an override wins over the table", () => {
  assert.equal(contextWindow({ provider: "custom", model: "local-llm" }, { "custom:local-llm": 32_000 }), 32_000);
});

test("a provider-wide override covers every model of that provider, after an exact one", () => {
  const overrides = { "custom:*": 64_000, "custom:local-llm": 32_000 };
  assert.equal(contextWindow({ provider: "custom", model: "other-llm" }, overrides), 64_000);
  assert.equal(contextWindow({ provider: "custom", model: "local-llm" }, overrides), 32_000);
  assert.equal(contextWindow({ provider: "xai", model: "grok-4.5" }, overrides), 500_000, "another provider keeps its table row");
});

test("an unknown model gets the default", () => {
  assert.equal(contextWindow({ provider: "custom", model: "never-heard-of-it" }), 128_000);
});

test("the longest prefix wins", () => {
  // Add two rows for one provider to the table under test via the exported helper below.
  assert.equal(lookupWindow([["openai", "gpt", 100], ["openai", "gpt-big", 900]], { provider: "openai", model: "gpt-big-1" }), 900);
});

test("every default model has a table row", () => {
  for (const provider of PROVIDER_IDS) {
    if (provider === "mock" || provider === "custom" || provider === "claude-code") continue;
    assert.notEqual(lookupWindow(WINDOWS, { provider, model: DEFAULT_MODELS[provider] }), null, provider);
  }
});

test("a prefix matches the whole id, or up to a dash", () => {
  assert.equal(lookupWindow(WINDOWS, { provider: "xai", model: "grok-4.5" }), 500_000);
  assert.equal(lookupWindow(WINDOWS, { provider: "xai", model: "grok-4.5-latest" }), 500_000);
  assert.equal(lookupWindow(WINDOWS, { provider: "xai", model: "grok-4.50" }), null, "another model, not a snapshot of grok-4.5");
  assert.equal(lookupWindow([["openai", "gpt", 100]], { provider: "openai", model: "gpt5" }), null);
});
