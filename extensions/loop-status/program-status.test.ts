// The root's program status (program-status.ts): the quiet decision table, the wrap on pi's
// terminal and the child records. The real path through an interactive pi on a pseudo-terminal is
// proved in program-status.e2e.test.ts; this pins every row and the seams in the pinned pi it relies on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import type { ProgramStatus } from "@earendil-works/pi-tui";

scrubCallerProcessEnv();
import { captureTui, childId, formatChildStatus, loopProgramStatus, REBUILD_HOLD_MS, wrapProgramStatus } from "./program-status.ts";
import { RESUME_RECHECK_GRACE_MS, waitingNote, type LoopFacts } from "./status.ts";
import loopStatus from "./index.ts";

const idle: LoopFacts = { armed: true, closed: false, lanes: 0, nested: 0, timers: [], watchers: [], resumeDueAt: null };
const unarmed: LoopFacts = { ...idle, armed: false };
const done: ProgramStatus = { state: "done", app: "pi", message: "session" };
const error: ProgramStatus = { state: "error", app: "pi", message: "fetch failed" };
const blocked: ProgramStatus = { state: "blocked", kind: "question", app: "pi", message: "Speed for the root" };
const inAnHour = new Date(Date.now() + 3_600_000).toISOString();

test("a resting done becomes working while the loop waits on anything, for both v3 (armed) and v5 (unarmed)", () => {
  const cases: [string, Partial<LoopFacts>, RegExp][] = [
    ["a lane (armed)", { armed: true, lanes: 1 }, /^Loop waiting on 1 lane$/],
    ["a lane (unarmed v5)", { armed: false, lanes: 3 }, /^Loop waiting on 3 lanes$/],
    ["lanes with nested runs", { armed: false, lanes: 2, nested: 3 }, /^Loop waiting on 2 lanes \(\+3 nested\)$/],
    ["only nested runs", { armed: false, nested: 1 }, /^Loop waiting on 1 nested run$/],
    ["a timer (unarmed v5)", { armed: false, timers: [{ at: inAnHour }] }, /^Loop waiting on 1 timer, next \d\d:\d\d$/],
    ["a watcher with a deadline", { armed: false, watchers: [{ deadline: inAnHour }] }, /^Loop waiting on 1 watcher, next \d\d:\d\d$/],
    ["a watcher without one", { armed: false, watchers: [{}] }, /^Loop waiting on 1 watcher$/],
  ];
  for (const [label, facts, message] of cases) {
    const out = loopProgramStatus(done, { ...idle, ...facts });
    assert.equal(out.state, "working", label);
    assert.equal(out.app, "pi", label);
    assert.match(String(out.message), message, label);
  }
});

test("done, error and blocked never pass through: resting with nothing pending or closed becomes idle", () => {
  for (const raw of [done, error, blocked, { state: "idle", app: "pi" } as ProgramStatus]) {
    assert.deepEqual(loopProgramStatus(raw, idle), { state: "idle", app: "pi" }, `${raw.state} idle`);
    assert.deepEqual(loopProgramStatus(raw, unarmed), { state: "idle", app: "pi" }, `${raw.state} unarmed`);
    assert.deepEqual(loopProgramStatus(raw, { ...idle, closed: true, lanes: 2 }), { state: "idle", app: "pi" }, `${raw.state} closed`);
  }
  // Without an app name, app is omitted.
  assert.deepEqual(loopProgramStatus({ state: "done" }, idle), { state: "idle" });
});

test("an error, done, blocked or idle becomes working while an automatic resume is due, and idle once stale", () => {
  const due = Date.now() + 60_000;
  const stale = Date.now() - RESUME_RECHECK_GRACE_MS - 1;
  for (const raw of [error, done, blocked, { state: "idle", app: "pi" } as ProgramStatus]) {
    const out = loopProgramStatus(raw, { ...unarmed, resumeDueAt: due });
    assert.equal(out.state, "working", raw.state);
    assert.match(String(out.message), /^Loop retrying at \d\d:\d\d$/);
    assert.deepEqual(loopProgramStatus(raw, { ...unarmed, resumeDueAt: stale }), { state: "idle", app: "pi" }, `${raw.state}: stale resume becomes idle`);
  }
});

