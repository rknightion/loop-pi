// lane-worktrees through a fake ExtensionAPI against real git: the launch rewrite, undo on a blocked
// launch, removal on land and park (branch deleted only when merged), and the closeout sweep.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { after, test } from "node:test";
import { hermeticFixtureEnv, scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import laneWorktrees, { PATCH_STATE_CUSTOM_TYPE } from "./index.ts";

scrubCallerProcessEnv();
import { relativeGitdir } from "./metadata.ts";
import { evaluateSubagentCall } from "../loop-guard/rules.ts";
import { landParkEvents, laneBranch, lanePath, nativeLaneKey, parseLaneBrief, safeLaneId } from "./core.ts";
import { STATE_CUSTOM_TYPE } from "./core.ts";
import { applyDelta, type Collections, PATCH_STATE_DELTA_CUSTOM_TYPE, STATE_DELTA_CUSTOM_TYPE } from "./state-journal.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const fresh = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: hermeticFixtureEnv(), encoding: "utf8", timeout: 10_000 }).trim();

/** The trees one state entry carries: all of them in a full entry, the changed ones in a delta. */
const recordedTrees = (data: any): any[] => (Array.isArray(data?.trees) ? data.trees : (data?.set?.trees ?? []).map((pair: [string, unknown]) => pair[1]));

function setup(opts: { marker?: boolean } = {}) {
  const repo = fresh("lw-repo-");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), "codex/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-qm", "init");
  mkdirSync(join(repo, "codex"));
  const report = join(repo, "codex", "closeout-x-loop1.md");
  const log = join(repo, "codex", "state-x-loop1.jsonl");
  const runDir = fresh("lw-run-20261004T000000Z-");
  if (opts.marker !== false) writeFileSync(join(runDir, "loop-pi-proto"), "2\n");

  const previous = process.env.LOOP_PI_RUN_DIR;
  process.env.LOOP_PI_RUN_DIR = runDir;
  const handlers = new Map<string, (e: any, c: any) => any>();
  const bus = new Map<string, ((d: any) => void)[]>();
  const entries: { customType: string; data: any }[] = [];
  const notes: string[] = [];
  const allocations = new Map<string, { path: string; branch: string }>();
  const api = {
    on: (n: string, h: any) => handlers.set(n, h),
    appendEntry: (customType: string, data: any) => {
      entries.push({ customType, data });
      for (const tree of recordedTrees(data)) allocations.set(tree.lane, { path: tree.path, branch: tree.branch });
    },
    events: {
      on: (n: string, h: any) => {
        bus.set(n, [...(bus.get(n) ?? []), h]);
        return () => undefined;
      },
      emit: (n: string, d: any) => (bus.get(n) ?? []).forEach((h) => h(d)),
    },
  };
  api.events.on("loop-continuation:query-launch", (d: any) => d.reply({ reportPath: report }));
  laneWorktrees(api as any);
  const ctx = {
    cwd: repo,
    ui: { notify: (m: string) => notes.push(m) },
    sessionManager: { getSessionId: () => "s", getSessionFile: () => "/sessions/s.jsonl", getBranch: () => [] },
  };
  handlers.get("session_start")!({ type: "session_start" }, ctx);
  let seq = 0;
  let calls = 0;
  const append = (event: Record<string, unknown>) => {
    writeFileSync(log, `${JSON.stringify({ v: 1, seq: ++seq, ts: "2026-10-04T00:00:00Z", by: "root", ...event })}\n`, { flag: "a" });
  };
  return {
    repo,
    runDir,
    log,
    entries,
    notes,
    path: (lane: string) => allocations.get(lane)?.path ?? lanePath(runDir, lane),
    branch: (lane: string) => allocations.get(lane)?.branch ?? laneBranch(runDir, lane),
    handlers,
    emit: (n: string, d: any) => api.events.emit(n, d),
    append,
    /** A root subagent launch through tool_call; returns the (mutated) input and the call id. */
    async launch(task: string, extra: Record<string, unknown> = { isolation: "worktree" }) {
      const id = `call-${++calls}`;
      const input: Record<string, unknown> = { agent: "worker", task, ...extra };
      const result = await handlers.get("tool_call")!({ type: "tool_call", toolName: "subagent", toolCallId: id, input }, ctx);
      return { id, input, result };
    },
    async end(id: string, opts: { runId?: string; isError?: boolean; toolName?: string; asyncDir?: string }) {
      const details = { ...(opts.runId ? { runId: opts.runId } : {}), ...(opts.asyncDir ? { asyncDir: opts.asyncDir } : {}) };
      await handlers.get("tool_execution_end")!(
        { type: "tool_execution_end", toolCallId: id, toolName: opts.toolName ?? "subagent", isError: opts.isError ?? false, result: { details } },
        ctx,
      );
    },
    /** The state a resume rebuilds from the entries so far: full entries replace, deltas change keys. */
    state() {
      const c: Collections = { trees: new Map(), nativeNames: new Map() };
      for (const e of entries) {
        if (e.customType === STATE_CUSTOM_TYPE) {
          c.trees = new Map((e.data.trees ?? []).map((t: any) => [t.lane, t]));
          c.nativeNames = new Map((e.data.nativeNames ?? []).map((n: any) => [n.key, n]));
        } else if (e.customType === STATE_DELTA_CUSTOM_TYPE) applyDelta(c, e.data);
      }
      return { trees: [...c.trees.values()] as any[], nativeNames: [...c.nativeNames.values()] as any[] };
    },
    /** A reload or resume: a new session_start over the persisted state entries. */
    reload(upto = entries.length) {
      const branch = entries.slice(0, upto).map((e) => ({ type: "custom", customType: e.customType, data: JSON.parse(JSON.stringify(e.data)) }));
      handlers.get("session_start")!({ type: "session_start", reason: "reload" }, { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => branch } });
    },
    /** The root runs `loop-state append ... land|park` in bash after `event` was appended to the log. */
    async loopState(event: Record<string, unknown>) {
      const id = `bash-${++calls}`;
      await handlers.get("tool_call")!({ type: "tool_call", toolName: "bash", toolCallId: id, input: { command: `loop-state append ${log} ${String(event.ev)} task=${String(event.task)}` } }, ctx);
      append(event);
      await handlers.get("tool_execution_end")!({ type: "tool_execution_end", toolCallId: id, toolName: "bash", isError: false, result: {} }, ctx);
    },
    restore() {
      if (previous === undefined) delete process.env.LOOP_PI_RUN_DIR;
      else process.env.LOOP_PI_RUN_DIR = previous;
    },
    ctx,
  };
}

const brief = (lane: string, task: string, landing = "returns candidate") => `Lane: ${lane} · Task: ${task} · Tier: guarded\nLanding: ${landing}\nObjective: x`;
const branches = (repo: string) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/loop/").split("\n").filter(Boolean);

test("a candidate launch with isolation worktree gets a loop-owned worktree, its cwd, and no isolation", async () => {
  const s = setup();
  try {
    const { input, result } = await s.launch(brief("L1", "T1"));
    const path = s.path("L1");
    assert.equal(result, undefined);
    assert.equal(input.cwd, path);
    assert.equal("isolation" in input, false);
    assert.equal(input.worktree, false, "native default allocation is explicitly suppressed");
    assert.equal(input.label, "L1", "the run is named by its lane id, never its task id");
    assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), s.branch("L1"));
    assert.equal(git(path, "rev-parse", "HEAD"), git(s.repo, "rev-parse", "HEAD"));

    const branchLanding = await s.launch(brief("L2", "T2", "pushes branch feature/x"));
    assert.equal(branchLanding.input.cwd, s.path("L2"));
  } finally {
    s.restore();
  }
});

test("other launches are left alone: no isolation, an unsupported landing, no brief header, no run directory", async () => {
  const s = setup();
  try {
    for (const [task, extra] of [
      [brief("L1", "T1"), {}],
      [brief("L1", "T1", "tracker-only"), { isolation: "worktree" }],
      ["Objective: no header\nLanding: returns candidate", {}],
    ] as const) {
      const { input } = await s.launch(task, { ...extra });
      assert.equal(input.cwd, undefined, task);
    }
    assert.equal(existsSync(join(s.runDir, "worktrees")), false);
  } finally {
    s.restore();
  }
  const plain = setup({ marker: false });
  try {
    delete process.env.LOOP_PI_RUN_DIR;
    const { input } = await plain.launch(brief("L1", "T1"));
    assert.equal(input.isolation, "worktree", "a plain session keeps pi-subagents' own worktree");
  } finally {
    plain.restore();
  }
});

test("a writer lane asked for its own worktree with an unreadable header is refused with the header to use", async () => {
  // No `loop-pi-proto` marker: the loop-guard header rule is off, so this hook is the only refusal.
  const s = setup({ marker: false });
  try {
    for (const text of [
      "Lane: L1 · Task: T1 · Tier: standard\nLanding: returns candidate",
      "Landing: returns candidate\nLane: L1 · Task: T1 · Tier: guarded",
      "Lane: L1 · Task: macOS #619 · Tier: routine\nLanding: returns candidate",
      "Objective: no header\nLanding: returns candidate",
    ]) {
      for (const agent of IMPLEMENTATION_AGENTS) {
        for (const extra of [{ worktree: true }, { isolation: "worktree" }, { options: { worktree: true } }]) {
          const { input, result } = await s.launch(text, { agent, ...extra });
          const what = `${agent} ${JSON.stringify(extra)} ${text}`;
          assert.equal(result?.block, true, `${what} must be refused`);
          assert.ok(String(result?.reason).includes("Lane: <id> · Task: <ID> (<title>) · Tier: routine|guarded"), String(result?.reason));
          assert.match(String(result?.reason), /Landing: returns candidate/);
          assert.deepEqual(input, { agent, task: text, ...extra }, "a refused call is not healed or rewritten");
        }
      }
    }
    assert.equal(existsSync(join(s.runDir, "worktrees")), false, "a refusal allocates nothing");

    const kept = await s.launch(brief("L1", "T1"), { worktree: true });
    assert.equal(kept.result, undefined);
    assert.equal(kept.input.cwd, s.path("L1"));
    assert.equal(kept.input.worktree, false, "a readable header keeps the lane's worktree");
  } finally {
    s.restore();
  }
});

