// The settle boundary reads wake sources from the loop-wait event replies.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AUTO_ARM_REASON, evaluateSettle, INITIAL_STATE, MAX_NUDGES, type ContinuationState } from "./state.ts";
import { finalMarker } from "./report-status.ts";
import type { LaunchInfo } from "./launch-detect.ts";

const LAUNCH: LaunchInfo = { report: "codex/closeout-x-loop1.md", loop: 1, launchTs: "2026-09-25T00:00:00Z" };

function armedState(overrides: Partial<ContinuationState> = {}): ContinuationState {
  return { armed: true, launch: LAUNCH, nudgeCount: 0, chainIncidentWritten: false, ...overrides };
}

const noTimers = () => null;
const noArm = () => null;

describe("evaluateSettle: skip conditions", () => {
  test("skips on an aborted outcome", () => {
    const decision = evaluateSettle({
      outcome: "aborted",
      state: armedState(),
      pushDetected: false,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.deepEqual(decision, { action: "skip" });
  });

  test("skips on an error outcome", () => {
    const decision = evaluateSettle({
      outcome: "error",
      state: armedState(),
      pushDetected: false,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.deepEqual(decision, { action: "skip" });
  });

  test("skips when not armed, even on a completed outcome with no marker", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: INITIAL_STATE,
      pushDetected: false,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.deepEqual(decision, { action: "skip" });
  });
});

describe("evaluateSettle: release conditions", () => {
  test("releases when the report counts", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: 2 }),
      pushDetected: false,
      reportCounted: true,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.equal(decision.action, "release");
    assert.equal((decision as { newState: ContinuationState }).newState.nudgeCount, 0);
  });

  test("releases on a current PAUSED: marker", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: 1 }),
      pushDetected: false,
      reportCounted: false,
      marker: "paused",
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.equal(decision.action, "release");
  });

  test("releases without a marker and resets the chain when a timer is armed", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: 1 }),
      pushDetected: false,
      reportCounted: false,
      marker: null,
      now: "2026-09-27T10:00:00Z",
      queryTimers: () => [{ id: "t1", at: "2026-09-27T11:00:00Z", reason: "lane 3" }],
      armTimer: () => {
        throw new Error("must not arm a new timer when one already covers the deadline");
      },
    });
    assert.equal(decision.action, "release");
    assert.equal((decision as { newState: ContinuationState }).newState.nudgeCount, 0);
  });

  test("a timer remains a wake source when the watcher provider is absent or the chain is exhausted", () => {
    const decision = evaluateSettle({
      outcome: "completed", state: armedState({ nudgeCount: MAX_NUDGES, chainIncidentWritten: true }),
      pushDetected: false, reportCounted: false, marker: null,
      queryTimers: () => [{ id: "t", at: "2099-01-01T00:00:00Z", reason: "root wake" }],
      closeOut: { digest: null, queryWatchers: () => null },
      armTimer: () => assert.fail("an armed timer needs no replacement"),
    });
    assert.deepEqual(decision, { action: "release", newState: armedState() });
  });
});

describe("evaluateSettle: written deadlines do not control timers", () => {
  for (const deadline of ["2026-09-27T11:59:00Z", "2026-09-27T11:59:58Z", "2026-09-27T12:30:00Z"]) {
    test(`deadline ${deadline} with no timer cannot release the root or arm a wake`, () => {
      const input = {
        outcome: "completed" as const, state: armedState(), pushDetected: false, reportCounted: false,
        marker: finalMarker(`WAITING: lanes until ${deadline}`), now: "2026-09-27T12:00:00Z",
        armTimer: () => assert.fail("text cannot arm a timer"),
      };
      for (const queryTimers of [() => [], () => null]) {
        assert.deepEqual(evaluateSettle({ ...input, queryTimers }), {
          action: "nudge", reason: "unmarked", newState: armedState({ nudgeCount: 1 }),
        });
      }
      const exhausted = evaluateSettle({ ...input, state: armedState({ nudgeCount: MAX_NUDGES }), queryTimers: noTimers });
      assert.equal(exhausted.action, "release-exhausted");
      assert.equal(exhausted.writeIncident, true);
      const timer = { id: "t", at: "2026-09-28T00:00:00Z", reason: "root wake" };
      assert.equal(evaluateSettle({ ...input, queryTimers: () => [timer] }).action, "release");
    });
  }
});

