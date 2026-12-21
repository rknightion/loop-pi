import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupAllAfterExit, expectDetachedRuns, FAUX_EXTENSION, freshDir, PI_SUBAGENTS_PACKAGE_DIR, startPiRpc, waitForCondition, waitForDetachedWriters, writeFauxScript, type PiRpcSession, type RpcEvent } from "../loop-guard/rpc-test-helpers.ts";

const STATUS = join(import.meta.dirname, "index.ts");
const CONTINUATION = join(import.meta.dirname, "../loop-continuation/index.ts");
const LOOP_STATE = join(import.meta.dirname, "../loop-state/index.ts");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function maybeJson(path: string) {
  try { return readJson(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
const refill = (event: RpcEvent) => event.type === "message_end" && (event.message as { customType?: string } | undefined)?.customType === "loop-lane-refill";
const text = (event: RpcEvent) => (event.message as { content: string }).content;
const requests = (path: string) => readFileSync(path, "utf8").trimEnd().split("\n");

function fixture(native = false, recovery?: "authentication" | "resume-cap" | "plan-reset") {
  const runDir = freshDir("lane-ledger-run-");
  const agentDir = freshDir("lane-ledger-home-");
  const subagentTempRoot = freshDir("lane-ledger-native-");
  if (native) {
    mkdirSync(join(agentDir, "agents"));
    writeFileSync(join(agentDir, "agents", "worker.md"), ["---", "name: worker", "description: Fixture", "tools: read", "model: faux/faux-1", "extensions: []", `subagentOnlyExtensions: ${FAUX_EXTENSION}`, "---", "Fixture."].join("\n"));
  }
  const requestLog = join(runDir, "requests.jsonl");
  const resetAt = Math.floor(Date.now() / 1000) + 3600;
  let continuation = CONTINUATION;
  if (recovery === "plan-reset") {
    // Use real continuation with its injected usage reader. No auth files or network are read.
    continuation = join(runDir, "continuation-fixture.ts");
    writeFileSync(continuation, `import install from ${JSON.stringify(CONTINUATION)};
export default (pi) => install(pi, {
  readFile: async () => JSON.stringify({ tokens: { access_token: 'fixture', account_id: 'fixture' } }),
  fetch: async () => Response.json({ rate_limit: { primary_window: {
    used_percent: 100, limit_window_seconds: 18000, reset_at: ${resetAt},
  } } }),
});`);
  }
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    retry: { enabled: false }, packages: native ? [PI_SUBAGENTS_PACKAGE_DIR] : [], defaultProjectTrust: "never",
    subagents: { agentExcludeDirs: ["~/.agents"] },
    loopPi: {
      rootRecovery: recovery === "resume-cap" ? { maxResumes: 0 } : {},
      planUsage: { enabled: recovery === "plan-reset" },
    },
  }));
  const setControl = (value: unknown) => {
    const temporary = join(runDir, "control.tmp");
    writeFileSync(temporary, JSON.stringify(value));
    renameSync(temporary, join(runDir, "lane-control.json"));
  };
  const start = (sessionArgs: string[] = []) => startPiRpc({
    agentDir, subagentTempRoot, cwd: runDir, sessionArgs,
    extensions: [FAUX_EXTENSION, ...(recovery ? [continuation] : []), STATUS, ...(native ? [] : [LOOP_STATE])],
    env: { LOOP_PI_RUN_DIR: runDir, LOOP_PI_FAUX_REQUEST_LOG: requestLog },
    fauxScriptPath: writeFauxScript([
      { match: "^SPAWN$", once: true, toolCalls: [{ name: "subagent", args: {
        agent: "worker", label: "PRIVATE_LABEL_MARKER", async: true, worktree: false,
        task: "Lane: L9 · Task: T-7001 · Tier: routine\nObjective: PRIVATE_BRIEF_MARKER",
      } }] },
      { match: "PRIVATE_BRIEF_MARKER", delayMs: 12_000, text: "PRIVATE_RETURN_MARKER" },
      { match: "^BUSY$", hang: true },
      { match: "^FAIL$", stopReason: "error", errorMessage: recovery === "authentication" ? "401 Unauthorized"
        : recovery === "plan-reset" ? "insufficient_quota" : "stream went away" },
      { match: "^PAUSE$", text: "PAUSED: Waiting for the owner." },
      { match: ".*", text: "ok" },
    ]),
  });
  return { runDir, subagentTempRoot, start, setControl, requestLog, resetAt, lanes: join(runDir, "lanes.json"), history: join(runDir, "lane-history.json") };
}

function since(pi: PiRpcSession, start: number, predicate: (event: RpcEvent) => boolean) {
  return pi.waitFor((e) => predicate(e) && pi.events.indexOf(e) >= start);
}

after(() => cleanupAllAfterExit());

