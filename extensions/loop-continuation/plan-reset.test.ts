// Quota recovery that waits for a plan window's reset (SEAMS.md "Automatic root recovery"): index.ts
// against a fake ExtensionAPI with mocked time, an injected fetch and an injected auth file read. No
// network and no real Codex home. The ordinary quota path through real pi is in root-recovery-e2e.test.ts.
import assert from "node:assert/strict";
import { readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, mock, test } from "node:test";
import { cleanupFixtures, fakePi, loopFixture } from "./test-fixture.ts";

const START = Date.parse("2026-11-03T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MAX_TIMER = 2_147_483_647;
const HINT = /check https:\/\/chatgpt\.com\/settings\/usage \(a per-app cap is possible\)/;

const restores: (() => void)[] = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
  mock.timers.reset();
  cleanupFixtures();
});

type Window = { used: number; resetAt: number; seconds?: number };
const body = (...windows: Window[]) => {
  const w = windows.map((x) => ({ used_percent: x.used, limit_window_seconds: x.seconds ?? 604800, reset_at: x.resetAt / 1000 }));
  return { plan_type: "plan", rate_limit: { primary_window: w[0] ?? null, secondary_window: w[1] ?? null }, credits: null };
};
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
const failure = (text: string) => ({ type: "message", message: { role: "assistant", stopReason: "error", errorMessage: text, timestamp: Math.random() } });
const quota = () => failure('API error (429): {"error":{"code":"insufficient_quota","type":"rate_limit_error"}}');

async function harness(answer: () => unknown, opts: { planUsage?: unknown; attempts?: number; recovery?: object } = {}) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  const delays: number[] = [];
  const mocked = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => { delays.push(ms ?? 0); return mocked(fn, ms); }) as never;
  restores.push(() => { globalThis.setTimeout = mocked; });
  const f = loopFixture();
  writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ loopPi: {
    rootRecovery: { baseDelayMs: MIN, ...opts.recovery }, planUsage: opts.planUsage === undefined ? { enabled: true } : opts.planUsage,
  } }));
  const reads = { auth: 0, fetch: 0 };
  const deps = {
    readFile: async () => { reads.auth++; return JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: ["test", "access"].join("-"), account_id: "acct" } }); },
    fetch: async () => {
      reads.fetch++;
      const value = await answer();
      return value instanceof Response ? value : new Response(JSON.stringify(value), { status: 200 });
    },
  };
  const pi = await fakePi({ agentDir: f.agentDir, cwd: f.repo, runDir: f.runDir, deps });
  restores.push(() => { pi.handlers.get("session_shutdown")!({}, {}); pi.restore(); });
  const branch: unknown[] = [];
  let idle = true;
  const ctx = { ...pi.ctx(branch), isIdle: () => idle };
  const fire = (name: string, event: object = {}) => pi.handlers.get(name)!(event, ctx);
  if (opts.attempts) branch.push({ type: "custom", customType: "loop-root-quota-recovery", data: { v: 1, attempts: opts.attempts } });
  fire("session_start");
  return {
    pi, reads, delays, branch, fire, f,
    setIdle: (value: boolean) => { idle = value; },
    /** A run that fails and settles. */
    fail: async (entry: unknown = quota()) => { fire("agent_start"); branch.push(entry); fire("agent_settled"); await flush(); },
    tick: async (ms: number) => { mock.timers.tick(ms); await flush(); },
    due: () => { const at = pi.query().resumeDueAt; return at === undefined ? null : Date.parse(at); },
    resumes: () => pi.sent.filter((s) => s.message.customType === "loop-root-recovery"),
    attempts: () => pi.entries.filter((e) => e.customType === "loop-root-quota-recovery").map((e) => e.data.attempts),
    incidents: () => (existsSync(join(f.runDir, "incidents")) ? readdirSync(join(f.runDir, "incidents")) : []),
  };
}

test("an exhausted window schedules the resume for its reset plus a minute and spends no quota attempt", async () => {
  const resetAt = START + 3 * HOUR;
  let used = 100;
  const h = await harness(() => body({ used, resetAt }));
  await h.fail();
  assert.equal(h.due(), resetAt + MIN, "query-launch shows the real due time");
  assert.ok(h.pi.notes.some((n) => n.message.includes(new Date(resetAt + MIN).toISOString())), "the notice names the due time");
  await h.tick(3 * HOUR + MIN - 1);
  assert.equal(h.resumes().length, 0);
  used = 1;
  await h.tick(1);
  const [sent] = h.resumes();
  assert.equal(h.resumes().length, 1);
  assert.deepEqual(h.attempts(), [], "no attempt is spent and nothing is persisted");
  assert.deepEqual([sent.message.details.cause, sent.message.details.delayMs], ["quota", 3 * HOUR + MIN]);
  assert.match(sent.message.details.detail, /plan-window-reset/);
  assert.equal(h.due(), null);
});

test("the latest reset among the used-up windows is the one waited for", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + HOUR, seconds: 18000 }, { used: 101, resetAt: START + 2 * DAY }));
  await h.fail();
  assert.equal(h.due(), START + 2 * DAY + MIN);
});

