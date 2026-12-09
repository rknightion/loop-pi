// Canonical `[guard:<id>] ` prefix contract tests for loop-guard:
// lane.ts (`loop-lane`), root.ts (`loop-root`), hooks.ts (`loop-hook`),
// rules.ts / shared rule helpers (`loop-rule`), and passthrough preservation
// for external hook scripts that already emit a canonical `[guard:<id>] ` tag.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";

scrubCallerProcessEnv();
import { runHookScript, runHookScripts } from "./hooks.ts";
import laneExtension from "./lane.ts";
import { subagentOverrideBlock } from "./model-family.ts";
import rootExtension from "./root.ts";
import {
  evaluateBashCommand,
  evaluateBgWait,
  evaluateBriefHeader,
  evaluateSubagentCall,
  evaluateSubagentLaunchTool,
  evaluateSubagentPolicyFields,
  evaluateWatchProcess,
  fallbackScan,
} from "./rules.ts";
import { HOOK_TEMPLATES_DIR } from "../test-support/hook-templates.ts";

const CANONICAL_PREFIX_RE = /^\[guard:[a-z0-9-]+\] /;
const DOUBLE_WRAP_RE = /^\[guard:[a-z0-9-]+\] \[guard:[a-z0-9-]+\] /;

type ToolCallHandler = (event: ToolCallEvent, ctx: ExtensionContext) => Promise<ToolCallEventResult | void> | ToolCallEventResult | void;
type GenericHandler = (...args: unknown[]) => unknown;

function makeFakeApi(): { api: ExtensionAPI; toolCallHandler: () => ToolCallHandler } {
  const handlers = new Map<string, GenericHandler[]>();
  const api = {
    on(event: string, handler: GenericHandler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    events: {
      on() {
        return () => {};
      },
      emit() {},
    },
  };
  return {
    api: api as unknown as ExtensionAPI,
    toolCallHandler() {
      const list = handlers.get("tool_call");
      assert.ok(list && list.length === 1, "expected exactly one tool_call handler");
      return list[0] as unknown as ToolCallHandler;
    },
  };
}

function makeFakeCtx(cwd: string, sessionId = "guard-tag-session"): ExtensionContext {
  return {
    cwd,
    ui: { notify() {} },
    sessionManager: { getSessionId: () => sessionId },
  } as unknown as ExtensionContext;
}

function assertSingleCanonicalTag(reason: string | undefined, expectedId: string, expectedBodyFragment: RegExp, label: string): void {
  assert.equal(typeof reason, "string", `${label}: reason must be a string`);
  assert.ok(reason !== undefined);
  assert.ok(
    reason.startsWith(`[guard:${expectedId}] `),
    `${label}: expected prefix [guard:${expectedId}] , got: ${reason}`,
  );
  assert.ok(!DOUBLE_WRAP_RE.test(reason), `${label}: must not double-wrap guard tags, got: ${reason}`);
  const body = reason.slice(`[guard:${expectedId}] `.length);
  assert.ok(!CANONICAL_PREFIX_RE.test(body), `${label}: body must not start with a second guard tag, got: ${reason}`);
  assert.ok(!/\[guard:[a-z0-9-]+\] /.test(body), `${label}: body must not embed another guard tag, got: ${reason}`);
  assert.match(body, expectedBodyFragment, `${label}: existing human-readable reason must be preserved verbatim`);
}

async function writeDenyScript(path: string, reason: string | undefined): Promise<void> {
  const output: { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string } } = {
    hookSpecificOutput: { permissionDecision: "deny" },
  };
  if (reason !== undefined) output.hookSpecificOutput.permissionDecisionReason = reason;
  await writeFile(path, `import json\nprint(json.dumps(${JSON.stringify(output)}))\n`, "utf8");
}

