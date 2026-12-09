// After a reload the root's panel counts and lists its lanes from the run index, and a lane whose
// completion event arrived is not listed again while its status.json still says running.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import loopStatus from "./index.ts";

scrubCallerProcessEnv();

test("after a reload the panel lists its lanes from the run index, and a completed one is not re-added", async () => {
  const temp = mkdtempSync(join(tmpdir(), "loop-status-reload-"));
  const runs = join(temp, "async-subagent-runs");
  const sessionFile = join(temp, "sessions", "root.jsonl");
  mkdirSync(join(runs, "run-live-0001"), { recursive: true });
  mkdirSync(join(runs, ".active-runs"), { recursive: true });
  writeFileSync(join(runs, "run-live-0001", "status.json"), JSON.stringify({ runId: "run-live-0001", state: "running", sessionId: sessionFile, steps: [{ agent: "worker" }] }));
  writeFileSync(join(runs, ".active-runs", "run-live-0001"), "");
  const previous = process.env.PI_SUBAGENTS_TEMP_ROOT;
  process.env.PI_SUBAGENTS_TEMP_ROOT = temp;
  try {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const bus = new Map<string, ((data: unknown) => void)[]>();
    const api = {
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void handlers.set(event, handler),
      registerCommand: () => undefined,
      events: {
        on: (name: string, handler: (data: unknown) => void) => {
          bus.set(name, [...(bus.get(name) ?? []), handler]);
          return () => undefined;
        },
        emit: (name: string, data: unknown) => (bus.get(name) ?? []).forEach((handler) => handler(data)),
      },
    };
    api.events.on("loop-continuation:query-launch", (data) => (data as { reply: (r: unknown) => void }).reply({ reportPath: join(temp, "codex", "closeout-x-loop1.md") }));
    const panels: string[] = [];
    loopStatus(api as never);
    const ctx = {
      cwd: temp,
      hasUI: true,
      ui: { setStatus: () => undefined, setWidget: (_key: string, lines: string[] | undefined) => void panels.push((lines ?? []).join("\n")) },
      sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "root", getEntries: () => [], getHeader: () => ({}) },
    };
    // A resumed session: the lane was launched before the reload, so no launch event arrives.
    handlers.get("session_start")!({ type: "session_start", reason: "resume" }, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(panels.at(-1) ?? "", /lanes\s+1 /, String(panels.at(-1)));
    assert.match(panels.at(-1) ?? "", /worker/);

    // The lane's completion arrives while its status.json still says running.
    api.events.emit("subagent:async-complete", { runId: "run-live-0001" });
    api.events.emit("subagent:jobs-changed", { version: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.doesNotMatch(panels.at(-1) ?? "", /worker/, "not listed again");
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});