test("a window with headroom is not waited for, even when its reset is later", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + HOUR, seconds: 18000 }, { used: 99.9, resetAt: START + 2 * DAY }));
  await h.fail();
  assert.equal(h.due(), START + HOUR + MIN);
});

test("a stop already at its two attempts still gets the reset wait", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + HOUR }), { attempts: 2 });
  await h.fail();
  assert.equal(h.due(), START + HOUR + MIN);
  assert.deepEqual(h.incidents(), []);
  await h.tick(HOUR + MIN);
  assert.equal(h.resumes().length, 1, "the past reset is no longer exhaustion");
  assert.deepEqual(h.attempts(), []);
});

for (const [name, answer] of [
  ["headroom", () => body({ used: 40, resetAt: START + DAY })],
  ["a used-up window whose reset has passed", () => body({ used: 100, resetAt: START - 1000 })],
  ["an http failure", () => new Response("no", { status: 500 })],
  ["a rejected token", () => new Response("no", { status: 401 })],
  ["a network failure", () => { throw new Error("offline"); }],
] as const) {
  test(`${name} keeps the two attempts, then stops with the usage hint`, async () => {
    const h = await harness(answer);
    await h.fail();
    assert.equal(h.due(), START + MIN);
    await h.tick(MIN);
    await h.fail();
    await h.tick(2 * MIN);
    await h.fail();
    assert.equal(h.resumes().length, 2);
    assert.deepEqual(h.attempts(), [1, 2]);
    assert.equal(h.due(), null);
    assert.equal(h.incidents().length, 1);
    const stop = h.pi.notes.filter((n) => /not resuming automatically after quota/.test(n.message));
    assert.equal(stop.length, 1);
    assert.match(stop[0].message, HINT);
  });
}

test("a read that hangs is bounded by 10 s and then keeps the ordinary attempt", async () => {
  const h = await harness(() => new Promise(() => {}));
  await h.fail();
  assert.equal(h.due(), null, "nothing is scheduled while the read runs");
  await h.tick(10_000);
  assert.equal(h.due(), START + 10_000 + MIN);
});

test("with plan usage disabled nothing is read and the stop notice is unchanged", async () => {
  for (const planUsage of [null, { enabled: false }, { enabled: "true" }]) {
    const h = await harness(() => body({ used: 100, resetAt: START + DAY }), { planUsage, attempts: 2 });
    await h.fail();
    assert.deepEqual(h.reads, { auth: 0, fetch: 0 });
    const stop = h.pi.notes.filter((n) => /not resuming automatically after quota/.test(n.message));
    assert.equal(stop.length, 1);
    assert.match(stop[0].message, /the owner must act$/);
    while (restores.length) restores.pop()!();
    mock.timers.reset();
  }
});

test("a failure that is not quota reads nothing", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + DAY }));
  await h.fail(failure("fetch failed"));
  assert.equal(h.reads.fetch, 0);
  assert.equal(h.due(), START + MIN);
});

test("recovery switched off reads nothing and schedules nothing", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + DAY }), { recovery: { enabled: false } });
  await h.fail();
  assert.equal(h.reads.fetch, 0);
  assert.equal(h.due(), null);
});

for (const [name, cancel] of [
  ["owner input", (h: any) => h.fire("input", { text: "I am here", source: "rpc" })],
  ["healthy progress", (h: any) => h.fire("message_end", { message: { role: "assistant", stopReason: "stop" } })],
  ["a session start", (h: any) => h.fire("session_start")],
  ["shutdown", (h: any) => h.fire("session_shutdown")],
  ["a new run", (h: any) => h.fire("agent_start")],
] as const) {
  test(`${name} during the read drops it: nothing is scheduled or recorded`, async () => {
    let release!: (value: unknown) => void;
    const h = await harness(() => new Promise((resolve) => { release = resolve; }));
    await h.fail();
    assert.equal(h.reads.fetch, 1);
    const notes = h.pi.notes.length;
    await cancel(h);
    release(body({ used: 100, resetAt: START + HOUR }));
    await flush();
    assert.equal(h.due(), null);
    assert.equal(h.pi.notes.length, notes);
    await h.tick(2 * HOUR);
    assert.equal(h.resumes().length, 0);
    assert.deepEqual(h.incidents(), []);
  });

  if (name === "a new run") continue;
  test(`${name} during the wait cancels it`, async () => {
    const h = await harness(() => body({ used: 100, resetAt: START + HOUR }));
    await h.fail();
    assert.equal(h.due(), START + HOUR + MIN);
    await cancel(h);
    assert.equal(h.due(), null);
    await h.tick(2 * HOUR);
    assert.equal(h.resumes().length, 0);
    assert.equal(h.reads.fetch, 1);
  });

  test(`${name} during the expiry read sends nothing`, async () => {
    let release!: (value: unknown) => void;
    let calls = 0;
    const h = await harness(() => ++calls === 1 ? body({ used: 100, resetAt: START + HOUR }) : new Promise((resolve) => { release = resolve; }));
    await h.fail();
    await h.tick(HOUR + MIN);
    assert.equal(h.reads.fetch, 2);
    await cancel(h);
    release(body({ used: 1, resetAt: START + DAY }));
    await flush();
    assert.equal(h.resumes().length, 0);
    assert.equal(h.due(), null);
  });
}

