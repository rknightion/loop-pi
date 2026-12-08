// Pure discriminated-union state machine for automatic root recovery.
// No pi runtime imports here, so every transition and invariant is unit-testable in isolation.

import {
  boundedQuotaRecovery,
  type PlanWindowState,
  QUOTA_RETRY_LIMIT,
  QUOTA_STOP_HINT,
  RESET_MARGIN_MS,
  RESET_WAIT_DETAIL,
  type ResumeCause,
  resumeDelayMs,
  resumesInWindow,
  type RootRecoveryConfig,
  type RootRecoveryDecision,
  type StopCause,
} from "./root-recovery.ts";

/** Explicit pending-resume phase: makes mismatched dueAt/cause/resetWaitSince unrepresentable. */
export type PendingRecovery =
  | { readonly kind: "idle" }
  | {
      readonly kind: "backoff";
      readonly cause: ResumeCause;
      readonly detail: string;
      readonly dueAt: number;
      readonly backoffMs: number;
    }
  | {
      readonly kind: "reset-wait";
      readonly cause: "quota";
      readonly detail: string;
      readonly dueAt: number;
      readonly since: number;
    };

export interface RecoveryMachineState {
  readonly pending: PendingRecovery;
  /** Resumes sent since the root last completed a healthy model request. */
  readonly attempt: number;
  /** Non-reset-wait quota retries persisted across reloads until owner input resets them. */
  readonly quotaAttempts: number;
  /** Bumped on every cancel, supersede, or run start so stale async work does nothing. */
  readonly epoch: number;
  /** Dedup key of the last failed message that emitted a stop incident. */
  readonly stoppedFor: string | null;
  /** Timestamps (epoch ms) of sent automatic resumes, for the rolling-window cap. */
  readonly resumeTimes: readonly number[];
}

export const INITIAL_RECOVERY_STATE: RecoveryMachineState = {
  pending: { kind: "idle" },
  attempt: 0,
  quotaAttempts: 0,
  epoch: 0,
  stoppedFor: null,
  resumeTimes: [],
};

export interface FailedMessageKey {
  readonly timestamp?: unknown;
  readonly errorMessage?: unknown;
}

export type RecoveryEvent =
  | {
      readonly type: "session-start";
      readonly quotaAttempts: number;
      readonly resumeTimes: readonly number[];
    }
  | { readonly type: "supersede-pending" }
  | { readonly type: "healthy-progress" }
  | { readonly type: "owner-input" }
  | { readonly type: "cancel" }
  | { readonly type: "drop-reset-wait" }
  | {
      readonly type: "apply-decision";
      readonly decision: RootRecoveryDecision;
      readonly failed: FailedMessageKey | null;
      readonly config: RootRecoveryConfig;
      readonly now: number;
      readonly resetDue?: number;
      readonly stopHint?: string;
    }
  | {
      readonly type: "quota-plan-resolved";
      readonly plan: PlanWindowState;
      readonly stopped: Extract<RootRecoveryDecision, { readonly action: "stop" }>;
      readonly failed: FailedMessageKey | null;
      readonly config: RootRecoveryConfig;
      readonly now: number;
    }
  | {
      readonly type: "timer-prepare-fire";
      readonly now: number;
    }
  | {
      readonly type: "timer-commit-fire";
      readonly expectedEpoch: number;
      readonly cause: ResumeCause;
      readonly detail: string;
      readonly delayMs: number;
      readonly wasResetWait: boolean;
      readonly now: number;
    };

export type RecoveryEffect =
  | { readonly type: "clear-timer" }
  | { readonly type: "abort-usage-read" }
  | { readonly type: "arm-timer"; readonly dueAt: number; readonly backoffMs: number }
  | { readonly type: "emit-resume-changed" }
  | { readonly type: "notify"; readonly level: "info" | "error"; readonly message: string }
  | { readonly type: "persist-quota-attempts"; readonly attempts: number }
  | {
      readonly type: "record-stop";
      readonly cause: StopCause;
      readonly detail: string;
      readonly hint?: string;
      readonly attempt: number;
    }
  | {
      readonly type: "prepare-send-resume";
      readonly epoch: number;
      readonly attempt: number;
      readonly cause: ResumeCause;
      readonly detail: string;
      readonly delayMs: number;
      readonly wasResetWait: boolean;
    }
  | {
      readonly type: "send-resume";
      readonly attempt: number;
      readonly cause: ResumeCause;
      readonly detail: string;
      readonly delayMs: number;
      readonly at: number;
    };

export interface RecoveryTransition {
  readonly state: RecoveryMachineState;
  readonly effects: readonly RecoveryEffect[];
}