test("rules.ts evaluators emit [guard:loop-rule] and preserve human-readable reasons verbatim", () => {
  const bash = evaluateBashCommand("git push --force origin main", "lane");
  assert.equal(bash.block, true);
  assertSingleCanonicalTag(bash.reason, "loop-rule", /^loop-guard: /, "evaluateBashCommand");

  // fallbackScan wrapping checkGitPushAddCommit must emit one [guard:loop-rule] prefix, not an embedded second tag.
  const fallbackPush = fallbackScan("git push --force 'unterminated", "root");
  assert.equal(fallbackPush.block, true);
  assertSingleCanonicalTag(fallbackPush.reason, "loop-rule", /^loop-guard \(fallback scan\): loop-guard: /, "fallbackScan(git push --force)");

  const fallbackDetach = fallbackScan("nohup ./x.sh 'unterminated", "lane");
  assert.equal(fallbackDetach.block, true);
  assertSingleCanonicalTag(fallbackDetach.reason, "loop-rule", /^loop-guard \(fallback scan\): /, "fallbackScan(nohup)");

  const subagent = evaluateSubagentCall({ agent: "not-a-roster-agent", task: "x" });
  assert.equal(subagent.block, true);
  assertSingleCanonicalTag(subagent.reason, "loop-rule", /^loop-guard: 'not-a-roster-agent' is outside/, "evaluateSubagentCall");

  const brief = evaluateBriefHeader({ agent: "worker", task: "bad header" });
  assert.equal(brief.block, true);
  assertSingleCanonicalTag(brief.reason, "loop-rule", /^loop-guard: the first non-empty line/, "evaluateBriefHeader");

  const policy = evaluateSubagentPolicyFields({ agent: "worker", acceptance: { command: "true" } });
  assert.equal(policy.block, true);
  assertSingleCanonicalTag(policy.reason, "loop-rule", /^loop-guard: `subagent` calls may not carry `acceptance`/, "evaluateSubagentPolicyFields");

  const watch = evaluateWatchProcess(true);
  assert.equal(watch.block, true);
  assertSingleCanonicalTag(watch.reason, "loop-rule", /^loop-guard: `watch_process` is blocked/, "evaluateWatchProcess");

  const bgWait = evaluateBgWait();
  assert.equal(bgWait.block, true);
  assertSingleCanonicalTag(bgWait.reason, "loop-rule", /^loop-guard: `bg_wait` is blocked/, "evaluateBgWait");

  const launchTool = evaluateSubagentLaunchTool();
  assert.equal(launchTool.block, true);
  assertSingleCanonicalTag(launchTool.reason, "loop-rule", /^loop-guard: `subagent_launch`/, "evaluateSubagentLaunchTool");
});

test("model-family.ts subagentOverrideBlock emits [guard:loop-rule] for model and deadline overrides", () => {
  const modelBlock = subagentOverrideBlock({ agent: "scout", model: "gpt-5.6-sol" });
  assert.equal(modelBlock?.block, true);
  assertSingleCanonicalTag(modelBlock?.reason, "loop-rule", /^loop-guard: pass no model override/, "subagentOverrideBlock(model)");

  const deadlineBlock = subagentOverrideBlock({ agent: "scout", timeoutMs: 60000 });
  assert.equal(deadlineBlock?.block, true);
  assertSingleCanonicalTag(deadlineBlock?.reason, "loop-rule", /^loop-guard: pass no run deadline override/, "subagentOverrideBlock(deadline)");
});

