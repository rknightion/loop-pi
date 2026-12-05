import assert from "node:assert/strict";
import { test } from "node:test";

import { installLaneUsage, laneCost, splitModel, toUsageRecord } from "./lane-usage.ts";

const step = (over: Record<string, unknown> = {}) => ({
  index: 0,
  model: "openai/gpt-6.2-sol:medium",
  usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 4, cost: 0.12, turns: 3 },
  ...over,
});

function harness(seed: unknown[] = []) {
  const bus = new Map<string, ((data: unknown) => void)[]>();
  const entries: unknown[] = [...seed];
  const recorded: any[] = [];
  let stale = false;
  const pi = {
    on: () => undefined,
    events: { on: (name: string, fn: (data: unknown) => void) => bus.set(name, [...(bus.get(name) ?? []), fn]) },
    appendUsage: (record: any) => {
      if (stale) throw new Error("This extension instance is stale after session replacement");
      recorded.push(record);
      entries.push({ type: "usage", ...record });
    },
  };
  installLaneUsage(pi as never, () => ({ sessionManager: { getEntries: () => entries, getSessionFile: () => "/s/root.jsonl", getSessionId: () => "root-id" } }) as never);
  return {
    recorded,
    entries,
    complete: (data: unknown) => (bus.get("subagent:async-complete") ?? []).forEach((fn) => fn(data)),
    goStale: () => { stale = true; },
  };
}

test("model strings split on the first slash and lose a thinking suffix", () => {
  assert.deepEqual(splitModel("openai/gpt-6.2-sol:medium"), { provider: "openai", model: "gpt-6.2-sol" });
  assert.deepEqual(splitModel("openrouter/anthropic/claude-x"), { provider: "openrouter", model: "anthropic/claude-x" });
  assert.deepEqual(splitModel("ollama/llama3:8b"), { provider: "ollama", model: "llama3:8b" });
  assert.deepEqual(splitModel(undefined), { provider: "unknown", model: "unknown" });
});

test("a step's usage converts to a pi usage record with the cost as the total", () => {
  assert.deepEqual(toUsageRecord("r1", step({ index: 2 }), 0), {
    kind: "subagent",
    provider: "openai",
    model: "gpt-6.2-sol",
    usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 4, totalTokens: 154, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.12 } },
    note: "run r1 step 2",
  });
  assert.equal(toUsageRecord("r1", { index: 0, model: "a/b" }, 0), null);
});

test("each result with usage is recorded once, and a repeated run is not", () => {
  const h = harness();
  h.complete({ runId: "r1", results: [step(), step({ index: 1, usage: undefined }), step({ index: 2, model: "x/y" })] });
  h.complete({ runId: "r1", results: [step(), step({ index: 2, model: "x/y" })] });
  assert.deepEqual(h.recorded.map((r) => r.note), ["run r1 step 0", "run r1 step 2"]);
  assert.equal(laneCost(h.entries), 0.24);
});

test("entries already in the session (a resume) are not recorded again", () => {
  const h = harness([{ type: "usage", kind: "subagent", note: "run r1 step 0", usage: { cost: { total: 0.12 } } }]);
  h.complete({ runId: "r1", results: [step()] });
  assert.deepEqual(h.recorded, []);
});

test("payloads without results or usage record nothing, and a stale pi's throw is ignored", () => {
  const h = harness();
  h.complete({ runId: "r1", triggerTurn: false, results: [] });
  h.complete({ runId: "r2" });
  h.complete(null);
  assert.deepEqual(h.recorded, []);
  h.goStale();
  assert.doesNotThrow(() => h.complete({ runId: "r3", results: [step()] }));
});

test("a completion owned by another session is not recorded", () => {
  const h = harness();
  h.complete({ runId: "r1", sessionId: "/s/other.jsonl", results: [step()] });
  h.complete({ runId: "r2", sessionId: "/s/root.jsonl", results: [step()] });
  h.complete({ runId: "r3", sessionId: "root-id", results: [step()] });
  assert.deepEqual(h.recorded.map((r) => r.note), ["run r2 step 0", "run r3 step 0"]);
});

test("laneCost counts only subagent usage entries", () => {
  const cost = (kind: string, total: number) => ({ type: "usage", kind, usage: { cost: { total } } });
  assert.equal(laneCost([cost("subagent", 0.5), cost("cache_warm", 9), { type: "message" }, cost("subagent", 0.25)]), 0.75);
  assert.equal(laneCost(undefined), 0);
});