test("an unreadable header is left alone without a writer's own worktree", async () => {
  const s = setup({ marker: false });
  const bad = "Lane: L1 · Task: macOS #619 · Tier: standard\nLanding: returns candidate";
  try {
    for (const extra of [
      { agent: "scout", worktree: true },
      { agent: "reviewer", isolation: "worktree" },
      { agent: "worker" },
      { agent: "composer", worktree: false },
      { agent: "senior", isolation: "none" },
      { agent: "worker", worktree: true, workflow: "example" },
      { agent: "worker", worktree: true, workflowScript: "example" },
      { agent: "worker", worktree: true, tasks: [] },
      { agent: "worker", worktree: true, chain: [] },
    ]) {
      const { input, result } = await s.launch(bad, extra);
      assert.equal(result, undefined, JSON.stringify(extra));
      assert.deepEqual(input, { task: bad, ...extra });
    }
    for (const action of ["resume", "status"]) {
      const call = { type: "tool_call", toolName: "subagent", toolCallId: `bad-${action}`, input: { action, id: "no-such-run", agent: "worker", task: bad, worktree: true } };
      assert.equal(await s.handlers.get("tool_call")!(call, s.ctx), undefined, action);
    }
    delete process.env.LOOP_PI_RUN_DIR;
    const { input, result } = await s.launch(bad, { worktree: true });
    assert.equal(result, undefined, "a session outside a loop is untouched");
    assert.deepEqual(input, { agent: "worker", task: bad, worktree: true });
  } finally {
    s.restore();
  }
});

test("markerless loop retains every return and reports dirty work at closeout", async () => {
  const s = setup({ marker: false });
  try {
    const statuses = ["complete", "candidate", "partial", "blocked", "failed"];
    for (const status of statuses) {
      const runId = `run-${status}`;
      const { id, input, result } = await s.launch(brief(status, "T1"), { worktree: true });
      assert.equal(result, undefined);
      assert.equal(input.worktree, false, "suppress native cleanup");
      s.emit("subagent:async-started", { id: runId, sessionId: "/sessions/s.jsonl" });
      await s.end(id, { runId });
      s.emit("subagent:async-complete", { runId, status });
      assert.equal(git(s.path(status), "branch", "--show-current"), s.branch(status));
    }
    const dirty = join(s.path("failed"), "unfinished");
    writeFileSync(dirty, "keep this");
    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    assert.match(lines[0], /removed 4 worktree.*kept dirty: failed/);
    assert.equal(readFileSync(dirty, "utf8"), "keep this");
    assert.deepEqual(branches(s.repo), [s.branch("failed")]);
    assert.equal(existsSync(join(s.runDir, "loop-pi-proto")), false);
  } finally {
    s.restore();
  }
});

test("fresh lane base preflight refreshes tracking refs, fetches exact commits, and refuses missing bases", async () => {
  const s = setup();
  try {
    const origin = fresh("lw-origin-");
    git(s.repo, "clone", "-q", s.repo, origin);
    git(origin, "config", "user.email", "t@example.com");
    git(origin, "config", "user.name", "t");
    git(origin, "config", "commit.gpgsign", "false");
    git(s.repo, "remote", "add", "origin", origin);
    git(s.repo, "fetch", "-q", "origin");
    const original = git(s.repo, "rev-parse", "HEAD");
    git(origin, "commit", "-qm", "exact base", "--allow-empty");
    const exact = git(origin, "rev-parse", "HEAD");
    git(origin, "commit", "-qm", "fresh tip", "--allow-empty");
    const tip = git(origin, "rev-parse", "HEAD");
    assert.equal(git(s.repo, "rev-parse", "origin/main"), original);

    const pinned = await s.launch(brief("L1", "T1"), { worktree: true, options: { baseRef: exact } });
    assert.equal(pinned.result, undefined, "fetch an absent full commit from origin");
    assert.equal(git(s.path("L1"), "rev-parse", "HEAD"), exact, "never substitute the remote tip for a pin");
    assert.equal((pinned.input.options as Record<string, unknown>).baseRef, undefined, "native pi-subagents does not accept a full commit as baseRef");

    const tracked = await s.launch(brief("L2", "T2"), { worktree: true, baseRef: "origin/main" });
    assert.equal(tracked.result, undefined);
    assert.equal(git(s.path("L2"), "rev-parse", "HEAD"), tip);
    assert.equal(git(s.repo, "rev-parse", "HEAD"), original, "fetch does not advance the root branch");

    const existing = branches(s.repo);
    git(s.repo, "update-ref", "refs/remotes/origin/gone", original);
    const missing = await s.launch(brief("L3", "T3"), { worktree: true, baseRef: "refs/remotes/origin/gone" });
    assert.equal(missing.result?.block, true, "a cached tip must not hide a deleted remote branch");
    assert.match(missing.result?.reason ?? "", /base .*origin\/gone.*could not be fetched.*origin/);
    assert.equal(missing.input.cwd, undefined);
    assert.deepEqual(branches(s.repo), existing, "refusal does not allocate another branch");
  } finally {
    s.restore();
  }
});

for (const route of ["worktree flag", "explicit retained cwd"] as const) {
  for (const sameBase of [true, false]) {
    test(`retained pin via ${route}: ${sameBase ? "matches the recorded base" : "refuses a different base"}`, async () => {
      const s = setup();
      try {
        mkdirSync(join(s.repo, "sub"));
        writeFileSync(join(s.repo, "sub", "seed"), "seed");
        git(s.repo, "add", "sub/seed");
        git(s.repo, "commit", "-qm", "base with subdirectory");
        const pin = git(s.repo, "rev-parse", "HEAD");
        const task = brief("L1", "T1");
        const first = await s.launch(task, { worktree: true, baseRef: pin });
        assert.equal(first.result, undefined);
        await s.end(first.id, { runId: "run-1" });
        const path = s.path("L1");
        const cwd = join(path, "sub");
        git(path, "commit", "-qm", "lane checkpoint", "--allow-empty");
        const checkpoint = git(path, "rev-parse", "HEAD");
        assert.notEqual(checkpoint, pin);
        const launch = route === "worktree flag" ? { cwd: join(s.repo, "sub"), worktree: true } : { cwd };
        const ref = sameBase ? pin : checkpoint;
        const options = route === "worktree flag" ? { options: { baseRef: ref } } : { baseRef: ref };
        const again = await s.launch(task, { ...launch, ...options });
        if (sameBase) {
          assert.equal(again.result, undefined);
          assert.equal(again.input.baseRef, undefined, "do not forward a full ID to native pi-subagents");
          assert.equal((again.input.options as Record<string, unknown> | undefined)?.baseRef, undefined, "consume a pin from options too");
          assert.equal(again.input.worktree, false);
          assert.equal(again.input.cwd, cwd);
          await s.end(again.id, { runId: "run-2" });
          const recorded = s.state().trees[0];
          assert.equal(recorded.base, pin, "compare against the allocation base, not the lane's current HEAD");
          assert.equal(recorded.runCwds["run-2"], "sub");
        } else {
          assert.equal(again.result?.block, true, "the current lane HEAD is not its allocation base");
          assert.match(again.result.reason, /does not match.*recorded base/);
          assert.deepEqual(again.input, { agent: "worker", task, ...launch, ...options });
        }
        assert.deepEqual(branches(s.repo), [s.branch("L1")], "reuse or refusal must not allocate another branch");
        assert.equal(git(path, "rev-parse", "HEAD"), checkpoint, "no reset or rebase");
      } finally {
        s.restore();
      }
    });
  }
}

test("retained pin does not hide conflicting base fields or malformed options, and leaves named refs alone", async () => {
  const s = setup();
  try {
    const task = brief("L1", "T1");
    const pin = git(s.repo, "rev-parse", "HEAD");
    const first = await s.launch(task, { worktree: true, baseRef: pin });
    assert.equal(first.result, undefined);
    await s.end(first.id, { runId: "run-1" });
    for (const extra of [{ worktree: true }, { cwd: s.path("L1") }]) {
      const conflict = { ...extra, baseRef: "HEAD", options: { baseRef: pin } };
      const refused = await s.launch(task, conflict);
      assert.equal(refused.result?.block, true);
      assert.match(refused.result.reason, /baseRef.*different values/);
      assert.deepEqual(refused.input, { agent: "worker", task, ...conflict });
      const malformed = { ...extra, baseRef: pin, options: [] };
      const untouched = await s.launch(task, malformed);
      assert.deepEqual(untouched.input, { agent: "worker", task, ...malformed });
      const named = await s.launch(task, { ...extra, options: { baseRef: "HEAD" } });
      assert.equal(named.result, undefined);
      assert.deepEqual(named.input.options, { baseRef: "HEAD" });
      await s.end(named.id, { isError: true });
    }
  } finally {
    s.restore();
  }
});

test("a launch that is blocked after the rewrite gets its new worktree and branch removed", async () => {
  const s = setup();
  try {
    const { id } = await s.launch(brief("L1", "T1"));
    await s.end(id, { isError: true });
    assert.equal(existsSync(s.path("L1")), false);
    assert.deepEqual(branches(s.repo), []);
  } finally {
    s.restore();
  }
});

test("land removes the task's worktrees and deletes a merged branch; an unmerged branch is kept", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const b = await s.launch(brief("L2", "T2"));
    await s.end(b.id, { runId: "run-2" });
    // L1's candidate is merged into main; L2's is not.
    const p1 = s.path("L1");
    writeFileSync(join(p1, "one.txt"), "1");
    git(p1, "add", "one.txt");
    git(p1, "commit", "-qm", "one");
    git(s.repo, "merge", "-q", "--ff-only", s.branch("L1"));
    const p2 = s.path("L2");
    writeFileSync(join(p2, "two.txt"), "2");
    git(p2, "add", "two.txt");
    git(p2, "commit", "-qm", "two");

    await s.loopState({ ev: "land", task: "T1", sha: "x", gate: "g", mode: "after-green" });
    assert.equal(existsSync(p1), false);
    assert.deepEqual(branches(s.repo), [s.branch("L2")]);
    await s.loopState({ ev: "land", task: "T2", sha: "y", gate: "g", mode: "after-green" });
    assert.equal(existsSync(p2), false);
    assert.deepEqual(branches(s.repo), [s.branch("L2")], "unmerged: the branch is kept");
  } finally {
    s.restore();
  }
});

test("park removes the worktree and keeps the branch; a land while the lane is live waits for its run to end", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    await s.loopState({ ev: "park", task: "T1", reason: "r", needs: "owner" });
    assert.equal(existsSync(s.path("L1")), false);
    assert.deepEqual(branches(s.repo), [s.branch("L1")]);

    const b = await s.launch(brief("L2", "T2"));
    s.emit("subagent:async-started", { id: "run-2", sessionId: "/sessions/s.jsonl" });
    await s.end(b.id, { runId: "run-2" });
    await s.loopState({ ev: "land", task: "T2", sha: "x", gate: "g", mode: "after-green" });
    assert.equal(existsSync(s.path("L2")), true, "a live lane keeps its worktree");
    s.emit("subagent:async-complete", { runId: "run-2" });
    const deadline = Date.now() + 10_000;
    while (existsSync(s.path("L2")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(s.path("L2")), false);
  } finally {
    s.restore();
  }
});

