// The lane side of the speed seam: loop-guard/lane.ts reads the run's speed before every request, from
// the run dir the root bound, so a /speed change reaches a running lane at its next request.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import lane from "../loop-guard/lane.ts";
import { GUARD_NAMESPACE } from "../loop-guard/push-grant.ts";
import { writeSpeed } from "./tier.ts";

scrubCallerProcessEnv();

const runDir = mkdtempSync(join(tmpdir(), "speed-lane-"));
after(() => rmSync(runDir, { recursive: true, force: true }));

function loadLane(): ((event: any, ctx: any) => unknown)[] {
  const saved = { b: process.env.PI_SUBAGENT_EXTENSION_BINDINGS, r: process.env.LOOP_PI_RUN_DIR };
  process.env.PI_SUBAGENT_EXTENSION_BINDINGS = JSON.stringify({ [GUARD_NAMESPACE]: { agent: "worker", runDir } });
  delete process.env.LOOP_PI_RUN_DIR;
  const handlers: [string, (event: any, ctx: any) => unknown][] = [];
  const noop = () => undefined;
  const pi = new Proxy({}, {
    get: (_t, key) => key === "on" ? (name: string, h: any) => handlers.push([name, h])
      : key === "events" ? new Proxy({}, { get: () => noop }) : noop,
  });
  try {
    lane(pi as never);
  } finally {
    if (saved.b === undefined) delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS; else process.env.PI_SUBAGENT_EXTENSION_BINDINGS = saved.b;
    if (saved.r !== undefined) process.env.LOOP_PI_RUN_DIR = saved.r;
  }
  return handlers.filter(([name]) => name === "before_provider_request").map(([, h]) => h);
}

test("a lane asks for the run's lane tier at every request, and follows a change", () => {
  const hooks = loadLane();
  assert.ok(hooks.length >= 1);
  const ctx = { model: { provider: "openai", id: "gpt-6.2-sol" } };
  const send = () => hooks.reduce<unknown>((payload, h) => h({ payload }, ctx) ?? payload, { model: "gpt-6.2-sol", input: [] });
  assert.deepEqual(send(), { model: "gpt-6.2-sol", input: [] }, "no speed file: unchanged");
  writeSpeed(runDir, { root: "standard", lanes: "fast" });
  assert.deepEqual(send(), { model: "gpt-6.2-sol", input: [], service_tier: "priority" });
  writeSpeed(runDir, { root: "fast", lanes: "ultrafast" });
  assert.deepEqual(send(), { model: "gpt-6.2-sol", input: [], service_tier: "ultrafast" });
  writeSpeed(runDir, { root: "ultrafast", lanes: "standard" });
  assert.deepEqual(send(), { model: "gpt-6.2-sol", input: [] }, "the root's tier never reaches a lane");
});