test("still exhausted at expiry waits for the new reset, then resumes without spending an attempt", async () => {
  const resets = [START + HOUR, START + 3 * HOUR];
  let n = 0;
  const h = await harness(() => n < 2 ? body({ used: 100, resetAt: resets[n++] }) : body({ used: 2, resetAt: START + DAY }));
  await h.fail();
  await h.tick(HOUR + MIN);
  assert.equal(h.resumes().length, 0);
  assert.equal(h.due(), resets[1] + MIN);
  await h.tick(2 * HOUR);
  assert.equal(h.resumes().length, 1);
  assert.equal(h.reads.fetch, 3);
  assert.equal(h.resumes()[0].message.details.delayMs, 3 * HOUR + MIN, "the whole wait");
  assert.deepEqual(h.attempts(), []);
});

test("an unreadable gauge at expiry resumes", async () => {
  let n = 0;
  const h = await harness(() => n++ ? new Response("no", { status: 503 }) : body({ used: 100, resetAt: START + HOUR }));
  await h.fail();
  await h.tick(HOUR + MIN);
  assert.equal(h.resumes().length, 1);
  assert.deepEqual(h.attempts(), []);
});

test("after a reset-wait resume the two ordinary attempts are still there", async () => {
  let used = 100;
  const h = await harness(() => body({ used, resetAt: START + HOUR }));
  await h.fail();
  used = 5;
  await h.tick(HOUR + MIN);
  assert.equal(h.resumes().length, 1);
  for (let i = 0; i < 2; i++) { await h.fail(); await h.tick(15 * MIN); }
  assert.equal(h.resumes().length, 3);
  assert.deepEqual(h.attempts(), [1, 2]);
  await h.fail();
  assert.equal(h.incidents().length, 1);
});

test("a wait longer than a timer holds is armed in chunks", async () => {
  const resetAt = START + 60 * DAY;
  const h = await harness(() => body({ used: 100, resetAt, seconds: 60 * 86400 }));
  await h.fail();
  assert.equal(h.due(), resetAt + MIN);
  await h.tick(MAX_TIMER);
  await h.tick(MAX_TIMER);
  assert.equal(h.resumes().length, 0);
  assert.equal(h.reads.fetch, 1, "a chunk boundary is not an expiry");
  await h.tick(resetAt + MIN - START - 2 * MAX_TIMER);
  assert.equal(h.resumes().length, 1);
  assert.ok(h.delays.every((ms) => ms <= MAX_TIMER), String(Math.max(...h.delays)));
});

test("a run that fails on quota during the wait decides again from a fresh reading", async () => {
  let answer: () => unknown = () => body({ used: 100, resetAt: START + DAY });
  const h = await harness(() => answer());
  await h.fail();
  answer = () => new Response("no", { status: 500 });
  await h.fail();
  assert.equal(h.due(), START + DAY + MIN, "no reading keeps the proved wait");
  answer = () => body({ used: 10, resetAt: START + DAY });
  await h.fail();
  assert.equal(h.due(), START + MIN, "headroom returns to the ordinary attempt");
  await h.tick(MIN);
  assert.deepEqual(h.attempts(), [1], "which spends the budget");
});

test("another resumable failure during the wait uses its own backoff", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + DAY }));
  await h.fail();
  await h.fail(failure("fetch failed"));
  assert.equal(h.due(), START + MIN);
});

test("an operator abort during the wait cancels it", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + DAY }));
  await h.fail();
  await h.fail({ type: "message", message: { role: "assistant", stopReason: "aborted" } });
  assert.equal(h.due(), null);
});

test("the rolling resume cap still applies to reset waits", async () => {
  const h = await harness(() => body({ used: 100, resetAt: Date.now() + 1000 }), { recovery: { maxResumes: 1 } });
  await h.fail();
  assert.equal(h.due(), START + MIN + 1000);
  h.branch.push({ type: "custom_message", customType: "loop-root-recovery", details: { attempt: 1, at: START } });
  h.fire("session_start");
  await h.fail();
  assert.equal(h.due(), null);
  assert.ok(h.pi.notes.some((n) => /not resuming automatically after resume-cap/.test(n.message)));
});

test("scheduling a resume tells loop-status, so the panel shows it", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + HOUR }));
  let due: unknown;
  h.pi.bus.set("loop-continuation:resume-changed", [() => { due = h.due(); }]);
  await h.fail();
  assert.equal(due, START + HOUR + MIN);
});

test("loop-pi:owner-input cancels a pending automatic recovery resume like typed owner input", async () => {
  const h = await harness(() => body({ used: 100, resetAt: START + DAY }));
  await h.fail();
  assert.equal(h.due(), START + DAY + MIN);
  h.pi.emit("loop-pi:owner-input", { source: "loop-questions", batchId: "q-12345678" });
  assert.equal(h.due(), null);
});