export function pendingResumeDueAt(state: RecoveryMachineState): number | null {
  return state.pending.kind === "idle" ? null : state.pending.dueAt;
}

export function pendingResumeDueAtIso(state: RecoveryMachineState): string | undefined {
  const dueAt = pendingResumeDueAt(state);
  return dueAt === null ? undefined : new Date(dueAt).toISOString();
}

function cancelState(state: RecoveryMachineState): RecoveryTransition {
  return {
    state: {
      ...state,
      pending: { kind: "idle" },
      epoch: state.epoch + 1,
    },
    effects: [{ type: "abort-usage-read" }, { type: "clear-timer" }],
  };
}

function stopTransition(
  state: RecoveryMachineState,
  failed: FailedMessageKey | null,
  cause: StopCause,
  detail: string,
  hint?: string,
): RecoveryTransition {
  const cancelled = cancelState(state);
  const key = JSON.stringify([failed?.timestamp ?? null, failed?.errorMessage ?? null, cause]);
  if (cancelled.state.stoppedFor === key) {
    return cancelled;
  }
  return {
    state: { ...cancelled.state, stoppedFor: key },
    effects: [
      ...cancelled.effects,
      {
        type: "record-stop",
        cause,
        detail,
        ...(hint === undefined ? {} : { hint }),
        attempt: cancelled.state.attempt,
      },
    ],
  };
}

function scheduleTransition(
  state: RecoveryMachineState,
  cause: ResumeCause,
  detail: string,
  config: RootRecoveryConfig,
  now: number,
  resetDue?: number,
): RecoveryTransition {
  const backoffMs = resumeDelayMs(state.attempt + 1, config);
  const effects: RecoveryEffect[] = [];
  let nextPending: PendingRecovery;

  if (resetDue !== undefined) {
    if (state.pending.kind !== "reset-wait" || state.pending.dueAt !== resetDue) {
      effects.push({
        type: "notify",
        level: "info",
        message:
          `loop-continuation: automatic resume ${state.attempt + 1} in ${Math.round((resetDue - now) / 1000)} s, ` +
          `at ${new Date(resetDue).toISOString()} (${cause}: ${detail}); any input of yours cancels it`,
      });
    }
    nextPending = {
      kind: "reset-wait",
      cause: "quota",
      detail,
      dueAt: resetDue,
      since: state.pending.kind === "reset-wait" ? state.pending.since : now,
    };
  } else if (state.pending.kind === "reset-wait") {
    nextPending = {
      kind: "reset-wait",
      cause: "quota",
      detail,
      dueAt: state.pending.dueAt,
      since: state.pending.since,
    };
  } else if (state.pending.kind === "backoff") {
    nextPending = {
      kind: "backoff",
      cause,
      detail,
      dueAt: state.pending.dueAt,
      backoffMs,
    };
  } else {
    effects.push({
      type: "notify",
      level: "info",
      message:
        `loop-continuation: automatic resume ${state.attempt + 1} in ${Math.round(backoffMs / 1000)} s ` +
        `(${cause}: ${detail}); any input of yours cancels it`,
    });
    nextPending = {
      kind: "backoff",
      cause,
      detail,
      dueAt: now + backoffMs,
      backoffMs,
    };
  }

  effects.push({ type: "arm-timer", dueAt: nextPending.dueAt, backoffMs });
  effects.push({ type: "emit-resume-changed" });
  return {
    state: { ...state, pending: nextPending },
    effects,
  };
}

function applyDecisionTransition(
  state: RecoveryMachineState,
  decision: RootRecoveryDecision,
  failed: FailedMessageKey | null,
  config: RootRecoveryConfig,
  now: number,
  resetDue?: number,
  stopHint?: string,
): RecoveryTransition {
  switch (decision.action) {
    case "none":
      return decision.why === "operator-cancelled" ? cancelState(state) : { state, effects: [] };
    case "stop":
      return stopTransition(state, failed, decision.cause, decision.detail, stopHint);
    case "resume": {
      if (!config.enabled) return { state, effects: [] };
      // Only sent resumes fill the window; re-arming a pending one is not a new resume.
      const recent = resumesInWindow(state.resumeTimes, now, config.windowMs);
      if (state.pending.kind === "idle" && recent >= config.maxResumes) {
        return stopTransition(
          state,
          failed,
          "resume-cap",
          `${recent} automatic resumes in ${Math.round(config.windowMs / 60_000)} min; last ${decision.cause} ${decision.detail}`,
        );
      }
      return scheduleTransition(state, decision.cause, decision.detail, config, now, resetDue);
    }
  }
}

