import assert from "node:assert/strict";
import { test } from "node:test";
import { REFILL_COOLDOWN_MS, REFILL_IDLE_LIMIT, refillAllowed } from "./refill-policy.ts";

const base = { manual: false, deficit: 1, now: 10 * REFILL_COOLDOWN_MS, lastRefill: 0, idleNudges: 0 };

test("an automatic refill waits fifteen minutes after the last one", () => {
  assert.equal(REFILL_COOLDOWN_MS, 15 * 60_000);
  assert.equal(refillAllowed({ ...base, lastRefill: base.now - 5 * 60_000 }), false);
  assert.equal(refillAllowed({ ...base, lastRefill: base.now - REFILL_COOLDOWN_MS + 1 }), false);
  assert.equal(refillAllowed({ ...base, lastRefill: base.now - REFILL_COOLDOWN_MS }), true);
});

test("automatic refills stop after three in a row start no lane", () => {
  assert.equal(REFILL_IDLE_LIMIT, 3);
  for (const idleNudges of [0, 1, 2]) assert.equal(refillAllowed({ ...base, idleNudges }), true);
  assert.equal(refillAllowed({ ...base, idleNudges: 3 }), false);
});

test("no deficit means no automatic refill", () => {
  assert.equal(refillAllowed({ ...base, deficit: 0 }), false);
});

test("a coordinator kick passes the cooldown and the idle limit", () => {
  assert.equal(refillAllowed({ ...base, manual: true, deficit: 0, lastRefill: base.now, idleNudges: 9 }), true);
});
