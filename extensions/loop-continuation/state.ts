// Pure decision logic for the C7 continuation contract. No pi
// runtime imports here, so this module (and its reducer) is unit-testable without a live session.

import type { LaunchInfo } from "./launch-detect.ts";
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

/**
 * A WAITING deadline at or before now (minus this tolerance) is stale, not current: it can only
 * have survived from a stop that predates this settle boundary (a hung timer, a resumed session,
 * clock drift), never a deadline the root just wrote for the future. The tolerance absorbs the
 * ordinary gap between the root composing the line and this boundary evaluating it, so a
 * deadline that is merely imminent (or a few seconds overdue) still counts as current.
 */
export const WAITING_STALE_TOLERANCE_MS = 5000;

/** Why a "nudge" decision was reached, for wording the nudge text. */
export type NudgeReason = "unmarked" | "stale-waiting" | "idle" | "expired-park";

/** The reason on the loop-wait timer this extension arms to back a WAITING deadline. */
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
  marker: "paused" | "waiting" | null;
  /** The WAITING line's deadline (ISO), present only when marker === "waiting". */
  waitingDeadline: string | null;
  /** Current time (ISO), for staleness checks against `waitingDeadline`. Defaults to Date.now(). */
  now?: string;
  /** Every armed, unfired, uncancelled loop-wait timer, or null when loop-wait did not reply. */
  queryTimers: () => ArmedTimer[] | null;
  /** Arms a loop-wait timer at `at`; returns the arming reply, or null when it did not reply. */
  armTimer: (at: string, reason: string) => { id: string; at: string } | null;
  /**
   * Idle-check inputs, supplied only when a digest could have been read. `digest` is null when
   * the binary, the log or the output is unusable; `queryWatchers` returns every active
   * loop-wait watcher, or null when loop-wait did not reply; `liveRuns` counts this process's
   * async subagent runs not yet complete (absent: none known).
   */
  closeOut?: { digest: CloseOutDigest | null; queryWatchers: () => unknown[] | null; liveRuns?: number };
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

/** True when a WAITING deadline is stale: at or before `nowIso`, past the clock-skew tolerance. */
function isStaleWaitingDeadline(deadlineIso: string, nowIso: string): boolean {
  const deadlineEpoch = Date.parse(deadlineIso);
  const nowEpoch = Date.parse(nowIso);
  if (Number.isNaN(deadlineEpoch) || Number.isNaN(nowEpoch)) return false;
  return deadlineEpoch <= nowEpoch - WAITING_STALE_TOLERANCE_MS;
}