export function reduceRecovery(state: RecoveryMachineState, event: RecoveryEvent): RecoveryTransition {
  switch (event.type) {
    case "session-start":
      return {
        state: {
          pending: { kind: "idle" },
          attempt: 0,
          quotaAttempts: event.quotaAttempts,
          epoch: state.epoch + 1,
          stoppedFor: null,
          resumeTimes: [...event.resumeTimes],
        },
        effects: [{ type: "abort-usage-read" }, { type: "clear-timer" }],
      };

    case "supersede-pending":
      return {
        state: { ...state, epoch: state.epoch + 1 },
        effects: [{ type: "abort-usage-read" }, { type: "clear-timer" }],
      };

    case "healthy-progress": {
      const cancelled = cancelState(state);
      return {
        state: { ...cancelled.state, attempt: 0 },
        effects: cancelled.effects,
      };
    }

    case "owner-input": {
      const cancelled = cancelState(state);
      if (cancelled.state.quotaAttempts <= 0) {
        return cancelled;
      }
      return {
        state: { ...cancelled.state, quotaAttempts: 0 },
        effects: [...cancelled.effects, { type: "persist-quota-attempts", attempts: 0 }],
      };
    }

    case "cancel":
      return cancelState(state);

    case "drop-reset-wait":
      if (state.pending.kind !== "reset-wait") {
        return { state, effects: [] };
      }
      return {
        state: { ...state, pending: { kind: "idle" } },
        effects: [],
      };

    case "apply-decision":
      return applyDecisionTransition(
        state,
        event.decision,
        event.failed,
        event.config,
        event.now,
        event.resetDue,
        event.stopHint,
      );

    case "quota-plan-resolved": {
      const waitDecision: RootRecoveryDecision = {
        action: "resume",
        cause: "quota",
        detail: `${event.stopped.detail} ${RESET_WAIT_DETAIL}`,
      };
      switch (event.plan.state) {
        case "exhausted":
          return applyDecisionTransition(
            state,
            waitDecision,
            event.failed,
            event.config,
            event.now,
            event.plan.resetAt + RESET_MARGIN_MS,
          );
        case "headroom": {
          const cleared = state.pending.kind === "reset-wait" ? { ...state, pending: { kind: "idle" as const } } : state;
          return applyDecisionTransition(
            cleared,
            boundedQuotaRecovery(event.stopped, cleared.quotaAttempts),
            event.failed,
            event.config,
            event.now,
            undefined,
            QUOTA_STOP_HINT,
          );
        }
        case "unknown":
          if (state.pending.kind === "reset-wait") {
            return applyDecisionTransition(state, waitDecision, event.failed, event.config, event.now);
          }
          return applyDecisionTransition(
            state,
            boundedQuotaRecovery(event.stopped, state.quotaAttempts),
            event.failed,
            event.config,
            event.now,
            undefined,
            QUOTA_STOP_HINT,
          );
        default: {
          const exhaustive: never = event.plan;
          return exhaustive;
        }
      }
    }

    case "timer-prepare-fire": {
      if (state.pending.kind === "idle") {
        return { state, effects: [] };
      }
      const pending = state.pending;
      const wasResetWait = pending.kind === "reset-wait";
      const delayMs =
        pending.kind === "reset-wait"
          ? Math.round((event.now - pending.since) / 1000) * 1000
          : pending.backoffMs;
      return {
        state: { ...state, pending: { kind: "idle" } },
        effects: [
          {
            type: "prepare-send-resume",
            epoch: state.epoch,
            attempt: state.attempt + 1,
            cause: pending.cause,
            detail: pending.detail,
            delayMs,
            wasResetWait,
          },
        ],
      };
    }

    case "timer-commit-fire": {
      if (event.expectedEpoch !== state.epoch) {
        return { state, effects: [] };
      }
      const effects: RecoveryEffect[] = [];
      let quotaAttempts = state.quotaAttempts;
      if (event.cause === "quota" && !event.wasResetWait) {
        if (quotaAttempts >= QUOTA_RETRY_LIMIT) {
          return { state, effects: [] };
        }
        quotaAttempts += 1;
        effects.push({ type: "persist-quota-attempts", attempts: quotaAttempts });
      }
      const attempt = state.attempt + 1;
      effects.push({
        type: "send-resume",
        attempt,
        cause: event.cause,
        detail: event.detail,
        delayMs: event.delayMs,
        at: event.now,
      });
      return {
        state: {
          ...state,
          attempt,
          quotaAttempts,
          resumeTimes: [...state.resumeTimes, event.now],
        },
        effects,
      };
    }
  }
}
