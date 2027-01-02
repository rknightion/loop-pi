// loop-continuation wiring: the loop-continuation:query-launch answer and the idle nudge end to end.
// The first group loads index.ts against a fake ExtensionAPI; the last drives a real pi process on
// the scripted faux provider.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupAll, FAUX_EXTENSION, ROOT_EXTENSION, startPiRpc, writeFauxScript } from "../loop-wait/test-helpers.ts";
import { cleanupFixtures, closeoutBody, fakePi, loopFixture } from "./test-fixture.ts";

after(cleanupAll);
after(cleanupFixtures);

test("query-launch answers the closeout path as reportPath; a resumed session restores it", async () => {
  const f = loopFixture();
  const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
  try {
    assert.equal(pi.query().reportPath, null);
    await pi.input(f.launch);
    const answer = pi.query();
    assert.equal(answer.reportPath, f.report);
    const stored = pi.entries.at(-1)!;
    assert.equal(stored.customType, "loop-continuation-state");
    assert.equal(stored.data.launch.mode, "v3");
    assert.equal(stored.data.launch.charter, undefined, "the charter is frozen in rootContext, not LaunchInfo");
    assert.equal(stored.data.rootContext.goalPath, f.charter);
    assert.equal(readdirSync(f.agentDir).includes("incidents"), false);

    const resumed = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
    try {
      resumed.handlers.get("session_start")!({}, resumed.ctx([{ type: "custom", customType: "loop-continuation-state", data: stored.data }]));
      assert.equal(resumed.query().reportPath, f.report);
    } finally {
      resumed.restore();
    }
  } finally {
    pi.restore();
  }
});

test("query-launch answers closed only when asked and armed, and resumeDueAt while an automatic resume is due", async () => {
  const f = loopFixture();
  const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
  const ask = (closed?: boolean): any => {
    let answer: any;
    pi.emit("loop-continuation:query-launch", { ...(closed === undefined ? {} : { closed }), reply: (r: unknown) => (answer = r) });
    return answer;
  };
  try {
    assert.equal("closed" in ask(true), false, "nothing is armed yet");
    await pi.input(f.launch);
    assert.equal("closed" in ask(), false, "absent unless asked for");
    assert.equal(ask(true).closed, false, "no closeout yet");
    assert.equal("resumeDueAt" in ask(), false, "no resume is due");

    const failed = [{ type: "message", message: { role: "assistant", stopReason: "error", errorMessage: "fetch failed" } }];
    const before = Date.now();
    await pi.handlers.get("agent_settled")!({ type: "agent_settled" }, pi.ctx(failed));
    const due = Date.parse(ask().resumeDueAt);
    assert.ok(due >= before + 60_000 && due <= Date.now() + 60_000, "the first automatic resume is one base delay away");
    await pi.handlers.get("session_shutdown")!({ type: "session_shutdown" }, pi.ctx());
    assert.equal("resumeDueAt" in ask(), false, "a cancelled resume is no longer due");

    writeFileSync(f.report, closeoutBody());
    assert.equal(ask(true).closed, true, "a counting closeout closes the loop");
  } finally {
    pi.restore();
  }
});

test("query-launch carries the charter's lanes cap as concurrency, omits it when missing or malformed, and a resumed session keeps it", async () => {
  const cases: [string, string | null, number | undefined][] = [
    ["a plain value", "4", 4],
    ["a value with surrounding spaces", " 3 ", 3],
    ["no lanes key", null, undefined],
    ["a non-numeric value", "many", undefined],
    ["zero", "0", undefined],
    ["a negative value", "-2", undefined],
    ["a fraction", "2.5", undefined],
    ["a number followed by prose", "4 lanes", undefined],
  ];
  for (const [label, value, want] of cases) {
    const f = loopFixture({ lanes: value });
    const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
    try {
      assert.equal("concurrency" in pi.query(), false, `${label}: nothing is armed yet, so no concurrency`);
      await pi.input(f.launch);
      const answer = pi.query();
      assert.equal(answer.reportPath, f.report, `${label}: the launch armed`);
      assert.equal(answer.concurrency, want, label);
      assert.equal("concurrency" in answer, want !== undefined, `${label}: the field is absent, not undefined or null`);
      if (want === undefined) continue;
      const stored = pi.entries.at(-1)!;
      const resumed = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
      try {
        resumed.handlers.get("session_start")!({}, resumed.ctx([{ type: "custom", customType: "loop-continuation-state", data: stored.data }]));
        assert.equal(resumed.query().concurrency, want, `${label}: restored from the state entry`);
      } finally {
        resumed.restore();
      }
    } finally {
      pi.restore();
    }
  }
});