test("events before a worktree existed and events by others never release it", async () => {
  const s = setup();
  try {
    s.append({ ev: "park", task: "T1", reason: "earlier attempt", needs: "defect" });
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    await s.loopState({ ev: "judgement", text: "nothing" });
    writeFileSync(s.log, `${JSON.stringify({ v: 1, seq: 99, ts: "2026-10-04T00:00:00Z", by: "ext", ev: "land", task: "T1" })}\n`, { flag: "a" });
    await s.loopState({ ev: "judgement", text: "still nothing" });
    assert.equal(existsSync(s.path("L1")), true);
  } finally {
    s.restore();
  }
});

test("closeout removes what is left, deletes merged branches, keeps and lists unmerged and live ones", async () => {
  const s = setup();
  try {
    for (const lane of ["L1", "L2", "L3"]) {
      const l = await s.launch(brief(lane, `T-${lane}`));
      await s.end(l.id, { runId: `run-${lane}` });
    }
    const p2 = s.path("L2");
    writeFileSync(join(p2, "two.txt"), "2");
    git(p2, "add", "two.txt");
    git(p2, "commit", "-qm", "two");
    s.emit("subagent:async-started", { id: "run-L3", sessionId: "/sessions/s.jsonl" });
    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);

    assert.equal(existsSync(s.path("L1")), false);
    assert.equal(existsSync(p2), false);
    assert.equal(existsSync(s.path("L3")), true, "a live lane is kept");
    assert.deepEqual(branches(s.repo).sort(), [s.branch("L2"), s.branch("L3")].sort());
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(`removed 2 worktree(s), deleted 1 merged branch(es); kept unmerged: ${s.branch("L2")}; kept live: L3`));
    assert.doesNotMatch(lines[0], /incident/);
  } finally {
    s.restore();
  }
});

test("neither quitting nor reloading releases a candidate; explicit closeout does", async () => {
  const s = setup();
  try {
    const l = await s.launch(brief("L1", "T1"));
    await s.end(l.id, { runId: "run-1" });
    await s.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, s.ctx);
    assert.equal(existsSync(s.path("L1")), true);
    await s.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, s.ctx);
    assert.equal(existsSync(s.path("L1")), true);
    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    assert.equal(existsSync(s.path("L1")), false);
    assert.deepEqual(branches(s.repo), []);
  } finally {
    s.restore();
  }
});

test("a relaunch of the same lane id reuses its worktree; an unsafe lane id is refused", async () => {
  const s = setup();
  try {
    const first = await s.launch(brief("L1", "T1"));
    await s.end(first.id, { runId: "run-1" });
    writeFileSync(join(s.path("L1"), "wip.txt"), "uncommitted");
    const again = await s.launch(brief("L1", "T1"), { isolation: "worktree", label: "Fix login redirect" });
    assert.equal(again.input.cwd, s.path("L1"));
    assert.equal(again.input.label, "Fix login redirect", "a caller's own label is kept");
    assert.equal(existsSync(join(s.path("L1"), "wip.txt")), true, "the candidate's work is still there");
    const bad = await s.launch(brief("../x", "T9"));
    assert.equal(bad.result?.block, true);
  } finally {
    s.restore();
  }
});

test("helpers: brief landing, lane id safety, root land and park events after a seq", () => {
  assert.deepEqual(parseLaneBrief(brief("L1", "T1")), { lane: "L1", task: "T1", landing: "returns candidate" });
  assert.deepEqual(parseLaneBrief(brief("L1", "T1", "pushes branch fix/a")), { lane: "L1", task: "T1", landing: "pushes branch fix/a" });
  assert.deepEqual(parseLaneBrief(brief("L1", "T1", "lands-after-green")), { lane: "L1", task: "T1", landing: "lands-after-green" });
  assert.equal(parseLaneBrief(brief("L1", "T1", "tracker-only")), null);
  assert.equal(safeLaneId("app54"), true);
  for (const bad of ["..", "a/b", ".x", "x.lock", "", "x y"]) assert.equal(safeLaneId(bad), false, bad);
  const log = [
    { seq: 1, by: "root", ev: "land", task: "A" },
    { seq: 2, by: "ext", ev: "park", task: "B" },
    { seq: 3, by: "root", ev: "park", task: "C" },
  ].map((e) => JSON.stringify(e)).join("\n");
  assert.deepEqual(landParkEvents(log, 1), { events: [{ ev: "park", task: "C", seq: 3 }], maxSeq: 3 });
});

test("a worktree with uncommitted changes is never removed: park and the closeout sweep keep it and say kept dirty", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const b = await s.launch(brief("L2", "T2"));
    await s.end(b.id, { runId: "run-2" });
    const p1 = s.path("L1");
    const p2 = s.path("L2");
    writeFileSync(join(p1, "wip.txt"), "uncommitted candidate work");
    writeFileSync(join(p2, ".gitignore"), "changed tracked file\n");

    await s.loopState({ ev: "park", task: "T1", reason: "r", needs: "owner" });
    assert.equal(existsSync(join(p1, "wip.txt")), true, "an untracked file keeps the worktree");
    assert.ok(s.notes.some((n) => /kept dirty: L1 .*uncommitted changes/.test(n)), JSON.stringify(s.notes));
    await s.loopState({ ev: "land", task: "T2", sha: "x", gate: "g", mode: "after-green" });
    assert.equal(existsSync(p2), true, "a modified tracked file keeps the worktree");

    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    assert.equal(existsSync(join(p1, "wip.txt")), true);
    assert.equal(existsSync(p2), true);
    assert.deepEqual(branches(s.repo).sort(), [s.branch("L1"), s.branch("L2")].sort(), "a dirty lane's branch is kept");
    assert.match(lines[0], /removed 0 worktree\(s\).*kept dirty: L1, L2/);
  } finally {
    s.restore();
  }
});

test("after a reload a recorded run counts as live until pi-subagents' status file says it ended", async () => {
  const s = setup();
  const subRoot = fresh("lw-sub-");
  const previousRoot = process.env.PI_SUBAGENTS_TEMP_ROOT;
  process.env.PI_SUBAGENTS_TEMP_ROOT = subRoot;
  const status = (dir: string, state: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "status.json"), JSON.stringify({ runId: basename(dir), state, mode: "single", startedAt: 1 }));
  };
  try {
    // L1's launch result named its async dir; L2's did not, so its status is looked up under the temp root.
    const asyncDir1 = join(subRoot, "elsewhere", "run-1");
    const a = await s.launch(brief("L1", "T1"));
    s.emit("subagent:async-started", { id: "run-1", sessionId: "/sessions/s.jsonl" });
    await s.end(a.id, { runId: "run-1", asyncDir: asyncDir1 });
    status(asyncDir1, "running");
    const b = await s.launch(brief("L2", "T2"));
    s.emit("subagent:async-started", { id: "run-2", sessionId: "/sessions/s.jsonl" });
    await s.end(b.id, { runId: "run-2" });
    const c = await s.launch(brief("L3", "T3"));
    s.emit("subagent:async-started", { id: "run-3", sessionId: "/sessions/s.jsonl" });
    await s.end(c.id, { runId: "run-3" });
    // run-3 has no status file at all: its liveness cannot be determined.

    s.reload();
    const p = (lane: string) => s.path(lane);
    await s.loopState({ ev: "land", task: "T1", sha: "x", gate: "g", mode: "after-green" });
    await s.loopState({ ev: "park", task: "T2", reason: "r", needs: "owner" });
    await s.loopState({ ev: "park", task: "T3", reason: "r", needs: "owner" });
    assert.equal(existsSync(p("L1")), true, "status running: live");
    assert.equal(existsSync(p("L2")), true, "no status file yet: unknown, kept");
    assert.equal(existsSync(p("L3")), true, "no status file: unknown, kept");

    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    assert.match(lines[0], /kept live: L1, L2, L3/);

    // pi-subagents records the ends; the waiting releases go through on the next state-log read.
    status(asyncDir1, "complete");
    status(join(subRoot, "async-subagent-runs", "run-2"), "paused");
    await s.loopState({ ev: "judgement", text: "later" });
    assert.equal(existsSync(p("L1")), false, "status complete: released");
    assert.equal(existsSync(p("L2")), false, "status paused (terminal for pi-subagents): released");
    assert.equal(existsSync(p("L3")), true, "still unknown: kept");
  } finally {
    if (previousRoot === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previousRoot;
    s.restore();
  }
});


test("aliases, opaque allocation and relative gitdir preserve launch fences and original mapping", async () => {
  const s = setup();
  try {
    for (const [lane, landing, extra] of [
      ["L1", "lands-after-green", { worktree: true }],
      ["L2", "pushes branch feature/x", { isolation: "worktree", worktree: true }],
    ] as const) {
      const task = brief(lane, "T-" + lane, landing);
      const { input, result } = await s.launch(task, { ...extra, model: "pinned/model", timeoutMs: 1234, extensionBindings: { original: true } });
      assert.equal(result, undefined);
      assert.equal(input.cwd, s.path(lane));
      assert.equal(input.worktree, false);
      assert.equal(input.task, task);
      assert.equal(input.model, "pinned/model", "retention never removes guard-visible overrides");
      assert.equal(input.timeoutMs, 1234);
      assert.deepEqual(input.extensionBindings, { original: true }, "identity remains the guard's job");
      assert.match(s.branch(lane), /^loop\/r[0-9a-f]{32}\/l[0-9a-f]{32}$/);
      const pointer = readFileSync(join(s.path(lane), ".git"), "utf8").trim().slice(8);
      assert.equal(isAbsolute(pointer), false);
      assert.equal(realpathSync(resolve(s.path(lane), pointer)), realpathSync(git(s.path(lane), "rev-parse", "--absolute-git-dir")));
      const recorded = s.state().trees.find((t: any) => t.lane === lane);
      assert.equal(recorded.task, "T-" + lane);
      assert.equal(recorded.path, s.path(lane));
      assert.ok(recorded.gitdirPreimage.startsWith("gitdir: /"));
    }
  } finally {
    s.restore();
  }
});