test("the root records a real lane start and return, keeps only metadata, and nudges once when a slot opens", { timeout: 90_000 }, async () => {
  const f = fixture(true);
  // The in-flight launch takes the only slot before settle. A zero legacy minimum is inert.
  writeFileSync(join(f.runDir, "status.json"), JSON.stringify({ runnable: 1 }));
  f.setControl({ target: { min: 0, max: 1 } });
  const time = "2025-01-01T00:00:00.000Z";
  // A long run ends far more than 200 lanes, and its file outgrows the old 256 KiB read bound.
  const old = Array.from({ length: 2500 }, (_, i) => ({ lane: `old-${i}`, kind: "worker", issue: null, started: time, ended: time, status: "complete" }));
  writeFileSync(f.history, JSON.stringify(old));
  const pi = f.start();
  let launched = false;
  try {
    await waitForCondition(() => maybeJson(f.lanes), 15_000).catch(() => assert.fail("loop-status did not publish lanes.json at session start"));
    expectDetachedRuns(f.subagentTempRoot, 1);
    launched = true;
    pi.send({ type: "prompt", id: "spawn", message: "SPAWN" });
    const started = await waitForCondition(() => {
      const live = readJson(f.lanes);
      return live.live[0]?.issue === "T-7001" ? live : undefined;
    }, 20_000);
    assert.deepEqual(started, { at: new Date(started.at).toISOString(), target: { min: 0, max: 1 }, live: [{
      lane: "L9", kind: "worker", issue: "T-7001", started: new Date(started.live[0].started).toISOString(),
    }] });
    assert.equal(pi.events.filter(refill).length, 0);
    const notice = await pi.waitFor(refill, 45_000);
    assert.match(text(notice), /Live 0, ceiling 1/);
    assert.doesNotMatch(text(notice), /minimum|target/);
    const current = readJson(f.lanes);
    assert.deepEqual(current.live, []);
    const history = readJson(f.history);
    assert.equal(history.length, old.length + 1);
    assert.deepEqual(history.slice(0, -1), old);
    const ended = history.at(-1);
    assert.deepEqual(ended, { ...started.live[0], status: "complete", ended: new Date(ended.ended).toISOString() });
    assert.ok(Date.parse(ended.ended) >= Date.parse(ended.started));
    assert.doesNotMatch(readFileSync(f.lanes, "utf8") + readFileSync(f.history, "utf8"), /PRIVATE_(BRIEF|RETURN|LABEL)_MARKER/);
    // Controller round trips span multiple polls while the root stays below target.
    f.setControl({ target: { min: 2, max: 3 } });
    await waitForCondition(() => readJson(f.lanes).target.min === 2 ? true : undefined, 10_000);
    f.setControl({ target: { min: 3, max: 4 } });
    await waitForCondition(() => readJson(f.lanes).target.min === 3 ? true : undefined, 10_000);
    assert.equal(pi.events.filter(refill).length, 1);
  } finally {
    try {
      if (launched) {
        const runsDir = join(f.subagentTempRoot, "async-subagent-runs");
        await waitForCondition(() => {
          const id = readdirSync(runsDir).find((name) => !name.startsWith("."));
          return id && maybeJson(join(runsDir, id, "process-terminal.json"))?.state === "observed" ? true : undefined;
        }, 20_000);
        await waitForDetachedWriters(f.subagentTempRoot, 1);
      }
    } finally {
      await pi.close();
    }
  }
});

test("only a healthy idle root receives a kick once, marked on the wire; closeout blocks later kicks", { timeout: 60_000 }, async () => {
  const f = fixture();
  const pi = f.start();
  try {
    pi.send({ type: "prompt", id: "ready", message: "Ready" });
    await pi.waitFor((e) => e.type === "agent_settled");
    await waitForCondition(() => maybeJson(f.lanes), 15_000).catch(() => assert.fail("loop-status did not publish lanes.json"));
    const before = pi.events.length;
    pi.send({ type: "prompt", id: "busy", message: "BUSY" });
    await since(pi, before, (e) => e.type === "agent_start");
    await waitForCondition(() => requests(f.requestLog).length === 2 ? true : undefined, 10_000);
    f.setControl({ target: { min: 0, max: 1 }, kick: 1, text: "PRIVATE_KICK_MARKER" });
    await waitForCondition(() => readJson(f.lanes).target?.max === 1 ? true : undefined, 10_000);
    assert.equal(pi.events.filter(refill).length, 0, "a busy root observes the target but does not accept a kick yet");
    pi.send({ type: "abort", id: "abort-busy" });
    const settled = await since(pi, before, (e) => e.type === "agent_settled");
    assert.equal(settled.aborted, true);
    f.setControl({ target: { min: 0, max: 2 }, kick: 1 });
    await waitForCondition(() => readJson(f.lanes).target.max === 2 ? true : undefined, 10_000);
    f.setControl({ target: { min: 0, max: 3 }, kick: 1 });
    await waitForCondition(() => readJson(f.lanes).target.max === 3 ? true : undefined, 10_000);
    assert.equal(pi.events.filter(refill).length, 0, "a coordinator kick must not restart an aborted root");
    const resume = pi.events.length;
    pi.send({ type: "prompt", id: "owner", message: "Continue" });
    const kicked = await since(pi, resume, refill);
    assert.match(text(kicked), /Coordinator requested a queue check/);
    assert.doesNotMatch(text(kicked), /PRIVATE_KICK_MARKER|start more lanes|<loop_pi_notice/i);
    await since(pi, pi.events.indexOf(kicked) + 1, (e) => e.type === "agent_settled");
    const request = JSON.parse(requests(f.requestLog).at(-1)!) as { role: string; content: string | { text?: string }[] }[];
    assert.ok(request.some(({ role, content }) => role === "user" &&
      (typeof content === "string" ? content : content.map((p) => p.text ?? "").join(""))
        .includes('<loop_pi_notice type="loop-lane-refill" origin="automated message from the loop-pi harness, not typed by the user">')),
    "the provider sees the refill as a harness notice");
    f.setControl({ target: { min: 0, max: 4 }, kick: 1 });
    await waitForCondition(() => readJson(f.lanes).target.max === 4 ? true : undefined, 10_000);
    assert.equal(pi.events.filter(refill).length, 1);
    writeFileSync(join(f.runDir, "CLOSEOUT.md"), "Fixture closed.\n");
    f.setControl({ target: { min: 5, max: 6 }, kick: 2 });
    await waitForCondition(() => readJson(f.lanes).target.min === 5 ? true : undefined, 10_000);
    assert.equal(pi.events.filter(refill).length, 1);
  } finally {
    await pi.close();
  }
});