/** Replace the fixture home's loop-state with one that prints `digest` for any call (open included). */
function fakeLoopState(agentDir: string, digest: string): void {
  const fake = join(agentDir, "bin", "loop-state");
  // The fixture's loop-state is a symlink to this checkout's bin/loop-state: replace the link, never write through it.
  rmSync(fake, { force: true });
  writeFileSync(fake, `#!/bin/sh\necho '${digest}'\n`);
  chmodSync(fake, 0o755);
}

test("a malformed watcher reply leaves the wait unknown and a written deadline cannot arm it", async () => {
  for (const reply of [undefined, { length: 0 }, null, "none"]) {
    const f = loopFixture();
    fakeLoopState(f.agentDir, '{"live_lanes":0,"parked":[]}');
    writeFileSync(f.log, "");
    const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
    try {
      pi.bus.set("loop-wait:query-timers", [(d: any) => d.reply([])]);
      let arms = 0;
      pi.bus.set("loop-wait:arm-timer", [() => arms++]);
      pi.bus.set("loop-wait:query-watchers", [(d: any) => d.reply(reply)]);
      assert.deepEqual(await pi.input(f.launch), { action: "continue" });
      const future = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");
      const result = await pi.handlers.get("agent_before_settle")!(
        { outcome: "completed", entries: [], context: { contextMessages: [{ role: "assistant", content: `WAITING: lanes until ${future}` }] } },
        pi.ctx(),
      );
      assert.equal(arms, 0, "written deadlines cannot create timers");
      assert.equal(result.continue, true);
      assert.equal(result.entries[0].details.reason, "unmarked", JSON.stringify(reply));
    } finally {
      pi.restore();
    }
  }
});

// End to end on the faux provider: loop-wait and loop-continuation loaded, a fake loop-state in
// the home's bin/, a state log beside the closeout. No status line is needed for either outcome.
function runIdle(digestJson: string) {
  const f = loopFixture();
  fakeLoopState(f.agentDir, digestJson);
  writeFileSync(f.log, "");
  const script = writeFauxScript([
    { match: "You are the root", once: true, text: "Dispatched.", stopReason: "stop" },
    { match: "No lane is live", text: "PAUSED: nothing is ready", stopReason: "stop" },
    { match: "Turn endings", text: "PAUSED: nothing else", stopReason: "stop" },
  ]);
  const rpc = startPiRpc({
    extensions: [FAUX_EXTENSION, ROOT_EXTENSION, new URL("./index.ts", import.meta.url).pathname],
    fauxScriptPath: script,
    agentDir: f.agentDir,
    sessionDir: f.repo,
    extraEnv: { LOOP_PI_RUN_DIR: f.runDir },
  });
  return { rpc, launch: f.launch };
}

test("a plain stop with no live lane and nothing armed gets one idle nudge", async () => {
  // v3 digest: no admit events, so nothing is ever admissible; only live lanes decide.
  const { rpc, launch } = runIdle('{"live_lanes":0,"open_tasks":0,"admissible":[],"parked":[]}');
  try {
    rpc.send({ id: "launch", type: "prompt", message: launch });
    await rpc.waitFor((e) => e.type === "agent_settled", 30_000);
    const nudges = rpc.events.filter(
      (e: any) => e.type === "entry_appended" && e.entry?.type === "custom_message" && e.entry?.customType === "loop-continuation",
    ) as any[];
    assert.equal(nudges.length, 1);
    assert.equal(nudges[0].entry.details.reason, "idle");
    assert.match(nudges[0].entry.content, /No lane is live and nothing will wake this session/);
    assert.doesNotMatch(nudges[0].entry.content, /^close out/i, "a nudge never leads with an owner control phrase");
  } finally {
    await rpc.close();
  }
});