test("conflicting inputs and workflow launches keep native validation; baseRef and cwd are not silently discarded", async () => {
  const s = setup();
  try {
    for (const extra of [
      { isolation: "worktree", worktree: false },
      { isolation: "none", worktree: true },
      { isolation: "worktree", workflow: "example" },
    ]) {
      const { input } = await s.launch(brief("L1", "T1"), extra);
      assert.equal(input.cwd, undefined);
      assert.deepEqual(input, { agent: "worker", task: brief("L1", "T1"), ...extra });
    }
    const earlier = git(s.repo, "rev-parse", "HEAD");
    git(s.repo, "tag", "candidate-base");
    mkdirSync(join(s.repo, "sub"));
    writeFileSync(join(s.repo, "sub", "seed"), "seed");
    git(s.repo, "add", "sub/seed");
    git(s.repo, "commit", "-qm", "subdir");
    const launch = await s.launch(brief("L1", "T1"), { isolation: "worktree", baseRef: "candidate-base" });
    assert.equal(git(String(launch.input.cwd), "rev-parse", "HEAD"), earlier);
    await s.end(launch.id, { runId: "run-1" });
    const nested = await s.launch(brief("L2", "T2"), { isolation: "worktree", cwd: join(s.repo, "sub") });
    assert.equal(nested.input.cwd, join(s.path("L2"), "sub"));
    const invalid = await s.launch(brief("L3", "T3"), { isolation: "worktree", baseRef: "HEAD~1" });
    assert.equal(invalid.result?.block, true);
    assert.equal(existsSync(s.path("L3")), false);
    // pi-subagents 0.77.0 takes baseRef inside `options`: it is honoured or refused there too.
    const optionBase = await s.launch(brief("L4", "T4"), { isolation: "worktree", options: { baseRef: "candidate-base" } });
    assert.equal(optionBase.result, undefined);
    assert.equal(git(String(optionBase.input.cwd), "rev-parse", "HEAD"), earlier);
    const optionInvalid = await s.launch(brief("L5", "T5"), { isolation: "worktree", options: { baseRef: "HEAD~1" } });
    assert.equal(optionInvalid.result?.block, true);
    assert.equal(existsSync(s.path("L5")), false);
  } finally {
    s.restore();
  }
});

test("pending and live lanes cannot share an allocation or race a root release; another task/repository is refused", async () => {
  const s = setup();
  try {
    const firstPromise = s.launch(brief("L1", "T1"));
    const siblingPromise = s.launch(brief("L1", "T1"));
    const [first, sibling] = await Promise.all([firstPromise, siblingPromise]);
    assert.equal(first.result, undefined);
    assert.equal(sibling.result?.block, true, "allocation is reserved before asynchronous Git setup");
    const duplicate = await s.launch(brief("L1", "T1"));
    assert.equal(duplicate.result?.block, true, "launch awaiting its result is live");
    await s.loopState({ ev: "land", task: "T1", sha: "x", gate: "g", mode: "after-green" });
    assert.equal(existsSync(s.path("L1")), true, "root release waits for launch result");
    await s.end(first.id, { runId: "run-1" });
    assert.equal(existsSync(s.path("L1")), false, "already-ended launch drains pending release");

    const other = await s.launch(brief("L2", "T2"));
    s.emit("subagent:async-started", { id: "run-2", sessionId: "/sessions/s.jsonl" });
    await s.end(other.id, { runId: "run-2" });
    const same = await s.launch(brief("L2", "T2"));
    assert.equal(same.result?.block, true);
    const resumeInput = { action: "resume", id: "run-2" };
    const resume = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "resume-live", input: resumeInput }, s.ctx);
    assert.equal(resume?.block, true);
    s.emit("subagent:async-complete", { runId: "run-2" });
    const taskMismatch = await s.launch(brief("L2", "OTHER"));
    assert.equal(taskMismatch.result?.block, true);
    const alien = fresh("lw-alien-");
    git(alien, "init", "-q", "-b", "main");
    const repoMismatch = await s.launch(brief("L2", "T2"), { isolation: "worktree", cwd: alien });
    assert.equal(repoMismatch.result?.block, true);
  } finally {
    s.restore();
  }
});

test("explicit closeout never removes an unrecorded worktree and failed reuse never deletes an existing candidate", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const retry = await s.launch(brief("L1", "T1"));
    await s.end(retry.id, { isError: true });
    assert.equal(existsSync(s.path("L1")), true);
    const unrecorded = join(s.runDir, "worktrees", "unrecorded");
    git(s.repo, "worktree", "add", "-b", "unrecorded", unrecorded, "HEAD");
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines: [], pending });
    await Promise.all(pending);
    assert.equal(existsSync(unrecorded), true, "directory membership is not ownership authority");
    assert.equal(git(unrecorded, "branch", "--show-current"), "unrecorded");
  } finally {
    s.restore();
  }
});

test("relative gitdir verification failure restores exact metadata and HEAD", async () => {
  const s = setup();
  try {
    const path = s.path("L1");
    git(s.repo, "worktree", "add", "-b", "metadata-test", path, "HEAD");
    const original = readFileSync(join(path, ".git"), "utf8");
    const sha = git(path, "rev-parse", "HEAD");
    let calls = 0;
    await assert.rejects(relativeGitdir(path, async () => ++calls === 1 ? sha : "changed"), /changed target or HEAD/);
    assert.equal(readFileSync(join(path, ".git"), "utf8"), original);
    assert.equal(git(path, "rev-parse", "HEAD"), sha);
  } finally {
    s.restore();
  }
});


test("release preserves ignored artifacts from tracked, local and global ignore rules", async () => {
  for (const source of ["tracked", "local", "global"]) {
    const s = setup();
    try {
      if (source === "tracked") {
        writeFileSync(join(s.repo, ".gitignore"), "codex/\nunique-artifact/\n");
        git(s.repo, "add", ".gitignore");
        git(s.repo, "commit", "-qm", "ignore-output");
      } else if (source === "local") {
        writeFileSync(join(s.repo, ".git", "info", "exclude"), "unique-artifact/\n");
      } else {
        const globalIgnore = join(fresh("lw-ignore-"), "ignore");
        writeFileSync(globalIgnore, "unique-artifact/\n");
        git(s.repo, "config", "core.excludesFile", globalIgnore);
      }
      const a = await s.launch(brief("L1", "T1"));
      await s.end(a.id, { runId: "run-1" });
      const path = String(a.input.cwd);
      mkdirSync(join(path, "unique-artifact"));
      const artifact = join(path, "unique-artifact", "only-copy.bin");
      writeFileSync(artifact, "unique-output");
      assert.equal(git(path, "status", "--porcelain", "--untracked-files=all"), "", "ordinary status hides this output");
      await s.loopState({ ev: source === "local" ? "land" : "park", task: "T1", reason: "r", needs: "owner" });
      const lines: string[] = [];
      const pending: Promise<unknown>[] = [];
      s.emit("loop-closeout", { lines, pending });
      await Promise.all(pending);
      assert.ok(existsSync(artifact), `${source}: root release must preserve ignored unique artifacts`);
      assert.equal(readFileSync(artifact, "utf8"), "unique-output");
      assert.match(lines[0], /kept dirty: L1/);
    } finally { s.restore(); }
  }
});

test("release and failed-launch rollback refuse a replacement owner even with the same branch/common dir", async () => {
  for (const rollback of [false, true]) {
    const s = setup();
    try {
      const a = await s.launch(brief("L1", "T1"));
      if (!rollback) await s.end(a.id, { runId: "run-1" });
      const path = String(a.input.cwd);
      const originalBranch = git(path, "branch", "--show-current");
      const moved = join(fresh("lw-moved-"), "original");
      git(s.repo, "worktree", "move", path, moved);
      git(s.repo, "worktree", "add", "--force", path, originalBranch);
      const replacementGitdir = git(path, "rev-parse", "--absolute-git-dir");
      if (rollback) await s.end(a.id, { isError: true });
      else {
        const pending: Promise<unknown>[] = [];
        s.emit("loop-closeout", { lines: [], pending });
        await Promise.all(pending);
      }
      assert.ok(existsSync(path), "a replacement allocation is not the recorded owner");
      assert.equal(git(path, "rev-parse", "--absolute-git-dir"), replacementGitdir);
      assert.ok(existsSync(moved), "original allocation is preserved too");
    } finally { s.restore(); }
  }
});

test("allocation refuses a worktrees parent symlink before touching its external target", async () => {
  const s = setup();
  try {
    const outside = join(fresh("lw-outside-"), "worktrees");
    mkdirSync(outside);
    symlinkSync(outside, join(s.runDir, "worktrees"), "dir");
    const a = await s.launch(brief("L1", "T1"));
    assert.equal(a.result?.block, true, "canonical run confinement is mandatory");
    assert.equal(a.input.cwd, undefined);
    assert.deepEqual(branches(s.repo), [], "no allocation may escape through a preexisting parent link");
  } finally { s.restore(); }
});

test("release refuses a newly symlinked worktrees parent without deleting the moved candidate", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const path = String(a.input.cwd);
    const movedRoot = join(fresh("lw-parent-moved-"), "worktrees");
    const { renameSync } = await import("node:fs");
    renameSync(join(s.runDir, "worktrees"), movedRoot);
    symlinkSync(movedRoot, join(s.runDir, "worktrees"), "dir");
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines: [], pending });
    await Promise.all(pending);
    assert.ok(existsSync(path), "symlink replacement must fail closed, not follow the parent link");
  } finally { s.restore(); }
});


test("released run tombstones survive reload and non-reused allocations prevent stale cwd adoption", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "released-run" });
    const oldPath = String(a.input.cwd);
    await s.loopState({ ev: "park", task: "T1", reason: "r", needs: "owner" });
    s.reload();
    const b = await s.launch(brief("L1", "T2"));
    await s.end(b.id, { runId: "replacement-run" });
    assert.notEqual(b.input.cwd, oldPath);
    for (const input of [{ action: "resume", id: "released-run" }, { action: "resume", runId: "released-" }, { action: "resume", dir: "/tmp/async-subagent-runs/released-run" }, { action: "resume", options: { dir: "/tmp/async-subagent-runs/released-run" } }]) {
      const refused = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "old-resume", input }, s.ctx);
      assert.equal(refused?.block, true);
      assert.match(refused.reason, /explicitly released/);
    }
    assert.ok(existsSync(String(b.input.cwd)));
  } finally { s.restore(); }
});

