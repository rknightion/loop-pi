// Real pi/faux regressions for managed session quit/resume across launcher run directories:
// ordinary managed resume (including a cross-repository candidate committed without a patch),
// intervening plain resume, audit and lane-history continuity, refusal of unrelated paths,
// symlinks and mismatched ownership, and distinguishing a missing history file from zero lanes.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FAUX_EXTENSION,
  PI_SUBAGENTS_PACKAGE_DIR,
  cleanupAllAfterExit,
  expectDetachedRuns,
  freshDir,
  startPiRpc,
  waitForCondition,
  waitForDetachedWriters,
  writeFauxScript,
} from "../loop-guard/rpc-test-helpers.ts";
import { hermeticFixtureEnv } from "../test-support/hermetic-env.ts";
import { adoptNopushLauncher } from "../test-support/lane-agents.ts";
import loopContinuation from "../loop-continuation/index.ts";
import { installLaneLedger } from "../loop-status/lane-ledger.ts";
import laneWorktrees from "./index.ts";

after(() => cleanupAllAfterExit());

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const GUARD = join(HERE, "..", "loop-guard", "root.ts");
const CONTINUATION = join(HERE, "..", "loop-continuation", "index.ts");
const WAIT_ROOT = join(HERE, "..", "loop-wait", "root.ts");
const STATUS = join(HERE, "..", "loop-status", "index.ts");
const WORKTREES = join(HERE, "index.ts");
const RESUME_HELPER = join(HERE, "fixtures", "resume-helper.ts");
const AUDIT_BIN = join(REPO_ROOT, "bin", "loop-pi-audit");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: hermeticFixtureEnv(), encoding: "utf8", timeout: 15_000 }).trim();

function initRepoWithBareOrigin(parent: string, name: string): { repo: string; origin: string; base: string } {
  const origin = join(parent, `${name}-origin.git`);
  const repo = join(parent, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", origin], { env: hermeticFixtureEnv(), timeout: 15_000 });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "seed.txt"), `${name}-seed\n`);
  git(repo, "add", "seed.txt");
  git(repo, "commit", "-qm", `${name}-init`);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "HEAD:refs/heads/main");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { repo, origin, base: git(repo, "rev-parse", "HEAD") };
}

function makeGhStubBin(parent: string): string {
  const binDir = join(parent, "gh-stub-bin");
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, "#!/bin/sh\necho '[]'\n");
  chmodSync(ghPath, 0o755);
  return binDir;
}