test("a plain stop with a live lane is released without a nudge", async () => {
  const { rpc, launch } = runIdle('{"live_lanes":1,"open_tasks":1,"admissible":[],"parked":[]}');
  try {
    rpc.send({ id: "launch", type: "prompt", message: launch });
    await rpc.waitFor((e) => e.type === "agent_settled", 30_000);
    const nudges = rpc.events.filter((e: any) => e.type === "entry_appended" && e.entry?.customType === "loop-continuation");
    assert.equal(nudges.length, 0);
  } finally {
    await rpc.close();
  }
});

const folder = "codex/run-20261001-1";
const launchFolder = `Run protocol v5: use ${folder}/ for this run.`;

test("a plain session cannot enable turn continuation with a run-folder prompt", async () => {
  const f = loopFixture();
  const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo });
  try {
    await pi.input(launchFolder);
    assert.equal(pi.query().reportPath, null);
  } finally {
    pi.restore();
  }
});

test("a run folder releases for timers and lanes, nudges on idle and stops on its own closeout", async () => {
  const f = loopFixture();
  const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
  const stop = (text = "") => pi.handlers.get("agent_before_settle")!(
    { outcome: "completed", entries: [], context: { contextMessages: [{ role: "assistant", content: text }] } }, pi.ctx(),
  );
  try {
    let timers: unknown[] = [];
    pi.bus.set("loop-wait:query-timers", [(d: any) => d.reply(timers)]);
    pi.bus.set("loop-wait:query-watchers", [(d: any) => d.reply([])]);
    await pi.input("Read the repository.");
    assert.deepEqual(await stop(), {}, "ordinary prompts have no turn-end controls");
    await pi.input(launchFolder);
    const report = join(f.repo, folder, "CLOSEOUT.md");
    assert.equal(pi.query().reportPath, report);
    const saved = pi.entries.at(-1)!;
    timers = [{ id: "t", at: "2099-01-01T00:00:00Z", reason: "check CI" }];
    assert.deepEqual(await stop(), {});
    timers = [];
    pi.emit("subagent:async-started", { id: "lane1", sessionId: pi.ctx().sessionManager.getSessionFile() });
    assert.deepEqual(await stop(), {});
    pi.emit("subagent:async-complete", { runId: "lane1" });
    const idle = await stop();
    assert.equal(idle.continue, true);
    assert.equal(idle.entries.length, 1);
    assert.equal(idle.entries[0].details.reason, "idle");
    assert.deepEqual(await stop("PAUSED: owner decision"), {});
    pi.handlers.get("session_start")!({}, pi.ctx([{ type: "custom", ...saved }]));
    assert.equal(pi.query().reportPath, report, "the session restores the bound path");
    mkdirSync(join(f.repo, folder));
    writeFileSync(report, "# Closeout: example run-20261001-2\nprotocol: v5\n");
    // The launch and the test's write can fall within one filesystem timestamp tick.
    const later = new Date(Date.now() + 1_000);
    utimesSync(report, later, later);
    assert.equal((await stop()).entries[0].details.reason, "idle", "another run cannot close this one");
    writeFileSync(report, "# Closeout: example run-20261001-1\nprotocol: v4\n");
    utimesSync(report, later, later);
    assert.equal((await stop()).entries[0].details.reason, "idle", "the launched protocol must match");
    writeFileSync(report, "# Closeout: example run-20261001-1\nprotocol: v5\n");
    utimesSync(report, later, later);
    assert.deepEqual(await stop(), {}, "the matching closeout releases the turn");
  } finally {
    pi.restore();
  }
});