test("nested cwd resume refuses links, non-directories and missing cwd evidence, including after reload", async () => {
  for (const reload of [false, true]) {
    for (const replacement of ["symlink", "committed-symlink", "file", "missing-evidence"]) {
      const s = setup();
      try {
        mkdirSync(join(s.repo, "sub", "nested"), { recursive: true });
        writeFileSync(join(s.repo, "sub", "nested", "seed"), "seed");
        git(s.repo, "add", "sub/nested/seed");
        git(s.repo, "commit", "-qm", "nested-cwd");
        const a = await s.launch(brief("L1", "T1"), { isolation: "worktree", cwd: join(s.repo, "sub", "nested") });
        assert.equal(a.result, undefined);
        await s.end(a.id, { runId: "nested-run" });
        const path = s.path("L1");
        if (replacement === "missing-evidence") {
          for (const entry of s.entries) for (const tree of recordedTrees(entry.data)) delete tree.runCwds;
        } else {
          rmSync(join(path, "sub"), { recursive: true });
          if (replacement === "file") writeFileSync(join(path, "sub"), "not a directory");
          else {
            const outside = fresh("lw-external-cwd-");
            mkdirSync(join(outside, "nested"));
            symlinkSync(outside, join(path, "sub"), "dir");
            if (replacement === "committed-symlink") {
              git(path, "add", "sub");
              git(path, "commit", "-qm", "linked-cwd");
              assert.equal(git(path, "status", "--porcelain"), "");
            }
          }
        }
        // Even unchanged older state cannot guess the original cwd; reload enforces the same rule.
        if (reload || replacement === "missing-evidence") {
          const asyncDir = join(fresh("lw-resume-status-"), "nested-run");
          mkdirSync(asyncDir);
          writeFileSync(join(asyncDir, "status.json"), JSON.stringify({ state: "complete" }));
          for (const entry of s.entries) for (const tree of recordedTrees(entry.data)) tree.asyncDirs = { "nested-run": asyncDir };
          s.reload();
        }
        const refused = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "nested-resume", input: { action: "resume", id: "nested-run" } }, s.ctx);
        assert.equal(refused?.block, true, `${replacement}, reload=${reload}: nested cwd must be checked before native resume`);
        assert.match(refused.reason, /cwd/);
        assert.ok(existsSync(path), "refusal must not remove the candidate");
      } finally { s.restore(); }
    }
  }
});

test("each run retains its own cwd and ambiguous resume prefixes are refused across and within lanes", async () => {
  const s = setup();
  try {
    mkdirSync(join(s.repo, "sub"));
    writeFileSync(join(s.repo, "sub", "seed"), "seed");
    git(s.repo, "add", "sub/seed");
    git(s.repo, "commit", "-qm", "subdir");
    const a = await s.launch(brief("L1", "T1"), { worktree: true, cwd: join(s.repo, "sub") });
    await s.end(a.id, { runId: "shared-a" });
    const b = await s.launch(brief("L1", "T1"));
    await s.end(b.id, { runId: "shared-b" });
    const sameLane = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "same-lane", input: { action: "resume", id: "shared-" } }, s.ctx);
    assert.equal(sameLane?.block, true);
    assert.match(sameLane.reason, /ambiguous/);
    const c = await s.launch(brief("L2", "T2"));
    await s.end(c.id, { runId: "shared-c" });
    for (const target of ["shared-", "shared-a"]) {
      if (target === "shared-a") rmSync(join(s.path("L1"), "sub"), { recursive: true });
      const refused = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: target, input: { action: "resume", id: target } }, s.ctx);
      assert.equal(refused?.block, true);
      assert.match(refused.reason, target === "shared-" ? /ambiguous/ : /cwd/);
    }
    const tree = s.state().trees.find((t: any) => t.lane === "L1");
    assert.deepEqual(tree.runCwds, { "shared-a": "sub", "shared-b": "" });
    // An exact root-cwd run remains resumable even though another run's nested cwd was removed.
    const allowed = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "exact", input: { action: "resume", id: "shared-b" } }, s.ctx);
    assert.equal(allowed, undefined);
    await s.end("exact", { runId: "shared-b" });
    await s.loopState({ ev: "park", task: "T2", reason: "r", needs: "owner" });
  } finally { s.restore(); }
});

test("failed launch rollback preserves commits on its branch and only deletes an unchanged allocation base", async () => {
  for (const changed of [false, true]) {
    const s = setup();
    try {
      const a = await s.launch(brief("L1", "T1"));
      const path = s.path("L1");
      const branch = s.branch("L1");
      if (changed) {
        writeFileSync(join(path, "candidate"), "unique candidate");
        git(path, "add", "candidate");
        git(path, "commit", "-qm", "candidate");
      }
      const tip = git(path, "rev-parse", "HEAD");
      await s.end(a.id, { isError: true });
      assert.equal(existsSync(path), false);
      if (changed) assert.equal(git(s.repo, "rev-parse", branch), tip, "no-run-id error must not delete a committed candidate branch");
      else assert.deepEqual(branches(s.repo), []);
    } finally { s.restore(); }
  }
});

/** A lane's candidate patch at the lane policy's path, made the way the policy says: `git diff --binary <base>`. */
function writeCandidate(runDir: string, lane: string, path: string, base: string): string {
  writeFileSync(join(path, "work.txt"), "the lane's work\n");
  git(path, "add", "-N", "--", "work.txt");
  mkdirSync(join(runDir, lane), { recursive: true });
  const patch = join(runDir, lane, "candidate.patch");
  writeFileSync(patch, execFileSync("git", ["diff", "--binary", base], { cwd: path }));
  return patch;
}

test("an unverifiable retained worktree is kept and the lane is rebuilt from its base and candidate patch", async () => {
  const s = setup();
  try {
    const base = git(s.repo, "rev-parse", "HEAD");
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const old = s.path("L1");
    const patch = writeCandidate(s.runDir, "L1", old, base);
    // Ownership becomes unknown: the lane's checkout no longer sits on its allocation branch.
    git(old, "checkout", "-q", "--detach");
    s.reload();
    s.emit("subagent:async-complete", { runId: "run-1" });

    const resume = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "resume-1", input: { action: "resume", id: "run-1" } }, s.ctx);
    assert.equal(resume?.block, true, "a session cannot move to another cwd");
    const rebuilt = s.path("L1");
    assert.notEqual(rebuilt, old);
    assert.match(resume.reason, new RegExp(`rebuilt at ${rebuilt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} from base ${base} and `));
    assert.ok(resume.reason.includes(patch));
    assert.equal(readFileSync(join(rebuilt, "work.txt"), "utf8"), "the lane's work\n", "the candidate patch is applied");
    assert.equal(git(rebuilt, "rev-parse", "HEAD"), base);
    assert.equal(git(old, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "the unverified worktree is left untouched");
    assert.equal(readFileSync(join(old, "work.txt"), "utf8"), "the lane's work\n");
    const retry = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "resume-2", input: { action: "resume", id: "run-1" } }, s.ctx);
    assert.equal(retry?.block, true);
    assert.ok(retry.reason.includes(`replaced by one rebuilt at ${rebuilt}`), retry.reason);
    assert.equal(s.path("L1"), rebuilt, "a second resume rebuilds nothing more");

    // The root carries on: a fresh launch of the lane into the rebuilt worktree is accepted.
    const again = await s.launch(brief("L1", "T1"), { cwd: rebuilt });
    assert.equal(again.result, undefined);
    assert.equal(again.input.cwd, rebuilt);
    await s.end(again.id, { runId: "run-2" });
    s.emit("subagent:async-complete", { runId: "run-2" });

    // Closeout keeps the unverified worktree and names it, and keeps the dirty rebuilt one too.
    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    assert.equal(existsSync(old), true);
    assert.match(lines.join("\n"), /kept unknown: L1~unverified-/);
  } finally {
    s.restore();
  }
});

test("concurrent resumes of an unverifiable worktree rebuild it once and point at the same rebuilt worktree", async () => {
  const s = setup();
  const path = process.env.PATH;
  try {
    const base = git(s.repo, "rev-parse", "HEAD");
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const old = s.path("L1");
    writeCandidate(s.runDir, "L1", old, base);
    git(old, "checkout", "-q", "--detach");
    s.reload();
    s.emit("subagent:async-complete", { runId: "run-1" });
    // Hold the first HEAD read (the step a detached allocation fails) until the other resume has
    // verified and rebuilt, so that verification completes after the lane's record was replaced.
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = fresh("lw-slow-git-");
    const slots = fresh("lw-slow-git-slots-");
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      'case " $* " in *" symbolic-ref --quiet HEAD "*)',
      `  i=1; while ! mkdir "${slots}/$i" 2>/dev/null; do i=$((i+1)); done`,
      // The first caller holds until the test signals that the other resume has finished (bounded, so a
      // broken test cannot hang): no fixed delay stands in for how long the rebuild takes.
      `  if [ "$i" = 1 ]; then n=0; while [ ! -e "${slots}/release" ] && [ $n -lt 2400 ]; do sleep 0.05; n=$((n+1)); done; fi;;`,
      "esac",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    const resume = (id: string) => s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input: { action: "resume", id: "run-1" } }, s.ctx);
    // Start the held resume, wait until it is actually inside the held git call, run the other to
    // completion, then release the held one.
    const held = resume("resume-a");
    const heldDeadline = Date.now() + 120_000;
    while (!existsSync(join(slots, "1"))) {
      assert.ok(Date.now() < heldDeadline, "the first resume reached its held git call");
      await new Promise((r) => setTimeout(r, 20));
    }
    const other = await resume("resume-b");
    writeFileSync(join(slots, "release"), "");
    const results = [await held, other];
    process.env.PATH = path;

    const current = s.path("L1");
    assert.notEqual(current, old);
    const worktrees = git(s.repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));
    assert.equal(worktrees.length, 3, `the main checkout, the kept worktree and one rebuild\n${worktrees.join("\n")}`);
    for (const r of results) {
      assert.equal(r?.block, true);
      const named = /rebuilt at (\S+?)[;\s]/.exec(r.reason)?.[1];
      assert.equal(named, current, r.reason);
    }
    const again = await s.launch(brief("L1", "T1"), { cwd: current });
    assert.equal(again.result, undefined, "the named worktree is the lane's recorded one");
  } finally {
    process.env.PATH = path;
    s.restore();
  }
});

test("an unverifiable retained worktree with no candidate patch is refused and nothing is rebuilt", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const old = s.path("L1");
    git(old, "checkout", "-q", "--detach");
    s.reload();
    s.emit("subagent:async-complete", { runId: "run-1" });
    const resume = await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "resume-1", input: { action: "resume", id: "run-1" } }, s.ctx);
    assert.equal(resume?.block, true);
    assert.match(resume.reason, /ownership or confinement is unknown, and no worktree was rebuilt: there is no candidate patch to rebuild from/);
    assert.equal(s.path("L1"), old);
    assert.deepEqual(git(s.repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 2);
  } finally {
    s.restore();
  }
});

