// Real-CLI test: the pinned pi in RPC mode with the faux provider, loop-wait's root extension
// (the real timer owner) and the real loop-status extension. A test-support companion plays the
// pi-subagents lane events. The panel is read off the RPC `setWidget` UI requests: the same lines the
// terminal UI colours.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { cleanupAll, FAUX_EXTENSION, freshDir, ROOT_EXTENSION, startPiRpc, writeFauxScript, type RpcEvent } from "../loop-wait/test-helpers.ts";

const STATUS_EXTENSION = join(import.meta.dirname, "index.ts");
const COMPANION = join(import.meta.dirname, "test-support-lanes.ts");

after(cleanupAll);

const isStatus = (e: RpcEvent): boolean => e.type === "extension_ui_request" && e.method === "setWidget" && e.widgetKey === "loop-status" && Array.isArray(e.widgetLines);
const text = (e: RpcEvent): string => (e.widgetLines as string[]).join("\n");

function start(extra: string[] = [], opts: { sessionArgs?: string[]; sessionDir?: string; agentDir?: string } = {}) {
  const dir = opts.sessionDir ?? freshDir("loop-status-");
  return startPiRpc({
    extensions: [FAUX_EXTENSION, ROOT_EXTENSION, STATUS_EXTENSION, COMPANION, ...extra],
    fauxScriptPath: writeFauxScript([{ match: ".*", text: "ok" }]),
    sessionDir: dir,
    sessionArgs: opts.sessionArgs,
    agentDir: opts.agentDir,
  });
}

test("the status line changes when a lane starts and when it finishes", async () => {
  const pi = start();
  try {
    const first = await pi.waitFor(isStatus);
    assert.match(text(first), /^loop  ○ no loop · 0 timers · 0 watchers\nlanes 0 lanes\nroot  faux-1 · \w+ \(\/thinking, Shift\+Tab\) · nudge 0\/3 · hb -$/);
    assert.equal(first.widgetPlacement, "belowEditor");

    let seen = pi.events.length;
    pi.send({ id: "s1", type: "prompt", message: "lane-start run-a" });
    const started = await pi.waitFor((e) => isStatus(e) && /^lanes 1 lane/m.test(text(e)) && pi.events.indexOf(e) >= seen);
    assert.match(text(started), /^lanes 1 lane · \S+/m);

    seen = pi.events.length;
    pi.send({ id: "s2", type: "prompt", message: "lane-done run-a" });
    const done = await pi.waitFor((e) => isStatus(e) && /^lanes 0 lanes$/m.test(text(e)) && pi.events.indexOf(e) >= seen);
    assert.match(text(done), /^lanes 0 lanes$/m);
  } finally {
    await pi.close();
  }
});

test("a completed lane's cost shows once in the status line and is not counted twice", async () => {
  const pi = start();
  try {
    await pi.waitFor(isStatus);
    let seen = pi.events.length;
    pi.send({ id: "u1", type: "prompt", message: "lane-usage run-u" });
    const first = await pi.waitFor((e) => isStatus(e) && /\$0\.12 spent/.test(text(e)) && pi.events.indexOf(e) >= seen);
    assert.match(text(first), /^lanes 0 lanes · \$0\.12 spent$/m);
    seen = pi.events.length;
    pi.send({ id: "u2", type: "prompt", message: "lane-usage run-u" });
    pi.send({ id: "u3", type: "prompt", message: "lane-usage run-v" });
    const both = await pi.waitFor((e) => isStatus(e) && /\$0\.24 spent/.test(text(e)) && pi.events.indexOf(e) >= seen);
    assert.match(text(both), /^lanes 0 lanes · \$0\.24 spent$/m);
  } finally {
    await pi.close();
  }
});

test("timers, watchers' next deadline, the nudge chain and the heartbeat age show after a turn", async () => {
  const pi = start();
  try {
    await pi.waitFor(isStatus);
    const codex = join(freshDir("loop-status-repo-"), "codex");
    mkdirSync(codex);
    const heartbeatAt = new Date(Date.now() - 125_000).toISOString();
    writeFileSync(join(codex, "state-demo-loop1.jsonl"), `{"ev":"open","at":"2026-10-08T00:00:00Z"}\n{"ev":"heartbeat","at":"${heartbeatAt}"}\n`);
    for (const [i, message] of [
      `launch ${join(codex, "closeout-demo-loop1.md")}`,
      "nudges 2",
      `timer ${new Date(Date.now() + 3_600_000).toISOString()}`,
    ].entries()) {
      pi.send({ id: `c${i}`, type: "prompt", message });
      await pi.waitForResponse(`c${i}`);
    }
    const seen = pi.events.length;
    pi.send({ id: "turn", type: "prompt", message: "hello" });
    const status = await pi.waitFor((e) => isStatus(e) && /1 timer/.test(text(e)) && pi.events.indexOf(e) >= seen, 20_000);
    assert.match(text(status), /^loop  . \w+ · 1 timer · 0 watchers · next \d\d:\d\d \(in (59|60)m\)$/m);
    assert.match(text(status), /^root  .*nudge 2\/3 · hb 2m ago$/m);
  } finally {
    await pi.close();
  }
});