function runAudit(args: string[], env: Record<string, string | undefined>): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(AUDIT_BIN, args, {
    env: { ...hermeticFixtureEnv(), ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function setupWorkerHome(): { agentDir: string; subRoot: string } {
  const agentDir = freshDir("lw-resume-home-");
  const subRoot = freshDir("lw-resume-sub-");
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  mkdirSync(join(agentDir, "bin"), { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [PI_SUBAGENTS_PACKAGE_DIR],
      subagents: { agentExcludeDirs: ["~/.agents"], worktree: true },
    }),
  );
  writeFileSync(
    join(agentDir, "agents", "worker.md"),
    [
      "---",
      "name: worker",
      "description: Managed resume repair worker",
      "tools: bash",
      "extensions: []",
      `subagentOnlyExtensions: ${FAUX_EXTENSION}`,
      "model: faux/faux-1",
      "---",
      "",
      "worker",
    ].join("\n"),
  );
  adoptNopushLauncher(agentDir);
  return { agentDir, subRoot };
}

test("ordinary managed quit/resume rebinds cross-repo candidate without patch, repairs in place, and preserves audit and lane-history continuity", { timeout: 180_000 }, async () => {
  const scratch = freshDir("lw-managed-resume-");
  const runsRoot = join(scratch, "runs");
  mkdirSync(runsRoot, { recursive: true });
  const runDir1 = mkdtempSync(join(runsRoot, "20261224T100000Z-main-"));
  const runDir2 = mkdtempSync(join(runsRoot, "20261224T110000Z-main-"));
  const out = join(scratch, "out");
  mkdirSync(out, { recursive: true });

  const main = initRepoWithBareOrigin(scratch, "repo-main");
  const cross = initRepoWithBareOrigin(scratch, "repo-cross");
  const ghStubBin = makeGhStubBin(scratch);
  const auditPath = `${ghStubBin}:${process.env.PATH ?? ""}`;

  // Simulate launcher audit begin for mainRepo and audit add for crossRepo in runDir1, with proto marker.
  assert.equal(runAudit(["begin", main.repo, "--run-dir", runDir1], { PATH: auditPath }).status, 0);
  assert.equal(runAudit(["add", cross.repo, "--run-dir", runDir1], { PATH: auditPath }).status, 0);
  writeFileSync(join(runDir1, "loop-pi-proto"), "2\n");
  assert.equal(runAudit(["retain-protocol", "--run-dir", runDir1], { PATH: auditPath }).status, 0);
  const authority = join(runDir1, "AUTHORITY.md");
  writeFileSync(authority, "Release: acme/widget\n");
  assert.equal(runAudit(["freeze-grants", "--run-dir", runDir1, authority], { PATH: auditPath }).status, 0);
  const frozenGrants = JSON.parse(readFileSync(join(runDir1, "audit-before.json"), "utf8")).release_grants;
  assert.ok(frozenGrants);

  const { agentDir, subRoot } = setupWorkerHome();
  const script = writeFauxScript([
    {
      match: "PUSH_MAIN_1",
      once: true,
      toolCalls: [{
        name: "bash",
        args: {
          command: "echo session1 > s1.txt && git add s1.txt && git commit -qm session1 && git push origin HEAD:refs/heads/main",
        },
      }],
    },
    {
      match: "SPAWN_CROSS",
      once: true,
      toolCalls: [{
        name: "subagent",
        args: {
          agent: "worker",
          cwd: cross.repo,
          worktree: true,
          task: "Lane: L1 · Task: T-101 · Tier: guarded\nLanding: returns candidate\nObjective: CROSS_CANDIDATE",
        },
      }],
    },
    {
      match: "CROSS_CANDIDATE",
      once: true,
      toolCalls: [{
        name: "bash",
        args: {
          command: `pwd > '${out}/first-cwd' && echo candidate > feature.txt && git add feature.txt && git commit -qm candidate && echo CROSS_COMMITTED`,
        },
      }],
    },
    {
      match: "CROSS_COMMITTED",
      once: true,
      text: '```lane-return\n{"v":3,"lane":"L1","task":"T-101","status":"candidate","check":"unit","exit":0,"tail":"ok","questions":[]}\n```\nCANDIDATE_SENTINEL',
    },
    {
      match: "RESUME_REPAIR",
      once: true,
      toolCalls: [{
        name: "subagent_resume",
        args: { id: "LAST_RUN", message: "REPAIR_FOLLOWUP" },
      }],
    },
    {
      match: "REPAIR_FOLLOWUP",
      once: true,
      toolCalls: [{
        name: "bash",
        args: {
          command: `pwd > '${out}/repair-cwd' && echo repaired > feature.txt && git commit -qm repair -- feature.txt && echo REPAIR_COMMITTED`,
        },
      }],
    },
    {
      match: "REPAIR_COMMITTED",
      once: true,
      text: '```lane-return\n{"v":3,"lane":"L1","task":"T-101","status":"complete","check":"unit","exit":0,"tail":"repaired","questions":[]}\n```\nREPAIR_SENTINEL',
    },
    {
      match: "PUSH_CROSS_2",
      once: true,
      toolCalls: [{
        name: "bash",
        args: { command: `git -C '${cross.repo}' push origin HEAD:refs/heads/main` },
      }],
    },
    { match: ".*", text: "ok" },
  ]);

  const extensions = [FAUX_EXTENSION, RESUME_HELPER, GUARD, CONTINUATION, WORKTREES, STATUS, WAIT_ROOT];
  const baseOpts = {
    extensions,
    fauxScriptPath: script,
    agentDir,
    subagentTempRoot: subRoot,
    cwd: main.repo,
    extraArgs: ["--exclude-tools", "subagents_enable"],
  };

  let session = startPiRpc({
    ...baseOpts,
    sessionArgs: [],
    env: { LOOP_PI_RUN_DIR: runDir1, LOOP_PI_REPO: main.repo, PATH: auditPath },
  });

  try {
    // 1. Push on mainRepo in Session 1 (logged in runDir1/push-log.jsonl).
    session.send({ id: "push1", type: "prompt", message: "PUSH_MAIN_1" });
    await session.waitFor((e) => e.type === "agent_settled", 45_000);
    assert.ok(existsSync(join(runDir1, "push-log.jsonl")), "Session 1 push was logged in runDir1");

    // 2. Dispatch cross-repo worker in Session 1; worker commits candidate with NO candidate.patch.
    expectDetachedRuns(subRoot, 1);
    const beforeSpawn = session.events.length;
    session.send({ id: "spawn", type: "prompt", message: "SPAWN_CROSS" });
    const launch = await session.waitFor(
      (e) => e.type === "tool_execution_end" && e.toolName === "subagent" && session.events.indexOf(e) >= beforeSpawn,
      45_000,
    );
    assert.equal(launch.isError ?? false, false, JSON.stringify(launch.result));
    await session.waitFor((e) => e.type === "message_end" && JSON.stringify(e.message).includes("CANDIDATE_SENTINEL"), 60_000);
    await waitForDetachedWriters(subRoot, 1);
    await session.waitFor((e) => e.type === "agent_settled", 30_000);

    const treePath = readFileSync(join(out, "first-cwd"), "utf8").trim();
    assert.equal(dirname(treePath), realpathSync(join(runDir1, "worktrees")));
    const branch = git(treePath, "branch", "--show-current");
    const candidateSha = git(treePath, "rev-parse", "HEAD");
    assert.equal(existsSync(join(runDir1, "L1", "candidate.patch")), false, "no patch file exists");

    const details = (launch.result as { details: { runId?: string; asyncId?: string } }).details;
    const firstRunId = details.runId ?? details.asyncId!;
    const childStatus = JSON.parse(readFileSync(join(subRoot, "async-subagent-runs", firstRunId, "status.json"), "utf8"));
    const childSession = childStatus.steps[0].sessionFile as string;
    const originalChildTranscript = readFileSync(childSession, "utf8");

    // Verify lane-history.json in runDir1 recorded L1.
    await waitForCondition(() => {
      const p = join(runDir1, "lane-history.json");
      if (!existsSync(p)) return undefined;
      const rows = JSON.parse(readFileSync(p, "utf8"));
      return Array.isArray(rows) && rows.length === 1 ? rows : undefined;
    }, 15_000);

    session.send({ id: "state1", type: "get_state" });
    const state1 = await session.waitFor((e) => e.type === "response" && e.id === "state1", 10_000);
    const sessionFile = (state1.data as { sessionFile: string }).sessionFile;
    const sessionId = (state1.data as { sessionId: string }).sessionId;
    assert.ok(sessionFile && sessionId);

    // 3. Ordinary managed quit.
    await session.close();
    assert.ok(existsSync(treePath), "quit preserves cross-repo worktree");

    // 4. Managed launcher creates a NEW runDir2 and runs `loop-pi-audit begin mainRepo`.
    assert.equal(runAudit(["begin", main.repo, "--run-dir", runDir2], { PATH: auditPath }).status, 0);

    // 5. Resume the same session under runDir2.
    session = startPiRpc({
      ...baseOpts,
      sessionArgs: ["--session", sessionFile],
      env: { LOOP_PI_RUN_DIR: runDir2, LOOP_PI_REPO: main.repo, PATH: auditPath },
    });

    session.send({ id: "state2", type: "get_state" });
    const state2 = await session.waitFor((e) => e.type === "response" && e.id === "state2", 10_000);
    assert.equal((state2.data as { sessionId: string }).sessionId, sessionId, "resumed session retains original session ID");

    // 6. Resume the original worker for a real repair in its verified cross-repo worktree.
    const beforeResume = session.events.length;
    session.send({ id: "resume-repair", type: "prompt", message: "RESUME_REPAIR" });
    const resumed = await session.waitFor(
      (e) => e.type === "tool_execution_end" && e.toolName === "subagent_resume" && session.events.indexOf(e) >= beforeResume,
      45_000,
    );
    assert.equal(resumed.isError ?? false, false, `resuming verified cross-repo worker must succeed: ${JSON.stringify(resumed.result)}`);
    expectDetachedRuns(subRoot, 2);
    await session.waitFor(
      (e) => e.type === "message_end" && session.events.indexOf(e) >= beforeResume && JSON.stringify(e.message).includes("REPAIR_SENTINEL"),
      60_000,
    );
    await waitForDetachedWriters(subRoot, 2);
    await session.waitFor((e) => e.type === "agent_settled" && session.events.indexOf(e) >= beforeResume, 30_000);

    // 7. lane-history.json in runDir2 must preserve the prior completed lane plus the repair, not start empty.
    const carriedHistory = await waitForCondition(() => {
      const p = join(runDir2, "lane-history.json");
      if (!existsSync(p)) return undefined;
      const rows = JSON.parse(readFileSync(p, "utf8"));
      return Array.isArray(rows) && rows.length >= 2 ? rows : undefined;
    }, 15_000).catch(() => null);
    assert.ok(carriedHistory, `runDir2/lane-history.json should carry forward prior completed lane plus repair; got ${existsSync(join(runDir2, "lane-history.json")) ? readFileSync(join(runDir2, "lane-history.json"), "utf8") : "<missing>"}`);
    assert.equal(carriedHistory[0].lane, "L1");
    assert.equal(carriedHistory.length, 2);

    // 8. Audit continuity: runDir2 preserves runDir1's pre-push mainRepo baseline, crossRepo baseline, protocol: 2, marker and push-log.
    const mergedBefore = JSON.parse(readFileSync(join(runDir2, "audit-before.json"), "utf8"));
    assert.equal(mergedBefore.protocol, 2, "protocol: 2 carried across launcher directories");
    assert.deepEqual(mergedBefore.release_grants, frozenGrants, "the release grants frozen in Session 1 still bind Session 2");
    assert.equal(
      mergedBefore.repos[realpathSync(main.repo)]?.remotes?.origin?.refs?.["refs/heads/main"],
      main.base,
      "runDir2 audit-before keeps Session 1's original mainRepo baseline, not the post-push snapshot",
    );
    assert.equal(
      mergedBefore.repos[realpathSync(cross.repo)]?.remotes?.origin?.refs?.["refs/heads/main"],
      cross.base,
      "runDir2 audit-before preserves crossRepo baseline from runDir1",
    );
    assert.equal(existsSync(join(runDir2, "loop-pi-proto")), true, "loop-pi-proto restored in runDir2");

    // 9. Verify the real repair landed in the exact original worktree on top of the candidate commit and original transcript.
    assert.equal(readFileSync(join(out, "repair-cwd"), "utf8").trim(), treePath);
    assert.equal(git(treePath, "branch", "--show-current"), branch);
    assert.equal(git(treePath, "rev-parse", "HEAD^"), candidateSha);
    assert.equal(readFileSync(join(treePath, "feature.txt"), "utf8"), "repaired\n");
    assert.ok(readFileSync(childSession, "utf8").includes(originalChildTranscript.trim()), "repair appends to original child context");

    // 10. Merge repaired cross-repo branch and push in Session 2, then run real loop-pi-audit closeout on runDir2.
    git(cross.repo, "merge", "-q", "--ff-only", branch);
    const beforePush2 = session.events.length;
    session.send({ id: "push2", type: "prompt", message: "PUSH_CROSS_2" });
    await session.waitFor((e) => e.type === "agent_settled" && session.events.indexOf(e) >= beforePush2, 45_000);

    const closeoutAudit = runAudit(
      ["closeout", "--run-dir", runDir2, "--push-log", join(runDir2, "push-log.jsonl")],
      { PATH: auditPath },
    );
    assert.equal(closeoutAudit.status, 0, `audit closeout across both sessions must pass:\n${closeoutAudit.stdout}\n${closeoutAudit.stderr}`);
    assert.match(closeoutAudit.stdout, /every remote change is accounted for/);

    // 11. /loop-closeout sweeps the rebound cross-repo worktree cleanly and deletes its merged branch.
    session.send({ id: "closeout", type: "prompt", message: "/loop-closeout" });
    const closed = await session.waitFor((e) => e.type === "response" && e.id === "closeout", 30_000);
    assert.equal(closed.success, true, JSON.stringify(closed));
    assert.equal(existsSync(treePath), false, "closeout removes clean rebound worktree");
    assert.equal(git(cross.repo, "branch", "--list", branch), "", "merged cross-repo branch deleted");
  } finally {
    await session.close();
  }
});

test("intervening plain resume preserves verified worker ownership so subsequent managed resume repairs in place", { timeout: 180_000 }, async () => {
  const scratch = freshDir("lw-plain-between-");
  const runsRoot = join(scratch, "runs");
  mkdirSync(runsRoot, { recursive: true });
  const runDir1 = mkdtempSync(join(runsRoot, "20261224T120000Z-app-"));
  const runDir2 = mkdtempSync(join(runsRoot, "20261224T130000Z-app-"));
  const out = join(scratch, "out");
  mkdirSync(out, { recursive: true });

  const main = initRepoWithBareOrigin(scratch, "repo-app");
  const { agentDir, subRoot } = setupWorkerHome();
  const script = writeFauxScript([
    {
      match: "SPAWN_WORKER",
      once: true,
      toolCalls: [{
        name: "subagent",
        args: {
          agent: "worker",
          worktree: true,
          task: "Lane: L2 · Task: T-202 · Tier: guarded\nLanding: returns candidate\nObjective: INITIAL_WORK",
        },
      }],
    },
    {
      match: "INITIAL_WORK",
      once: true,
      toolCalls: [{
        name: "bash",
        args: {
          command: `pwd > '${out}/first-cwd' && echo v1 > work.txt && git add work.txt && git commit -qm v1 && echo V1_DONE`,
        },
      }],
    },
    {
      match: "V1_DONE",
      once: true,
      text: '```lane-return\n{"v":3,"lane":"L2","task":"T-202","status":"candidate","check":"unit","exit":0,"tail":"v1","questions":[]}\n```\nV1_RETURNED',
    },
    { match: "PLAIN_CHECK", once: true, text: "PLAIN_OK" },
    {
      match: "RESUME_AFTER_PLAIN",
      once: true,
      toolCalls: [{
        name: "subagent_resume",
        args: { id: "LAST_RUN", message: "REPAIR_V2" },
      }],
    },
    {
      match: "REPAIR_V2",
      once: true,
      toolCalls: [{
        name: "bash",
        args: {
          command: `pwd > '${out}/repair-cwd' && echo v2 > work.txt && git commit -qm v2 -- work.txt && echo V2_DONE`,
        },
      }],
    },
    {
      match: "V2_DONE",
      once: true,
      text: '```lane-return\n{"v":3,"lane":"L2","task":"T-202","status":"complete","check":"unit","exit":0,"tail":"v2","questions":[]}\n```\nV2_RETURNED',
    },
    { match: ".*", text: "ok" },
  ]);

  const extensions = [FAUX_EXTENSION, RESUME_HELPER, GUARD, CONTINUATION, WORKTREES, STATUS, WAIT_ROOT];
  const baseOpts = {
    extensions,
    fauxScriptPath: script,
    agentDir,
    subagentTempRoot: subRoot,
    cwd: main.repo,
    extraArgs: ["--exclude-tools", "subagents_enable"],
  };

  let session = startPiRpc({
    ...baseOpts,
    sessionArgs: [],
    env: { LOOP_PI_RUN_DIR: runDir1, LOOP_PI_REPO: main.repo },
  });

  try {
    expectDetachedRuns(subRoot, 1);
    const beforeSpawn = session.events.length;
    session.send({ id: "spawn", type: "prompt", message: "SPAWN_WORKER" });
    const launch = await session.waitFor(
      (e) => e.type === "tool_execution_end" && e.toolName === "subagent" && session.events.indexOf(e) >= beforeSpawn,
      45_000,
    );
    assert.equal(launch.isError ?? false, false, JSON.stringify(launch.result));
    await session.waitFor((e) => e.type === "message_end" && JSON.stringify(e.message).includes("V1_RETURNED"), 60_000);
    await waitForDetachedWriters(subRoot, 1);
    await session.waitFor((e) => e.type === "agent_settled", 30_000);

    const treePath = readFileSync(join(out, "first-cwd"), "utf8").trim();
    const candidateSha = git(treePath, "rev-parse", "HEAD");
    const details = (launch.result as { details: { runId?: string; asyncId?: string } }).details;
    const firstRunId = details.runId ?? details.asyncId!;
    const childSession = JSON.parse(readFileSync(join(subRoot, "async-subagent-runs", firstRunId, "status.json"), "utf8")).steps[0].sessionFile as string;
    const originalChildTranscript = readFileSync(childSession, "utf8");

    await waitForCondition(() => {
      const p = join(runDir1, "lane-history.json");
      if (!existsSync(p)) return undefined;
      const rows = JSON.parse(readFileSync(p, "utf8"));
      return Array.isArray(rows) && rows.length === 1 ? rows : undefined;
    }, 15_000);

    session.send({ id: "state1", type: "get_state" });
    const state1 = await session.waitFor((e) => e.type === "response" && e.id === "state1", 10_000);
    const sessionFile = (state1.data as { sessionFile: string }).sessionFile;
    await session.close();

    // Intervening plain resume: NO LOOP_PI_RUN_DIR.
    session = startPiRpc({
      ...baseOpts,
      sessionArgs: ["--session", sessionFile],
      env: {},
    });
    session.send({ id: "plain", type: "prompt", message: "PLAIN_CHECK" });
    await session.waitFor((e) => e.type === "agent_settled", 30_000);
    await session.close();

    // Subsequent managed resume in runDir2.
    session = startPiRpc({
      ...baseOpts,
      sessionArgs: ["--session", sessionFile],
      env: { LOOP_PI_RUN_DIR: runDir2, LOOP_PI_REPO: main.repo },
    });

    const beforeResume = session.events.length;
    session.send({ id: "resume", type: "prompt", message: "RESUME_AFTER_PLAIN" });
    const resumed = await session.waitFor(
      (e) => e.type === "tool_execution_end" && e.toolName === "subagent_resume" && session.events.indexOf(e) >= beforeResume,
      45_000,
    );
    assert.equal(resumed.isError ?? false, false, `managed resume after intervening plain resume must succeed: ${JSON.stringify(resumed.result)}`);
    expectDetachedRuns(subRoot, 2);
    await session.waitFor(
      (e) => e.type === "message_end" && session.events.indexOf(e) >= beforeResume && JSON.stringify(e.message).includes("V2_RETURNED"),
      60_000,
    );
    await waitForDetachedWriters(subRoot, 2);

    assert.equal(readFileSync(join(out, "repair-cwd"), "utf8").trim(), treePath);
    assert.equal(git(treePath, "rev-parse", "HEAD^"), candidateSha);
    assert.equal(readFileSync(join(treePath, "work.txt"), "utf8"), "v2\n");
    assert.ok(readFileSync(childSession, "utf8").includes(originalChildTranscript.trim()));

    const history2 = await waitForCondition(() => {
      const p = join(runDir2, "lane-history.json");
      if (!existsSync(p)) return undefined;
      const rows = JSON.parse(readFileSync(p, "utf8"));
      return Array.isArray(rows) && rows.length >= 2 ? rows : undefined;
    }, 15_000);
    assert.equal(history2[0].lane, "L2");
    assert.equal(history2.length, 2);
  } finally {
    await session.close();
  }
});

test("rebind refuses unrelated paths, symlinks, forked sessions, and mismatched session ownership", async () => {
  const scratch = freshDir("lw-refusal-");
  const runsRoot = join(scratch, "runs");
  const otherRoot = join(scratch, "other-runs");
  mkdirSync(runsRoot, { recursive: true });
  mkdirSync(otherRoot, { recursive: true });
  const main = initRepoWithBareOrigin(scratch, "repo-refusal");

  type Handler = (event: unknown, ctx: unknown) => unknown;
  type BlockVerdict = { block?: boolean; reason?: string } | undefined;

  async function allocateIn(runDir: string, sessionId: string) {
    const previous = process.env.LOOP_PI_RUN_DIR;
    process.env.LOOP_PI_RUN_DIR = runDir;
    const handlers = new Map<string, Handler>();
    const bus = new Map<string, ((d: unknown) => void)[]>();
    const entries: { customType: string; data: unknown }[] = [];
    const api = {
      on: (n: string, h: Handler) => handlers.set(n, h),
      appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
      events: {
        on: (n: string, h: (d: unknown) => void) => {
          bus.set(n, [...(bus.get(n) ?? []), h]);
          return () => undefined;
        },
        emit: (n: string, d: unknown) => (bus.get(n) ?? []).forEach((h) => h(d)),
      },
    };
    laneWorktrees(api as never);
    const makeCtx = (sid: string, branch: unknown[], parentSession?: string) => ({
      cwd: main.repo,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => sid,
        getSessionFile: () => `/sessions/${sid}.jsonl`,
        getBranch: () => branch,
        getHeader: () => ({ id: sid, ...(parentSession ? { parentSession } : {}) }),
      },
    });
    const ctx = makeCtx(sessionId, []);
    handlers.get("session_start")!({ type: "session_start" }, ctx);
    const input: Record<string, unknown> = {
      agent: "worker",
      task: "Lane: L1 · Task: T-1 · Tier: guarded\nLanding: returns candidate\nObjective: test",
      worktree: true,
    };
    const launched = await handlers.get("tool_call")!({ type: "tool_call", toolName: "subagent", toolCallId: "c1", input }, ctx);
    assert.equal(launched, undefined);
    await handlers.get("tool_execution_end")!(
      { type: "tool_execution_end", toolCallId: "c1", toolName: "subagent", isError: false, result: { details: { runId: "run-1" } } },
      ctx,
    );
    api.events.emit("subagent:async-complete", { runId: "run-1" });
    const tryResumeIn = async (nextRunDir: string, nextSessionId: string, parentSession?: string): Promise<BlockVerdict> => {
      process.env.LOOP_PI_RUN_DIR = nextRunDir;
      const branch = entries.map((e) => ({ type: "custom", customType: e.customType, data: JSON.parse(JSON.stringify(e.data)) }));
      const nextCtx = makeCtx(nextSessionId, branch, parentSession);
      handlers.get("session_start")!({ type: "session_start", reason: "resume" }, nextCtx);
      api.events.emit("subagent:async-complete", { runId: "run-1" });
      return (await handlers.get("tool_call")!(
        { type: "tool_call", toolName: "subagent", toolCallId: "r1", input: { action: "resume", id: "run-1" } },
        nextCtx,
      )) as BlockVerdict;
    };
    const restore = () => {
      if (previous === undefined) delete process.env.LOOP_PI_RUN_DIR;
      else process.env.LOOP_PI_RUN_DIR = previous;
    };
    return { entries, tryResumeIn, restore };
  }

  // 1. Unrelated path (different parent directory than current runs root).
  {
    const outsideRun = mkdtempSync(join(otherRoot, "run-outside-"));
    const siblingRun = mkdtempSync(join(runsRoot, "run-current-"));
    const h = await allocateIn(outsideRun, "sess-unrelated");
    try {
      const res = await h.tryResumeIn(siblingRun, "sess-unrelated");
      assert.equal(res?.block, true, "prior run dir outside current runs container must be refused");
    } finally {
      h.restore();
    }
  }

  // 2. Mismatched session ownership (different sessionId) and forked session (parentSession set).
  {
    const run1 = mkdtempSync(join(runsRoot, "run-owner-1-"));
    const run2 = mkdtempSync(join(runsRoot, "run-owner-2-"));
    const run3 = mkdtempSync(join(runsRoot, "run-owner-3-"));
    const h = await allocateIn(run1, "sess-orig");
    try {
      const wrongSession = await h.tryResumeIn(run2, "sess-different");
      assert.equal(wrongSession?.block, true, "different sessionId must be refused");
      const forked = await h.tryResumeIn(run3, "sess-orig", "/sessions/parent.jsonl");
      assert.equal(forked?.block, true, "forked session must be refused");
    } finally {
      h.restore();
    }
  }

  // 3. Symlinked prior run directory (replaced by a link to a moved directory).
  {
    const run1 = mkdtempSync(join(runsRoot, "run-link-1-"));
    const run2 = mkdtempSync(join(runsRoot, "run-link-2-"));
    const h = await allocateIn(run1, "sess-link");
    try {
      const moved = join(scratch, "moved-run1");
      execFileSync("mv", [run1, moved]);
      symlinkSync(moved, run1, "dir");
      const linked = await h.tryResumeIn(run2, "sess-link");
      assert.equal(linked?.block, true, "symlinked prior run root must be refused");
    } finally {
      h.restore();
    }
  }

  // 4. Symlinked worktrees parent inside prior run directory.
  {
    const run1 = mkdtempSync(join(runsRoot, "run-wtlink-1-"));
    const run2 = mkdtempSync(join(runsRoot, "run-wtlink-2-"));
    const h = await allocateIn(run1, "sess-wtlink");
    try {
      const wt = join(run1, "worktrees");
      const movedWt = join(scratch, "moved-wt");
      execFileSync("mv", [wt, movedWt]);
      symlinkSync(movedWt, wt, "dir");
      const linked = await h.tryResumeIn(run2, "sess-wtlink");
      assert.equal(linked?.block, true, "symlinked worktrees directory must be refused");
    } finally {
      h.restore();
    }
  }

  // 5. Tampered / symlinked session-owner.json in prior run directory.
  {
    const run1 = mkdtempSync(join(runsRoot, "run-ownerfile-1-"));
    const run2 = mkdtempSync(join(runsRoot, "run-ownerfile-2-"));
    const h = await allocateIn(run1, "sess-ownerfile");
    try {
      const ownerPath = join(run1, "session-owner.json");
      const decoy = join(scratch, "decoy-owner.json");
      writeFileSync(decoy, JSON.stringify({ v: 1, sessionId: "sess-ownerfile", runRoot: realpathSync(run1) }));
      rmSync(ownerPath, { force: true });
      symlinkSync(decoy, ownerPath);
      const linkedOwner = await h.tryResumeIn(run2, "sess-ownerfile");
      assert.equal(linkedOwner?.block, true, "symlinked session-owner.json must be refused");
    } finally {
      h.restore();
    }
  }
});

test("lane-history distinguishes a missing history file from verified zero lifetime lanes and preserves corrupt files", () => {
  const scratch = freshDir("lw-history-distinction-");
  const runsRoot = join(scratch, "runs");
  mkdirSync(runsRoot, { recursive: true });
  const prevRun = process.env.LOOP_PI_RUN_DIR;
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;

  function bootLedger(runDir: string, sessionId: string, branch: unknown[], parentSession?: string) {
    process.env.LOOP_PI_RUN_DIR = runDir;
    const handlers = new Map<string, (e: unknown, c: unknown) => unknown>();
    const entries: { customType: string; data: unknown }[] = [];
    const api = {
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => handlers.set(n, h),
      appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
      events: { on: () => () => undefined, emit: () => undefined },
    };
    installLaneLedger(api as never);
    const ctx = {
      cwd: scratch,
      mode: "print",
      isIdle: () => true,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => `/sessions/${sessionId}.jsonl`,
        getBranch: () => branch,
        getEntries: () => branch,
        getHeader: () => ({ id: sessionId, ...(parentSession ? { parentSession } : {}) }),
      },
    };
    handlers.get("session_start")!({ type: "session_start" }, ctx);
    handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
    return entries;
  }

  try {
    // 1. Fresh session with genuinely zero lifetime lanes writes `[]`.
    const runFresh = mkdtempSync(join(runsRoot, "run-fresh-"));
    const entries1 = bootLedger(runFresh, "sess-zero", []);
    assert.equal(existsSync(join(runFresh, "lane-history.json")), true, "fresh session writes explicit [] for zero lifetime lanes");
    assert.deepEqual(JSON.parse(readFileSync(join(runFresh, "lane-history.json"), "utf8")), []);

    // 2. Resumed session where verified prior run dir explicitly recorded `[]` preserves `[]` (verified zero lifetime lanes).
    const runResumeZero = mkdtempSync(join(runsRoot, "run-resume-zero-"));
    const branch1 = entries1.map((e) => ({ type: "custom", customType: e.customType, data: e.data }));
    const entries2 = bootLedger(runResumeZero, "sess-zero", branch1);
    assert.equal(existsSync(join(runResumeZero, "lane-history.json")), true, "verified empty prior history preserves explicit []");
    assert.deepEqual(JSON.parse(readFileSync(join(runResumeZero, "lane-history.json"), "utf8")), []);

    // 3. Resumed session whose prior lane-history.json is MISSING must NOT fabricate `[]`.
    unlinkSync(join(runFresh, "lane-history.json"));
    unlinkSync(join(runResumeZero, "lane-history.json"));
    const runMissing = mkdtempSync(join(runsRoot, "run-resume-missing-"));
    const branch2 = [...branch1, ...entries2.map((e) => ({ type: "custom", customType: e.customType, data: e.data }))];
    bootLedger(runMissing, "sess-zero", branch2);
    assert.equal(
      existsSync(join(runMissing, "lane-history.json")),
      false,
      "missing prior history file on resume must stay absent instead of fabricating [] (zero lifetime lanes)",
    );

    // 4. Resumed session with mismatched ownership (different sessionId) must neither copy prior history nor fabricate [].
    const runOwned = mkdtempSync(join(runsRoot, "run-owned-"));
    const ownedRow = [{ lane: "L9", kind: "worker", issue: "T-9", status: "complete", started: "2026-12-24T10:00:00.000Z", ended: "2026-12-24T10:01:00.000Z" }];
    writeFileSync(join(runOwned, "lane-history.json"), JSON.stringify(ownedRow));
    const ownedEntries = bootLedger(runOwned, "sess-a", []);
    const runOther = mkdtempSync(join(runsRoot, "run-other-"));
    const foreignBranch = [
      { type: "message", message: { role: "user", content: "prior turn" } },
      ...ownedEntries.map((e) => ({ type: "custom", customType: e.customType, data: e.data })),
    ];
    bootLedger(runOther, "sess-b", foreignBranch);
    assert.equal(
      existsSync(join(runOther, "lane-history.json")),
      false,
      "mismatched session ownership must neither import foreign history nor fabricate []",
    );

    // 5. Corrupt/unreadable existing lane-history.json must not be overwritten with [].
    const runCorrupt = mkdtempSync(join(runsRoot, "run-corrupt-"));
    writeFileSync(join(runCorrupt, "lane-history.json"), "{not-valid-json");
    bootLedger(runCorrupt, "sess-corrupt", []);
    assert.equal(readFileSync(join(runCorrupt, "lane-history.json"), "utf8"), "{not-valid-json", "corrupt history file must not be clobbered with []");
  } finally {
    if (prevRun === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRun;
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChild;
  }
});

test("forked session refuses inherited parent allocations while allowing, resuming, rolling back and sweeping its own new allocations", async () => {
  const scratch = freshDir("lw-fork-own-");
  const runsRoot = join(scratch, "runs");
  mkdirSync(runsRoot, { recursive: true });
  const parentRun = mkdtempSync(join(runsRoot, "run-parent-"));
  const forkRun = mkdtempSync(join(runsRoot, "run-fork-"));
  const main = initRepoWithBareOrigin(scratch, "repo-fork");
  const previous = process.env.LOOP_PI_RUN_DIR;

  type Handler = (event: unknown, ctx: unknown) => unknown;
  type BlockVerdict = { block?: boolean; reason?: string } | undefined;

  const makeHarness = () => {
    const handlers = new Map<string, Handler>();
    const bus = new Map<string, ((d: unknown) => void)[]>();
    const entries: { customType: string; data: unknown }[] = [];
    const api = {
      on: (n: string, h: Handler) => handlers.set(n, h),
      appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
      events: {
        on: (n: string, h: (d: unknown) => void) => {
          bus.set(n, [...(bus.get(n) ?? []), h]);
          return () => undefined;
        },
        emit: (n: string, d: unknown) => (bus.get(n) ?? []).forEach((h) => h(d)),
      },
    };
    laneWorktrees(api as never);
    return { handlers, api, entries };
  };

  try {
    // 1. Parent session allocates L-parent in parentRun.
    process.env.LOOP_PI_RUN_DIR = parentRun;
    const parent = makeHarness();
    const parentCtx = {
      cwd: main.repo,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => "sess-parent",
        getSessionFile: () => "/sessions/sess-parent.jsonl",
        getBranch: () => [] as unknown[],
        getHeader: () => ({ id: "sess-parent" }),
      },
    };
    parent.handlers.get("session_start")!({ type: "session_start" }, parentCtx);
    const parentInput: Record<string, unknown> = {
      agent: "worker",
      task: "Lane: L-parent · Task: T-p1 · Tier: guarded\nLanding: returns candidate\nObjective: parent",
      worktree: true,
    };
    assert.equal(
      await parent.handlers.get("tool_call")!({ type: "tool_call", toolName: "subagent", toolCallId: "p1", input: parentInput }, parentCtx),
      undefined,
    );
    await parent.handlers.get("tool_execution_end")!(
      { type: "tool_execution_end", toolCallId: "p1", toolName: "subagent", isError: false, result: { details: { runId: "run-parent-1" } } },
      parentCtx,
    );
    parent.api.events.emit("subagent:async-complete", { runId: "run-parent-1" });
    const parentTreePath = parentInput.cwd as string;

    // 2. Forked session opens parent's branch under forkRun with a new sessionId and header.parentSession.
    process.env.LOOP_PI_RUN_DIR = forkRun;
    const fork = makeHarness();
    const forkBranch = parent.entries.map((e) => ({ type: "custom", customType: e.customType, data: JSON.parse(JSON.stringify(e.data)) }));
    const forkCtx = {
      cwd: main.repo,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => "sess-fork",
        getSessionFile: () => "/sessions/sess-fork.jsonl",
        getBranch: () => forkBranch,
        getHeader: () => ({ id: "sess-fork", parentSession: "/sessions/sess-parent.jsonl" }),
      },
    };
    fork.handlers.get("session_start")!({ type: "session_start" }, forkCtx);
    fork.api.events.emit("subagent:async-complete", { runId: "run-parent-1" });

    // Inherited parent allocation must stay refused.
    const inheritedResume = (await fork.handlers.get("tool_call")!(
      { type: "tool_call", toolName: "subagent", toolCallId: "fr-p", input: { action: "resume", id: "run-parent-1" } },
      forkCtx,
    )) as BlockVerdict;
    assert.equal(inheritedResume?.block, true, "forked session must still refuse inherited parent allocations");

    // Brand-new allocation owned by the fork itself must succeed, resume and roll back cleanly.
    const failInput: Record<string, unknown> = {
      agent: "worker",
      task: "Lane: L-rollback · Task: T-f0 · Tier: guarded\nLanding: returns candidate\nObjective: rollback",
      worktree: true,
    };
    assert.equal(
      await fork.handlers.get("tool_call")!({ type: "tool_call", toolName: "subagent", toolCallId: "f0", input: failInput }, forkCtx),
      undefined,
      "forked session must be allowed to allocate its own new worktree",
    );
    const failPath = failInput.cwd as string;
    assert.equal(existsSync(failPath), true);
    await fork.handlers.get("tool_execution_end")!(
      { type: "tool_execution_end", toolCallId: "f0", toolName: "subagent", isError: true, result: { details: {} } },
      forkCtx,
    );
    assert.equal(existsSync(failPath), false, "failed launch rollback in a forked session must remove its own worktree, not retain it unknown");

    const forkInput: Record<string, unknown> = {
      agent: "worker",
      task: "Lane: L-fork · Task: T-f1 · Tier: guarded\nLanding: returns candidate\nObjective: fork work",
      worktree: true,
    };
    assert.equal(
      await fork.handlers.get("tool_call")!({ type: "tool_call", toolName: "subagent", toolCallId: "f1", input: forkInput }, forkCtx),
      undefined,
    );
    const forkTreePath = forkInput.cwd as string;
    assert.equal(dirname(forkTreePath), realpathSync(join(forkRun, "worktrees")));
    await fork.handlers.get("tool_execution_end")!(
      { type: "tool_execution_end", toolCallId: "f1", toolName: "subagent", isError: false, result: { details: { runId: "run-fork-1" } } },
      forkCtx,
    );
    fork.api.events.emit("subagent:async-complete", { runId: "run-fork-1" });

    // Resuming the fork's own worker must succeed.
    const ownResume = (await fork.handlers.get("tool_call")!(
      { type: "tool_call", toolName: "subagent", toolCallId: "f2", input: { action: "resume", id: "run-fork-1" } },
      forkCtx,
    )) as BlockVerdict;
    assert.equal(ownResume, undefined, `forked session must resume its own allocation: ${JSON.stringify(ownResume)}`);
    await fork.handlers.get("tool_execution_end")!(
      { type: "tool_execution_end", toolCallId: "f2", toolName: "subagent", isError: false, result: { details: { runId: "run-fork-2" } } },
      forkCtx,
    );
    fork.api.events.emit("subagent:async-complete", { runId: "run-fork-2" });

    // Closeout sweep removes the fork's own clean worktree while keeping the parent's untouched.
    const lines: string[] = [];
    const pending: Promise<unknown>[] = [];
    fork.api.events.emit("loop-closeout", { lines, pending });
    await Promise.all(pending);
    assert.equal(existsSync(forkTreePath), false, "closeout removes the fork's own clean worktree");
    assert.equal(existsSync(parentTreePath), true, "closeout never removes the parent's worktree");
  } finally {
    if (previous === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = previous;
  }
});