test("a rebuild whose rollback fails is recorded, never repeated, and reported at closeout", async () => {
  const s = setup();
  try {
    const base = git(s.repo, "rev-parse", "HEAD");
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const old = s.path("L1");
    writeCandidate(s.runDir, "L1", old, base);
    git(old, "checkout", "-q", "--detach");
    // A post-checkout hook generates a file the candidate patch also adds: the patch no longer
    // applies, and the generated file leaves the new worktree dirty, so rollback cannot remove it.
    const hooks = git(s.repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    writeFileSync(join(hooks, "hooks", "post-checkout"), "#!/bin/sh\necho generated > work.txt\n", { mode: 0o755 });
    s.reload();
    s.emit("subagent:async-complete", { runId: "run-1" });
    const listed = () => git(s.repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
    const resume = (id: string) => s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input: { action: "resume", id: "run-1" } }, s.ctx);

    const first = await resume("resume-1");
    assert.equal(first?.block, true);
    assert.match(first.reason, /no worktree was rebuilt: the candidate patch does not apply/);
    assert.equal(s.path("L1"), old, "the lane keeps its recorded allocation");
    const kept = listed().filter((p) => realpathSync(p) !== realpathSync(s.repo) && realpathSync(p) !== realpathSync(old));
    assert.equal(kept.length, 1, `one failed rebuild left behind\n${listed().join("\n")}`);
    const recordedLanes = () => s.state().trees as { lane: string; path: string }[];
    const record = recordedLanes().find((t) => realpathSync(t.path) === realpathSync(kept[0]));
    assert.ok(record, `the kept rebuild is a recorded allocation\n${JSON.stringify(recordedLanes())}`);
    assert.notEqual(record.lane, "L1", "it is kept under its own key, never the lane's");

    // A second resume, after a reload as well, makes no second orphan.
    s.reload();
    s.emit("subagent:async-complete", { runId: "run-1" });
    const second = await resume("resume-2");
    assert.equal(second?.block, true);
    assert.ok(second.reason.includes(kept[0]) || second.reason.includes(record.path), second.reason);
    assert.equal(listed().length, 3, `the main checkout, the unverified worktree and the kept rebuild\n${listed().join("\n")}`);

    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    assert.equal(existsSync(kept[0]), true, "a dirty failed rebuild is never removed");
    assert.ok(lines.join("\n").includes(`kept dirty: ${record.lane}`), lines.join("\n"));
  } finally {
    s.restore();
  }
});

test("a failed rebuild the operator removed stops blocking the lane once git no longer lists it", async () => {
  const s = setup();
  try {
    const base = git(s.repo, "rev-parse", "HEAD");
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "run-1" });
    const old = s.path("L1");
    writeCandidate(s.runDir, "L1", old, base);
    git(old, "checkout", "-q", "--detach");
    const hook = join(git(s.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "hooks", "post-checkout");
    writeFileSync(hook, "#!/bin/sh\necho generated > work.txt\n", { mode: 0o755 });
    s.reload();
    s.emit("subagent:async-complete", { runId: "run-1" });
    const resume = (id: string) => s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input: { action: "resume", id: "run-1" } }, s.ctx);
    assert.equal((await resume("resume-1"))?.block, true);
    const trees = () => s.state().trees as { lane: string; path: string; branch: string; rebuildOf?: string }[];
    const record = trees().find((t) => t.rebuildOf === "L1");
    assert.ok(record, "the failed rebuild is recorded");
    rmSync(hook);

    // Deleted but still listed by git: absence is not confirmed, so the lane stays refused.
    rmSync(record.path, { recursive: true, force: true });
    const listedStill = await resume("resume-2");
    assert.equal(listedStill?.block, true);
    assert.ok(listedStill.reason.includes(record.path), listedStill.reason);
    assert.equal(s.path("L1"), old);

    git(s.repo, "worktree", "prune");
    s.reload();
    s.emit("subagent:async-complete", { runId: "run-1" });
    const recovered = await resume("resume-3");
    assert.equal(recovered?.block, true, "a resumed session still cannot move to the new worktree");
    assert.match(recovered.reason, /was rebuilt at /);
    assert.notEqual(s.path("L1"), old);
    assert.equal(trees().some((t) => t.lane === record.lane), false, "the absent record is reconciled away");
    assert.equal(branches(s.repo).includes(record.branch), false, "its unused branch is gone");
  } finally {
    s.restore();
  }
});

test("simultaneous resumes retain single-flight ownership during asynchronous identity verification", async () => {
  const s = setup();
  try {
    const a = await s.launch(brief("L1", "T1"));
    await s.end(a.id, { runId: "resumable-run" });
    const resume = (id: string) => s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input: { action: "resume", id: "resumable-run" } }, s.ctx);
    const results = await Promise.all([resume("resume-a"), resume("resume-b")]);
    assert.equal(results.filter((r: any) => r?.block).length, 1);
    assert.equal(results.filter((r: any) => r === undefined).length, 1);
  } finally { s.restore(); }
});

// Native/default allocation is the package-owned path for scout and reviewer launches; a governed
// worker, senior or senior-escalation launch that would take it is refused (see the tests below), so
// these naming proofs drive it through a reviewer.
test("native naming is opaque, scoped and retains exact task/run identity through reload and revival", async () => {
  const s = setup();
  const task = ["H", "R", "N"].join("") + "-" + String(902).padStart(4, "0");
  const text = `Lane: N1 · Task: ${task} (private native identity) · Tier: guarded\nObjective: x`;
  try {
    for (const extra of [{}, { worktree: true }, { isolation: "worktree", lane: { version: 1, key: task, mode: "scout", claims: ["src/**"] } }]) {
      const a = await s.launch(text, { agent: "reviewer", ...extra });
      const metadata = a.input.lane as Record<string, unknown>;
      assert.equal(a.result, undefined);
      assert.equal(a.input.task, text, "do not redact the governed brief or context");
      assert.equal(a.input.cwd, undefined, "native/default allocations keep package-owned cwd binding");
      assert.equal(a.input.label, "N1", "the run is named by its lane id; the private task id stays out");
      assert.equal(metadata.key, nativeLaneKey(realpathSync(s.runDir), "N1", task));
      assert.match(String(metadata.key), /^r[0-9a-f]{32}l[0-9a-f]{32}$/);
      if ("lane" in extra) {
        assert.equal(metadata.mode, "scout");
        assert.deepEqual(metadata.claims, ["src/**"]);
      }
      await s.end(a.id, { runId: `native-${a.id}` });
    }
    s.reload();
    const input = { action: "resume", id: "native-call-1" };
    assert.equal(await s.handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "revive-native", input }, s.ctx), undefined);
    await s.end("revive-native", { runId: "revived-native" });
    const names = s.state().nativeNames;
    assert.deepEqual(names, [{ key: nativeLaneKey(realpathSync(s.runDir), "N1", task), lane: "N1", task, runs: ["native-call-1", "native-call-2", "native-call-3", "revived-native"] }]);
    assert.notEqual(nativeLaneKey(s.runDir, "N1", task), nativeLaneKey(s.runDir, "N2", task));
    assert.notEqual(nativeLaneKey(s.runDir, "N1", task), nativeLaneKey(s.runDir, "N1", task + "x"));
    assert.notEqual(nativeLaneKey(s.runDir, "N1", task), nativeLaneKey(s.runDir + "x", "N1", task));
  } finally { s.restore(); }
});

test("native naming reads lane metadata from pi-subagents 0.77.0 `options` and lifts it to one place", async () => {
  const s = setup();
  const text = "Lane: N1 · Task: T1 · Tier: guarded\nObjective: x";
  try {
    const a = await s.launch(text, { agent: "reviewer", isolation: "worktree", options: { lane: { version: 1, key: "caller", mode: "scout" }, context: "fresh" } });
    assert.equal(a.result, undefined);
    const metadata = a.input.lane as Record<string, unknown>;
    assert.equal(metadata.key, nativeLaneKey(realpathSync(s.runDir), "N1", "T1"));
    assert.equal(metadata.mode, "scout", "the caller's other lane fields are kept");
    assert.deepEqual(a.input.options, { context: "fresh" }, "no second, conflicting lane is left in options");
    const bad = await s.launch(text, { agent: "reviewer", worktree: true, options: { lane: { version: 1, key: "bad/key" } } });
    assert.equal(bad.result?.block, true);
  } finally { s.restore(); }
});

test("native naming refuses a top-level lane and a different options.lane, as pi-subagents does", async () => {
  const s = setup();
  const text = "Lane: N1 · Task: T1 · Tier: guarded\nObjective: x";
  try {
    const top = { version: 1, key: "one" };
    const inner = { version: 1, key: "two" };
    const conflict = await s.launch(text, { agent: "reviewer", worktree: true, lane: top, options: { lane: inner } });
    assert.equal(conflict.result?.block, true);
    assert.match(String(conflict.result?.reason), /lane/);
    assert.deepEqual(conflict.input.lane, top, "a refused input must not be healed");
    assert.deepEqual(conflict.input.options, { lane: inner }, "a refused input must not be healed");
    assert.equal(conflict.input.label, undefined, "a refused input gets no label");
    const same = await s.launch(text, { agent: "reviewer", worktree: true, lane: { ...top }, options: { lane: { ...top } } });
    assert.equal(same.result, undefined, "equal values in both places are one lane, as the package accepts");
    assert.equal((same.input.lane as Record<string, unknown>).key, nativeLaneKey(realpathSync(s.runDir), "N1", "T1"));
  } finally { s.restore(); }
});

test("native naming never repairs malformed lane metadata or changes explicit shared-cwd requests", async () => {
  const s = setup();
  const text = "Lane: N1 · Task: T1 · Tier: guarded\nObjective: x";
  try {
    for (const lane of [null, [], "bad", { version: 2, key: "valid" }, { version: 1, key: "bad/key" }, { version: 1, key: "" }]) {
      const a = await s.launch(text, { agent: "reviewer", worktree: true, lane });
      assert.equal(a.result?.block, true);
      assert.deepEqual(a.input.lane, lane, "a refused input must not be healed");
    }
    for (const extra of [{ worktree: false }, { isolation: "none" }, { isolation: "worktree", worktree: false }, { workflow: "example" }]) {
      const a = await s.launch(text, { agent: "reviewer", ...extra });
      assert.deepEqual(a.input, { agent: "reviewer", task: text, ...extra });
    }
    const extra = { version: 1, key: "valid", unexpected: true };
    const a = await s.launch(text, { agent: "reviewer", worktree: true, lane: extra });
    assert.equal((a.input.lane as Record<string, unknown>).unexpected, true, "unknown fields remain for package rejection");
    assert.equal(existsSync(join(s.runDir, "worktrees")), false);
  } finally { s.restore(); }
});

