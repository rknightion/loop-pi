// loop-continuation (root only). Re-prompts a loop-pi root that stops with work owed, per
// the continuation contract. See extensions/SEAMS.md for the frozen cross-extension
// contract (pi.events channels, custom-entry names, incident path, sync trigger).
//
// It also arms the root (in the `input` hook, the only one that can refuse before a model turn):
// arm-time checks against the charter (arm.ts), the run marker `$LOOP_PI_RUN_DIR/loop-pi-proto`,
// the standing freeze, and the `open` event the root never writes. It writes the harness facts the root cannot forge
// (harness-facts.ts), the root context-overflow incident with `loopPi.onIncident`, and at
// `/loop-closeout` runs the closeout audit itself (closeout-audit.ts).

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  CustomEntry,
  CustomMessageEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  MessageStartEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { QUOTA_RETRY_ENTRY, quotaRetriesFromBranch, boundedQuotaRecovery } from "./root-recovery.ts";
import { folderLaunch, type ParsedLaunch, parseLaunch } from "./launch-detect.ts";
import {
  ARM_REFUSED_CLASS,
  checkArm,
  defaultArmEnv,
  existingOpen,
  freezeReleaseGrants,
  namesCharterPath,
  NOT_ARMED_WARNING,
  openEvent,
  PROTO_FILE,
  PROTO_VERSION,
  retainSnapshotProtocol,
  runConcurrency,
  snapshotProtocolRetained,
} from "./arm.ts";
import { appendFact, isQuotaError } from "./harness-facts.ts";
import { auditBinary, CLOSEOUT_MESSAGE_TYPE, closeoutArgs, closeoutMessage, runCloseoutAudit } from "./closeout-audit.ts";
import { finalMarker, reportCounts, resolveReportPath } from "./report-status.ts";
import {
  type ArmedTimer,
  type ContinuationState,
  INITIAL_STATE,
  isParentWake,
  isSubagentWakeRun,
  NUDGE_CUSTOM_TYPE,
  PUSH_CUSTOM_TYPES,
  STATE_CUSTOM_TYPE,
  type CloseOutDigest,
  transitionContinuation,
} from "./state.ts";
import {
  INITIAL_RECOVERY_STATE,
  pendingResumeDueAtIso,
  type RecoveryEffect,
  type RecoveryEvent,
  type RecoveryMachineState,
  reduceRecovery,
} from "./recovery-machine.ts";
import { nudgeTextFor } from "./nudge-text.ts";
import { createTranscriptSync } from "./transcript-sync.ts";
import { CONTEXT_OVERFLOW_CLASS, incidentStamp, runOnIncident, writeIncident, writeRootIncident } from "./incident.ts";
import { activeOwnRunRecords, asyncRunsDir } from "../loop-status/descendants.ts";
import { claimRunOwner, isForkedSession, recordRunLineage, syncAuditContinuity, verifiedPriorRunDirs } from "../lane-worktrees/run-lineage.ts";
import { loopStateBinary, readDigest, stateLogPath } from "./close-out.ts";
import { freezeStanding, STANDING_REJECTED_CLASS } from "./standing.ts";
import { lastAssistantText } from "./stop-controls.ts";
import { planUsageConfig, type PlanUsageDeps, readPlanUsage } from "../plan-usage/usage.ts";
import {
  classifyRootStop,
  judgementText,
  lastAssistantMessage,
  MAX_TIMER_MS,
  planWindowState,
  type PlanWindowState,
  RECOVERY_LOG,
  RECOVERY_STOPPED_CLASS,
  RESET_MARGIN_MS,
  RESUME_CUSTOM_TYPE,
  resumeText,
  resumeTimesFromBranch,
  type RootRecoveryConfig,
  type RootRecoveryDecision,
  rootRecoveryConfig,
  type SettleEvidence,
  type StopCause,
} from "./root-recovery.ts";

/** How often an open session re-checks the checkpoint throttle (lanes run without extensions). */
const SYNC_TICK_MS = 60 * 1000;

/** The cross-extension closeout event `/loop-closeout` emits: `{ lines: string[]; pending: Promise<unknown>[] }`. */
export const LOOP_CLOSEOUT_EVENT = "loop-closeout";
const OPEN_TIMEOUT_MS = 30_000;

