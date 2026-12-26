// loop-guard root entry. Registered on the root's own
// `--extension` flag, never through settings `packages` (SEAMS.md "Role by
// entry file"). Applies every-role + root-only rules to every tool call, runs
// the shared hook scripts for bash/edit/write, and registers loop-guard's and
// loop-wait's lane entries as pi-subagents required child extensions so every
// descendant gets fenced regardless of its own `extensions: []`.

import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { getAgentDir, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { registerSubagentCapabilityCeiling } from "pi-subagents/capability-ceiling";
import { registerRequiredChildExtensions } from "pi-subagents/required-child-extensions";
import { hookScriptsToRun, runHookScripts } from "./hooks.ts";
import { installModelFamily, subagentOverrideBlock } from "./model-family.ts";
import { deleteSubagentField, disableSteeringRecovery } from "./subagent-view.ts";
import { installRequestCeiling, installRetryBackoff } from "../request-ceiling/index.ts";
import { bindLaneIdentity } from "./push-grant.ts";
import { installPostEditAdvisory } from "../post-edit-advisory/index.ts";
import {
  bindGateExecution,
  C3_AGENTS,
  evaluateBashCommand,
  evaluateBgWait,
  evaluateBriefHeader,
  evaluateSubagentAgents,
  evaluateSubagentCall,
  evaluateSubagentLaunchTool,
  evaluateSubagentReply,
  evaluateSubagentResume,
  evaluateSubagentStatus,
  evaluateSubagentSteer,
  evaluateSubagentStop,
  evaluateSubagentWait,
  evaluateSubagentWorkflow,
  evaluateWatchProcess,
  isAsyncSubagentLaunch,
  isSubagentLaunch,
  SUBAGENT_LAUNCH_TOOL,
  wrappedGateCommands,
} from "./rules.ts";
import { bindRequiredLauncher, pinLaneDefinitions, readManagedLabel, unpinnedLaneReason, type LanePin } from "./launcher-pin.ts";
import { loadGateDeclarations, worktreeContains } from "./gates.ts";
import { isSubagentWakeRun } from "../loop-continuation/state.ts";
import { awsProfileIsSso, bashProtectedPath, protoActive, repoRootOf, runDirFromEnv, toolWriteRefusal } from "./guard-paths.ts";
import { capturePushExecutions, planPushes, recordPushes, unloggedPushRefusal, type PlannedPush, type PushExecutionEvidence } from "./push-log.ts";
import { guardBlock } from "./guard-tag.ts";
import { listedDeleteRefusal } from "./listed-delete.ts";

const ASYNC_COMPLETE_EVENT = "subagent:async-complete";

/** With the run marker: the longest `bash` timeout (seconds) the root may set; longer waits go through
 *  `watch_start`, so the watchdog never reads a long silent turn as a stall. */
export const ROOT_BASH_TIMEOUT_MAX_S = 900;

/** Custom messages that wake the root: a lane return, a watcher exit and a fired timer. */
const WAKE_MESSAGES: ReadonlySet<string> = new Set(["subagent-notify", "loop-watch", "loop-wake"]);

/** The run id of an async launch from its tool result (pi-subagents 0.77.0): `details.runId`, else
 *  `details.asyncId`, else the `Async: <agent> [<id>]` text. */
export function launchedRunId(result: unknown): string | undefined {
  const r = result as { details?: { runId?: unknown; asyncId?: unknown }; content?: { type?: string; text?: unknown }[] } | undefined;
  if (typeof r?.details?.runId === "string" && r.details.runId) return r.details.runId;
  if (typeof r?.details?.asyncId === "string" && r.details.asyncId) return r.details.asyncId;
  for (const part of r?.content ?? []) {
    const m = typeof part?.text === "string" ? /Async: \S+ \[([^\]\s]+)\]/.exec(part.text) : null;
    if (m) return m[1];
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  // The loop run dir the launcher exported. Marker-gated refusals and the push log apply only while
  // its `loop-pi-proto` marker exists, which loop-continuation writes when it arms.
  const runDir = runDirFromEnv();
  const proto = () => protoActive(runDir);
  // Pushes planned at tool_call (remote branches read before the command runs), by tool call id.
  const pendingPushes = new Map<string, { plans: PlannedPush[]; evidence: PushExecutionEvidence }>();
  // `subagent` status targets (run id, or "*" for the fleet) checked since the last wake.
  const statusSinceWake = new Set<string>();
  const wake = () => statusSinceWake.clear();

  // Tool call ids of qualifying async launches whose tool execution has not ended yet.
  const pendingAsyncLaunches = new Set<string>();
  // Async runs those launches started, by run id, until `subagent:async-complete`.
  const activeAsyncRuns = new Set<string>();
  let childRegistration: { dispose(): void } | undefined;
  let capabilityRegistration: { dispose(): void } | undefined;
  // Fail closed (course correction, main thread, 2026-09-27): if
  // registerRequiredChildExtensions ever throws, children can no longer be
  // trusted to load loop-guard-lane/loop-wait-lane regardless of their own
  // `extensions: []`, so every subsequent `subagent` launch is blocked for
  // the rest of this session rather than merely logged and allowed through.
  let childRegistrationFailed = false;

  // Each lane agent's definition digest, pinned when the session starts (launcher-pin.ts), or at the
  // first launch if no session start was seen.
  // The pin is refreshed only when the installer's receipt names a new build label (a managed
  // reinstall); an agent file edited without one keeps the old pin and is refused by the package.
  let lanePins: Promise<Map<string, LanePin>> | undefined;
  let pinnedLabel: string | undefined;
  const pinLanes = (ctx: ExtensionContext) => {
    // Read the label before the files, so an install that lands mid-pin is seen at the next launch.
    pinnedLabel = readManagedLabel();
    return pinLaneDefinitions(C3_AGENTS, ctx.cwd, typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : undefined);
  };

  // Runs `subagent:async-complete` already named, so a late launch result is not tracked as live.
  const completedRuns = new Set<string>();

  pi.events.on(ASYNC_COMPLETE_EVENT, (data) => {
    const event = data as { runId?: unknown; id?: unknown } | null;
    const runId = typeof event?.runId === "string" ? event.runId : typeof event?.id === "string" ? event.id : undefined;
    if (!runId) return;
    completedRuns.add(runId);
    activeAsyncRuns.delete(runId);
  });

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    wake();
    lanePins = pinLanes(ctx);
    const sessionId = ctx.sessionManager.getSessionId();
    process.env.LOOP_PI_SESSION_ID = sessionId;
    try {
      const replacement = registerSubagentCapabilityCeiling({
        sessionId, source: "loop-guard", ceiling: { allowedAgents: [...C3_AGENTS] },
      });
      capabilityRegistration?.dispose();
      capabilityRegistration = replacement;
    } catch {
      // Native session_start catches exceptions, and RPC shutdown is deferred until input.
      // Stop here so package-internal delegation cannot run without the required ceiling.
      process.stderr.write("loop-guard: capability ceiling registration failed; refusing root startup\n");
      process.exit(1);
    }
    childRegistration?.dispose();
    childRegistration = undefined;
    childRegistrationFailed = false;
    // Call-timing observes the payload after the lane guard sets the tier.
    const extensions: { id: string; path: string }[] = [
      { id: "loop-guard-lane", path: fileURLToPath(new URL("./lane.ts", import.meta.url)) },
      { id: "loop-call-timing", path: fileURLToPath(new URL("../call-timing/index.ts", import.meta.url)) },
    ];
    const loopWaitLanePath = fileURLToPath(new URL("../loop-wait/lane.ts", import.meta.url));
    // loop-wait is a sibling B4 lane; only register it once it exists so this
    // root does not fail to start while that lane is still being written.
    if (existsSync(loopWaitLanePath)) {
      extensions.push({ id: "loop-wait-lane", path: loopWaitLanePath });
    }
    try {
      childRegistration = registerRequiredChildExtensions({ sessionId, extensions, requireForAllRunners: true });
    } catch (err) {
      childRegistrationFailed = true;
      ctx.ui.notify(
        `loop-guard: failed to register required child extensions: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  });

  pi.on("session_shutdown", () => {
    delete process.env.LOOP_PI_SESSION_ID;
    capabilityRegistration?.dispose();
    capabilityRegistration = undefined;
    childRegistration?.dispose();
    childRegistration = undefined;
    for (const pending of pendingPushes.values()) pending.evidence.dispose();
    pendingPushes.clear();
  });

  pi.on("session_compact", () => {
    wake();
  });

  pi.on("input", () => {
    wake();
    return { action: "continue" as const };
  });

  // Tracks "is any async subagent run active" for the watch_process root rule
  // (SEAMS.md cross-extension contract: loop-guard owns this itself). A qualifying async launch
  // is tracked by tool call id until its tool execution ends, then by the run id it reported until
  // `subagent:async-complete` names that run. The completion event fires whether the root was busy
  // or idle, on every pi-subagents version; a held root's `subagent-notify` reaches no extension
  // message event, so the notice cannot be the release. A launch that ends in error started no run
  // and is dropped; one that succeeded without a run id can never be seen completing, so it stays
  // active for the session, which is the safe direction for a rule whose purpose is "don't block a
  // pushed completion".
  pi.on("tool_execution_start", (event) => {
    if (
      (event.toolName === "subagent" && isAsyncSubagentLaunch(event.args ?? {})) ||
      (event.toolName === "subagent_resume" && (event.args as { options?: { async?: unknown } } | undefined)?.options?.async !== false)
    ) {
      pendingAsyncLaunches.add(event.toolCallId);
    }
  });

  pi.on("tool_execution_end", (event) => {
    if (!pendingAsyncLaunches.delete(event.toolCallId) || event.isError) return;
    const runId = launchedRunId(event.result);
    if (runId === undefined) activeAsyncRuns.add(`call:${event.toolCallId}`);
    else if (!completedRuns.has(runId)) activeAsyncRuns.add(runId);
  });

  pi.on("message_end", (event) => {
    const message = event.message as { role?: string; customType?: string };
    if (message.role === "custom" && typeof message.customType === "string" && WAKE_MESSAGES.has(message.customType)) wake();
  });

  // pi-subagents 0.80+ wakes an idle root by starting a run with its notice, of any notice type.
  pi.on("before_agent_start", (event) => {
    if (isSubagentWakeRun(event as never)) wake();
  });

  // Push log (SEAMS S1): require the exact git invocation's successful porcelain update AND
  // the verified remote move, even if a later closeout step fails. Remote/source equality alone
  // cannot distinguish a skipped/rejected push from another writer publishing the same source.
  // Unconfirmed git forms and errored PR merges fail closed.
  pi.on("tool_execution_end", async (event) => {
    const pushes = pendingPushes.get(event.toolCallId);
    if (pushes === undefined) return;
    pendingPushes.delete(event.toolCallId);
    try {
      if (runDir === undefined) return;
      const plans = event.isError ? pushes.plans.filter((plan) => plan.kind === "push") : pushes.plans;
      await recordPushes(plans, { runDir, actor: "root", agent: null, lane: null }, pushes.evidence);
    } catch {
      // The push log is evidence for the audit; a write failure never fails the tool call.
    } finally {
      pushes.evidence.dispose();
    }
  });

  // Shared path for any tool that ultimately runs a shell command: the builtin
  // `bash` tool and loop-wait's `watch_process`/`watch_start`, which spawn a
  // process from a `command` field exactly like bash does. Course correction
  // from the main thread (2026-09-27): loop-wait's shell-running tools go
  // through the same evaluateBashCommand + hook-script gate as bash itself;
  // loop-wait remains the single owner of the watch/wait mechanics, loop-guard
  // is the single enforcement point for what command text may run.
  const evaluateShellLikeToolCall = async (
    command: string,
    ctx: ExtensionContext,
    input: Record<string, unknown>,
  ): Promise<ToolCallEventResult | void> => {
    const p2 = proto();
    const gates = loadGateDeclarations(ctx.cwd);
    const decision = evaluateBashCommand(command, "root", 0, {
      scratchRun: () => {
        let run: string | undefined;
        pi.events.emit("loop-continuation:query-launch", {
          cwd: ctx.cwd,
          reply: (launch: { reportPath?: unknown } | null) => {
            const report = launch?.reportPath;
            if (typeof report === "string" && basename(report) === "CLOSEOUT.md") run = basename(dirname(report));
          },
        });
        return run;
      },
      listedDelete: (remote, branches, cwd) => listedDeleteRefusal({ runDir, cwd, remote, branches }),
      gates,
      cwd: ctx.cwd,
      inWorktree: worktreeContains(ctx.cwd),
      repoRoot: repoRootOf,
      awsProfileIsSso,
      proto: p2,
      protectedPath: p2 ? bashProtectedPath("root", ctx.cwd, runDir) : undefined,
    });
    if (decision.warning) {
      ctx.ui.notify(decision.warning, "warning");
    } else if (decision.block) {
      return guardBlock("loop-root", decision.reason);
    }

    const agentDir = getAgentDir();
    const scripts = hookScriptsToRun(agentDir, ["backlog-guard.py", "staging-guard.py"]);
    const declaredCommands = wrappedGateCommands(command, gates);
    for (const declared of declaredCommands) {
      const unlogged = unloggedPushRefusal(declared, "watch_process");
      if (unlogged) return guardBlock("loop-root", "loop-guard: declared gates may not run git push or gh pr merge; run remote moves as separate audited bash commands.");
    }
    for (const effective of [command, ...declaredCommands]) {
      const hooks = await runHookScripts(scripts, "bash", { command: effective }, ctx.cwd);
      if (hooks.denied) {
        return guardBlock("loop-root", hooks.reason);
      }
      for (const failure of hooks.adapterFailures) {
        ctx.ui.notify(`loop-guard: hook adapter failure ignored for root: ${failure}`, "warning");
      }
    }
    input.command = bindGateExecution(command, gates);
    return;
  };

  pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | void> => {
    if (isToolCallEventType("bash", event)) {
      const timeout = (event.input as { timeout?: unknown }).timeout;
      if (proto() && typeof timeout === "number" && timeout > ROOT_BASH_TIMEOUT_MAX_S) {
        return guardBlock(
          "loop-root",
          `loop-guard: a root \`bash\` timeout of ${timeout} s is over ${ROOT_BASH_TIMEOUT_MAX_S} s; the watchdog reads a turn that ` +
            "long as stalled. Run the work under `watch_start` and end the turn; its exit wakes the root.",
        );
      }
      const verdict = await evaluateShellLikeToolCall(event.input.command, ctx, event.input as unknown as Record<string, unknown>);
      if (verdict?.block) return verdict;
      if (proto() && runDir !== undefined) {
        const pushes = await planPushes(event.input.command, ctx.cwd, runDir);
        if (pushes.length) {
          const evidence = capturePushExecutions(event.input.command, pushes);
          pendingPushes.set(event.toolCallId, { plans: pushes, evidence });
          event.input.command = evidence.command;
        }
      }
      return verdict;
    }

    if (event.toolName === "edit" || event.toolName === "write") {
      if (proto()) {
        const refusal = toolWriteRefusal((event.input as Record<string, unknown>).path, ctx.cwd, "root", runDir, event.toolName);
        if (refusal) return guardBlock("loop-root", refusal);
      }
      const agentDir = getAgentDir();
      const scripts = hookScriptsToRun(agentDir, ["backlog-guard.py"]);
      const hooks = await runHookScripts(scripts, event.toolName, event.input as Record<string, unknown>, ctx.cwd);
      if (hooks.denied) {
        return guardBlock("loop-root", hooks.reason);
      }
      for (const failure of hooks.adapterFailures) {
        ctx.ui.notify(`loop-guard: hook adapter failure ignored for root: ${failure}`, "warning");
      }
      return;
    }

    if (event.toolName === "subagent") {
      if (childRegistrationFailed) {
        return guardBlock(
          "loop-root",
          "loop-guard: registerRequiredChildExtensions failed earlier this session, so a child cannot be " +
            "guaranteed to load the required child extension; every subagent call is blocked (fail closed).",
        );
      }
      const wrongModel = subagentOverrideBlock(event.input);
      if (wrongModel) {
        return guardBlock("loop-root", wrongModel.reason);
      }
      const input = event.input as Record<string, unknown>;
      if (input.action === "status" && proto()) {
        const target = typeof input.id === "string" ? input.id : typeof input.runId === "string" ? input.runId : "*";
        if (statusSinceWake.has(target)) {
          return guardBlock(
            "loop-root",
            `loop-guard: \`subagent\` status for '${target}' was already read and nothing has woken the root since. ` +
              "Never poll between wakes: end the turn; a lane return, a loop-watch or a loop-wake wakes the root.",
          );
        }
        statusSinceWake.add(target);
      }
      const decision = evaluateSubagentCall(input);
      if (decision.block) {
        return guardBlock("loop-root", decision.reason);
      }
      if (proto()) {
        const header = evaluateBriefHeader(input);
        if (header.block) return guardBlock("loop-root", header.reason);
      }
      const agent = typeof input.agent === "string" ? input.agent : undefined;
      const singleLaunch = input.action === undefined && agent !== undefined && typeof input.task === "string";
      if (!singleLaunch && input.action === undefined && isSubagentLaunch(input)) {
        // Only the top-level single shape is pinned below; any other launch shape would start a lane unpinned.
        return guardBlock("loop-root", "loop-guard: a root launch must be one top-level {agent, task} call, so it can be pinned to its lane launcher.");
      }
      if (singleLaunch && agent !== undefined) {
        // A model-supplied binding inside pi-subagents 0.77.0 `options` would conflict with the bound one.
        const label = readManagedLabel();
        // A missing or unreadable receipt is no reason to re-pin.
        if (lanePins === undefined || (label !== undefined && label !== pinnedLabel)) lanePins = pinLanes(ctx);
        const pin = (await lanePins).get(agent) ?? { error: "it is not a lane agent" };
        if ("error" in pin) return guardBlock("loop-root", unpinnedLaneReason(agent, pin.error));
        bindRequiredLauncher(input, pin.digest);
        deleteSubagentField(input, "extensionBindings");
        bindLaneIdentity(input, agent, { runDir });
      } else {
        // Only a single launch is bound; a model-supplied binding never reaches any other shape.
        deleteSubagentField(input, "extensionBindings");
        disableSteeringRecovery(input);
      }
      return;
    }

    if (event.toolName === "subagent_resume") {
      if (childRegistrationFailed) {
        return guardBlock(
          "loop-root",
          "loop-guard: registerRequiredChildExtensions failed earlier this session, so a child cannot be " +
            "guaranteed to load the required child extension; every subagent call is blocked (fail closed).",
        );
      }
      const wrongModel = subagentOverrideBlock(event.input);
      if (wrongModel) return guardBlock("loop-root", wrongModel.reason);
      const input = event.input as Record<string, unknown>;
      const decision = evaluateSubagentResume(input);
      if (decision.block) return guardBlock("loop-root", decision.reason);
      deleteSubagentField(input, "extensionBindings");
      deleteSubagentField(input, "requireLauncher");
      return;
    }

    if (event.toolName === "subagent_status") {
      const wrongModel = subagentOverrideBlock(event.input);
      if (wrongModel) return guardBlock("loop-root", wrongModel.reason);
      const input = event.input as Record<string, unknown>;
      const decision = evaluateSubagentStatus(input);
      if (decision.block) return guardBlock("loop-root", decision.reason);
      if (proto()) {
        const target = typeof input.id === "string" ? input.id : "*";
        if (statusSinceWake.has(target)) {
          return guardBlock(
            "loop-root",
            `loop-guard: \`subagent_status\` for '${target}' was already read and nothing has woken the root since. ` +
              "Never poll between wakes: end the turn; a lane return, a loop-watch or a loop-wake wakes the root.",
          );
        }
        statusSinceWake.add(target);
      }
      deleteSubagentField(input, "extensionBindings");
      return;
    }

    if (event.toolName === "subagent_steer") {
      const wrongModel = subagentOverrideBlock(event.input);
      if (wrongModel) return guardBlock("loop-root", wrongModel.reason);
      const input = event.input as Record<string, unknown>;
      const decision = evaluateSubagentSteer(input);
      if (decision.block) return guardBlock("loop-root", decision.reason);
      deleteSubagentField(input, "extensionBindings");
      disableSteeringRecovery(input, "subagent_steer");
      return;
    }

    if (event.toolName === "subagent_stop") {
      const wrongModel = subagentOverrideBlock(event.input);
      if (wrongModel) return guardBlock("loop-root", wrongModel.reason);
      const input = event.input as Record<string, unknown>;
      const decision = evaluateSubagentStop(input);
      if (decision.block) return guardBlock("loop-root", decision.reason);
      deleteSubagentField(input, "extensionBindings");
      return;
    }

    if (event.toolName === "subagent_reply") {
      const wrongModel = subagentOverrideBlock(event.input);
      if (wrongModel) return guardBlock("loop-root", wrongModel.reason);
      const input = event.input as Record<string, unknown>;
      const decision = evaluateSubagentReply(input);
      if (decision.block) return guardBlock("loop-root", decision.reason);
      deleteSubagentField(input, "extensionBindings");
      return;
    }

    if (event.toolName === "subagent_agents") {
      const wrongModel = subagentOverrideBlock(event.input);
      if (wrongModel) return guardBlock("loop-root", wrongModel.reason);
      const input = event.input as Record<string, unknown>;
      const decision = evaluateSubagentAgents(input);
      if (decision.block) return guardBlock("loop-root", decision.reason);
      deleteSubagentField(input, "extensionBindings");
      return;
    }

    if (event.toolName === "subagent_workflow") {
      return guardBlock("loop-root", evaluateSubagentWorkflow().reason);
    }

    if (event.toolName === SUBAGENT_LAUNCH_TOOL) {
      return guardBlock("loop-root", evaluateSubagentLaunchTool().reason);
    }

    if (event.toolName === "watch_process") {
      const decision = evaluateWatchProcess(pendingAsyncLaunches.size + activeAsyncRuns.size > 0);
      if (decision.block) {
        return guardBlock("loop-root", decision.reason);
      }
      const command = (event.input as Record<string, unknown>).command;
      return evaluateShellLikeToolCall(typeof command === "string" ? command : "", ctx, event.input as Record<string, unknown>);
    }

    if (event.toolName === "watch_start") {
      const command = (event.input as Record<string, unknown>).command;
      return evaluateShellLikeToolCall(typeof command === "string" ? command : "", ctx, event.input as Record<string, unknown>);
    }

    if (event.toolName === "subagent_wait") {
      return guardBlock("loop-root", evaluateSubagentWait().reason);
    }

    if (event.toolName === "bg_wait") {
      const decision = evaluateBgWait();
      return guardBlock("loop-root", decision.reason);
    }
  });

  installPostEditAdvisory(pi);
  installModelFamily(pi);
  installRequestCeiling(pi);
  installRetryBackoff(pi);
}
