// Pure decision logic for the C7 continuation contract. No pi
// runtime imports here, so this module (and its reducer) is unit-testable without a live session.

import type { LaunchInfo } from "./launch-detect.ts";
import type { FinalMarker } from "./report-status.ts";
import { continuationClockStopped } from "./stop-controls.ts";

export const STATE_CUSTOM_TYPE = "loop-continuation-state";
export const NUDGE_CUSTOM_TYPE = "loop-continuation";

/** Custom message types that start a root turn by pushing new work (SEAMS.md "Names and paths"). */
export const PUSH_CUSTOM_TYPES: ReadonlySet<string> = new Set(["subagent-notify", "loop-watch", "loop-wake", "loop-closeout-audit"]);

/**
 * pi-subagents 0.80.0 and later wake an idle parent with the notice itself: `sendMessage(notice,
 * { triggerTurn: true })` starts a custom-message run, with no `input` event and no user-role wake
 * text. Every message type pi-subagents shows in chat (its `src/tui/subagent-messages.js`
 * `SUBAGENT_MESSAGE_TYPES`) plus its post-compaction resume can start such a run; wake.test.ts pins
 * this list against the installed package. A run one of them starts is a wake.
 */
export const SUBAGENT_WAKE_TYPES: ReadonlySet<string> = new Set([
  "subagent_supervisor_request", "subagent-supervisor-unanswered", "subagent-supervisor-blocked",
  "subagent-notify", "subagent-completion-unanswered", "subagent-completion-unhandled",
  "subagent-wait-subscription", "subagent-incremental-child-notify", "subagent-workflow-result-write-failed",
  "subagent_control_notice", "subagent_steering_notice", "subagent_watchdog_warning",
  "subagent_watchdog_clarification", "subagent-auto-resume", "subagent-compaction-resume",
]);
export const isSubagentWakeRun = (event: { messageType?: string; message?: { customType?: unknown } }): boolean =>
  event.messageType === "custom" && typeof event.message?.customType === "string" && SUBAGENT_WAKE_TYPES.has(event.message.customType);

/**
 * pi-subagents 0.76.1 to 0.79.x woke an idle parent by appending the notice with no extension
 * message events and then sending this extension-sourced user message. A root resumed in a home
 * still on those versions sends it, so the texts stay recognised.
 */
export const PARENT_WAKE_TEXT =
  "Inspect subagent updates above. Answer pending supervisor requests within your authority. For completed work, " +
  "read saved results and resume the already-authorized parent task, or report completion. If approval is required, " +
  "explicitly ask the user. Do not silently yield, rerun completed work, or infer new authorization.";
const LEGACY_PARENT_WAKE_TEXT = "Subagent updates above.";
export const isParentWake = (event: { source?: string; text?: string }): boolean =>
  event.source === "extension" && (event.text === PARENT_WAKE_TEXT || event.text === LEGACY_PARENT_WAKE_TEXT);

export const MAX_NUDGES = 3;

/** Why a "nudge" decision was reached, for wording the nudge text. */
export type NudgeReason = "unmarked" | "idle" | "expired-park";

/** Retained only to cancel timers persisted by previous builds. */
export const AUTO_ARM_REASON = "loop-continuation auto-arm for WAITING deadline";
export const TIME_PARK_ARM_REASON = "loop-continuation time-gated park deadline";

/** The part of `loop-state digest --json` the idle check reads: live lanes from the automatic
 *  dispatch and return events. v3 roots write no `admit` events, so `admissible` is never read. */
export interface CloseOutDigest {
  live_lanes: number;
  /** Local enrichment from recorded evidence-later parks; not part of digest --json's schema. */
  timeParkDeadline?: string;
}

/** Frozen at arm. The `goal*` names are kept for readers of persisted state; they hold the
 *  charter's path, sha256 and text. */
export interface FrozenRootContext {
  goalPath: string;
  goalSha256: string;
  goalText: string;
  cwd: string;
  runDir: string;
  sessionId: string;
  sessionFile: string | null;
}

export interface ContinuationState {
  /** Accepted charter and root identity; optional for sessions armed by an older build. */
  rootContext?: FrozenRootContext;
  armed: boolean;
  launch: LaunchInfo | null;
  /** Nudges already sent in the current unbroken chain. */
  nudgeCount: number;
  /** Whether the chain-exhausted incident has already been written for this chain. */
  chainIncidentWritten: boolean;
  /** The standing registry copy frozen into the run dir at arm (S-STANDING), or null. */
  standingPath?: string | null;
  /** The sha256 the launch's `Standing:` line stated and the frozen copy matched, or null. */
  standingSha256?: string | null;
  /** The charter's `lanes:` cap read at arm: a positive integer, or absent. */
  concurrency?: number | null;
}