test("working and clear pass through unchanged; blocked with live lanes stays working", () => {
  assert.deepEqual(loopProgramStatus({ state: "working", app: "pi" }, idle), { state: "working", app: "pi" });
  assert.deepEqual(loopProgramStatus({ state: "clear" }, { ...idle, lanes: 2 }), { state: "clear" });
  const out = loopProgramStatus(blocked, { ...unarmed, lanes: 2 });
  assert.equal(out.state, "working");
  assert.equal(out.message, "Loop waiting on 2 lanes");
  assert.equal(waitingNote(idle), null);
});

function fakeTerminal(supported = true, prior?: ProgramStatus) {
  const reports: ProgramStatus[] = [];
  const writes: string[] = [];
  const terminal = {
    programStatus: prior,
    programStatusSupported: supported,
    setProgramStatus: (status: ProgramStatus) => {
      terminal.programStatus = status.state === "clear" ? undefined : status;
      reports.push(status);
    },
    writeProgramStatus: () => void writes.push("<root>"),
    write: (data: string) => void writes.push(data),
  };
  return { terminal, reports, writes };
}

test("the wrap suppresses done/error/blocked, keeps working while waiting, and falls back to idle if facts throw", () => {
  const { terminal, reports } = fakeTerminal();
  let facts: LoopFacts | null = { ...unarmed, lanes: 1 };
  wrapProgramStatus({ terminal } as never, () => {
    if (!facts) throw new Error("boom");
    return facts;
  });
  terminal.setProgramStatus({ state: "working", app: "pi" });
  terminal.setProgramStatus(done);
  assert.deepEqual(reports.map((r) => r.state), ["working", "working"]);
  assert.equal(reports[1].message, "Loop waiting on 1 lane");
  facts = { ...unarmed };
  terminal.setProgramStatus(done);
  assert.deepEqual(reports.at(-1), { state: "idle", app: "pi" });
  terminal.setProgramStatus(error);
  assert.equal(reports.length, 3, "deduplicates repeated idle");
  facts = null;
  terminal.setProgramStatus(blocked);
  assert.equal(reports.length, 3, "fact error degrades to idle, never leaks blocked");
  terminal.setProgramStatus({ state: "working", app: "pi" });
  terminal.setProgramStatus(done);
  assert.deepEqual(reports.at(-1), { state: "idle", app: "pi" }, "fact error after working falls back to idle");
});

test("wrapProgramStatus sanitizes a pre-wrap buffered blocked/done/error status immediately on attach, without duplicating idle", () => {
  const { terminal, reports } = fakeTerminal(false, blocked);
  wrapProgramStatus({ terminal } as never, () => unarmed);
  assert.deepEqual(reports, [{ state: "idle", app: "pi" }]);
  assert.deepEqual(terminal.programStatus, { state: "idle", app: "pi" });

  const alreadyIdle = fakeTerminal(true, { state: "idle", app: "pi" });
  wrapProgramStatus({ terminal: alreadyIdle.terminal } as never, () => unarmed);
  assert.deepEqual(alreadyIdle.reports, [], "an already-idle buffered status is adopted without re-writing");
});

test("refresh sends a new working note immediately, holds leaving working for REBUILD_HOLD_MS, and cancels when pi reports", async () => {
  const { terminal, reports } = fakeTerminal();
  let facts: LoopFacts = { ...unarmed, lanes: 2 };
  const wrapper = wrapProgramStatus({ terminal } as never, () => facts)!;
  terminal.setProgramStatus(done);
  assert.equal(reports.at(-1)?.message, "Loop waiting on 2 lanes");

  facts = { ...unarmed, lanes: 1 };
  wrapper.refresh();
  assert.equal(reports.at(-1)?.message, "Loop waiting on 1 lane", "updated working note sent immediately");

  facts = { ...unarmed, lanes: 0 };
  wrapper.refresh();
  assert.equal(reports.at(-1)?.state, "working", "leaving working is held");

  // If pi starts a new turn before the hold expires, the pending idle is cancelled.
  terminal.setProgramStatus({ state: "working", app: "pi" });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(reports.at(-1)?.state, "working");
  assert.equal(REBUILD_HOLD_MS, 3_000);
});