test("hooks.ts wraps untagged denies with [guard:loop-hook] and preserves inner [guard:<id>] tags without double-wrapping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loop-guard-hook-tags-"));
  try {
    const untagged = join(dir, "untagged.py");
    await writeDenyScript(untagged, "bulk staging refused");
    const rUntagged = await runHookScript({ script: untagged, toolName: "bash", toolInput: { command: "git add -A" }, cwd: dir });
    assert.equal(rUntagged.denied, true);
    assert.equal(rUntagged.reason, "[guard:loop-hook] bulk staging refused");

    const emptyReason = join(dir, "empty-reason.py");
    await writeDenyScript(emptyReason, undefined);
    const rEmpty = await runHookScript({ script: emptyReason, toolName: "bash", toolInput: { command: "ls" }, cwd: dir });
    assert.equal(rEmpty.denied, true);
    assert.equal(rEmpty.reason, "[guard:loop-hook] ");

    for (const [id, message] of [
      ["staging", "Stage explicit pathspecs."],
      ["backlog", "CLI-owned backlog file."],
      ["pr-body", "Missing Evidence line."],
      ["gh-leak", "Private identifier detected."],
    ] as const) {
      const tagged = join(dir, `${id}.py`);
      const exact = `[guard:${id}] ${message}`;
      await writeDenyScript(tagged, exact);
      const single = await runHookScript({ script: tagged, toolName: "bash", toolInput: { command: "ls" }, cwd: dir });
      assert.equal(single.denied, true);
      assert.equal(single.reason, exact, `runHookScript must preserve [guard:${id}] verbatim`);
      const summary = await runHookScripts([tagged], "bash", { command: "ls" }, dir);
      assert.equal(summary.denied, true);
      assert.equal(summary.reason, exact, `runHookScripts must preserve [guard:${id}] verbatim`);
    }

    // Non-canonical lookalikes must NOT suppress the [guard:loop-hook] wrapper.
    for (const malformed of [
      "[guard:UPPER] bad",
      "[guard:bad_id] bad",
      "[guard:staging]missing-space",
      "[guard:] empty-id",
      " [guard:staging] leading-space",
    ]) {
      const script = join(dir, "malformed.py");
      await writeDenyScript(script, malformed);
      const result = await runHookScript({ script, toolName: "bash", toolInput: { command: "ls" }, cwd: dir });
      assert.equal(result.denied, true);
      assert.equal(result.reason, `[guard:loop-hook] ${malformed}`, `malformed prefix ${malformed} must be wrapped`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lane.ts emits [guard:loop-lane] for lane-originated blocks and preserves inner tags from rules/hooks without double-wrapping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loop-guard-lane-tags-"));
  const runDir = join(dir, "run");
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevRunDir = process.env.LOOP_PI_RUN_DIR;
  try {
    await mkdir(join(dir, "scripts"), { recursive: true });
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, "loop-pi-proto"), "2\n", "utf8");
    await cp(HOOK_TEMPLATES_DIR, join(dir, "scripts"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.LOOP_PI_RUN_DIR = runDir;

    const { api, toolCallHandler } = makeFakeApi();
    laneExtension(api);
    const call = toolCallHandler();
    const ctx = makeFakeCtx(dir);

    // 1. Lane-originated blocks -> [guard:loop-lane]
    const extBindings = await call(
      { type: "tool_call", toolCallId: "l1", toolName: "subagent", input: { agent: "worker", task: "x", extensionBindings: {} } } as ToolCallEvent,
      ctx,
    );
    assert.equal(extBindings?.block, true);
    assertSingleCanonicalTag(extBindings?.reason, "loop-lane", /^loop-guard: lanes may not supply extensionBindings/, "lane extensionBindings");

    const laneDispatch = await call(
      { type: "tool_call", toolCallId: "l2", toolName: "subagent", input: { agent: "scout", task: "x" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(laneDispatch?.block, true);
    assertSingleCanonicalTag(laneDispatch?.reason, "loop-lane", /^loop-guard: only the root may launch or resume lanes/, "lane dispatch");

    const controlEdit = await call(
      { type: "tool_call", toolCallId: "l3", toolName: "edit", input: { path: join(dir, "codex/state-1.json") } } as ToolCallEvent,
      ctx,
    );
    assert.equal(controlEdit?.block, true);
    assertSingleCanonicalTag(controlEdit?.reason, "loop-lane", /^loop-guard: lanes may not edit/, "lane control edit");

    const runDirEdit = await call(
      { type: "tool_call", toolCallId: "l4", toolName: "write", input: { path: join(runDir, "state.json") } } as ToolCallEvent,
      ctx,
    );
    assert.equal(runDirEdit?.block, true);
    assertSingleCanonicalTag(runDirEdit?.reason, "loop-lane", /^loop-guard: '.*' is inside the loop run dir/, "lane run-dir write");

    // 2. Delegated rules.ts & model-family.ts blocks -> [guard:loop-rule] (no double-wrap)
    const forcePush = await call(
      { type: "tool_call", toolCallId: "l5", toolName: "bash", input: { command: "git push --force" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(forcePush?.block, true);
    assertSingleCanonicalTag(forcePush?.reason, "loop-rule", /^loop-guard: /, "lane delegated rules.ts bash");

    const modelOverride = await call(
      { type: "tool_call", toolCallId: "l6", toolName: "subagent", input: { agent: "scout", model: "gpt-5.6-sol" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(modelOverride?.block, true);
    assertSingleCanonicalTag(modelOverride?.reason, "loop-rule", /^loop-guard: pass no model override/, "lane delegated model-family.ts");

    const launchTool = await call(
      { type: "tool_call", toolCallId: "l7", toolName: "subagent_launch", input: {} } as ToolCallEvent,
      ctx,
    );
    assert.equal(launchTool?.block, true);
    assertSingleCanonicalTag(launchTool?.reason, "loop-rule", /^loop-guard: `subagent_launch`/, "lane delegated subagent_launch");

    // 3. Delegated untagged hook script -> [guard:loop-hook] (no double-wrap)
    const untaggedHook = await call(
      { type: "tool_call", toolCallId: "l8", toolName: "bash", input: { command: "backlog task edit t-1 --notes hi" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(untaggedHook?.block, true);
    assertSingleCanonicalTag(untaggedHook?.reason, "loop-hook", /append-notes/, "lane untagged hook");

    // 4. Delegated pre-tagged hook scripts ([guard:staging], [guard:gh-leak]) -> preserved verbatim
    await writeDenyScript(join(dir, "scripts", "staging-guard.py"), "[guard:staging] Stage explicit pathspecs.");
    const preTaggedStaging = await call(
      { type: "tool_call", toolCallId: "l9", toolName: "bash", input: { command: "echo staging-test" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(preTaggedStaging?.block, true);
    assert.equal(preTaggedStaging?.reason, "[guard:staging] Stage explicit pathspecs.");

    await writeDenyScript(join(dir, "scripts", "backlog-guard.py"), "[guard:gh-leak] Private identifier blocked.");
    const preTaggedLeak = await call(
      { type: "tool_call", toolCallId: "l10", toolName: "edit", input: { path: join(dir, "README.md") } } as ToolCallEvent,
      ctx,
    );
    assert.equal(preTaggedLeak?.block, true);
    assert.equal(preTaggedLeak?.reason, "[guard:gh-leak] Private identifier blocked.");

    // 5. Adapter failure on lane -> [guard:loop-lane]
    await rm(join(dir, "scripts", "backlog-guard.py"));
    await writeFile(join(dir, "settings.json"), JSON.stringify({ loopPi: { requiredHookScripts: ["backlog-guard.py"] } }), "utf8");
    const adapterFail = await call(
      { type: "tool_call", toolCallId: "l11", toolName: "edit", input: { path: join(dir, "README.md") } } as ToolCallEvent,
      ctx,
    );
    assert.equal(adapterFail?.block, true);
    assertSingleCanonicalTag(adapterFail?.reason, "loop-lane", /^loop-guard: hook adapter failure blocks lanes:/, "lane adapter failure");
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevRunDir === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRunDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("root.ts emits [guard:loop-root] for root-originated blocks and preserves inner tags from rules/hooks without double-wrapping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "loop-guard-root-tags-"));
  const runDir = join(dir, "run");
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevRunDir = process.env.LOOP_PI_RUN_DIR;
  const prevHome = process.env.HOME;
  try {
    await mkdir(join(dir, "scripts"), { recursive: true });
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, "loop-pi-proto"), "2\n", "utf8");
    await cp(HOOK_TEMPLATES_DIR, join(dir, "scripts"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.LOOP_PI_RUN_DIR = runDir;
    process.env.HOME = dir;

    const { api, toolCallHandler } = makeFakeApi();
    rootExtension(api);
    const call = toolCallHandler();
    const ctx = makeFakeCtx(dir);

    // 1. Root-originated blocks -> [guard:loop-root]
    const timeoutBlock = await call(
      { type: "tool_call", toolCallId: "r1", toolName: "bash", input: { command: "echo hi", timeout: 1200 } } as ToolCallEvent,
      ctx,
    );
    assert.equal(timeoutBlock?.block, true);
    assertSingleCanonicalTag(timeoutBlock?.reason, "loop-root", /^loop-guard: a root `bash` timeout/, "root bash timeout");

    const firstStatus = await call(
      { type: "tool_call", toolCallId: "r2a", toolName: "subagent", input: { action: "status", id: "run-1" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(firstStatus?.block ?? false, false);
    const dupStatus = await call(
      { type: "tool_call", toolCallId: "r2b", toolName: "subagent", input: { action: "status", id: "run-1" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(dupStatus?.block, true);
    assertSingleCanonicalTag(dupStatus?.reason, "loop-root", /^loop-guard: `subagent` status for 'run-1'/, "root duplicate status");

    const runDirWrite = await call(
      { type: "tool_call", toolCallId: "r3", toolName: "write", input: { path: join(runDir, "state.json") } } as ToolCallEvent,
      ctx,
    );
    assert.equal(runDirWrite?.block, true);
    assertSingleCanonicalTag(runDirWrite?.reason, "loop-root", /^loop-guard: '.*' is inside the loop run dir/, "root run-dir write");

    // Unpinned lane agent (no installed agents/ in this scratch agentDir) -> [guard:loop-root]
    const unpinnedLaunch = await call(
      {
        type: "tool_call",
        toolCallId: "r3b",
        toolName: "subagent",
        input: { agent: "worker", task: "Lane: L1 · Task: T1 (test) · Tier: routine\nDo work." },
      } as ToolCallEvent,
      ctx,
    );
    assert.equal(unpinnedLaunch?.block, true);
    assertSingleCanonicalTag(unpinnedLaunch?.reason, "loop-root", /^loop-guard: lane agent 'worker' could not be pinned/, "root unpinned lane");

    // 2. Delegated rules.ts & model-family.ts blocks -> [guard:loop-rule] (no double-wrap)
    const forcePush = await call(
      { type: "tool_call", toolCallId: "r4", toolName: "bash", input: { command: "git push --force" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(forcePush?.block, true);
    assertSingleCanonicalTag(forcePush?.reason, "loop-rule", /^loop-guard: /, "root delegated rules.ts bash");

    const bgWait = await call(
      { type: "tool_call", toolCallId: "r5", toolName: "bg_wait", input: {} } as ToolCallEvent,
      ctx,
    );
    assert.equal(bgWait?.block, true);
    assertSingleCanonicalTag(bgWait?.reason, "loop-rule", /^loop-guard: `bg_wait` is blocked/, "root delegated bg_wait");

    const modelOverride = await call(
      { type: "tool_call", toolCallId: "r6", toolName: "subagent", input: { agent: "worker", task: "x", model: "gpt-5.6-sol" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(modelOverride?.block, true);
    assertSingleCanonicalTag(modelOverride?.reason, "loop-rule", /^loop-guard: pass no model override/, "root delegated model-family.ts");

    // 3. Delegated untagged hook script -> [guard:loop-hook] (no double-wrap)
    const untaggedHook = await call(
      { type: "tool_call", toolCallId: "r7", toolName: "bash", input: { command: "backlog task edit t-1 --notes hi" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(untaggedHook?.block, true);
    assertSingleCanonicalTag(untaggedHook?.reason, "loop-hook", /append-notes/, "root untagged hook");

    // 4. Delegated pre-tagged hook scripts ([guard:staging], [guard:gh-leak]) -> preserved verbatim
    await writeDenyScript(join(dir, "scripts", "staging-guard.py"), "[guard:staging] Stage explicit pathspecs.");
    const preTaggedStaging = await call(
      { type: "tool_call", toolCallId: "r8", toolName: "bash", input: { command: "echo staging-test" } } as ToolCallEvent,
      ctx,
    );
    assert.equal(preTaggedStaging?.block, true);
    assert.equal(preTaggedStaging?.reason, "[guard:staging] Stage explicit pathspecs.");

    await writeDenyScript(join(dir, "scripts", "backlog-guard.py"), "[guard:gh-leak] Private identifier blocked.");
    const preTaggedLeak = await call(
      { type: "tool_call", toolCallId: "r9", toolName: "edit", input: { path: join(dir, "README.md") } } as ToolCallEvent,
      ctx,
    );
    assert.equal(preTaggedLeak?.block, true);
    assert.equal(preTaggedLeak?.reason, "[guard:gh-leak] Private identifier blocked.");
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevRunDir === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRunDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