export const INITIAL_STATE: ContinuationState = {
  armed: false,
  launch: null,
  nudgeCount: 0,
  chainIncidentWritten: false,
};

/** Discriminated-union view of continuation state: armed always carries a non-null LaunchInfo. */
export type ContinuationLifecycle =
  | { readonly phase: "unarmed" }
  | {
      readonly phase: "armed";
      readonly launch: LaunchInfo;
      readonly nudgeCount: number;
      readonly chainIncidentWritten: boolean;
      readonly standingPath?: string | null;
      readonly standingSha256?: string | null;
      readonly concurrency?: number | null;
      readonly rootContext?: FrozenRootContext;
    };

export function toLifecycle(state: ContinuationState): ContinuationLifecycle {
  if (!state.armed || !state.launch) {
    return { phase: "unarmed" };
  }
  return {
    phase: "armed",
    launch: state.launch,
    nudgeCount: state.nudgeCount,
    chainIncidentWritten: state.chainIncidentWritten,
    ...(state.standingPath !== undefined ? { standingPath: state.standingPath } : {}),
    ...(state.standingSha256 !== undefined ? { standingSha256: state.standingSha256 } : {}),
    ...(state.concurrency !== undefined ? { concurrency: state.concurrency } : {}),
    ...(state.rootContext !== undefined ? { rootContext: state.rootContext } : {}),
  };
}

export function fromLifecycle(lifecycle: ContinuationLifecycle): ContinuationState {
  if (lifecycle.phase === "unarmed") {
    return INITIAL_STATE;
  }
  return {
    armed: true,
    launch: lifecycle.launch,
    nudgeCount: lifecycle.nudgeCount,
    chainIncidentWritten: lifecycle.chainIncidentWritten,
    ...(lifecycle.standingPath !== undefined ? { standingPath: lifecycle.standingPath } : {}),
    ...(lifecycle.standingSha256 !== undefined ? { standingSha256: lifecycle.standingSha256 } : {}),
    ...(lifecycle.concurrency !== undefined ? { concurrency: lifecycle.concurrency } : {}),
    ...(lifecycle.rootContext !== undefined ? { rootContext: lifecycle.rootContext } : {}),
  };
}

export type ContinuationEvent =
  | { readonly type: "reset" }
  | { readonly type: "restore"; readonly persisted: ContinuationState | null | undefined }
  | {
      readonly type: "arm";
      readonly launch: LaunchInfo;
      readonly standingPath: string | null;
      readonly standingSha256: string | null;
      readonly concurrency: number | null;
      readonly rootContext: FrozenRootContext;
    }
  | { readonly type: "settle"; readonly input: Omit<SettleInput, "state"> };

export type ContinuationTransition =
  | { readonly kind: "state"; readonly state: ContinuationState }
  | { readonly kind: "settle"; readonly state: ContinuationState; readonly decision: SettleDecision };

export function transitionContinuation(
  state: ContinuationState,
  event: ContinuationEvent,
): ContinuationTransition {
  switch (event.type) {
    case "reset":
      return { kind: "state", state: INITIAL_STATE };
    case "restore":
      return { kind: "state", state: event.persisted ? fromLifecycle(toLifecycle(event.persisted)) : INITIAL_STATE };
    case "arm":
      return {
        kind: "state",
        state: fromLifecycle({
          phase: "armed",
          launch: event.launch,
          nudgeCount: 0,
          chainIncidentWritten: false,
          standingPath: event.standingPath,
          standingSha256: event.standingSha256,
          concurrency: event.concurrency,
          rootContext: event.rootContext,
        }),
      };
    case "settle": {
      const decision = evaluateSettle({ ...event.input, state });
      const nextState = decision.action === "skip" ? state : decision.newState;
      return { kind: "settle", state: nextState, decision };
    }
  }
}

export type AgentActivityOutcome = "completed" | "aborted" | "error";

export interface ArmedTimer {
  id: string;
  at: string; // ISO
  reason: string;
}