describe("evaluateSettle: nudge and strike cap", () => {
  test("nudges and increments the count when nothing releases the turn", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: 0 }),
      pushDetected: false,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.equal(decision.action, "nudge");
    assert.equal((decision as { newState: ContinuationState }).newState.nudgeCount, 1);
  });

  test("allows up to MAX_NUDGES consecutive nudges", () => {
    for (let count = 0; count < MAX_NUDGES; count++) {
      const decision = evaluateSettle({
        outcome: "completed",
        state: armedState({ nudgeCount: count }),
        pushDetected: false,
        reportCounted: false,
        marker: null,
        queryTimers: noTimers,
        armTimer: noArm,
      });
      assert.equal(decision.action, "nudge", `nudge #${count + 1}`);
      assert.equal((decision as { newState: ContinuationState }).newState.nudgeCount, count + 1);
    }
  });

  test("the stop after MAX_NUDGES nudges is allowed and calls for an incident", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: MAX_NUDGES }),
      pushDetected: false,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.equal(decision.action, "release-exhausted");
    assert.equal((decision as { writeIncident: boolean }).writeIncident, true);
  });

  test("a repeated exhausted stop in the same chain does not write a second incident", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: MAX_NUDGES, chainIncidentWritten: true }),
      pushDetected: false,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.equal(decision.action, "release-exhausted");
    assert.equal((decision as { writeIncident: boolean }).writeIncident, false);
  });

  test("a turn that starts from a push resets the count before deciding", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: MAX_NUDGES, chainIncidentWritten: true }),
      pushDetected: true,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    // Reset to 0 first, so this settles as nudge #1 of a fresh chain rather than exhausted.
    assert.equal(decision.action, "nudge");
    assert.equal((decision as { newState: ContinuationState }).newState.nudgeCount, 1);
  });

  test("a push reset also clears chainIncidentWritten for the new chain", () => {
    const decision = evaluateSettle({
      outcome: "completed",
      state: armedState({ nudgeCount: MAX_NUDGES, chainIncidentWritten: true }),
      pushDetected: true,
      reportCounted: false,
      marker: null,
      queryTimers: noTimers,
      armTimer: noArm,
    });
    assert.equal((decision as { newState: ContinuationState }).newState.chainIncidentWritten, false);
  });
});