test("fresh managed startup with loop-continuation loaded before loop-status writes explicit [] to lane-history.json", () => {
  const scratch = freshDir("lw-load-order-");
  const runsRoot = join(scratch, "runs");
  mkdirSync(runsRoot, { recursive: true });
  const prevRun = process.env.LOOP_PI_RUN_DIR;
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;

  type Handler = (event: unknown, ctx: unknown) => unknown;

  function bootInProductionOrder(runDir: string, sessionId: string, branch: unknown[]) {
    process.env.LOOP_PI_RUN_DIR = runDir;
    const startHandlers: Handler[] = [];
    const shutdownHandlers: Handler[] = [];
    const liveBranch = [...branch];
    const api = {
      on: (n: string, h: Handler) => {
        if (n === "session_start") startHandlers.push(h);
        else if (n === "session_shutdown") shutdownHandlers.push(h);
      },
      appendEntry: (customType: string, data: unknown) => {
        liveBranch.push({ type: "custom", customType, data });
      },
      events: { on: () => () => undefined, emit: () => undefined },
    };
    // Exact ROOT_EXTENSIONS order from bin/loop-pi-install: loop-continuation before loop-status.
    loopContinuation(api as never);
    installLaneLedger(api as never);
    const ctx = {
      cwd: scratch,
      mode: "print",
      isIdle: () => true,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => `/sessions/${sessionId}.jsonl`,
        getBranch: () => liveBranch,
        getEntries: () => liveBranch,
        getHeader: () => ({ id: sessionId }),
      },
    };
    for (const h of startHandlers) h({ type: "session_start" }, ctx);
    for (const h of shutdownHandlers) h({ type: "session_shutdown" }, ctx);
    return liveBranch;
  }

  try {
    // 1. Fresh managed launch: continuation appends current-start lineage first; ledger must still write [].
    const run1 = mkdtempSync(join(runsRoot, "run-order-1-"));
    const branchAfter1 = bootInProductionOrder(run1, "sess-order", []);
    assert.equal(
      existsSync(join(run1, "lane-history.json")),
      true,
      "fresh managed launch must write [] even when loop-continuation appended current-start lineage first",
    );
    assert.deepEqual(JSON.parse(readFileSync(join(run1, "lane-history.json"), "utf8")), []);

    // 2. Resumed launch in run2 after run1's history file is deleted: prior lineage still suppresses fabricating [].
    unlinkSync(join(run1, "lane-history.json"));
    const run2 = mkdtempSync(join(runsRoot, "run-order-2-"));
    bootInProductionOrder(run2, "sess-order", branchAfter1);
    assert.equal(
      existsSync(join(run2, "lane-history.json")),
      false,
      "resumed launch with missing prior history must still stay absent in production load order",
    );
  } finally {
    if (prevRun === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRun;
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChild;
  }
});