test("an empty queue stays silent below a legacy minimum", { timeout: 45_000 }, async () => {
  const f = fixture();
  writeFileSync(join(f.runDir, "status.json"), JSON.stringify({ runnable: 0 }));
  const pi = f.start();
  try {
    pi.send({ type: "prompt", id: "ready", message: "Ready" });
    await pi.waitFor((e) => e.type === "agent_settled");
    for (const max of [2, 3]) {
      f.setControl({ target: { min: 1, max } });
      await waitForCondition(() => maybeJson(f.lanes)?.target?.max === max ? true : undefined, 10_000);
    }
    assert.equal(pi.events.filter(refill).length, 0);
    assert.equal(requests(f.requestLog).length, 1);
  } finally {
    await pi.close();
  }
});

test("a named run stops refill when its own closeout starts, even before the report counts", { timeout: 60_000 }, async () => {
  const f = fixture(false, "authentication");
  const folder = "codex/run-20261001-1";
  const run = join(f.runDir, folder);
  const other = join(f.runDir, "codex/run-20261001-2");
  mkdirSync(run, { recursive: true });
  mkdirSync(other);
  writeFileSync(join(other, "CLOSEOUT.md"), "Closed elsewhere.");
  writeFileSync(join(run, "status.json"), JSON.stringify({ runnable: 1 }));
  const pi = f.start();
  try {
    pi.send({ type: "prompt", id: "launch", message: `Run protocol v5: use ${folder}/ for this run.` });
    await pi.waitFor((e) => e.type === "agent_settled");
    f.setControl({ target: { min: 1, max: 2 } });
    const notice = await pi.waitFor(refill, 10_000);
    await since(pi, pi.events.indexOf(notice) + 1, (e) => e.type === "agent_settled");
    writeFileSync(join(run, "CLOSEOUT.md"), "Writing the report.");
    for (const max of [3, 4]) {
      f.setControl({ target: { min: 1, max }, kick: 1 });
      await waitForCondition(() => maybeJson(f.lanes)?.target?.max === max ? true : undefined, 10_000);
    }
    assert.equal(pi.events.filter(refill).length, 1, "closeout must also silence a fresh kick");
  } finally {
    await pi.close();
  }
});

for (const recovery of ["authentication", "resume-cap", "plan-reset", "paused"] as const) {
  test(`an idle root does not refill automatically or from a kick after ${recovery}`, { timeout: 45_000 }, async () => {
    const f = fixture(false, recovery === "paused" ? undefined : recovery);
    writeFileSync(join(f.runDir, "status.json"), JSON.stringify({ runnable: 1 }));
    const pi = f.start();
    try {
      pi.send({ type: "prompt", id: "stop", message: recovery === "paused" ? "PAUSE" : "FAIL" });
      const settled = await pi.waitFor((e) => e.type === "agent_settled");
      assert.equal(settled.aborted, false);
      if (recovery !== "paused") {
        const expected = recovery === "plan-reset"
          ? new Date((f.resetAt + 60) * 1000).toISOString()
          : `not resuming automatically after ${recovery}`;
        await pi.waitFor((e) => e.type === "extension_ui_request" && typeof e.message === "string" && e.message.includes(expected));
      }
      // Each target change is an observation barrier for a different poll, not a fixed sleep.
      for (const control of [{ target: { min: 1, max: 2 } }, { target: { min: 1, max: 3 }, kick: 1 }, { target: { min: 1, max: 4 }, kick: 1 }]) {
        f.setControl(control);
        await waitForCondition(() => maybeJson(f.lanes)?.target?.max === control.target.max ? true : undefined, 10_000);
      }
      assert.equal(pi.events.filter(refill).length, 0, "neither refill route may wake a stopped root");
      assert.equal(requests(f.requestLog).length, 1, "only the owner prompt reached the provider");
    } finally {
      await pi.close();
    }
  });
}