test("refresh arms the due-resume recheck when a retry is scheduled after agent_settled", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  const { terminal, reports } = fakeTerminal();
  let facts: LoopFacts = { ...unarmed };
  const wrapper = wrapProgramStatus({ terminal } as never, () => facts)!;
  terminal.setProgramStatus(error);
  assert.deepEqual(reports.at(-1), { state: "idle", app: "pi" });

  // Recovery schedules a resume after agent_settled and triggers refresh() via resume-changed.
  facts = { ...unarmed, resumeDueAt: Date.now() + 10_000 };
  wrapper.refresh();
  assert.equal(reports.at(-1)?.state, "working");
  assert.match(String(reports.at(-1)?.message), /^Loop retrying at \d\d:\d\d$/);

  // If the resume never starts a turn, the armed recheck transitions back to idle once stale.
  t.mock.timers.tick(10_000 + RESUME_RECHECK_GRACE_MS);
  assert.deepEqual(reports.at(-1), { state: "idle", app: "pi" });
});

test("child records mark running lanes as working, clear ended lanes, and resend after writeProgramStatus", () => {
  const { terminal, writes } = fakeTerminal();
  const wrapper = wrapProgramStatus({ terminal } as never, () => unarmed)!;
  wrapper.laneStarted("run-a", "worker");
  wrapper.laneStarted("run-a", "worker");
  wrapper.laneEnded("run-a");
  wrapper.laneEnded("run-a");
  wrapper.syncLanes(new Map([["run-b", "reviewer"], ["run-c", "scout"]]));
  wrapper.clearLanes();
  assert.deepEqual(writes, [
    formatChildStatus("run-a", "working", "worker"),
    formatChildStatus("run-a", "clear"),
    formatChildStatus("run-b", "working", "reviewer"),
    formatChildStatus("run-c", "working", "scout"),
    formatChildStatus("run-b", "clear"),
    formatChildStatus("run-c", "clear"),
  ]);
  assert.equal(writes.some((w) => w.includes("state=done")), false, "an ended lane is cleared, never left as an unread done");
  assert.equal(writes[0], `\x1b]7501;id=run-a:state=working:title=${Buffer.from("worker").toString("base64")}\x1b\\`);

  const quiet = fakeTerminal(false);
  const silent = wrapProgramStatus({ terminal: quiet.terminal } as never, () => unarmed)!;
  silent.laneStarted("run-a", "worker");
  assert.deepEqual(quiet.writes, []);
  // Support confirmed later, or a restart after a suspend: pi-tui re-sends its root report, and the lanes follow.
  quiet.terminal.programStatusSupported = true;
  quiet.terminal.writeProgramStatus();
  assert.deepEqual(quiet.writes, ["<root>", formatChildStatus("run-a", "working", "worker")]);
});

test("child ids fit the protocol's one-segment grammar and stay stable", () => {
  assert.equal(childId("run-a"), "run-a");
  const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const id = childId(uuid);
  assert.match(id, /^[A-Za-z0-9_.+-]{1,32}$/);
  assert.equal(childId(uuid), id);
  assert.notEqual(childId(uuid.replace(/e$/, "f")), id);
  assert.match(childId("a/b:c"), /^[A-Za-z0-9_.+-]{1,32}$/);
});

test("captureTui keeps the TUI a widget factory receives and removes the widget; a mode that ignores factories gives none", () => {
  const calls: [string, unknown][] = [];
  const tui = { terminal: {} };
  const interactive = {
    setWidget: (key: string, content: unknown) => {
      calls.push([key, content]);
      if (typeof content === "function") (content as (t: unknown) => unknown)(tui);
    },
  };
  assert.equal(captureTui(interactive), tui);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][1], undefined, "the widget is removed in the same call");
  assert.equal(captureTui({ setWidget: () => {} }), null);
});