test("verified legacy session resume (no session-owner.json or lineage entries) carries audit continuity into new run dir and rejects unowned legacy dirs", async () => {
  const scratch = freshDir("lw-legacy-audit-");
  const runsRoot = join(scratch, "runs");
  mkdirSync(runsRoot, { recursive: true });
  const run1 = mkdtempSync(join(runsRoot, "run-legacy-1-"));
  const run2 = mkdtempSync(join(runsRoot, "run-legacy-2-"));
  const run3 = mkdtempSync(join(runsRoot, "run-legacy-unowned-"));
  const subRoot = join(scratch, "sub-temp");
  const main = initRepoWithBareOrigin(scratch, "repo-legacy-main");
  const cross = initRepoWithBareOrigin(scratch, "repo-legacy-cross");
  const ghStubBin = makeGhStubBin(scratch);
  const auditPath = `${ghStubBin}:${process.env.PATH ?? ""}`;
  const prevRun = process.env.LOOP_PI_RUN_DIR;
  const prevSub = process.env.PI_SUBAGENTS_TEMP_ROOT;

  type Handler = (event: unknown, ctx: unknown) => unknown;
  type BlockVerdict = { block?: boolean; reason?: string } | undefined;

  const makeHarness = () => {
    const handlers = new Map<string, Handler>();
    const bus = new Map<string, ((d: unknown) => void)[]>();
    const entries: { customType: string; data: unknown }[] = [];
    const api = {
      on: (n: string, h: Handler) => handlers.set(n, h),
      appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
      events: {
        on: (n: string, h: (d: unknown) => void) => {
          bus.set(n, [...(bus.get(n) ?? []), h]);
          return () => undefined;
        },
        emit: (n: string, d: unknown) => (bus.get(n) ?? []).forEach((h) => h(d)),
      },
    };
    laneWorktrees(api as never);
    return { handlers, api, entries };
  };

  try {
    process.env.PI_SUBAGENTS_TEMP_ROOT = subRoot;
    assert.equal(runAudit(["begin", main.repo, "--run-dir", run1], { PATH: auditPath }).status, 0);
    assert.equal(runAudit(["add", cross.repo, "--run-dir", run1], { PATH: auditPath }).status, 0);
    writeFileSync(join(run1, "loop-pi-proto"), "2\n");
    assert.equal(runAudit(["retain-protocol", "--run-dir", run1], { PATH: auditPath }).status, 0);

    // Allocate a cross-repo worker in run1, then strip session-owner.json and ownerSessionId to simulate a pre-fix session.
    process.env.LOOP_PI_RUN_DIR = run1;
    const h1 = makeHarness();
    const sid = "sess-legacy";
    const sfile = `/sessions/${sid}.jsonl`;
    const ctx1 = {
      cwd: main.repo,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => sid,
        getSessionFile: () => sfile,
        getBranch: () => [] as unknown[],
        getHeader: () => ({ id: sid }),
      },
    };
    h1.handlers.get("session_start")!({ type: "session_start" }, ctx1);
    const input: Record<string, unknown> = {
      agent: "worker",
      cwd: cross.repo,
      worktree: true,
      task: "Lane: L-legacy · Task: T-legacy · Tier: guarded\nLanding: returns candidate\nObjective: legacy",
    };
    assert.equal(await h1.handlers.get("tool_call")!({ type: "tool_call", toolName: "subagent", toolCallId: "lc1", input }, ctx1), undefined);
    const asyncDir = join(subRoot, "async-subagent-runs", "run-legacy-1");
    mkdirSync(asyncDir, { recursive: true });
    writeFileSync(join(asyncDir, "status.json"), JSON.stringify({ runId: "run-legacy-1", state: "complete", sessionId: sfile }));
    await h1.handlers.get("tool_execution_end")!(
      { type: "tool_execution_end", toolCallId: "lc1", toolName: "subagent", isError: false, result: { details: { runId: "run-legacy-1", asyncDir } } },
      ctx1,
    );

    // Record a Session 1 push on mainRepo and advance origin/main so run2's fresh begin sees the newer commit.
    writeFileSync(join(main.repo, "s1.txt"), "legacy-s1\n");
    git(main.repo, "add", "s1.txt");
    git(main.repo, "commit", "-qm", "legacy-s1");
    const afterPush1 = git(main.repo, "rev-parse", "HEAD");
    git(main.repo, "push", "-q", "origin", "HEAD:refs/heads/main");
    const pushLine = JSON.stringify({
      v: 1,
      ts: "2026-12-24T10:00:00.000Z",
      actor: "root",
      agent: null,
      lane: null,
      repo: realpathSync(main.repo),
      remote: "origin",
      ref: "refs/heads/main",
      old: main.base,
      new: afterPush1,
    });
    writeFileSync(join(run1, "push-log.jsonl"), `${pushLine}\n`);

    // Simulate pre-fix state: no session-owner.json in run1, no loop-pi-run-lineage, no ownerSessionId on persisted trees.
    rmSync(join(run1, "session-owner.json"), { force: true });
    const legacyBranch = h1.entries.map((e) => {
      const cloned = JSON.parse(JSON.stringify(e.data)) as { trees?: { ownerSessionId?: string }[]; set?: { trees?: [string, { ownerSessionId?: string }][] } };
      for (const tree of cloned.trees ?? []) delete tree.ownerSessionId;
      for (const pair of cloned.set?.trees ?? []) delete pair[1].ownerSessionId;
      return { type: "custom", customType: e.customType, data: cloned };
    });

    // Fresh launcher run2 snapshots only mainRepo at post-push commit (no crossRepo, no protocol: 2).
    assert.equal(runAudit(["begin", main.repo, "--run-dir", run2], { PATH: auditPath }).status, 0);
    process.env.LOOP_PI_RUN_DIR = run2;
    const h2 = makeHarness();
    const ctx2 = {
      cwd: main.repo,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => sid,
        getSessionFile: () => sfile,
        getBranch: () => legacyBranch,
        getHeader: () => ({ id: sid }),
      },
    };
    h2.handlers.get("session_start")!({ type: "session_start", reason: "resume" }, ctx2);

    // Audit continuity must already be restored in run2 at session_start before any worker rebind.
    const mergedBefore = JSON.parse(readFileSync(join(run2, "audit-before.json"), "utf8"));
    assert.equal(mergedBefore.protocol, 2, "legacy resume must carry protocol: 2 into run2/audit-before.json");
    assert.equal(
      mergedBefore.repos[realpathSync(main.repo)]?.remotes?.origin?.refs?.["refs/heads/main"],
      main.base,
      "legacy resume must keep Session 1's pre-push mainRepo baseline",
    );
    assert.equal(
      mergedBefore.repos[realpathSync(cross.repo)]?.remotes?.origin?.refs?.["refs/heads/main"],
      cross.base,
      "legacy resume must preserve enrolled crossRepo baseline",
    );
    assert.equal(existsSync(join(run2, "loop-pi-proto")), true, "legacy resume must restore loop-pi-proto");
    assert.equal(readFileSync(join(run2, "push-log.jsonl"), "utf8").trim(), pushLine, "legacy resume must carry forward push-log.jsonl");

    // Resuming the legacy worker must also succeed.
    const resumed = (await h2.handlers.get("tool_call")!(
      { type: "tool_call", toolName: "subagent", toolCallId: "lr1", input: { action: "resume", id: "run-legacy-1" } },
      ctx2,
    )) as BlockVerdict;
    assert.equal(resumed, undefined, `verified legacy worker resume must succeed: ${JSON.stringify(resumed)}`);

    // Negative control: another session opening the same legacy branch must NOT inherit run1's audit baseline or proto marker.
    assert.equal(runAudit(["begin", main.repo, "--run-dir", run3], { PATH: auditPath }).status, 0);
    process.env.LOOP_PI_RUN_DIR = run3;
    const h3 = makeHarness();
    const ctx3 = {
      cwd: main.repo,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => "sess-other",
        getSessionFile: () => "/sessions/sess-other.jsonl",
        getBranch: () => legacyBranch,
        getHeader: () => ({ id: "sess-other" }),
      },
    };
    h3.handlers.get("session_start")!({ type: "session_start", reason: "resume" }, ctx3);
    const foreignBefore = JSON.parse(readFileSync(join(run3, "audit-before.json"), "utf8"));
    assert.equal(foreignBefore.protocol, undefined, "unowned legacy dir must not inject protocol into another session");
    assert.equal(foreignBefore.repos[realpathSync(cross.repo)], undefined, "unowned legacy dir must not inject crossRepo into another session");
    assert.equal(existsSync(join(run3, "loop-pi-proto")), false);
    assert.equal(existsSync(join(run3, "push-log.jsonl")), false);
  } finally {
    if (prevRun === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRun;
    if (prevSub === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT;
    else process.env.PI_SUBAGENTS_TEMP_ROOT = prevSub;
  }
});

