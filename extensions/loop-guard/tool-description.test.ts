// pi-subagents 0.91.0 replaces the single multiplexed `subagent` tool with nine core tools
// (`subagent`, `subagent_agents`, `subagent_status`, `subagent_steer`, `subagent_resume`,
// `subagent_stop`, `subagent_wait`, `subagent_reply`, `subagent_workflow`) and removes the
// legacy `toolDescriptionMode`, `toolActivation` and `waitTool` config keys.
// These tests pin the home config contract and full guard parity across all nine tools.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../node_modules/pi-subagents/src/extension/config.js";
import laneExtension from "./lane.ts";
import rootExtension from "./root.ts";
import {
  evaluateSubagentAgents,
  evaluateSubagentCall,
  evaluateSubagentReply,
  evaluateSubagentResume,
  evaluateSubagentStatus,
  evaluateSubagentSteer,
  evaluateSubagentStop,
  evaluateSubagentWait,
  evaluateSubagentWorkflow,
} from "./rules.ts";

const made: string[] = [];
after(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true });
});

type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => Promise<{ block?: boolean; reason?: string } | undefined> | { block?: boolean; reason?: string } | undefined;

function fakeApi() {
  const handlers = new Map<string, Handler[]>();
  const api = {
    on(name: string, fn: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    events: { on: () => () => undefined, emit: () => undefined },
    registerCommand: () => undefined,
    registerShortcut: () => undefined,
    registerTool: () => undefined,
  };
  return { api: api as unknown as ExtensionAPI, handlers };
}

function fakeCtx(cwd: string): ExtensionContext {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => "split-tools-test",
      getSessionFile: () => undefined,
      getEntries: () => [],
      getBranch: () => [],
    },
    ui: { notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined },
  } as unknown as ExtensionContext;
}