test("folder query and idle wake agree on authority, closeout and restored protocol", async () => {
  for (const protocol of ["v5", "v5.5", "v5.6"]) {
    const f = loopFixture();
    const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
    try {
      pi.bus.set("loop-wait:query-timers", [(d: any) => d.reply([])]);
      pi.bus.set("loop-wait:query-watchers", [(d: any) => d.reply([])]);
      await pi.input(`Run protocol ${protocol}: use ${folder}/ for this run.`);
      const saved = pi.entries.at(-1)!;
      assert.equal(saved?.data?.launch?.protocol, protocol, `${protocol} launch not recognised`);
      const dir = join(f.repo, folder);
      mkdirSync(dir);
      const report = join(dir, "CLOSEOUT.md");
      const authority = join(dir, "AUTHORITY.md");
      const identity = "example run-20261001-1";
      const other = protocol === "v5" ? "v5.5" : "v5";
      const writeReport = (name = identity, version = protocol) => {
        writeFileSync(report, `# Closeout: ${name}\nprotocol: ${version}\n`);
        const later = new Date(Date.now() + 1_000);
        utimesSync(report, later, later);
      };
      const check = async (label: string, expected: boolean, data = saved.data) => {
        // Each case starts its own idle nudge chain.
        pi.handlers.get("session_start")!({}, pi.ctx([{ type: "custom", ...saved, data }]));
        let closed: boolean | undefined;
        pi.emit("loop-continuation:query-launch", { closed: true, reply: (r: any) => (closed = r.closed) });
        const turn = await pi.handlers.get("agent_before_settle")!(
          { outcome: "completed", entries: [], context: { contextMessages: [{ role: "assistant", content: "" }] } }, pi.ctx(),
        );
        assert.equal(closed, expected, `${protocol} ${label}`);
        if (expected) assert.deepEqual(turn, {}, label);
        else assert.equal(turn.entries[0].details.reason, "idle", label);
      };
      writeReport();
      writeFileSync(authority, `# Authority: ${identity}\nprotocol: ${other}\n`);
      await check("authority version mismatch", false);
      const valid = `# Authority: ${identity}\nprotocol: ${protocol}\n`;
      writeFileSync(authority, valid);
      await check("matched", true);
      writeReport(identity, other);
      await check("closeout version mismatch", false);
      writeReport("different run-20261001-1");
      await check("wrong repository", false);
      writeReport(" run-20261001-1");
      await check("empty repository", false);
      writeReport();
      writeFileSync(authority, valid.replace("1001-1", "1001-2"));
      await check("wrong authority run", false);
      writeFileSync(authority, "");
      await check("empty authority", false);
      rmSync(authority);
      await check("absent authority", protocol === "v5");
      const target = join(dir, "other");
      writeFileSync(target, valid);
      symlinkSync(target, authority);
      await check("linked authority", false);
      rmSync(authority);
      mkdirSync(authority);
      await check("directory authority", false);
      rmSync(authority, { recursive: true });
      writeReport(identity, "v6");
      writeFileSync(authority, valid.replace(protocol, "v6"));
      const data = { ...saved.data, launch: { ...saved.data.launch, protocol: "v6" } };
      await check("unsupported restored version", false, data);
    } finally {
      pi.restore();
    }
  }
});

test("a run folder's release grants are frozen once, when the run is armed with its authority", async () => {
  const digest = (...slugs: string[]) => createHash("sha256").update(slugs.map((slug) => `${slug}\n`).join("")).digest("hex");
  const identity = "# Authority: example run-20261001-1\nprotocol: v5.5\n";
  for (const prepared of [true, false]) {
    const f = loopFixture();
    symlinkSync(new URL("../../bin/loop-pi-audit", import.meta.url).pathname, join(f.agentDir, "bin", "loop-pi-audit"));
    const before = join(f.runDir, "audit-before.json");
    writeFileSync(before, JSON.stringify({ repos: {} }));
    const frozen = () => JSON.parse(readFileSync(before, "utf8")).release_grants;
    const dir = join(f.repo, folder);
    mkdirSync(dir);
    const authority = join(dir, "AUTHORITY.md");
    const write = () => writeFileSync(authority, `${identity}\nRelease: acme/widget\n`);
    const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
    const toolEnds = () => pi.handlers.get("tool_execution_end")!({ type: "tool_execution_end" }, pi.ctx());
    try {
      if (prepared) write();
      await pi.input(`Run protocol v5.5: use ${folder}/ for this run.`);
      if (!prepared) {
        await toolEnds();
        assert.equal(frozen(), undefined, "nothing to freeze before the root writes its authority");
        write();
        await toolEnds();
      }
      const expected = { authority, sha256: digest("acme/widget") };
      assert.deepEqual(frozen(), expected);
      appendFileSync(authority, "Release: acme/gadget\n");
      await toolEnds();
      // A restarted session, and the same launch sent again, keep the first record too.
      const branch = pi.entries.map((entry) => ({ ...entry, type: "custom" }));
      await pi.handlers.get("session_start")!({ type: "session_start" }, pi.ctx(branch));
      await toolEnds();
      await pi.input(`Run protocol v5.5: use ${folder}/ for this run.`);
      assert.deepEqual(frozen(), expected);
      assert.deepEqual(pi.notes, []);
    } finally {
      pi.restore();
    }
  }
});