test("multi-hop resume does not treat an older [] as zero lifetime lanes when a later prior run has missing, corrupt or unverified history", () => {
  const scratch = freshDir("lw-multihop-history-");
  const runsRoot = join(scratch, "runs");
  mkdirSync(runsRoot, { recursive: true });
  const prevRun = process.env.LOOP_PI_RUN_DIR;
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;

  function bootLedger(runDir: string, sessionId: string, branch: unknown[]) {
    process.env.LOOP_PI_RUN_DIR = runDir;
    const handlers = new Map<string, (e: unknown, c: unknown) => unknown>();
    const liveBranch = [...branch];
    const api = {
      on: (n: string, h: (e: unknown, c: unknown) => unknown) => handlers.set(n, h),
      appendEntry: (customType: string, data: unknown) => liveBranch.push({ type: "custom", customType, data }),
      events: { on: () => () => undefined, emit: () => undefined },
    };
    installLaneLedger(api as never);
    const ctx = {
      cwd: scratch,
      mode: "print",
      isIdle: () => true,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => `/sessions/${sessionId}.jsonl`,
        getBranch: () => liveBranch,
        getEntries: () => liveBranch,
        getHeader: () => ({ id: sessionId }),
      },
    };
    handlers.get("session_start")!({ type: "session_start" }, ctx);
    handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
    return liveBranch;
  }

  try {
    // Run 1 (fresh -> []) -> Run 2 (verified -> []).
    const run1 = mkdtempSync(join(runsRoot, "run-hop-1-"));
    const branch1 = bootLedger(run1, "sess-hop", []);
    assert.deepEqual(JSON.parse(readFileSync(join(run1, "lane-history.json"), "utf8")), []);

    const run2 = mkdtempSync(join(runsRoot, "run-hop-2-"));
    const branch2 = bootLedger(run2, "sess-hop", branch1);
    assert.deepEqual(JSON.parse(readFileSync(join(run2, "lane-history.json"), "utf8")), []);

    // Case 1: Run 1 keeps [], but Run 2's history is MISSING -> Run 3 must NOT write [].
    unlinkSync(join(run2, "lane-history.json"));
    const run3Missing = mkdtempSync(join(runsRoot, "run-hop-3-missing-"));
    bootLedger(run3Missing, "sess-hop", branch2);
    assert.equal(
      existsSync(join(run3Missing, "lane-history.json")),
      false,
      "older [] in run1 must not fabricate [] in run3 when run2 history is missing",
    );

    // Case 2: Run 1 keeps [], but Run 2's history is CORRUPT -> Run 4 must NOT write [].
    writeFileSync(join(run2, "lane-history.json"), "{corrupt");
    const run4Corrupt = mkdtempSync(join(runsRoot, "run-hop-4-corrupt-"));
    bootLedger(run4Corrupt, "sess-hop", branch2);
    assert.equal(
      existsSync(join(run4Corrupt, "lane-history.json")),
      false,
      "older [] in run1 must not fabricate [] in run4 when run2 history is corrupt",
    );

    // Case 3: Run 1 keeps [], but Run 2 directory itself is gone (unverified lineage hop) -> Run 5 must NOT write [].
    rmSync(run2, { recursive: true, force: true });
    const run5Unverified = mkdtempSync(join(runsRoot, "run-hop-5-unverified-"));
    bootLedger(run5Unverified, "sess-hop", branch2);
    assert.equal(
      existsSync(join(run5Unverified, "lane-history.json")),
      false,
      "older [] in run1 must not fabricate [] in run5 when run2 directory is missing/unverified",
    );

    // Case 4: Run 1 has a known completed lane [L1], Run 2 history is missing -> Run 6 still carries [L1] forward.
    const row = { lane: "L1", kind: "worker", issue: "T-1", status: "complete", started: "2026-12-24T10:00:00.000Z", ended: "2026-12-24T10:01:00.000Z" };
    writeFileSync(join(run1, "lane-history.json"), JSON.stringify([row]));
    const run6Known = mkdtempSync(join(runsRoot, "run-hop-6-known-"));
    bootLedger(run6Known, "sess-hop", branch2);
    assert.deepEqual(JSON.parse(readFileSync(join(run6Known, "lane-history.json"), "utf8")), [row]);
  } finally {
    if (prevRun === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRun;
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChild;
  }
});