test("after a reload an unarmed v5 root counts and lists its lanes from the run index, and a completed one is not re-added", async () => {
  const temp = mkdtempSync(join(tmpdir(), "loop-status-program-"));
  const runs = join(temp, "async-subagent-runs");
  const sessionFile = join(temp, "sessions", "root.jsonl");
  const writeRun = (id: string, state: string) => {
    mkdirSync(join(runs, id), { recursive: true });
    mkdirSync(join(runs, ".active-runs"), { recursive: true });
    writeFileSync(join(runs, id, "status.json"), JSON.stringify({ runId: id, state, sessionId: sessionFile, steps: [{ agent: "worker" }] }));
    writeFileSync(join(runs, ".active-runs", id), "");
  };
  writeRun("run-live-0001", "running");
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
    const { terminal, reports, writes } = fakeTerminal();
    loopStatus(api as never);
    const ctx = {
      cwd: temp,
      hasUI: true,
      ui: {
        setStatus: () => undefined,
        setWidget: (_key: string, content: unknown) => {
          if (typeof content === "function") (content as (tui: unknown) => unknown)({ terminal });
        },
      },
      sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "root", getEntries: () => [], getHeader: () => ({}) },
    };
    // A resumed v5 session (no v3 query-launch reply): the lane was launched before the reload.
    handlers.get("session_start")!({ type: "session_start", reason: "resume" }, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [formatChildStatus("run-live-0001", "working", "worker")]);
    terminal.setProgramStatus(done);
    assert.equal(reports.at(-1)?.state, "working");
    assert.equal(reports.at(-1)?.message, "Loop waiting on 1 lane");

    // The lane's completion arrives while its status.json still says running.
    api.events.emit("subagent:async-complete", { runId: "run-live-0001" });
    api.events.emit("subagent:jobs-changed", { version: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes.slice(1), [formatChildStatus("run-live-0001", "clear")], "cleared once, never re-added");
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("the pinned pi reports through ui.terminal.setProgramStatus and hands widget factories its TUI", () => {
  const dist = new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/", import.meta.url);
  const mode = readFileSync(new URL("interactive-mode.js", dist), "utf8");
  assert.match(mode, /new ProgramStatusReporter\(\(\) => this\.ui\.terminal,/);
  assert.match(mode, /component = content\(this\.ui, theme\);/);
  const reporter = readFileSync(new URL("program-status-reporter.js", dist), "utf8");
  assert.match(reporter, /this\.getTerminal\(\)\.setProgramStatus\(status\)/);
  assert.match(reporter, /case "agent_settled":[\s\S]*?this\.restingStatus = event\.aborted \? \{ state: "idle" \} : this\.runResult;/);
  const terminal = readFileSync(new URL("../../node_modules/@earendil-works/pi-tui/dist/terminal.js", import.meta.url), "utf8");
  assert.match(terminal, /programStatusSupported = false;/);
  assert.match(terminal, /this\.programStatusSupported = true;\s*this\.writeProgramStatus\(\);/, "support confirmation re-sends through writeProgramStatus");
  assert.match(terminal, /process\.stdout\.write\(`\$\{KITTY_KEYBOARD_PROTOCOL_QUERY\}\$\{programStatusQuery\}\$\{DEVICE_ATTRIBUTES_QUERY\}`\);\s*this\.writeProgramStatus\(\);/, "start re-sends through writeProgramStatus");
});

test("loopProgramStatus pins root OSC 7501 to blocked:question while a question is open and stays quiet for non-question dialogs", () => {
  const questionFacts: LoopFacts = {
    armed: true,
    closed: false,
    lanes: 1,
    nested: 0,
    timers: [],
    watchers: [],
    resumeDueAt: null,
    pendingQuestion: { count: 2, headline: "Rollout: Proceed with canary?" },
  };
  for (const raw of [
    { state: "working", app: "pi" } as ProgramStatus,
    { state: "idle", app: "pi" } as ProgramStatus,
    { state: "done", app: "pi" } as ProgramStatus,
    { state: "error", app: "pi" } as ProgramStatus,
    { state: "blocked", kind: "permission", app: "pi", message: "Speed" } as ProgramStatus,
  ]) {
    assert.deepEqual(loopProgramStatus(raw, questionFacts), {
      state: "blocked",
      kind: "question",
      app: "pi",
      message: "Rollout: Proceed with canary?",
    });
  }
  assert.deepEqual(loopProgramStatus({ state: "clear", app: "pi" }, questionFacts), { state: "clear", app: "pi" });
  assert.deepEqual(
    loopProgramStatus({ state: "idle", app: "pi" }, { ...questionFacts, closed: true }),
    { state: "idle", app: "pi" },
    "a closed loop never reports blocked:question",
  );
  // Startup speed dialog without loop-questions remains suppressed (working/idle, never blocked).
  assert.deepEqual(
    loopProgramStatus(
      { state: "blocked", kind: "question", app: "pi", message: "Speed for the root" },
      { ...questionFacts, lanes: 0, pendingQuestion: null },
    ),
    { state: "idle", app: "pi" },
  );
});

test("ProgramStatusWrapper preserves working on thrown readFacts, avoids wake flicker while blocked, and clears immediately on dismiss/sync-end", async () => {
  let throwFacts = false;
  let pendingQ: { count: number; headline: string } | null = null;
  const { terminal, reports } = fakeTerminal();
  const wrapper = wrapProgramStatus({ terminal } as never, () => {
    if (throwFacts) throw new Error("boom");
    return {
      armed: true,
      closed: false,
      lanes: 0,
      nested: 0,
      timers: [],
      watchers: [],
      resumeDueAt: null,
      pendingQuestion: pendingQ,
    };
  });
  assert.ok(wrapper);

  // Thrown readFacts keeps working as working and non-working as idle.
  throwFacts = true;
  terminal.setProgramStatus({ state: "working", app: "pi" });
  assert.deepEqual(reports.at(-1), { state: "working", app: "pi" });
  terminal.setProgramStatus({ state: "done", app: "pi" });
  assert.deepEqual(reports.at(-1), { state: "idle", app: "pi" });
  throwFacts = false;

  // Queuing a question sends blocked:question immediately (no 3s hold) and survives wake cycles without duplicate reports.
  pendingQ = { count: 1, headline: "Approve migration?" };
  wrapper.refresh();
  assert.deepEqual(reports.at(-1), {
    state: "blocked",
    kind: "question",
    app: "pi",
    message: "Approve migration?",
  });
  const countAfterBlocked = reports.length;
  terminal.setProgramStatus({ state: "working", app: "pi" });
  terminal.setProgramStatus({ state: "done", app: "pi" });
  assert.equal(reports.length, countAfterBlocked, "FIFO pinned headline emits zero duplicate reports across wake cycles");

  // Dismissing with immediate: true clears straight to idle without waiting REBUILD_HOLD_MS.
  pendingQ = null;
  wrapper.refresh({ immediate: true });
  assert.deepEqual(reports.at(-1), { state: "idle", app: "pi" });
});

test("loop-status wires loop-questions:changed with immediate clear on dismissed/sync-end", async () => {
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
  let summary: { pendingCount: number; batchCount: number; headline: string; asyncOverlayOpen: boolean } | null = null;
  api.events.on("loop-questions:query", (data) => {
    (data as { reply?: (r: unknown) => void })?.reply?.(summary);
  });
  const { terminal, reports } = fakeTerminal();
  loopStatus(api as never);
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    ui: {
      setStatus: () => undefined,
      setWidget: (_key: string, content: unknown) => {
        if (typeof content === "function") (content as (tui: unknown) => unknown)({ terminal });
      },
    },
    sessionManager: { getSessionFile: () => undefined, getSessionId: () => "root-q", getEntries: () => [], getHeader: () => ({}) },
  };
  handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
  terminal.setProgramStatus({ state: "idle", app: "pi" });
  await new Promise((resolve) => setImmediate(resolve));

  summary = { pendingCount: 1, batchCount: 1, headline: "Pick target?", asyncOverlayOpen: true };
  api.events.emit("loop-questions:changed", { pendingCount: 1, reason: "queued" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reports.at(-1), { state: "blocked", kind: "question", app: "pi", message: "Pick target?" });

  summary = null;
  api.events.emit("loop-questions:changed", { pendingCount: 0, reason: "dismissed" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reports.at(-1), { state: "idle", app: "pi" });
});
