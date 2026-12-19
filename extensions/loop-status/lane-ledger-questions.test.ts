import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installLaneLedger } from "./lane-ledger.ts";
import { REFILL_COOLDOWN_MS } from "./refill-policy.ts";

test("lane-ledger bypasses waitingForUI only when loop-questions asyncOverlayOpen is true, and loop-pi:owner-input clears abort hold", () => {
  const runDir = mkdtempSync(join(tmpdir(), "lane-ledger-q-"));
  const prevRunDir = process.env.LOOP_PI_RUN_DIR;
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  process.env.LOOP_PI_RUN_DIR = runDir;
  delete process.env.PI_SUBAGENT_CHILD;
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-12-19T12:00:00Z") });
  try {
    writeFileSync(join(runDir, "status.json"), JSON.stringify({ runnable: 2 }));
    writeFileSync(join(runDir, "lane-control.json"), JSON.stringify({ target: { min: 1, max: 2 }, kick: 0 }));

    const handlers = new Map<string, Array<(e: unknown, c: ExtensionContext) => void>>();
    const bus = new Map<string, Array<(d: unknown) => void>>();
    const sent: Array<{ customType?: string; content?: string }> = [];
    let asyncOverlayOpen = false;

    const api = {
      on: (name: string, fn: (e: unknown, c: ExtensionContext) => void) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
        return () => {};
      },
      events: {
        on: (name: string, fn: (d: unknown) => void) => {
          const list = bus.get(name) ?? [];
          list.push(fn);
          bus.set(name, list);
          return () => {};
        },
        emit: (name: string, data: unknown) => {
          for (const fn of bus.get(name) ?? []) fn(data);
        },
      },
      appendEntry: () => {},
      sendMessage: (msg: { customType?: string; content?: string }) => {
        sent.push(msg);
      },
    } as unknown as ExtensionAPI;

    api.events.on("loop-questions:query", (data) => {
      (data as { reply?: (r: unknown) => void })?.reply?.(
        asyncOverlayOpen
          ? { pendingCount: 1, batchCount: 1, headline: "Q?", asyncOverlayOpen: true }
          : { pendingCount: 1, batchCount: 1, headline: "Q?", asyncOverlayOpen: false },
      );
    });

    installLaneLedger(api);

    const branch = [
      { type: "message", message: { role: "user", content: "start" } },
      { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } },
    ];
    const ctx = {
      cwd: runDir,
      mode: "tui",
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => join(runDir, "session.jsonl"),
        getSessionId: () => "sess-1",
        getEntries: () => branch,
        getBranch: () => branch,
      },
    } as unknown as ExtensionContext;

    const fire = (name: string, event: unknown = {}) => {
      for (const fn of handlers.get(name) ?? []) fn(event, ctx);
    };

    fire("session_start");
    // Open a non-async UI prompt (e.g. speed dialog or sync ask_user): poll must stay blocked.
    fire("ui_prompt_start");
    asyncOverlayOpen = false;
    mock.timers.tick(2_500);
    assert.equal(sent.length, 0, "non-async UI prompt must block automatic lane refill");

    // Async loop-questions overlay opens: poll bypasses waitingForUI and sends refill.
    asyncOverlayOpen = true;
    mock.timers.tick(2_500);
    assert.equal(sent.length, 1, "async question overlay must not stall lane refill");
    assert.equal(sent[0].customType, "loop-lane-refill");

    // Operator abort sets aborted=true; loop-pi:owner-input clears abort hold and re-arms refill.
    fire("ui_prompt_end");
    fire("agent_settled", { aborted: true });
    mock.timers.tick(REFILL_COOLDOWN_MS + 2_500);
    assert.equal(sent.length, 1, "abort must hold refills");

    api.events.emit("loop-pi:owner-input", { source: "loop-questions", batchId: "q-12345678" });
    fire("agent_before_settle", { outcome: "completed" });
    mock.timers.tick(REFILL_COOLDOWN_MS + 2_500);
    assert.equal(sent.length, 2, "loop-pi:owner-input clears abort hold and re-arms refill");

    fire("session_shutdown");
  } finally {
    mock.timers.reset();
    if (prevRunDir === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRunDir;
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChild;
    rmSync(runDir, { recursive: true, force: true });
  }
});
