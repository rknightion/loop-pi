import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowedModel, modelFamilyConfig, refusedPayload, subagentModelOverrides, subagentOverrideBlock, takesServiceTier, ultrafastModel } from "./model-family.ts";

test("only the four exact family members on openai are allowed", () => {
  for (const id of ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.3-astra", "gpt-6-luna"]) assert.ok(isAllowedModel("openai", id), id);
  for (const id of [
    "gpt-6-luna-extra",
    "gpt-6-sol",
    "gpt-5.6-sol",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-60",
    "gpt-6-sol-x/../gpt-5",
    "gpt-6.1",
    "gpt-6..1-sol",
    "gpt-6.3-astra-x",
  ]) {
    assert.ok(!isAllowedModel("openai", id), id);
  }
  assert.ok(!isAllowedModel("amazon-bedrock", "global.openai.gpt-6-sol"));
  assert.ok(isAllowedModel("faux", "faux-1"), "test-only provider");
});

test("Luna is allowed for a pinned scout but still cannot override a dispatch", () => {
  const defaults = modelFamilyConfig({});
  assert.deepEqual(defaults.members, ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.3-astra", "gpt-6-luna"]);
  const model = { provider: "openai", id: "gpt-6-luna" };
  assert.equal(refusedPayload(model, { model: model.id }), undefined);
  assert.ok(subagentOverrideBlock({ agent: "scout", model: model.id })?.block);
  assert.ok(!isAllowedModel("other", model.id));
  const narrowed = modelFamilyConfig({ loopPi: { modelFamily: { pattern: "^gpt-6\\.2-sol$" } } });
  assert.deepEqual(refusedPayload(model, { model: model.id }, narrowed), { model: "loop-pi-refused:gpt-6-luna" });
});

test("any subagent model override is found wherever it sits: agent files pin the route", () => {
  assert.deepEqual(subagentModelOverrides({ agent: "worker", task: "x" }), []);
  assert.deepEqual(subagentModelOverrides({ model: "openai/gpt-6.3-astra:max" }), ["openai/gpt-6.3-astra:max"]);
  assert.deepEqual(
    subagentModelOverrides({ tasks: [{ agent: "a", model: "openai/gpt-5.6-luna" }], chain: [{ model: { id: "gpt-5.5" } }] }),
    ["openai/gpt-5.6-luna", '{"id":"gpt-5.5"}'],
  );
});

test("a request for a model outside the family is sent under a model name the provider rejects", () => {
  assert.equal(refusedPayload({ provider: "openai", id: "gpt-6.3-astra" }, { model: "gpt-6.3-astra" }), undefined);
  assert.deepEqual(refusedPayload({ provider: "openai", id: "gpt-5.6-sol" }, { model: "gpt-5.6-sol", input: [] }), {
    model: "loop-pi-refused:gpt-5.6-sol",
    input: [],
  });
});

test("a subagent call may not shorten or reset a run deadline: agent files pin it", () => {
  assert.equal(subagentOverrideBlock({ agent: "scout", task: "x" }), undefined);
  // A host acceptance gate's own timeout is not a run deadline.
  assert.equal(subagentOverrideBlock({ agent: "scout", acceptance: { command: "just test", timeoutMs: 600000 } }), undefined);
  for (const input of [
    { agent: "scout", task: "x", timeoutMs: 1500000 },
    { agent: "scout", maxRuntimeMs: 900000 },
    { tasks: [{ agent: "scout", task: "x", timeoutMs: 1800000 }] },
  ]) {
    assert.match(subagentOverrideBlock(input)?.reason ?? "", /run deadline/, JSON.stringify(input));
  }
  assert.match(subagentOverrideBlock({ agent: "scout", model: "gpt-6.3-astra" })?.reason ?? "", /model override/);
  assert.equal(subagentOverrideBlock({ agent: "scout", task: "x" }), undefined);
  for (const model of ["openai/gpt-6.2-sol:medium", "openai/gpt-6.1-terra:high", "openai/gpt-6.3-astra:high"]) {
    assert.match(subagentOverrideBlock({ agent: "scout", model })?.reason ?? "", /model override/);
  }
});

test("the family and the fallback route come from settings loopPi, defaulting to gpt-6 on openai", () => {
  const defaults = modelFamilyConfig({});
  assert.deepEqual(defaults, modelFamilyConfig({ loopPi: {} }));
  assert.equal(defaults.name, "gpt-6");
  assert.deepEqual(defaults.fallback, { provider: "openai", id: "gpt-6.2-sol" });
  // An overlay can pin the routed models exactly, so gpt-6-sol is refused.
  const pinned = modelFamilyConfig({ loopPi: { modelFamily: { pattern: "^(gpt-6\\.2-sol|gpt-6\\.1-terra|gpt-6\\.3-astra)$" } } });
  assert.ok(isAllowedModel("openai", "gpt-6.2-sol", pinned) && isAllowedModel("openai", "gpt-6.1-terra", pinned) && !isAllowedModel("openai", "gpt-6-sol", pinned));
  // A pattern-only overlay reports only the default members its pattern admits.
  const narrowed = modelFamilyConfig({ loopPi: { modelFamily: { pattern: "^(gpt-6\\.2-sol|gpt-6\\.3-astra)$" } } });
  assert.deepEqual(narrowed.members, ["gpt-6.2-sol", "gpt-6.3-astra"]);
  const foreign = modelFamilyConfig({ loopPi: { modelFamily: { pattern: "^other-1$" } } });
  assert.deepEqual(foreign.members, []);
  assert.match(subagentOverrideBlock({ agent: "a", model: "x" }, foreign)?.reason ?? "", /family route \(\^other-1\$\)/);
  const custom = modelFamilyConfig({
    loopPi: {
      modelFamily: { provider: "example", pattern: "^model-7(-[a-z]+)+$", name: "model-7", members: ["model-7-large"] },
      rootRoute: { provider: "example", model: "model-7-large", thinking: "high" },
    },
  });
  assert.ok(isAllowedModel("example", "model-7-large", custom));
  assert.ok(!isAllowedModel("openai", "gpt-6-sol", custom));
  assert.ok(isAllowedModel("faux", "faux-1", custom), "test-only provider");
  assert.deepEqual(custom.fallback, { provider: "example", id: "model-7-large" });
  assert.equal(refusedPayload({ provider: "openai", id: "gpt-6-sol" }, { model: "gpt-6-sol" }, custom) !== undefined, true);
  assert.match(subagentOverrideBlock({ agent: "a", model: "x" }, custom)?.reason ?? "", /model-7 family route \(model-7-large\)/);
  // A pattern that does not compile is not a way to open the guard: the defaults apply.
  assert.deepEqual(modelFamilyConfig({ loopPi: { modelFamily: { provider: "example", pattern: "(" } } }), defaults);
});

test("an also entry names the Ultrafast model for its own models only, and a malformed map closes the guard to the defaults", () => {
  const route = { provider: "gateway", pattern: "^open-(large|small)$", serviceTier: false };
  const family = (ultrafast: unknown) => modelFamilyConfig({ loopPi: { modelFamily: { also: [{ ...route, ultrafast }] } } });
  const config = family({ "open-large": "open-large-quick" });
  assert.equal(ultrafastModel("gateway", "open-large", config), "open-large-quick");
  for (const [provider, model] of [["gateway", "open-small"], ["openai", "open-large"], ["gateway", "loop-pi-refused:open-large"], ["gateway", "constructor"], ["gateway", undefined]] as const) {
    assert.equal(ultrafastModel(provider, model, config), undefined, `${provider}/${model}`);
  }
  const broad = modelFamilyConfig({ loopPi: { modelFamily: { also: [{ ...route, pattern: "^open-", ultrafast: { "open-large": "open-large-quick" } }] } } });
  for (const family of [config, broad]) {
    assert.ok(isAllowedModel("gateway", "open-large", family));
    assert.ok(!isAllowedModel("gateway", "open-large-quick", family), "the Ultrafast name is not a model to select");
  }
  for (const bad of [{}, [], "x", { "open-other": "x" }, { "open-large": "" }, { "open-large": 1 }]) {
    assert.deepEqual(family(bad), modelFamilyConfig({}), JSON.stringify(bad));
  }
});

test("also admits named models on other providers, each pattern only on its own provider", () => {
  const also = [{ provider: "gateway", pattern: "^(open-large|open-small)$", members: ["open-large", "open-small"], serviceTier: false }];
  const mixed = modelFamilyConfig({
    loopPi: { modelFamily: { name: "mixed", also }, rootRoute: { provider: "gateway", model: "open-large", thinking: "high" } },
  });
  assert.ok(isAllowedModel("gateway", "open-large", mixed) && isAllowedModel("openai", "gpt-6.3-astra", mixed));
  assert.ok(!isAllowedModel("gateway", "gpt-6.3-astra", mixed), "the OpenAI pattern does not open the other provider");
  assert.ok(!isAllowedModel("openai", "open-large", mixed) && !isAllowedModel("gateway", "open-other", mixed));
  assert.equal(refusedPayload({ provider: "gateway", id: "open-small" }, { model: "open-small" }, mixed), undefined);
  assert.deepEqual(refusedPayload({ provider: "gateway", id: "x" }, { model: "x" }, mixed), { model: "loop-pi-refused:x" });
  assert.deepEqual(mixed.fallback, { provider: "gateway", id: "open-large" });
  assert.match(subagentOverrideBlock({ agent: "a", model: "x" }, mixed)?.reason ?? "", /mixed family route \(gpt-6\.2-sol, .*open-large, open-small\)/);
  assert.ok(!takesServiceTier("gateway", mixed) && takesServiceTier("openai", mixed) && takesServiceTier(undefined, mixed));
  // A malformed entry is not a way to open the guard: the defaults apply.
  const defaults = modelFamilyConfig({});
  for (const bad of [{}, [{ provider: "gateway" }], [{ pattern: ".*" }], [{ provider: "gateway", pattern: "(" }], [null]]) {
    assert.deepEqual(modelFamilyConfig({ loopPi: { modelFamily: { name: "mixed", also: bad } } }), defaults, JSON.stringify(bad));
  }
});