// A governed implementation lane that is not retained runs in the shared checkout (or a package
// worktree deleted on completion), so the root's own `cd <tree> && gate` is refused mid-lane.
const IMPLEMENTATION_AGENTS = ["worker", "composer", "senior", "senior-escalation"] as const;

test("a governed implementation lane without a retained worktree is refused with the fix spelled out", async () => {
  const s = setup();
  try {
    for (const agent of IMPLEMENTATION_AGENTS) {
      const lane = `G-${agent}`;
      for (const extra of [
        { agent },
        { agent, worktree: false },
        { agent, isolation: "none" },
        { agent, isolation: "worktree", worktree: false },
        { agent, options: { worktree: false } },
      ]) {
        const { input, result } = await s.launch(brief(lane, "T1"), extra);
        assert.equal(result?.block, true, `${JSON.stringify(extra)} must be refused`);
        assert.match(String(result?.reason), /worktree: true/);
        assert.match(String(result?.reason), /Landing: returns candidate/);
        assert.equal(input.cwd, undefined, "a refused call is not healed or rewritten");
      }
      // The flag without a Landing line, and a Landing line the extension does not retain for.
      const noLanding = await s.launch(`Lane: ${lane} · Task: T1 · Tier: guarded\nObjective: x`, { agent, worktree: true });
      assert.equal(noLanding.result?.block, true);
      assert.match(String(noLanding.result?.reason), /Landing: returns candidate/);
      const unsupported = await s.launch(brief(lane, "T1", "tracker-only"), { agent, isolation: "worktree" });
      assert.equal(unsupported.result?.block, true);
    }
    assert.equal(existsSync(join(s.runDir, "worktrees")), false, "a refusal allocates nothing");
  } finally {
    s.restore();
  }
});

const REFUSAL_OPENING = "Not launched: the brief or checkout needs correcting. This is not a permission block. Fix it and relaunch the same lane.";
const ACCEPTED_LANDING_LINES = ["Landing: returns candidate", "Landing: returns diagnosis", "Landing: pushes branch <name>", "Landing: lands-after-green"];

test("a read-only diagnosis lane has a Landing form and is retained like any governed lane", async () => {
  assert.deepEqual(parseLaneBrief(brief("D1", "T1", "returns diagnosis")), { lane: "D1", task: "T1", landing: "returns diagnosis" });
  assert.equal(parseLaneBrief(brief("D1", "T1", "returns diagnosis only, read-only")), null, "words after the form stay refused");
  const s = setup();
  try {
    let n = 0;
    for (const agent of IMPLEMENTATION_AGENTS) {
      const lane = `D${++n}`;
      const { input, result } = await s.launch(brief(lane, `T${n}`, "returns diagnosis"), { agent, worktree: true });
      assert.equal(result, undefined, agent);
      assert.equal(input.cwd, s.path(lane), "a diagnosis lane gets its own retained tree");
      assert.equal(input.worktree, false);
    }
  } finally {
    s.restore();
  }
});