test("a goal's slot cap shows as lanes over cap once the launch carries one", async () => {
  const pi = start();
  try {
    await pi.waitFor(isStatus);
    for (const [i, message] of ["launch /tmp/none/codex/closeout-demo-loop1.md", "cap 4"].entries()) {
      pi.send({ id: `k${i}`, type: "prompt", message });
      await pi.waitForResponse(`k${i}`);
    }
    const seen = pi.events.length;
    pi.send({ id: "k2", type: "prompt", message: "lane-start run-a" });
    const started = await pi.waitFor((e) => isStatus(e) && /^lanes 1\/4/m.test(text(e)) && pi.events.indexOf(e) >= seen);
    assert.match(text(started), /^lanes 1\/4 · /m);
  } finally {
    await pi.close();
  }
});

test("pi-subagents' jobs-changed notice refreshes the status line with no turn", async () => {
  const pi = start();
  try {
    await pi.waitFor(isStatus);
    const codex = join(freshDir("loop-status-repo-"), "codex");
    mkdirSync(codex);
    pi.send({ id: "j0", type: "prompt", message: `launch ${join(codex, "closeout-demo-loop1.md")}` });
    await pi.waitForResponse("j0");
    // Written behind the extension's back: only a refresh reads it. Handled inputs start no turn.
    const heartbeatAt = new Date(Date.now() - 125_000).toISOString();
    writeFileSync(join(codex, "state-demo-loop1.jsonl"), `{"ev":"open","at":"2026-10-08T00:00:00Z"}\n{"ev":"heartbeat","at":"${heartbeatAt}"}\n`);
    const seen = pi.events.length;
    pi.send({ id: "j1", type: "prompt", message: "jobs-changed 1" });
    const status = await pi.waitFor((e) => isStatus(e) && /hb 2m ago$/m.test(text(e)) && pi.events.indexOf(e) >= seen, 5_000);
    assert.match(text(status), /^lanes 0 lanes$/m);
  } finally {
    await pi.close();
  }
});

test("the root line shows model and effort, names /thinking and Shift+Tab, updates on thinking_level_select, and keeps effort across /resume", async () => {
  const pi = start([], { sessionArgs: ["--thinking", "high"] });
  try {
    const initial = await pi.waitFor(isStatus);
    assert.match(text(initial), /^root  faux-1 · high \(\/thinking, Shift\+Tab\) · /m);

    let seen = pi.events.length;
    pi.send({ id: "t1", type: "set_thinking_level", level: "low" });
    await pi.waitForResponse("t1");
    const lowered = await pi.waitFor((e) => isStatus(e) && /^root  faux-1 · low \(\/thinking, Shift\+Tab\) · /m.test(text(e)) && pi.events.indexOf(e) >= seen);
    assert.match(text(lowered), /^root  faux-1 · low \(\/thinking, Shift\+Tab\) · /m);

    // Write a turn so the session has messages, then switch back to it (in-session /resume)
    // in the same process that launched with --thinking high.
    pi.send({ id: "p1", type: "prompt", message: "hello" });
    await pi.waitFor((e) => e.type === "agent_settled");
    pi.send({ id: "s1", type: "get_state" });
    const state1 = await pi.waitForResponse("s1");
    const sessionFile = (state1.data as { sessionFile: string }).sessionFile;

    seen = pi.events.length;
    pi.send({ id: "sw1", type: "switch_session", sessionPath: sessionFile });
    await pi.waitForResponse("sw1");
    pi.send({ id: "s2", type: "get_state" });
    const state2 = await pi.waitForResponse("s2");
    assert.equal((state2.data as { thinkingLevel: string }).thinkingLevel, "low");
    const resumed = await pi.waitFor((e) => isStatus(e) && /^root  faux-1 · low \(\/thinking, Shift\+Tab\) · /m.test(text(e)) && pi.events.indexOf(e) >= seen);
    assert.match(text(resumed), /^root  faux-1 · low \(\/thinking, Shift\+Tab\) · /m);
  } finally {
    await pi.close();
  }
});

test("the installed pi-subagents emits the jobs-changed event this extension listens for", () => {
  // The e2e above plays the event from a companion; this pins its name to the installed package.
  const types = readFileSync(new URL("../../node_modules/pi-subagents/src/shared/types.js", import.meta.url), "utf8");
  assert.match(types, /export const SUBAGENT_JOBS_CHANGED_EVENT = "subagent:jobs-changed";/);
  const tracker = readFileSync(new URL("../../node_modules/pi-subagents/src/runs/background/async-job-tracker.js", import.meta.url), "utf8");
  assert.match(tracker, /pi\.events\.emit\(SUBAGENT_JOBS_CHANGED_EVENT\b/, "the async job tracker still emits the event");
  assert.match(readFileSync(join(import.meta.dirname, "index.ts"), "utf8"), /pi\.events\.on\("subagent:jobs-changed"/);
});
