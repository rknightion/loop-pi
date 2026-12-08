// Unit tests for the discriminated-union recovery and continuation state machines.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LaunchInfo } from "./launch-detect.ts";
import {
  INITIAL_RECOVERY_STATE,
  pendingResumeDueAt,
  pendingResumeDueAtIso,
  type RecoveryEffect,
  reduceRecovery,
} from "./recovery-machine.ts";
import { QUOTA_RETRY_LIMIT, RESET_MARGIN_MS, type RootRecoveryConfig } from "./root-recovery.ts";
import {
  fromLifecycle,
  INITIAL_STATE,
  toLifecycle,
  transitionContinuation,
} from "./state.ts";

const CONFIG: RootRecoveryConfig = {
  enabled: true,
  baseDelayMs: 60_000,
  maxDelayMs: 900_000,
  maxResumes: 3,
  windowMs: 3_600_000,
};

const LAUNCH: LaunchInfo = {
  report: "codex/closeout-example-loop1.md",
  loop: 1,
  launchTs: "2026-09-25T00:00:00Z",
};

function effectTypes(effects: readonly RecoveryEffect[]): string[] {
  return effects.map((effect) => effect.type);
}

describe("reduceRecovery: typed discriminated-union transitions", () => {
  test("schedules exponential backoff from idle and preserves dueAt across supersede and re-arm", () => {
    const t0 = 1_700_000_000_000;
    const first = reduceRecovery(INITIAL_RECOVERY_STATE, {
      type: "apply-decision",
      decision: { action: "resume", cause: "provider-error", detail: "status=503" },
      failed: { timestamp: t0, errorMessage: "503" },
      config: CONFIG,
      now: t0,
    });
    assert.equal(first.state.pending.kind, "backoff");
    assert.equal(pendingResumeDueAt(first.state), t0 + 60_000);
    assert.equal(pendingResumeDueAtIso(first.state), new Date(t0 + 60_000).toISOString());
    assert.deepEqual(effectTypes(first.effects), ["notify", "arm-timer", "emit-resume-changed"]);

    // An intervening run bumps epoch and clears timer without losing dueAt.
    const duringRun = reduceRecovery(first.state, { type: "supersede-pending" });
    assert.equal(duringRun.state.epoch, first.state.epoch + 1);
    assert.equal(pendingResumeDueAt(duringRun.state), t0 + 60_000);
    assert.deepEqual(effectTypes(duringRun.effects), ["abort-usage-read", "clear-timer"]);

    // Re-arming while already pending keeps original dueAt and does not emit a duplicate info notice.
    const rearmed = reduceRecovery(duringRun.state, {
      type: "apply-decision",
      decision: { action: "resume", cause: "stalled-request", detail: "aborted" },
      failed: { timestamp: t0 + 5_000, errorMessage: "aborted" },
      config: CONFIG,
      now: t0 + 5_000,
    });
    assert.equal(rearmed.state.pending.kind, "backoff");
    assert.equal(pendingResumeDueAt(rearmed.state), t0 + 60_000);
    assert.deepEqual(effectTypes(rearmed.effects), ["arm-timer", "emit-resume-changed"]);
  });

  test("stale timer commit with mismatched epoch is ignored", () => {
    const t0 = 1_700_000_000_000;
    const scheduled = reduceRecovery(INITIAL_RECOVERY_STATE, {
      type: "apply-decision",
      decision: { action: "resume", cause: "provider-error", detail: "status=502" },
      failed: null,
      config: CONFIG,
      now: t0,
    });
    const prepared = reduceRecovery(scheduled.state, {
      type: "timer-prepare-fire",
      now: t0 + 60_000,
    });
    assert.equal(prepared.state.pending.kind, "idle");
    const prep = prepared.effects.find((effect) => effect.type === "prepare-send-resume");
    assert.ok(prep && prep.type === "prepare-send-resume");

    // Owner input arrives while judgement is being appended, bumping epoch.
    const interrupted = reduceRecovery(prepared.state, { type: "owner-input" });
    const committed = reduceRecovery(interrupted.state, {
      type: "timer-commit-fire",
      expectedEpoch: prep.epoch,
      cause: prep.cause,
      detail: prep.detail,
      delayMs: prep.delayMs,
      wasResetWait: prep.wasResetWait,
      now: t0 + 60_001,
    });
    assert.deepEqual(committed.effects, []);
    assert.equal(committed.state.attempt, 0);
    assert.deepEqual(committed.state.resumeTimes, []);
  });

  test("quota retries persist up to QUOTA_RETRY_LIMIT and reset only on owner input", () => {
    const t0 = 1_700_000_000_000;
    let state = INITIAL_RECOVERY_STATE;

    for (let i = 0; i < QUOTA_RETRY_LIMIT; i++) {
      const scheduled = reduceRecovery(state, {
        type: "apply-decision",
        decision: { action: "resume", cause: "quota", detail: "status=429" },
        failed: null,
        config: CONFIG,
        now: t0 + i * 120_000,
      });
      const prepared = reduceRecovery(scheduled.state, {
        type: "timer-prepare-fire",
        now: t0 + i * 120_000 + 60_000,
      });
      const prep = prepared.effects.find((effect) => effect.type === "prepare-send-resume");
      assert.ok(prep && prep.type === "prepare-send-resume");
      const committed = reduceRecovery(prepared.state, {
        type: "timer-commit-fire",
        expectedEpoch: prep.epoch,
        cause: prep.cause,
        detail: prep.detail,
        delayMs: prep.delayMs,
        wasResetWait: prep.wasResetWait,
        now: t0 + i * 120_000 + 60_000,
      });
      assert.deepEqual(effectTypes(committed.effects), ["persist-quota-attempts", "send-resume"]);
      state = committed.state;
      assert.equal(state.quotaAttempts, i + 1);
    }

    // Beyond QUOTA_RETRY_LIMIT, non-reset-wait quota commit is refused.
    const refused = reduceRecovery(state, {
      type: "timer-commit-fire",
      expectedEpoch: state.epoch,
      cause: "quota",
      detail: "status=429",
      delayMs: 60_000,
      wasResetWait: false,
      now: t0 + 500_000,
    });
    assert.deepEqual(refused.effects, []);

    // Healthy progress resets backoff attempts but preserves quotaAttempts.
    const healthy = reduceRecovery(state, { type: "healthy-progress" });
    assert.equal(healthy.state.attempt, 0);
    assert.equal(healthy.state.quotaAttempts, QUOTA_RETRY_LIMIT);

    // Owner input clears quotaAttempts and persists zero.
    const reset = reduceRecovery(healthy.state, { type: "owner-input" });
    assert.equal(reset.state.quotaAttempts, 0);
    assert.ok(reset.effects.some((effect) => effect.type === "persist-quota-attempts" && effect.attempts === 0));
  });

  test("proved plan-window reset wait survives unknown reading, clears on headroom, and spends no quota retry", () => {
    const t0 = 1_700_000_000_000;
    const resetAt = t0 + 600_000;
    const stopped = { action: "stop", cause: "quota", detail: "status=429" } as const;

    const exhausted = reduceRecovery(INITIAL_RECOVERY_STATE, {
      type: "quota-plan-resolved",
      plan: { state: "exhausted", resetAt },
      stopped,
      failed: null,
      config: CONFIG,
      now: t0,
    });
    assert.equal(exhausted.state.pending.kind, "reset-wait");
    assert.equal(pendingResumeDueAt(exhausted.state), resetAt + RESET_MARGIN_MS);

    // Unknown plan reading while in reset-wait preserves the proved reset wait and due time.
    const unknown = reduceRecovery(exhausted.state, {
      type: "quota-plan-resolved",
      plan: { state: "unknown" },
      stopped,
      failed: null,
      config: CONFIG,
      now: t0 + 30_000,
    });
    assert.equal(unknown.state.pending.kind, "reset-wait");
    assert.equal(pendingResumeDueAt(unknown.state), resetAt + RESET_MARGIN_MS);

    // Firing a reset-wait computes elapsed wait from `since` and does not consume quotaAttempts.
    const prepared = reduceRecovery(unknown.state, {
      type: "timer-prepare-fire",
      now: resetAt + RESET_MARGIN_MS,
    });
    const prep = prepared.effects.find((effect) => effect.type === "prepare-send-resume");
    assert.ok(prep && prep.type === "prepare-send-resume");
    assert.equal(prep.wasResetWait, true);
    assert.equal(prep.delayMs, 660_000);
    const committed = reduceRecovery(prepared.state, {
      type: "timer-commit-fire",
      expectedEpoch: prep.epoch,
      cause: prep.cause,
      detail: prep.detail,
      delayMs: prep.delayMs,
      wasResetWait: prep.wasResetWait,
      now: resetAt + RESET_MARGIN_MS,
    });
    assert.equal(committed.state.quotaAttempts, 0);
    assert.deepEqual(effectTypes(committed.effects), ["send-resume"]);

    // Headroom drops an active reset-wait and falls back to bounded quota retry.
    const headroom = reduceRecovery(exhausted.state, {
      type: "quota-plan-resolved",
      plan: { state: "headroom" },
      stopped,
      failed: null,
      config: CONFIG,
      now: t0 + 10_000,
    });
    assert.equal(headroom.state.pending.kind, "backoff");
    assert.equal(pendingResumeDueAt(headroom.state), t0 + 10_000 + CONFIG.baseDelayMs);
  });

  test("rolling-window resume cap emits one deduplicated stop incident", () => {
    const t0 = 1_700_000_000_000;
    const loaded = reduceRecovery(INITIAL_RECOVERY_STATE, {
      type: "session-start",
      quotaAttempts: 0,
      resumeTimes: [t0 - 300_000, t0 - 200_000, t0 - 100_000],
    });
    const failed = { timestamp: t0, errorMessage: "503" };
    const capped = reduceRecovery(loaded.state, {
      type: "apply-decision",
      decision: { action: "resume", cause: "provider-error", detail: "status=503" },
      failed,
      config: CONFIG,
      now: t0,
    });
    assert.equal(capped.state.pending.kind, "idle");
    const stop = capped.effects.find((effect) => effect.type === "record-stop");
    assert.ok(stop && stop.type === "record-stop" && stop.cause === "resume-cap");

    // Re-evaluating the same failed message does not emit a second stop incident.
    const duplicate = reduceRecovery(capped.state, {
      type: "apply-decision",
      decision: { action: "resume", cause: "provider-error", detail: "status=503" },
      failed,
      config: CONFIG,
      now: t0 + 1_000,
    });
    assert.equal(duplicate.effects.some((effect) => effect.type === "record-stop"), false);
  });
});