test("each brief or checkout refusal opens with the not-a-permission-block wording and shows the accepted Landing lines", async () => {
  const s = setup({ marker: false });
  try {
    const header = (landing: string, tier = "guarded") => `Lane: N1 · Task: T1 · Tier: ${tier}\nLanding: ${landing}\nObjective: x`;
    // The five shapes a root met: a diagnosis form with no worktree, a cwd in another lane's tree,
    // an unreadable header, and two Landing lines with words after the form.
    const first = await s.launch(brief("O1", "T1"), { agent: "senior", worktree: true });
    assert.equal(first.result, undefined);
    await s.end(first.id, { runId: "run-o1" });
    const cases: [string, string, Record<string, unknown>, RegExp | undefined][] = [
      ["diagnosis without a worktree", brief("N1", "T1", "returns diagnosis"), { agent: "senior" }, undefined],
      ["cwd inside another lane's retained tree", brief("N2", "T1"), { agent: "senior", cwd: s.path("O1") }, /another lane's tree does not count/],
      ["unreadable header", header("returns candidate", "docs"), { agent: "senior", worktree: true }, /Got: `Lane: N1 · Task: T1 · Tier: docs`/],
      ["words after the diagnosis form", header("returns diagnosis only, read-only"), { agent: "senior", worktree: true }, /put nothing after the form/],
      ["words after the candidate form", header("returns candidate only, no live operations."), { agent: "worker", worktree: true }, /put nothing after the form/],
    ];
    for (const [name, task, extra, more] of cases) {
      const { input, result } = await s.launch(task, extra);
      const reason = String(result?.reason);
      assert.equal(result?.block, true, name);
      assert.ok(reason.startsWith(REFUSAL_OPENING), `${name}: ${reason}`);
      for (const line of ACCEPTED_LANDING_LINES) assert.ok(reason.includes(line), `${name} must show ${line}`);
      if (more) assert.match(reason, more, name);
      assert.equal(input.cwd, extra.cwd, `${name}: a refused call is not healed or rewritten`);
    }
  } finally {
    s.restore();
  }
});

test("the other refusals about the brief or checkout carry the same opening", async () => {
  const s = setup({ marker: false });
  try {
    const refused = async (name: string, task: string, extra: Record<string, unknown>) => {
      const { result } = await s.launch(task, extra);
      assert.equal(result?.block, true, name);
      assert.ok(String(result?.reason).startsWith(REFUSAL_OPENING), `${name}: ${String(result?.reason)}`);
    };
    await refused("lane id that cannot name a directory", brief("../x", "T9"), { worktree: true });
    await refused("base that is a revision expression", brief("B1", "T1"), { worktree: true, baseRef: "HEAD~1" });
    await refused("lane given twice", brief("B2", "T1"), { agent: "scout", lane: { version: 1, key: "a" }, options: { lane: { version: 1, key: "b" } } });
    await refused("malformed lane metadata", brief("B3", "T1"), { agent: "scout", lane: { version: 2, key: "a" } });
    const outside = fresh("lw-nongit-");
    await refused("cwd outside any repository", brief("B4", "T1"), { worktree: true, cwd: outside });

    const first = await s.launch(brief("B5", "T1"), { worktree: true });
    assert.equal(first.result, undefined);
    await s.end(first.id, { runId: "run-b5" });
    await refused("lane id that belongs to another task", brief("B5", "T2"), { worktree: true });
    await refused("cwd missing inside the lane's own tree", brief("B5", "T1"), { worktree: true, cwd: join(s.path("B5"), "no-such-dir") });

    writeFileSync(join(s.repo, "dirty.txt"), "uncommitted");
    await refused("dirty checkout", brief("B6", "T1"), { worktree: true });
  } finally {
    s.restore();
  }
});

test("a refusal that is not about the brief or checkout does not claim it is, and neither does a guard refusal", async () => {
  const s = setup({ marker: false });
  try {
    const live = await s.launch(brief("P1", "T1"), { worktree: true });
    assert.equal(live.result, undefined);
    const again = await s.launch(brief("P1", "T1"), { worktree: true });
    assert.equal(again.result?.block, true);
    assert.match(String(again.result?.reason), /already live/);
    assert.equal(String(again.result?.reason).includes("not a permission block"), false, "lane ownership is not a brief fault");

    const resume = await s.launch("", { action: "resume", id: "no-such-run" });
    assert.equal(String(resume.result?.reason ?? "").includes("not a permission block"), false);
  } finally {
    s.restore();
  }
  for (const decision of [
    evaluateSubagentCall({ agent: "not-a-roster-agent", task: "x" }),
    evaluateSubagentCall({ agent: "worker", task: "x", machine: "other" }),
  ]) {
    assert.equal(decision.block, true);
    assert.equal(String(decision.reason).includes("not a permission block"), false, "a true guard refusal keeps its own wording");
  }
});

test("a governed implementation lane with worktree true (or isolation worktree) and a Landing line is allowed and retained", async () => {
  const s = setup();
  try {
    let n = 0;
    for (const agent of IMPLEMENTATION_AGENTS) {
      for (const extra of [{ worktree: true }, { isolation: "worktree" }, { options: { worktree: true } }]) {
        const lane = `R${++n}`;
        const { input, result } = await s.launch(brief(lane, `T${n}`), { agent, ...extra });
        assert.equal(result, undefined, `${agent} ${JSON.stringify(extra)}`);
        assert.equal(input.cwd, s.path(lane));
      }
    }
  } finally {
    s.restore();
  }
});

test("a governed implementation lane may name an explicit cwd inside the tree already retained for that lane", async () => {
  const s = setup();
  try {
    const first = await s.launch(brief("L1", "T1"), { worktree: true });
    await s.end(first.id, { runId: "run-1" });
    const other = await s.launch(brief("L2", "T2"), { worktree: true });
    await s.end(other.id, { runId: "run-2" });
    mkdirSync(join(s.path("L1"), "sub"));
    // The retained tree of the same lane, and a subdirectory of it, are not refused.
    for (const cwd of [s.path("L1"), join(s.path("L1"), "sub")]) {
      const again = await s.launch(brief("L1", "T1"), { cwd });
      assert.equal(again.result, undefined, cwd);
      assert.equal(again.input.worktree, false, "the package's own worktree default is suppressed");
      assert.equal("isolation" in again.input, false);
      assert.equal(again.input.cwd, cwd);
      assert.equal(again.input.label, "L1", "a launch into the retained cwd is named by its lane id");
      await s.end(again.id, { runId: `again-${basename(cwd)}` });
    }
    const recorded = s.state().trees.find((t: any) => t.lane === "L1");
    assert.equal(recorded.runCwds["again-sub"], "sub", "the run is bookkept like any retained-lane run");
    assert.equal(existsSync(join(s.runDir, "worktrees")), true);
    assert.deepEqual(branches(s.repo).sort(), [s.branch("L1"), s.branch("L2")].sort(), "no further allocation");
    // A flag in the call does not reinstate a package worktree, and a conflicting shape is still refused.
    const flagged = await s.launch(brief("L1", "T1"), { cwd: s.path("L1"), options: { worktree: true, isolation: "worktree" } });
    assert.equal(flagged.result, undefined);
    assert.equal(flagged.input.worktree, false);
    assert.deepEqual(flagged.input.options, {});
    await s.end(flagged.id, { runId: "run-flagged" });
    const conflicting = await s.launch(brief("L1", "T1"), { cwd: s.path("L1"), isolation: "none" });
    assert.equal(conflicting.result?.block, true);
    assert.equal(conflicting.input.label, undefined, "a refused launch gets no label");
    // A second writer is refused while the lane's run is live, and admitted once it has finished.
    const live = await s.launch(brief("L1", "T1"), { cwd: s.path("L1") });
    assert.equal(live.result, undefined);
    s.emit("subagent:async-started", { id: "run-live", sessionId: "/sessions/s.jsonl" });
    await s.end(live.id, { runId: "run-live" });
    const second = await s.launch(brief("L1", "T1"), { cwd: s.path("L1") });
    assert.equal(second.result?.block, true);
    assert.match(String(second.result?.reason), /already live/);
    s.emit("subagent:async-complete", { runId: "run-live" });
    const third = await s.launch(brief("L1", "T1"), { cwd: s.path("L1") });
    assert.equal(third.result, undefined);
    await s.end(third.id, { runId: "run-third" });
    // The shared checkout, another lane's tree, a path that escapes the tree, a relative path, another
    // task on the lane id and a lane the extension never retained are refused.
    for (const [text, cwd] of [
      [brief("L1", "T1"), s.repo],
      [brief("L1", "T1"), s.path("L2")],
      [brief("L1", "T1"), join(s.path("L1"), "..", "..")],
      [brief("L1", "T1"), "relative/path"],
      [brief("L1", "T2"), s.path("L1")],
      [brief("L9", "T9"), s.path("L1")],
    ] as const) {
      const refused = await s.launch(text, { cwd });
      assert.equal(refused.result?.block, true, `${text} in ${cwd}`);
    }
    // Once the lane is released its tree is no longer retained.
    await s.loopState({ ev: "park", task: "T1", reason: "x", mode: "x" });
    assert.equal(existsSync(s.path("L1")), false);
    const afterRelease = await s.launch(brief("L1", "T1"), { cwd: s.path("L1") });
    assert.equal(afterRelease.result?.block, true);
  } finally {
    s.restore();
  }
});

test("scout, reviewer, ungoverned, workflow and resume calls are not subject to the retained-tree requirement", async () => {
  const s = setup();
  try {
    for (const agent of ["scout", "reviewer"]) {
      const { input, result } = await s.launch(brief(`S-${agent}`, "T1", "returns candidate"), { agent });
      assert.equal(result, undefined, agent);
      assert.equal(input.cwd, undefined, `${agent} is not given a retained tree`);
      const plain = await s.launch("Lane: P1 · Task: T1 · Tier: routine\nObjective: x", { agent, worktree: false });
      assert.equal(plain.result, undefined, agent);
    }
    // No header: not governed, so any agent runs as it always did.
    for (const agent of IMPLEMENTATION_AGENTS) {
      const ungoverned = await s.launch("Objective: no header", { agent });
      assert.equal(ungoverned.result, undefined, agent);
      assert.deepEqual(ungoverned.input, { agent, task: "Objective: no header" });
    }
    // Workflows keep their own validation.
    const workflow = await s.launch(brief("W1", "T1"), { workflow: "example" });
    assert.equal(workflow.result, undefined);
    // A resume or status call names a run, not a new launch.
    for (const action of ["resume", "status"]) {
      const call = { type: "tool_call", toolName: "subagent", toolCallId: `${action}-1`, input: { action, id: "no-such-run", agent: "worker", task: brief("L1", "T1") } };
      assert.equal(await s.handlers.get("tool_call")!(call, s.ctx), undefined, action);
    }
  } finally {
    s.restore();
  }
  // Outside a loop run there is no retention to require.
  const plain = setup({ marker: false });
  try {
    delete process.env.LOOP_PI_RUN_DIR;
    const { result } = await plain.launch(brief("L1", "T1"), { agent: "worker" });
    assert.equal(result, undefined);
  } finally {
    plain.restore();
  }
});

// The session holds the extension's state as full copies and deltas (state-journal.ts). Nothing may be lost
// to a resume, a fork, a crash between writes, an old entry or a retention sweep.
const stateBytes = (entries: { customType: string; data: unknown }[], ...types: string[]) =>
  entries.filter((e) => types.includes(e.customType)).reduce((sum, e) => sum + JSON.stringify(e.data).length, 0);
const withAsyncRoot = async (run: (root: string) => Promise<void>) => {
  const root = fresh("lw-async-");
  const previous = process.env.PI_SUBAGENTS_TEMP_ROOT;
  process.env.PI_SUBAGENTS_TEMP_ROOT = root;
  try {
    await run(root);
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
    else process.env.PI_SUBAGENTS_TEMP_ROOT = previous;
  }
};

test("the state written to the session grows with the number of lane changes, not with its square", async () => {
  const s = setup();
  await withAsyncRoot(async (root) => {
    try {
      const treeBytes: number[] = [];
      const patchBytes: number[] = [];
      for (let i = 1; i <= 40; i++) {
        const l = await s.launch(brief(`G${i}`, `T${i}`));
        assert.equal(l.result, undefined);
        await s.end(l.id, { runId: `run-${i}`, asyncDir: join(root, `run-${i}`) });
        if (i === 20 || i === 40) {
          treeBytes.push(stateBytes(s.entries, STATE_CUSTOM_TYPE, STATE_DELTA_CUSTOM_TYPE));
          patchBytes.push(stateBytes(s.entries, PATCH_STATE_CUSTOM_TYPE, PATCH_STATE_DELTA_CUSTOM_TYPE));
        }
      }
      // Twice the lanes is twice the changes: about twice the bytes. A full copy per change gives about four times.
      assert.ok(treeBytes[1] / treeBytes[0] < 2.7, `lane-worktrees-state grew ${(treeBytes[1] / treeBytes[0]).toFixed(2)}x for twice the lanes`);
      assert.ok(patchBytes[1] / patchBytes[0] < 2.7, `lane-patches-state grew ${(patchBytes[1] / patchBytes[0]).toFixed(2)}x for twice the lanes`);
      assert.ok(s.entries.some((e) => e.customType === STATE_DELTA_CUSTOM_TYPE), "between full copies only what changed is written");
    } finally {
      s.restore();
    }
  });
});

test("every lane is recovered from the session at any cut and after a land: resume, fork and a crash between writes", async () => {
  const s = setup();
  try {
    const marks: number[] = [];
    for (let i = 1; i <= 8; i++) {
      const l = await s.launch(brief(`R${i}`, `T${i}`));
      await s.end(l.id, { runId: `run-${i}` });
      marks.push(s.entries.length);
    }
    await s.loopState({ ev: "land", task: "T2", sha: "x", gate: "g", mode: "after-green" });
    assert.equal(existsSync(s.path("R2")), false, "a land releases the lane once its run is over");
    const known = async (lane: string) => {
      const { result } = await s.launch(brief(lane, "T-other"));
      return result?.block === true;
    };
    // A session cut after lane i's last write (a fork, or a crash before the next write) still holds lanes 1 to i.
    for (let i = 1; i <= 8; i += 1) {
      s.reload(marks[i - 1]);
      for (let lane = 1; lane <= i; lane++) assert.equal(await known(`R${lane}`), true, `cut at lane ${i} lost R${lane}`);
    }
    s.reload();
    assert.equal(await known("R2"), false, "a released lane stays released across a resume");
    for (const lane of [1, 3, 4, 5, 6, 7, 8]) assert.equal(await known(`R${lane}`), true, `R${lane}`);
    assert.ok(s.entries.some((e) => e.customType === STATE_DELTA_CUSTOM_TYPE), "the cuts above fell on deltas");
  } finally {
    s.restore();
  }
});

test("a session written with full entries only still loads, and the new entries continue it", async () => {
  const s = setup();
  try {
    const oldTree = (lane: string, task: string) => ({ lane, task, path: join(s.runDir, "worktrees", lane), branch: `loop/old-${lane}`, repo: s.repo, runs: [] });
    const old = { trees: [oldTree("A1", "TA"), oldTree("A2", "TB")], lastSeq: null, retiredRuns: ["released-run"], nativeNames: [{ key: "k1", lane: "A3", task: "TC", runs: [] }] };
    s.entries.push({ customType: STATE_CUSTOM_TYPE, data: old });
    s.reload();
    for (const lane of ["A1", "A2"]) {
      const { result } = await s.launch(brief(lane, "T-other"));
      assert.match(String(result?.reason), /already belongs to another task/, lane);
    }
    const resume = await s.launch("", { action: "resume", id: "released-run" });
    assert.match(String(resume.result?.reason), /explicitly released/, "retired runs load");

    const fresh9 = await s.launch(brief("A9", "T9"));
    assert.equal(fresh9.result, undefined);
    await s.end(fresh9.id, { runId: "run-9" });
    assert.equal(s.entries[0].data, old, "the old entry is left as it was");
    s.reload();
    for (const lane of ["A1", "A2", "A9"]) assert.equal((await s.launch(brief(lane, "T-other"))).result?.block, true, lane);
    const resumeAgain = await s.launch("", { action: "resume", id: "released-run" });
    assert.match(String(resumeAgain.result?.reason), /explicitly released/);
  } finally {
    s.restore();
  }
});

test("after a switch to another branch of the session the next write is a full copy", async () => {
  const s = setup();
  try {
    for (let i = 1; i <= 3; i++) {
      const l = await s.launch(brief(`S${i}`, `T${i}`));
      await s.end(l.id, { runId: `run-${i}` });
    }
    assert.equal(s.entries.at(-1)!.customType, STATE_DELTA_CUSTOM_TYPE);
    await s.handlers.get("session_tree")!({ type: "session_tree", newLeafId: "x", oldLeafId: "y" }, s.ctx);
    const l = await s.launch(brief("S4", "T4"));
    await s.end(l.id, { runId: "run-4" });
    const full = s.entries.findLast((e) => e.customType === STATE_CUSTOM_TYPE);
    assert.deepEqual(full?.data.trees.map((t: { lane: string }) => t.lane).sort(), ["S1", "S2", "S3", "S4"], "the whole state, not what changed since the other branch");
  } finally {
    s.restore();
  }
});

test("closeout after a resume from deltas sweeps every retained lane and reports each", async () => {
  const s = setup();
  try {
    for (let i = 1; i <= 6; i++) {
      const l = await s.launch(brief(`C${i}`, `T${i}`));
      await s.end(l.id, {});
    }
    assert.ok(s.entries.some((e) => e.customType === STATE_DELTA_CUSTOM_TYPE));
    s.reload();
    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    s.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    for (let i = 1; i <= 6; i++) assert.equal(existsSync(s.path(`C${i}`)), false, `C${i}`);
    assert.deepEqual(branches(s.repo), []);
    assert.match(lines[0], /removed 6 worktree\(s\)/);
  } finally {
    s.restore();
  }
});