test("home subagent config loads cleanly under pi-subagents 0.91.0 and disables workflow-scripts", () => {
  const home = mkdtempSync(join(tmpdir(), "loop-pi-config-home-"));
  made.push(home);
  const template = readFileSync(new URL("../../home/extensions/subagent/config.json", import.meta.url), "utf8");
  mkdirSync(join(home, "extensions", "subagent"), { recursive: true });
  writeFileSync(join(home, "extensions", "subagent", "config.json"), template.replaceAll("{{HOME}}", home));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  try {
    const config = loadConfig({ strict: true });
    assert.ok(config.disabledFeatures?.includes("workflow-scripts"), "workflow-scripts must be disabled in home config");
    assert.ok(config.disabledFeatures?.includes("session-sharing"), "session-sharing stays disabled");
    assert.equal(config.maxSubagentDepth, 1);
    assert.equal(config.autoResume, false);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("pure rules enforce full parity across the nine pi-subagents 0.91.0 tools", () => {
  // Batch tasks, chain, fast and workflow launches on `subagent` are refused.
  assert.equal(evaluateSubagentCall({ tasks: [{ agent: "worker", task: "x" }] }).block, true);
  assert.equal(evaluateSubagentCall({ options: { chain: [{ agent: "worker", task: "x" }] } }).block, true);
  assert.equal(evaluateSubagentCall({ agent: "worker", task: "x", fast: true }).block, true);
  assert.equal(evaluateSubagentCall({ agent: "worker", task: "x", options: { fast: true } }).block, true);
  assert.equal(evaluateSubagentCall({ workflow: "parallel", args: { tasks: [{ agent: "worker", task: "x" }] } }).block, true);

  // Blocked tools.
  assert.equal(evaluateSubagentWorkflow().block, true);
  assert.equal(evaluateSubagentWait().block, true);

  // subagent_resume: requires explicit id, refuses policy overrides, malformed options and machine.
  assert.equal(evaluateSubagentResume({ id: "run-1", message: "fix" }).block, false);
  assert.equal(evaluateSubagentResume({ id: "" }).block, true);
  assert.equal(evaluateSubagentResume({ message: "missing id" }).block, true);
  assert.equal(evaluateSubagentResume({ id: "run-1", options: "bad" }).block, true);
  assert.equal(evaluateSubagentResume({ id: "run-1", options: { acceptance: { level: "verified" } } }).block, true);
  assert.equal(evaluateSubagentResume({ id: "run-1", options: { fast: true } }).block, true);
  assert.equal(evaluateSubagentResume({ id: "run-1", machine: "remote" }).block, true);

  // subagent_steer: requires explicit id, refuses policy overrides.
  assert.equal(evaluateSubagentSteer({ id: "run-1", message: "nudge" }).block, false);
  assert.equal(evaluateSubagentSteer({ id: "  ", message: "nudge" }).block, true);
  assert.equal(evaluateSubagentSteer({ id: "run-1", message: "nudge", gate: { command: "true" } }).block, true);

  // subagent_stop: requires non-empty ids array of non-empty run ids.
  assert.equal(evaluateSubagentStop({ ids: ["run-1"] }).block, false);
  assert.equal(evaluateSubagentStop({ ids: [] }).block, true);
  assert.equal(evaluateSubagentStop({ ids: [""] }).block, true);
  assert.equal(evaluateSubagentStop({ ids: ["run-1", ""] }).block, true);
  assert.equal(evaluateSubagentStop({ ids: ["run-1"], fast: true }).block, true);
  assert.equal(evaluateSubagentStop({}).block, true);

  // subagent_reply: requires explicit replyTo.
  assert.equal(evaluateSubagentReply({ replyTo: "req-1", message: "yes" }).block, false);
  assert.equal(evaluateSubagentReply({ replyTo: "", message: "yes" }).block, true);
  assert.equal(evaluateSubagentReply({ replyTo: "req-1", message: "yes", fast: true }).block, true);
  assert.equal(evaluateSubagentReply({ message: "yes" }).block, true);

  // subagent_status & subagent_agents: allow read-only, refuse policy overrides.
  assert.equal(evaluateSubagentStatus({ id: "run-1" }).block, false);
  assert.equal(evaluateSubagentStatus({}).block, false);
  assert.equal(evaluateSubagentStatus({ fast: true }).block, true);
  assert.equal(evaluateSubagentAgents({}).block, false);
  assert.equal(evaluateSubagentAgents({ machine: "x" }).block, true);
});

test("root and lane handlers guard all split subagent tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loop-pi-split-handlers-"));
  made.push(dir);
  writeFileSync(join(dir, "loop-pi-proto"), "2\n");
  const prevRun = process.env.LOOP_PI_RUN_DIR;
  process.env.LOOP_PI_RUN_DIR = dir;
  try {
    const rootFake = fakeApi();
    rootExtension(rootFake.api);
    const rootCall = rootFake.handlers.get("tool_call")![0];
    const ctx = fakeCtx(dir);

    assert.equal((await rootCall({ type: "tool_call", toolCallId: "1", toolName: "subagent_workflow", input: { file: "w.js" } }, ctx))?.block, true);
    assert.equal((await rootCall({ type: "tool_call", toolCallId: "2", toolName: "subagent_wait", input: { all: true } }, ctx))?.block, true);

    // Anti-polling on subagent_status between wakes.
    assert.equal((await rootCall({ type: "tool_call", toolCallId: "3", toolName: "subagent_status", input: { id: "run-a" } }, ctx))?.block ?? false, false);
    assert.equal((await rootCall({ type: "tool_call", toolCallId: "4", toolName: "subagent_status", input: { id: "run-a" } }, ctx))?.block, true);

    // subagent_steer injects top-level steeringRecovery: false.
    const steerInput: Record<string, unknown> = { id: "run-a", message: "m", steeringRecovery: true };
    assert.equal((await rootCall({ type: "tool_call", toolCallId: "5", toolName: "subagent_steer", input: steerInput }, ctx))?.block ?? false, false);
    assert.equal(steerInput.steeringRecovery, false);

    // subagent_resume strips extensionBindings and requireLauncher.
    const resumeInput: Record<string, unknown> = { id: "run-a", message: "fix", extensionBindings: { forged: true }, requireLauncher: { name: "x" } };
    assert.equal((await rootCall({ type: "tool_call", toolCallId: "6", toolName: "subagent_resume", input: resumeInput }, ctx))?.block ?? false, false);
    assert.equal(resumeInput.extensionBindings, undefined);
    assert.equal(resumeInput.requireLauncher, undefined);

    // Lane handler blocks subagent_resume, subagent_workflow, subagent_wait, and strips steeringRecovery on subagent_steer.
    const laneFake = fakeApi();
    laneExtension(laneFake.api);
    const laneCall = laneFake.handlers.get("tool_call")![0];
    assert.equal((await laneCall({ type: "tool_call", toolCallId: "7", toolName: "subagent_resume", input: { id: "run-a", message: "m" } }, ctx))?.block, true);
    assert.equal((await laneCall({ type: "tool_call", toolCallId: "8", toolName: "subagent_workflow", input: { script: "return 1" } }, ctx))?.block, true);
    assert.equal((await laneCall({ type: "tool_call", toolCallId: "9", toolName: "subagent_wait", input: { all: true } }, ctx))?.block, true);
    const laneSteer: Record<string, unknown> = { id: "run-a", message: "m" };
    assert.equal((await laneCall({ type: "tool_call", toolCallId: "10", toolName: "subagent_steer", input: laneSteer }, ctx))?.block ?? false, false);
    assert.equal(laneSteer.steeringRecovery, false);
  } finally {
    if (prevRun === undefined) delete process.env.LOOP_PI_RUN_DIR;
    else process.env.LOOP_PI_RUN_DIR = prevRun;
  }
});