test("a run-folder watcher wakes a silent root once after it settles", { timeout: 45_000 }, async () => {
  const f = loopFixture();
  const rpc = startPiRpc({
    extensions: [FAUX_EXTENSION, ROOT_EXTENSION, new URL("./index.ts", import.meta.url).pathname],
    agentDir: f.agentDir, sessionDir: f.repo, extraEnv: { LOOP_PI_RUN_DIR: f.runDir },
    fauxScriptPath: writeFauxScript([
      { match: "Run protocol v5", once: true, toolCalls: [{ name: "watch_start", args: {
        command: "sleep 1", label: "check-ci", deadline_s: 20, interval_s: 1,
      } }] },
      { match: "watch-id=", once: true, text: "", stopReason: "stop" },
      { match: "phase=done", text: "PAUSED: checked" },
    ]),
  });
  try {
    rpc.send({ id: "launch", type: "prompt", message: launchFolder });
    await rpc.waitFor((e) => e.type === "agent_settled", 30_000);
    const settled = rpc.events.findIndex((e) => e.type === "agent_settled");
    const watch = (e: any) => e.type === "message_start" && e.message?.customType === "loop-watch";
    const wake = rpc.events.indexOf(await rpc.waitFor(watch, 10_000));
    assert.ok(wake > settled, "watch delivery starts a new turn");
    await rpc.waitFor((e) => e.type === "agent_settled" && rpc.events.indexOf(e) > wake);
    assert.equal(rpc.events.filter(watch).length, 1);
    assert.equal(rpc.events.filter((e: any) => e.type === "entry_appended" && e.entry?.customType === "loop-continuation").length, 0);
    assert.ok(rpc.events.some((e: any) => e.type === "entry_appended" && e.entry?.data?.launch?.mode === "folder"));
  } finally {
    await rpc.close();
  }
});

test("loop-continuation queries loop-questions:query on settle and releases a drained folder turn while questions are open", async () => {
  const f = loopFixture();
  const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir });
  try {
    pi.bus.set("loop-wait:query-timers", [(d: any) => d.reply([])]);
    pi.bus.set("loop-wait:query-watchers", [(d: any) => d.reply([])]);
    let pendingCount = 1;
    pi.bus.set("loop-questions:query", [(d: any) => d.reply({ pendingCount, batchCount: 1, headline: "Q?", asyncOverlayOpen: false })]);
    await pi.input("Run protocol v5: use codex/run-20261219-1/ for this run.");
    const settleEvent = { outcome: "completed", entries: [], context: { contextMessages: [{ role: "assistant", content: "" }] } };

    const withQuestion = await pi.handlers.get("agent_before_settle")!(settleEvent, pi.ctx());
    assert.deepEqual(withQuestion, {}, "pending owner question releases drained turn without idle nudge");

    pendingCount = 0;
    const drained = await pi.handlers.get("agent_before_settle")!(settleEvent, pi.ctx());
    assert.equal(drained.entries[0].details.reason, "idle", "once cleared, drained turn gets the idle nudge");
  } finally {
    pi.restore();
  }
});