describe("evaluateSettle: idle (no live lane, nothing armed)", () => {
  const FUTURE = "2099-01-01T00:00:00Z";
  // v3 roots write no admit events: the digest is read for live lanes only.
  const drained = { live_lanes: 0 };
  const base = {
    outcome: "completed" as const,
    pushDetected: false,
    reportCounted: false,
    now: "2026-10-01T00:00:00Z",
  };

  test("nothing armed means one idle nudge even with a future deadline in prose", () => {
    let armed = 0;
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: finalMarker(`WAITING: work until ${FUTURE}`),
      queryTimers: () => [],
      armTimer: () => {
        armed += 1;
        return { id: "t", at: FUTURE };
      },
      closeOut: { digest: drained, queryWatchers: () => [] },
    });
    assert.equal(decision.action, "nudge");
    assert.equal((decision as { reason: string }).reason, "idle");
    assert.equal((decision as { newState: ContinuationState }).newState.nudgeCount, 1);
    assert.equal(armed, 0, "nothing is auto-armed for a WAITING on nothing");
  });

  test("no live lane turns a plain stop into an idle nudge instead of an unmarked one", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => [],
      armTimer: noArm,
      closeOut: { digest: drained, queryWatchers: () => [] },
    });
    assert.equal((decision as { reason: string }).reason, "idle");
  });

  test("a still-armed legacy timer can wake a resumed session", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => [{ id: "t", at: FUTURE, reason: AUTO_ARM_REASON }],
      armTimer: noArm,
      closeOut: { digest: drained, queryWatchers: () => [] },
    });
    assert.equal(decision.action, "release");
  });

  test("a timer the root armed releases a plain stop", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => [{ id: "t", at: FUTURE, reason: "root wake" }],
      armTimer: noArm,
      closeOut: { digest: drained, queryWatchers: () => [] },
    });
    assert.equal(decision.action, "release");
  });

  test("an active watcher blocks the idle nudge", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => [],
      armTimer: () => assert.fail("no timer should be armed"),
      closeOut: { digest: drained, queryWatchers: () => [{ id: "w" }] },
    });
    assert.equal(decision.action, "release");
  });

  test("a live lane in the state log or in this process blocks the idle nudge", () => {
    for (const [digest, liveRuns] of [[{ live_lanes: 1 }, 0], [{ live_lanes: 0 }, 1]] as const) {
      const decision = evaluateSettle({
        ...base,
        state: armedState(),
        marker: null,
        queryTimers: () => [],
        armTimer: noArm,
        closeOut: { digest, queryWatchers: () => [], liveRuns },
      });
      assert.equal(decision.action, "release", JSON.stringify({ digest, liveRuns }));
    }
  });

  test("admissible tasks in a digest no longer hold off the idle nudge (v3 roots write no admit)", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => [],
      armTimer: noArm,
      closeOut: { digest: { live_lanes: 0, admissible: ["T-1"] } as never, queryWatchers: () => [], liveRuns: 0 },
    });
    assert.equal((decision as { reason: string }).reason, "idle");
  });

  test("a missing digest cannot confirm an idle stop or a live lane", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => [],
      armTimer: () => assert.fail("no timer should be armed"),
      closeOut: { digest: null, queryWatchers: () => [] },
    });
    assert.equal(decision.action, "nudge");
    assert.equal(decision.reason, "unmarked");
  });

  test("loop-wait not replying keeps today's behaviour", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => null,
      armTimer: noArm,
      closeOut: { digest: drained, queryWatchers: () => null },
    });
    assert.equal((decision as { reason: string }).reason, "unmarked");
  });

  test("a PAUSED stop and a counted closeout still release without an idle nudge", () => {
    const closeOut = { digest: drained, queryWatchers: () => [] };
    const paused = evaluateSettle({
      ...base, state: armedState(), marker: "paused", queryTimers: () => [], armTimer: noArm, closeOut,
    });
    assert.equal(paused.action, "release");
    const counted = evaluateSettle({
      ...base, state: armedState(), reportCounted: true, marker: null, queryTimers: () => [], armTimer: noArm, closeOut,
    });
    assert.equal(counted.action, "release");
  });

  test("the strike cap still bounds idle nudges", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState({ nudgeCount: MAX_NUDGES }),
      marker: null,
      queryTimers: () => [],
      armTimer: noArm,
      closeOut: { digest: drained, queryWatchers: () => [] },
    });
    assert.equal(decision.action, "release-exhausted");
  });

  test("a stale WAITING with no live lane gets the idle nudge too", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: finalMarker("WAITING: work until 2026-09-01T00:00:00Z"),
      queryTimers: () => [],
      armTimer: noArm,
      closeOut: { digest: drained, queryWatchers: () => [] },
    });
    assert.equal((decision as { reason: string }).reason, "idle");
  });

  test("pending owner questions release an otherwise-drained settle without nudging", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      queryTimers: () => [],
      armTimer: noArm,
      closeOut: { digest: drained, queryWatchers: () => [], liveRuns: 0, pendingQuestions: 1 },
    });
    assert.equal(decision.action, "release");
  });

  test("an expired evidence park still nudges even when pending owner questions exist", () => {
    const decision = evaluateSettle({
      ...base,
      state: armedState(),
      marker: null,
      now: "2026-09-01T00:05:00Z",
      queryTimers: () => [],
      armTimer: noArm,
      closeOut: {
        digest: { live_lanes: 0, timeParkDeadline: "2026-09-01T00:00:00Z" },
        queryWatchers: () => [],
        liveRuns: 0,
        pendingQuestions: 2,
      },
    });
    assert.equal(decision.action, "nudge");
    assert.equal((decision as { reason: string }).reason, "expired-park");
  });
});