export interface SettleInput {
  outcome: AgentActivityOutcome;
  state: ContinuationState;
  /** True when this turn was started by a push message (resets the strike count). */
  pushDetected: boolean;
  reportCounted: boolean;
  marker: FinalMarker;
  /** Current time for checking a recorded evidence park. */
  now?: string;
  /** Every armed, unfired, uncancelled loop-wait timer, or null when loop-wait did not reply. */
  queryTimers: () => ArmedTimer[] | null;
  /** Arms a loop-wait timer at `at`; returns the arming reply, or null when it did not reply. */
  armTimer: (at: string, reason: string) => { id: string; at: string } | null;
  /**
   * Idle-check inputs, supplied only when a digest could have been read. `digest` is null when
   * the binary, the log or the output is unusable; `queryWatchers` returns every active
   * loop-wait watcher, or null when loop-wait did not reply; `liveRuns` counts this process's
   * async subagent runs not yet complete (absent: none known); `pendingQuestions` counts open
   * owner questions from loop-questions (absent: none).
   */
  closeOut?: {
    digest: CloseOutDigest | null;
    queryWatchers: () => unknown[] | null;
    liveRuns?: number;
    pendingQuestions?: number;
  };
}

/** True when the digest shows no live lane and no time-gated park; unknown (null) is never drained. */
export function digestIsDrained(digest: CloseOutDigest | null): boolean {
  return digest !== null && digest.live_lanes === 0 && !digest.timeParkDeadline;
}

export type SettleDecision =
  | { action: "skip" }
  | { action: "release"; newState: ContinuationState }
  | { action: "release-exhausted"; newState: ContinuationState; writeIncident: boolean }
  | { action: "nudge"; newState: ContinuationState; reason: NudgeReason };

function released(state: ContinuationState): ContinuationState {
  return { ...state, nudgeCount: 0, chainIncidentWritten: false };
}

/** Release a completed turn on a real wake source. A push starts a fresh nudge chain. */
export function evaluateSettle(input: SettleInput): SettleDecision {
  if (input.outcome !== "completed") return { action: "skip" };
  const lifecycle = toLifecycle(input.state);
  if (lifecycle.phase === "unarmed") return { action: "skip" };

  const base = fromLifecycle(lifecycle);
  const state = input.pushDetected
    ? { ...base, nudgeCount: 0, chainIncidentWritten: false }
    : base;

  if (continuationClockStopped(input.outcome, input.reportCounted, input.marker)) {
    return { action: "release", newState: released(state) };
  }

  const nowIso = input.now ?? new Date().toISOString();
  // A clock-gated evidence park is work owed, even though digest --json lists it as parked rather
  // than admissible. Back its clock with the existing loop-wait transport, including an unmarked
  // stop. Never readmit the task here: a wake gives the root a turn to reevaluate its evidence.
  // PAUSED, counted reports and abort/error outcomes returned above and remain hard stop controls.
  const parkDeadline = input.closeOut?.digest?.timeParkDeadline;
  const parkEpoch = parkDeadline ? Date.parse(parkDeadline) : NaN;
  const expiredPark = Number.isFinite(parkEpoch) && parkEpoch <= Date.parse(nowIso);
  let reason: NudgeReason = expiredPark ? "expired-park" : "unmarked";
  if (!expiredPark) {
    const timers = input.queryTimers();
    if (parkDeadline && Number.isFinite(parkEpoch)) {
      // A later timer or a different wake source might miss the park's deadline.
      if (timers && (timers.some((t) => Date.parse(t.at) <= parkEpoch) || input.armTimer(parkDeadline, TIME_PARK_ARM_REASON))) {
        return { action: "release", newState: released(state) };
      }
    } else {
      const { digest, liveRuns, pendingQuestions, queryWatchers } = input.closeOut ?? {};
      const watchers = queryWatchers?.();
      if (
        timers?.length ||
        watchers?.length ||
        (liveRuns ?? 0) > 0 ||
        (digest?.live_lanes ?? 0) > 0 ||
        (pendingQuestions ?? 0) > 0
      ) {
        return { action: "release", newState: released(state) };
      }
      if (timers?.length === 0 && watchers?.length === 0 && digestIsDrained(digest ?? null)) reason = "idle";
    }
  }

  if (state.nudgeCount >= MAX_NUDGES) {
    return {
      action: "release-exhausted",
      newState: { ...state, nudgeCount: state.nudgeCount, chainIncidentWritten: true },
      writeIncident: !state.chainIncidentWritten,
    };
  }

  return { action: "nudge", newState: { ...state, nudgeCount: state.nudgeCount + 1 }, reason };
}