describe("transitionContinuation: typed lifecycle conversions and transitions", () => {
  test("invalid armed-without-launch state normalises to unarmed lifecycle", () => {
    const lifecycle = toLifecycle({ armed: true, launch: null, nudgeCount: 2, chainIncidentWritten: true });
    assert.deepEqual(lifecycle, { phase: "unarmed" });
    assert.deepEqual(fromLifecycle(lifecycle), INITIAL_STATE);
  });

  test("arm, settle nudge, push reset, and reset transitions preserve invariants", () => {
    const armed = transitionContinuation(INITIAL_STATE, {
      type: "arm",
      launch: LAUNCH,
      standingPath: null,
      standingSha256: null,
      concurrency: 2,
      rootContext: {
        goalPath: "codex/charter.md",
        goalSha256: "a".repeat(64),
        goalText: "# charter",
        cwd: "/tmp/work",
        runDir: "/tmp/work/codex/run-1",
        sessionId: "sess-1",
        sessionFile: null,
      },
    });
    assert.equal(armed.kind, "state");
    assert.equal(toLifecycle(armed.state).phase, "armed");

    const nudged = transitionContinuation(armed.state, {
      type: "settle",
      input: {
        outcome: "completed",
        pushDetected: false,
        reportCounted: false,
        marker: null,
        waitingDeadline: null,
        queryTimers: () => null,
        armTimer: () => null,
      },
    });
    assert.equal(nudged.kind, "settle");
    assert.equal(nudged.decision.action, "nudge");
    assert.equal(nudged.state.nudgeCount, 1);

    const restored = transitionContinuation(INITIAL_STATE, {
      type: "restore",
      persisted: nudged.state,
    });
    assert.equal(restored.state.nudgeCount, 1);
    assert.equal(restored.state.armed, true);

    const cleared = transitionContinuation(restored.state, { type: "reset" });
    assert.deepEqual(cleared.state, INITIAL_STATE);
  });
});