/** Append one event to the state log through the loop-state CLI, by ext. */
function appendEvent(agentDir: string, log: string, event: Record<string, unknown>, cwd: string): Promise<{ ok: boolean; detail: string }> {
  return new Promise((done) => {
    try {
      const child = execFile(loopStateBinary(agentDir), ["append", log, "--by", "ext"], { cwd, timeout: OPEN_TIMEOUT_MS }, (error, stdout, stderr) => {
        done({ ok: !error, detail: String(stderr || stdout || error?.message || "").trim() });
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify(event));
    } catch (error) {
      done({ ok: false, detail: String(error) });
    }
  });
}

export default function (pi: ExtensionAPI, usageDeps: Partial<Pick<PlanUsageDeps, "fetch" | "readFile">> = {}) {
  let state: ContinuationState = INITIAL_STATE;
  let pushDetected = false;
  let sessionId = "";
  let transcriptSync: ReturnType<typeof createTranscriptSync> | null = null;
  let syncTicker: ReturnType<typeof setInterval> | null = null;
  let launchCwd: string | null = null;
  // pi-subagents tags async events with the session file when there is one, else the session id.
  let sessionKey = "";
  const liveRuns = new Set<string>();
  // One context-overflow fact and at most one incident per overflow episode (until a clean reply).
  let overflowFactWritten = false;
  let overflowIncidentWritten = false;
  // The last assistant error when it was a usage or quota limit; a fact if the run settles on it.
  let quotaError: string | null = null;
  let closeoutRunning = false;
  // The relaunch warning is for a session's first input only (S3).
  let sawInput = false;
  // Automatic root recovery (root-recovery.ts + recovery-machine.ts). `harnessAbort` attributes
  // this run's abort to the request ceiling (its synchronous pre-abort event), never the operator.
  let harnessAbort: SettleEvidence["harnessAbort"] = null;
  let ceilingLimit: SettleEvidence["ceilingLimit"] = null;
  let recovery: RecoveryMachineState = INITIAL_RECOVERY_STATE;
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;
  let usageRead: AbortController | null = null;
  /** A pi-subagents child (a lane) never auto-resumes; its root repairs it. Captured at load. */
  const isLane = process.env.PI_SUBAGENT_CHILD === "1";

  const runDir = (): string | undefined => process.env.LOOP_PI_RUN_DIR || undefined;
  /** Automatic resume is armed for every root with a run folder, v3 launch text or not. */
  const resumeArmed = (): boolean => !isLane && (state.armed || runDir() !== undefined);
  let protocolSeen = false;
  const protocolRequired = (): boolean => {
    const dir = runDir();
    return (state.armed && state.launch?.mode !== "folder") || (protocolSeen ||= dir !== undefined &&
      (existsSync(join(dir, PROTO_FILE)) || snapshotProtocolRetained(dir)));
  };

  let grantsFreeze: Promise<void> | null = null;
  /** Freeze a run folder's release grants once AUTHORITY.md exists: at launch for a prepared folder,
   *  else straight after the tool call that creates it. Later lines in the file grant nothing. */
  function freezeGrants(ctx: ExtensionContext): Promise<void> | null {
    const dir = runDir();
    if (grantsFreeze || isLane || !dir || !state.armed || state.launch?.mode !== "folder") return grantsFreeze;
    const authority = join(dirname(resolveReportPath(state.launch.report, ctx.cwd)), "AUTHORITY.md");
    if (!existsSync(authority) || !existsSync(join(dir, "audit-before.json"))) return null;
    grantsFreeze = freezeReleaseGrants(auditBinary(getAgentDir()), dir, authority, ctx.cwd).then((problem) => {
      if (problem) notify(ctx, `loop-continuation: release grants in ${authority}: ${problem}`, "warning");
    });
    return grantsFreeze;
  }

  function triggerSync(lifecycle: boolean) {
    try {
      transcriptSync ??= createTranscriptSync({ agentDir: getAgentDir() });
      transcriptSync.trigger(lifecycle);
    } catch {
      // Sync trigger failures are ignored (SEAMS.md).
    }
  }

  function persist() {
    pi.appendEntry(STATE_CUSTOM_TYPE, state);
  }

  function queryTimers(): ArmedTimer[] | null {
    let timers: ArmedTimer[] | null = null;
    pi.events.emit("loop-wait:query-timers", {
      reply: (t: ArmedTimer[]) => {
        timers = Array.isArray(t) ? t : null;
      },
    });
    return timers;
  }

  function armTimer(at: string, reason: string): { id: string; at: string } | null {
    let result: { id: string; at: string } | null = null;
    pi.events.emit("loop-wait:arm-timer", {
      at,
      reason,
      reply: (r: { id: string; at: string }) => {
        result = r;
      },
    });
    return result;
  }

  function queryWatchers(): unknown[] | null {
    // Only an array is a reply; anything else reads as no reply, so close-out keeps its fallback.
    let watchers: unknown[] | null = null;
    pi.events.emit("loop-wait:query-watchers", {
      reply: (w: unknown) => {
        watchers = Array.isArray(w) ? w : null;
      },
    });
    return watchers;
  }

  function recordIncident(cwd: string, cls?: string, extra?: Record<string, unknown>) {
    try {
      const subdir = cls === STANDING_REJECTED_CLASS ? "standing" : undefined;
      writeIncident(getAgentDir(), sessionId, cwd, cls, extra, subdir);
    } catch {
      // Resolving the home must not trap the session either.
    }
  }

  function notify(ctx: ExtensionContext | null | undefined, message: string, type: "info" | "warning" | "error") {
    try {
      ctx?.ui.notify(message, type);
    } catch {
      // A notification must never trap the session.
    }
  }

  /** S3: refuse the arm with an incident, the reason shown, and `loopPi.onIncident`. */
  function refuseArm(ctx: ExtensionContext, reason: string) {
    const at = new Date().toISOString();
    let agentDir: string | null = null;
    try {
      agentDir = getAgentDir();
    } catch {
      agentDir = null;
    }
    const payload = { v: 1, session: sessionId || "unknown", class: ARM_REFUSED_CLASS, at, cwd: ctx.cwd, reason };
    const file = agentDir ? writeRootIncident(agentDir, sessionId, at, "arm-refused", payload) : null;
    notify(ctx, `loop-continuation did not arm this root: ${reason}`, "error");
    if (agentDir && file) runOnIncident(agentDir, file);
  }

  /** Arm success: standing freeze, then `open` when the log has none. */
  async function arm(parsed: ParsedLaunch, check: { runDir: string; charterText: string; charterSha256: string; log: string }, ctx: ExtensionContext) {
    const { standingLine, charter, ...launch } = parsed;
    const standing = freezeStanding(standingLine, check.runDir);
    state = transitionContinuation(state, {
      type: "arm",
      launch,
      standingPath: standing.path,
      standingSha256: standing.sha256,
      concurrency: runConcurrency(check.charterText),
      rootContext: {
        goalPath: charter, goalSha256: check.charterSha256, goalText: check.charterText,
        cwd: ctx.cwd, runDir: check.runDir, sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: ctx.sessionManager.getSessionFile() ?? null,
      },
    }).state;
    persist();
    if (standing.rejected !== null) {
      recordIncident(ctx.cwd, STANDING_REJECTED_CLASS, { reason: standing.rejected, standing_path: standing.sourcePath });
    }
    if (existingOpen(check.log)) return;
    const result = await appendEvent(getAgentDir(), check.log, openEvent(check.charterText, check.charterSha256), ctx.cwd);
    if (!result.ok) notify(ctx, `loop-continuation: open was not appended to ${check.log}: ${result.detail}`, "warning");
  }

  /** S7: a context overflow is a fact; with an async lane live it is also a root incident. */
  function contextOverflow(cwd: string, detail: string) {
    if (!overflowFactWritten) {
      overflowFactWritten = true;
      appendFact(runDir(), "context-overflow", sessionId, detail);
    }
    if (overflowIncidentWritten || liveRuns.size === 0) return;
    overflowIncidentWritten = true;
    try {
      const agentDir = getAgentDir();
      const at = new Date().toISOString();
      const file = writeRootIncident(agentDir, sessionId, at, "context-overflow", {
        v: 1,
        session: sessionId || "unknown",
        class: CONTEXT_OVERFLOW_CLASS,
        at,
        home: agentDir,
        cwd,
        live_runs: [...liveRuns],
        detail: Array.from(detail).slice(0, 512).join(""),
      });
      if (file) runOnIncident(agentDir, file);
    } catch {
      // Incident bookkeeping must never trap the session.
    }
  }

  function clearResumeTimer() {
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = null;
  }

  function abortUsageRead() {
    usageRead?.abort();
    usageRead = null;
  }

  /** Apply one typed recovery-machine transition and execute its returned side effects. */
  function dispatchRecovery(
    ctx: ExtensionContext | null,
    event: RecoveryEvent,
    config?: RootRecoveryConfig,
  ): readonly RecoveryEffect[] {
    const next = reduceRecovery(recovery, event);
    recovery = next.state;
    for (const effect of next.effects) {
      switch (effect.type) {
        case "abort-usage-read":
          abortUsageRead();
          break;
        case "clear-timer":
          clearResumeTimer();
          break;
        case "arm-timer":
          if (ctx && config) armResumeTimer(ctx, effect.dueAt, config);
          break;
        case "emit-resume-changed":
          pi.events.emit("loop-continuation:resume-changed", {});
          break;
        case "notify":
          notify(ctx, effect.message, effect.level);
          break;
        case "persist-quota-attempts":
          pi.appendEntry(QUOTA_RETRY_ENTRY, { v: 1, attempts: effect.attempts });
          break;
        case "record-stop":
          if (ctx) writeRecoveryStopIncident(ctx, effect.cause, effect.detail, effect.attempt, effect.hint);
          break;
        case "prepare-send-resume":
          break;
        case "send-resume":
          pi.sendMessage(
            {
              customType: RESUME_CUSTOM_TYPE,
              content: resumeText(effect.attempt, effect.cause, effect.detail, effect.delayMs),
              display: true,
              details: {
                attempt: effect.attempt,
                cause: effect.cause,
                detail: effect.detail,
                delayMs: effect.delayMs,
                at: effect.at,
              },
            },
            { triggerTurn: true },
          );
          break;
      }
    }
    return next.effects;
  }

  /** What the plan usage proves now; null when a cancel or a new run took over during the read. */
  async function readPlanWindows(): Promise<PlanWindowState | null> {
    const epoch = recovery.epoch;
    const controller = new AbortController();
    usageRead = controller;
    const reading = await readPlanUsage({
      fetch: usageDeps.fetch ?? ((url, init) => globalThis.fetch(url, init)),
      readFile: usageDeps.readFile ?? ((path) => readFile(path, "utf8")),
      now: Date.now,
      signal: controller.signal,
    });
    if (epoch !== recovery.epoch) return null;
    usageRead = null;
    return planWindowState(reading, Date.now());
  }

  function recoverySettings(): unknown {
    try {
      return JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"));
    } catch {
      return {};
    }
  }

  /** The state log of the armed launch, or null. */
  function armedLog(cwd: string): string | null {
    if (!state.armed || !state.launch) return null;
    return stateLogPath(resolveReportPath(state.launch.report, cwd));
  }

  /** The judgement goes to the v3 state log when there is one, else to `$LOOP_PI_RUN_DIR/root-recovery.jsonl`. */
  async function recordJudgement(ctx: ExtensionContext, text: string) {
    const log = armedLog(ctx.cwd);
    if (!log) {
      const dir = runDir();
      if (!dir) return;
      try {
        appendFileSync(join(dir, RECOVERY_LOG), `${JSON.stringify({ v: 1, ts: new Date().toISOString(), session: sessionId || "unknown", ev: "judgement", text })}\n`);
      } catch (error) {
        notify(ctx, `loop-continuation: could not record "${text}" in ${join(dir, RECOVERY_LOG)}: ${String(error)}`, "warning");
      }
      return;
    }
    try {
      const result = await appendEvent(getAgentDir(), log, { ev: "judgement", text }, ctx.cwd);
      if (!result.ok) notify(ctx, `loop-continuation: could not record "${text}" in ${log}: ${result.detail}`, "warning");
    } catch {
      // Recording must never trap the session.
    }
  }

  /** Write a stop-class root incident and judgement, then wait for the owner. */
  function writeRecoveryStopIncident(
    ctx: ExtensionContext,
    cause: StopCause,
    detail: string,
    attempt: number,
    hint?: string,
  ) {
    const at = new Date().toISOString();
    try {
      const agentDir = getAgentDir();
      const payload = { v: 1, session: sessionId || "unknown", class: RECOVERY_STOPPED_CLASS, at, home: agentDir, cwd: ctx.cwd, cause, detail };
      const file = writeRootIncident(agentDir, sessionId, at, "recovery-stopped", payload);
      // The same record in the run folder, beside the run's own files.
      const dir = runDir();
      if (dir) {
        mkdirSync(join(dir, "incidents"), { recursive: true });
        writeFileSync(join(dir, "incidents", `${sessionId || "unknown"}-${incidentStamp(at)}-recovery-stopped.json`), JSON.stringify(payload));
      }
      if (file) runOnIncident(agentDir, file);
    } catch {
      // Incident bookkeeping must never trap the session.
    }
    notify(ctx, `loop-continuation: not resuming automatically after ${cause} (${detail}); the owner must act${hint ? `; ${hint}` : ""}`, "error");
    void recordJudgement(ctx, judgementText("stop", attempt, cause, detail));
  }

  /** Fire at `dueAt`, in chunks no longer than a timer holds. */
  function armResumeTimer(ctx: ExtensionContext, dueAt: number, config: RootRecoveryConfig) {
    clearResumeTimer();
    const left = Math.max(0, dueAt - Date.now());
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      if (left > MAX_TIMER_MS) armResumeTimer(ctx, dueAt, config);
      else void fireResume(ctx, config);
    }, Math.min(left, MAX_TIMER_MS));
    resumeTimer.unref?.();
  }

  /** The backoff elapsed: resume only an armed, idle root that is still stopped on a failed request or harness abort. */
  async function fireResume(ctx: ExtensionContext, config: RootRecoveryConfig) {
    const stillStopped = (): boolean => {
      try {
        if (!resumeArmed() || !ctx.isIdle()) return false; // A running turn decides again when it settles.
        if (state.armed && state.launch && reportCounts(state.launch, ctx.cwd)) return false;
        const last = lastAssistantMessage(ctx.sessionManager.getBranch());
        return !!last && (last.stopReason === "error" || last.stopReason === "aborted");
      } catch {
        return false;
      }
    };
    // A reset wait reads the gauge again, keeping its due time meanwhile so a run that starts holds it.
    if (recovery.pending.kind === "reset-wait" && stillStopped() && planUsageConfig(recoverySettings()).enabled) {
      const pendingCause = recovery.pending.cause;
      const pendingDetail = recovery.pending.detail;
      const plan = await readPlanWindows();
      if (plan === null) return;
      if (plan.state === "exhausted" && stillStopped()) {
        dispatchRecovery(
          ctx,
          {
            type: "apply-decision",
            decision: { action: "resume", cause: pendingCause, detail: pendingDetail },
            failed: null,
            config,
            now: Date.now(),
            resetDue: plan.resetAt + RESET_MARGIN_MS,
          },
          config,
        );
        return;
      }
    }
    const effects = dispatchRecovery(ctx, { type: "timer-prepare-fire", now: Date.now() }, config);
    const prep = effects.find((effect) => effect.type === "prepare-send-resume");
    if (!prep || !stillStopped()) return;
    // Recorded before it is sent, so every resume the root receives is in the state log.
    await recordJudgement(ctx, judgementText("resume", prep.attempt, prep.cause, prep.detail, prep.delayMs));
    if (!stillStopped()) return; // The owner or a run took over meanwhile.
    dispatchRecovery(
      ctx,
      {
        type: "timer-commit-fire",
        expectedEpoch: prep.epoch,
        cause: prep.cause,
        detail: prep.detail,
        delayMs: prep.delayMs,
        wasResetWait: prep.wasResetWait,
        now: Date.now(),
      },
      config,
    );
  }

  /** After a run settles: resume, stop, or leave alone (see root-recovery.ts). */
  function decideRecovery(ctx: ExtensionContext) {
    const evidence: SettleEvidence = { harnessAbort, ceilingLimit, contextWindow: ctx.model?.contextWindow };
    harnessAbort = null;
    ceilingLimit = null;
    if (!resumeArmed()) return;
    let last: ReturnType<typeof lastAssistantMessage>;
    try {
      if (state.armed && state.launch && reportCounts(state.launch, ctx.cwd)) {
        dispatchRecovery(ctx, { type: "cancel" });
        return;
      }
      last = lastAssistantMessage(ctx.sessionManager.getBranch());
    } catch {
      return;
    }
    const stopped = classifyRootStop(last, evidence);
    if (stopped.action === "none") {
      if (stopped.why === "operator-cancelled") dispatchRecovery(ctx, { type: "cancel" });
      return;
    }
    const settings = recoverySettings();
    const config = rootRecoveryConfig(settings);
    if (stopped.action === "stop" && stopped.cause === "quota" && config.enabled && planUsageConfig(settings).enabled) {
      void decideQuota(ctx, last, stopped).catch(() => {}); // Recovery bookkeeping must never trap the session.
      return;
    }
    dispatchRecovery(ctx, { type: "drop-reset-wait" });
    dispatchRecovery(
      ctx,
      {
        type: "apply-decision",
        decision: boundedQuotaRecovery(stopped, recovery.quotaAttempts),
        failed: last,
        config,
        now: Date.now(),
      },
      config,
    );
  }

  /** A quota failure with plan usage enabled: wait for a proved window reset, else the bounded attempts as ever. */
  async function decideQuota(
    ctx: ExtensionContext,
    last: ReturnType<typeof lastAssistantMessage>,
    stopped: Extract<RootRecoveryDecision, { action: "stop" }>,
  ) {
    dispatchRecovery(ctx, { type: "supersede-pending" });
    const plan = await readPlanWindows();
    if (plan === null) return;
    if (state.armed && state.launch && reportCounts(state.launch, ctx.cwd)) {
      dispatchRecovery(ctx, { type: "cancel" });
      return;
    }
    const config = rootRecoveryConfig(recoverySettings());
    dispatchRecovery(
      ctx,
      {
        type: "quota-plan-resolved",
        plan,
        stopped,
        failed: last,
        config,
        now: Date.now(),
      },
      config,
    );
  }

  async function runCloseout(lines: string[], pending: unknown[]) {
    const dir = runDir();
    if (!dir || closeoutRunning) return;
    closeoutRunning = true;
    try {
      const frozen = state.rootContext;
      const args = closeoutArgs(dir, frozen ? { path: frozen.goalPath, sha256: frozen.goalSha256 } : null);
      const bin = auditBinary(getAgentDir());
      const result = await runCloseoutAudit(bin, args, launchCwd ?? process.cwd());
      await Promise.allSettled(pending);
      pi.sendMessage(
        {
          customType: CLOSEOUT_MESSAGE_TYPE,
          content: closeoutMessage(["loop-pi-audit", ...args], result, lines),
          display: true,
          details: { code: result.code },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // The closeout report is best effort; the root can still run the audit itself.
    } finally {
      closeoutRunning = false;
    }
  }

  // Answers other extensions: the launch's closeout path (key `reportPath`, S1), its frozen standing
  // and the charter's `lanes:` cap. A reply with nulls means no launch has been recognised.
  pi.events.on("loop-continuation:query-launch", (data) => {
    const req = data as {
      cwd?: string;
      /** Ask for `closed`: it reads the closeout report, so only callers that need it pay for it. */
      closed?: boolean;
      reply: (r: {
        reportPath: string | null;
        standingPath: string | null;
        standingSha256: string | null;
        concurrency?: number;
        launchedAt?: string;
        closed?: boolean;
        resumeDueAt?: string;
      }) => void;
    };
    let closed: boolean | undefined;
    if (req.closed === true && state.armed && state.launch) {
      try {
        closed = reportCounts(state.launch, req.cwd ?? launchCwd ?? null);
      } catch {
        closed = undefined;
      }
    }
    const reportPath =
      state.armed && state.launch ? resolveReportPath(state.launch.report, req.cwd ?? launchCwd ?? null) : null;
    req.reply({
      reportPath,
      ...(state.armed && state.rootContext ? { rootContext: { ...state.rootContext } } : {}),
      standingPath: state.standingPath ?? null,
      standingSha256: state.standingSha256 ?? null,
      // Additive and optional: absent without a launch, or when the charter has no valid concurrency.
      ...(state.armed && typeof state.concurrency === "number" && state.concurrency >= 1 ? { concurrency: state.concurrency } : {}),
      // Additive and optional: the launch prompt's ISO timestamp, for wall-time readers.
      ...(state.armed && state.launch?.launchTs ? { launchedAt: state.launch.launchTs } : {}),
      // Additive and optional: whether the closeout report counts, only when asked for and armed.
      ...(closed === undefined ? {} : { closed }),
      // Additive and optional: when a scheduled automatic resume is due (ISO), absent when none is.
      ...(() => {
        const resumeDueAt = pendingResumeDueAtIso(recovery);
        return resumeDueAt === undefined ? {} : { resumeDueAt };
      })(),
    });
  });

  pi.events.on("subagent:async-started", (data) => {
    const d = data as { id?: unknown; sessionId?: unknown } | null;
    if (typeof d?.id === "string" && d.sessionId === sessionKey) liveRuns.add(d.id);
  });

  pi.events.on("subagent:async-complete", (data) => {
    const d = data as { runId?: unknown; id?: unknown } | null;
    const id = typeof d?.runId === "string" ? d.runId : typeof d?.id === "string" ? d.id : undefined;
    if (id) liveRuns.delete(id);
  });

  pi.events.on("loop-recovery:request-timeout", (data) => {
    harnessAbort = "request-timeout";
    const limit = (data as { limitType?: unknown } | null)?.limitType;
    ceilingLimit = limit === "inactivity" || limit === "absolute" ? limit : null;
  });

  pi.events.on(LOOP_CLOSEOUT_EVENT, (data) => {
    if (!protocolRequired()) return;
    const d = data as { lines?: unknown; pending?: unknown } | null;
    const lines = Array.isArray(d?.lines) ? (d.lines as string[]) : [];
    const pending = Array.isArray(d?.pending) ? (d.pending as unknown[]) : [];
    void runCloseout(lines, pending);
  });

  pi.on("session_start", (_event: SessionStartEvent, ctx) => {
    launchCwd = ctx.cwd;
    sessionId = ctx.sessionManager.getSessionId();
    sessionKey = ctx.sessionManager.getSessionFile?.() ?? sessionId;
    liveRuns.clear();
    sawInput = false;
    if (!syncTicker) {
      syncTicker = setInterval(() => triggerSync(false), SYNC_TICK_MS);
      syncTicker.unref();
    }
    state = transitionContinuation(state, { type: "reset" }).state;
    protocolSeen = false;
    const branch = ctx.sessionManager.getBranch();
    dispatchRecovery(ctx, {
      type: "session-start",
      quotaAttempts: quotaRetriesFromBranch(branch),
      resumeTimes: resumeTimesFromBranch(branch),
    });
    harnessAbort = null;
    ceilingLimit = null;
    for (const entry of branch) {
      if (entry.type === "custom" && entry.customType === STATE_CUSTOM_TYPE) {
        state = transitionContinuation(state, {
          type: "restore",
          persisted: (entry as CustomEntry<ContinuationState>).data,
        }).state;
      }
    }
    if (state.launch?.mode === "folder" && (!runDir() || isLane)) state = INITIAL_STATE;
    grantsFreeze = null;
    const dir = runDir();
    if (!isLane && dir && sessionId) {
      const isFork = isForkedSession(ctx);
      const claimed = claimRunOwner(dir, sessionId);
      if (claimed) {
        const extraCandidates =
          state.rootContext?.runDir && state.rootContext.sessionId === sessionId
            ? [{ runRoot: state.rootContext.runDir }]
            : [];
        const priorRunDirs = verifiedPriorRunDirs({ branch, currentRunDir: dir, sessionId, isFork, extraCandidates });
        if (priorRunDirs.length) syncAuditContinuity(claimed.runRoot, priorRunDirs);
        recordRunLineage(pi, ctx, claimed);
      }
    }
    protocolRequired();
  });

  // pi-subagents 0.80+: a run its notice starts is the push, whatever the notice type.
  pi.on("before_agent_start", (event) => {
    if (isSubagentWakeRun(event as never)) pushDetected = true;
  });

  pi.on("message_start", (event: MessageStartEvent) => {
    const message = event.message as { role: string; customType?: string };
    if (message.role === "custom" && message.customType && PUSH_CUSTOM_TYPES.has(message.customType)) {
      pushDetected = true;
    }
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message as { role?: string; stopReason?: unknown; errorMessage?: unknown };
    if (message.role !== "assistant") return;
    if (message.stopReason === "stop" || message.stopReason === "toolUse") {
      // Healthy progress: the next outage starts its backoff from the base delay again.
      dispatchRecovery(ctx, { type: "healthy-progress" });
    }
    if (message.stopReason !== "error") {
      overflowFactWritten = false;
      overflowIncidentWritten = false;
      quotaError = null;
      return;
    }
    try {
      if (isContextOverflow(event.message as never)) contextOverflow(ctx.cwd, `context_length_exceeded: ${String(message.errorMessage ?? "")}`);
    } catch {
      // Classification must never trap the session.
    }
    quotaError = isQuotaError(message) ? String(message.errorMessage) : null;
  });

  pi.on("session_compact_failed", (event, ctx) => {
    if (event.aborted) return;
    const detail = `${event.reason}: ${event.errorMessage ?? "compaction failed"}`;
    appendFact(runDir(), "compaction-failed", sessionId, detail);
    if (event.reason === "overflow") contextOverflow(ctx.cwd, `overflow recovery failed: ${event.errorMessage ?? ""}`);
  });

  pi.on(
    "agent_before_settle",
    async (event: AgentBeforeSettleEvent, ctx): Promise<AgentBeforeSettleEventResult> => {
      // An earlier handler already continues this run. pi-subagents 0.77.0 does this for a silent
      // completion turn with its `subagent-completion-unanswered` reminder (a known package
      // customType, not a push); a nudge on top would give one silent turn two prompts. Decide at the
      // settle that follows, with the push flag intact. Its terminal `subagent-completion-unhandled`
      // notice does not continue the run, so the nudge chain still keeps an unmarked root going.
      if (event.continue) return {};
      const wasPushed = pushDetected;
      pushDetected = false;

      const cwd = ctx.cwd;
      const reportCounted = state.armed && state.launch ? reportCounts(state.launch, cwd) : false;
      const lastText = reportCounted ? null : lastAssistantText(event.context.contextMessages as never[]);
      const marker = reportCounted ? null : finalMarker(lastText);

      const queryPendingQuestions = (): number => {
        let count = 0;
        pi.events.emit("loop-questions:query", {
          reply: (r: { pendingCount?: unknown } | null | undefined) => {
            count = typeof r?.pendingCount === "number" && r.pendingCount > 0 ? r.pendingCount : 0;
          },
        });
        return count;
      };

      // A completed turn outside a pause or closeout needs a wake source.
      let closeOut:
        | { digest: CloseOutDigest | null; queryWatchers: () => unknown[] | null; liveRuns: number; pendingQuestions: number }
        | undefined;
      if (event.outcome === "completed" && state.armed && state.launch && !reportCounted && marker !== "paused") {
        const pendingQuestions = queryPendingQuestions();
        if (state.launch.mode === "folder") {
          // A resumed session can have running lanes whose start event predates this process.
          const runs = asyncRunsDir();
          const active = runs ? activeOwnRunRecords(runs, [sessionId, sessionKey]).length : 0;
          closeOut = { digest: { live_lanes: active }, queryWatchers, liveRuns: liveRuns.size, pendingQuestions };
        } else {
          // Read after dispatches and returns already observed by loop-state have been recorded.
          const pending: Promise<unknown>[] = [];
          pi.events.emit("loop-state:before-digest", { pending });
          await Promise.all(pending);
          const digest = await readDigest({
            agentDir: getAgentDir(),
            reportPath: resolveReportPath(state.launch.report, cwd),
          });
          closeOut = { digest, queryWatchers, liveRuns: liveRuns.size, pendingQuestions };
        }
      }

      const settled = transitionContinuation(state, {
        type: "settle",
        input: {
          outcome: event.outcome,
          pushDetected: wasPushed,
          reportCounted,
          marker,
          now: new Date().toISOString(),
          queryTimers,
          armTimer,
          closeOut,
        },
      });
      if (settled.kind !== "settle") return {};
      const decision = settled.decision;

      switch (decision.action) {
        case "skip":
          return {};
        case "release":
          state = settled.state;
          persist();
          return {};
        case "release-exhausted":
          state = settled.state;
          persist();
          if (decision.writeIncident) recordIncident(cwd);
          return {};
        case "nudge": {
          state = settled.state;
          persist();
          const draft: CustomMessageEntryDraft = {
            type: "custom_message",
            customType: NUDGE_CUSTOM_TYPE,
            content: nudgeTextFor(decision.reason),
            display: true,
            details: { nudge: state.nudgeCount, reason: decision.reason },
          };
          return { entries: [...event.entries, draft], continue: true };
        }
      }
    },
  );

  pi.events.on("loop-pi:owner-input", () => {
    dispatchRecovery(null, { type: "owner-input" });
  });

  // Arming happens here, not in before_agent_start: only `input` can stop the model turn (S3).
  pi.on("input", async (event, ctx) => {
    triggerSync(false);
    // The owner's own input takes over from any pending automatic resume.
    if (event.source !== "extension") {
      dispatchRecovery(ctx, { type: "owner-input" });
    }
    // pi-subagents before 0.80: the notice reached no message_start, so this wake input is the push.
    if (isParentWake(event)) {
      pushDetected = true;
      return { action: "continue" as const };
    }
    const first = !sawInput;
    sawInput = true;
    const now = new Date().toISOString();
    const parsed = parseLaunch(event.text, ctx.cwd, now);
    if (!parsed) {
      if (!isLane && runDir() && event.source !== "extension" && (!state.armed || state.launch?.mode === "folder")) {
        const launch = folderLaunch(event.text, process.env.LOOP_PI_REPO || ctx.cwd, now);
        if (launch) {
          state = { ...INITIAL_STATE, armed: true, launch };
          persist();
          grantsFreeze = null;
          await freezeGrants(ctx);
        }
      }
      if (first && !state.armed && namesCharterPath(event.text)) notify(ctx, NOT_ARMED_WARNING, "warning");
      return { action: "continue" as const };
    }
    const check = checkArm(parsed, defaultArmEnv(ctx.cwd));
    if (!check.ok) {
      refuseArm(ctx, check.reason);
      return { action: "handled" as const };
    }
    try {
      writeFileSync(join(check.runDir, PROTO_FILE), `${PROTO_VERSION}\n`);
      protocolSeen = true;
      const retentionError = await retainSnapshotProtocol(auditBinary(getAgentDir()), check.runDir, ctx.cwd);
      if (retentionError) throw new Error(retentionError);
    } catch (error) {
      refuseArm(ctx, `the protocol evidence could not be retained in ${check.runDir}: ${String(error)}`);
      return { action: "handled" as const };
    }
    await arm(parsed, check, ctx);
    return { action: "continue" as const };
  });

  pi.on("tool_execution_end", async (_event, ctx) => {
    triggerSync(false);
    await freezeGrants(ctx);
  });

  pi.on("agent_start", () => {
    // A run is starting: hold the resume timer, keeping its due time, until this run settles.
    dispatchRecovery(null, { type: "supersede-pending" });
  });

  pi.on("agent_settled", (_event, ctx) => {
    try {
      decideRecovery(ctx);
    } catch {
      // Recovery bookkeeping must never trap the session.
    }
    if (quotaError !== null) {
      appendFact(runDir(), "quota-exhausted", sessionId, quotaError);
      quotaError = null;
    }
    triggerSync(true);
  });

  pi.on("session_shutdown", () => {
    dispatchRecovery(null, { type: "cancel" });
    if (syncTicker) clearInterval(syncTicker);
    syncTicker = null;
    triggerSync(true);
  });
}