/**
 * Evaluate one `agent_before_settle` boundary against the C7 contract:
 *   - skip on an aborted or error outcome, or when not armed;
 *   - release when the report counts, the last line is a current PAUSED:, or the last line is a
 *     current (non-stale) WAITING: backed by an armed timer at or before its deadline (auto-arming
 *     one when none covers it, provided loop-wait replies at all);
 *   - a WAITING: line whose deadline is already at or before now (past the clock-skew tolerance) is
 *     NOT current: it is never queried or auto-armed, and falls straight into the same nudge path as
 *     an unmarked stop below, with `reason: "stale-waiting"` so the nudge text tells the root its
 *     deadline has passed and it must reconcile;
 *   - recorded evidence-later parks with a future clock get one covering timer; expired clocks
 *     nudge the root to reconcile without automatically readmitting the task;
 *   - before the WAITING check, nudge as idle (`reason: "idle"`) when the state log shows no live
 *     lane (and this process tracks none), no active time-gated evidence park, and nothing but the
 *     auto-arm is armed: a WAITING on nothing is not a wait;
 *   - otherwise nudge (`reason: "unmarked"`), up to MAX_NUDGES per chain; the next stop after that
 *     is allowed (release-exhausted) and, the first time in the chain, calls for an incident file.
 * A push-started turn resets the chain before any of the above is evaluated.
 */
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
  const stale =
    input.marker === "waiting" && input.waitingDeadline
      ? isStaleWaitingDeadline(input.waitingDeadline, nowIso)
      : false;

  // A clock-gated evidence park is work owed, even though digest --json lists it as parked rather
  // than admissible. Back its clock with the existing loop-wait transport, including an unmarked
  // stop. Never readmit the task here: a wake gives the root a turn to reevaluate its evidence.
  // PAUSED, counted reports and abort/error outcomes returned above and remain hard stop controls.
  const parkDeadline = input.closeOut?.digest?.timeParkDeadline;
  const parkEpoch = parkDeadline ? Date.parse(parkDeadline) : NaN;
  const expiredPark = Number.isFinite(parkEpoch) && parkEpoch <= Date.parse(nowIso);
  if (parkDeadline && Number.isFinite(parkEpoch) && !expiredPark) {
    const timers = input.queryTimers();
    if (timers !== null) {
      const waitingEpoch = input.marker === "waiting" && !stale && input.waitingDeadline
        ? Date.parse(input.waitingDeadline) : NaN;
      const at = Number.isFinite(waitingEpoch) && waitingEpoch < parkEpoch ? input.waitingDeadline! : parkDeadline;
      const covered = timers.some((timer) => Date.parse(timer.at) <= Date.parse(at));
      if (covered || input.armTimer(at, TIME_PARK_ARM_REASON)) {
        return { action: "release", newState: released(state) };
      }
    }
    // Missing wait provider falls through to bounded nudging, never an idle release on trust.
  }

  // Idle: a WAITING that would be released, or a plain stop that would be nudged, gets the idle
  // nudge instead when no lane is live (the automatic dispatch/return events and this process's
  // async runs) and nothing but this extension's own auto-arm is armed to wake the session. It
  // still counts as a nudge, so the strike cap bounds it.
  if (input.closeOut && state.nudgeCount < MAX_NUDGES && digestIsDrained(input.closeOut.digest) && !(input.closeOut.liveRuns ?? 0)) {
    const timers = input.queryTimers();
    const watchers = input.closeOut.queryWatchers();
    if (timers !== null && watchers !== null && watchers.length === 0 && timers.every((t) => t.reason === AUTO_ARM_REASON)) {
      return { action: "nudge", newState: { ...state, nudgeCount: state.nudgeCount + 1 }, reason: "idle" };
    }
  }

  if (input.marker === "waiting" && input.waitingDeadline && !stale && !expiredPark) {
    const timers = input.queryTimers();
    if (timers !== null) {
      const deadlineEpoch = Date.parse(input.waitingDeadline);
      const covered = timers.some((t) => {
        const atEpoch = Date.parse(t.at);
        return !Number.isNaN(atEpoch) && !Number.isNaN(deadlineEpoch) && atEpoch <= deadlineEpoch;
      });
      if (covered) {
        return { action: "release", newState: released(state) };
      }
      const armed = input.armTimer(input.waitingDeadline, AUTO_ARM_REASON);
      if (armed) {
        return { action: "release", newState: released(state) };
      }
      // loop-wait replied to the query but not to arm-timer: fall through to nudge rather than
      // release a WAITING turn with nothing actually armed to wake it.
    }
    // timers === null: loop-wait did not reply to the query at all (not loaded). Do not release
    // a WAITING turn on trust alone; fall through to nudge.
  }
  // A stale WAITING deadline falls straight through to here without ever querying or arming a
  // timer for a deadline that has already passed.

  const reason: NudgeReason = expiredPark ? "expired-park" : stale ? "stale-waiting" : "unmarked";

  if (state.nudgeCount >= MAX_NUDGES) {
    return {
      action: "release-exhausted",
      newState: { ...state, nudgeCount: state.nudgeCount, chainIncidentWritten: true },
      writeIncident: !state.chainIncidentWritten,
    };
  }

  return { action: "nudge", newState: { ...state, nudgeCount: state.nudgeCount + 1 }, reason };
}
