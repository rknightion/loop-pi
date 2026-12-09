// The plan-usage extension against a fake ExtensionAPI: when it reads, what it shows, and that it does
// nothing when it is off, without a UI or in a lane. Injected fetch and file read only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import planUsage, { CHANGED_CHANNEL, QUERY_CHANNEL } from "./index.ts";

scrubCallerProcessEnv();

const START = Date.parse("2026-11-03T12:00:00Z");
const MIN = 60_000;
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const usage = (used: number, resetAt = START + 86_400_000) =>
  new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 604800, reset_at: resetAt / 1000 } } }));

function load(answer: () => Promise<Response> | Response, opts: { settings?: unknown; hasUI?: boolean; child?: boolean; onChanged?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plan-usage-"));
  const settings = (value: unknown) => writeFileSync(join(dir, "settings.json"), JSON.stringify(value));
  settings(opts.settings ?? { loopPi: { planUsage: { enabled: true, minIntervalMs: 5 * MIN } } });
  const saved = { home: process.env.PI_CODING_AGENT_DIR, child: process.env.PI_SUBAGENT_CHILD };
  process.env.PI_CODING_AGENT_DIR = dir;
  if (opts.child) process.env.PI_SUBAGENT_CHILD = "1"; else delete process.env.PI_SUBAGENT_CHILD;
  const realNow = Date.now;
  let now = START;
  Date.now = () => now;
  cleanups.push(() => {
    Date.now = realNow;
    for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.home], ["PI_SUBAGENT_CHILD", saved.child]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const reads = { auth: 0, fetch: 0 };
  const statuses: (string | undefined)[] = [];
  const listeners = new Map<string, (data: any) => void>();
  const events = {
    on: (name: string, listener: (data: any) => void) => listeners.set(name, listener),
    emit: (name: string, data: any) => {
      if (name === CHANGED_CHANNEL) { opts.onChanged?.(); statuses.push(data.text); }
    },
  };
  planUsage({ on: (name: string, handler: any) => handlers.set(name, handler), events } as never, {
    readFile: async () => { reads.auth++; return JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: ["a", "b"].join("-"), account_id: "acct" } }); },
    fetch: async () => { reads.fetch++; return answer(); },
  });
  const ctx = { hasUI: opts.hasUI ?? true, ui: {} };
  const query = () => {
    let reply: unknown = "no reply";
    listeners.get(QUERY_CHANNEL)?.({ reply: (r: unknown) => { reply = r; } });
    return reply;
  };
  return {
    handlers, reads, statuses, settings, query,
    fire: async (name: string) => { assert.equal(handlers.get(name)?.({ type: name }, ctx), undefined, "never holds up the session"); await flush(); },
    advance: (ms: number) => { now += ms; },
  };
}

test("it reads at session start, then at settles no more often than the interval", async () => {
  let used = 10;
  const h = load(() => usage(used));
  await h.fire("session_start");
  assert.match(h.statuses.at(-1)!, /^codex 10% wk · resets /);
  used = 20;
  await h.fire("agent_settled");
  h.advance(5 * MIN - 1);
  await h.fire("agent_settled");
  assert.equal(h.reads.fetch, 1);
  h.advance(1);
  await h.fire("agent_start");
  assert.equal(h.reads.fetch, 1, "a run starting reads nothing");
  await h.fire("agent_settled");
  assert.deepEqual(h.reads, { auth: 2, fetch: 2 }, "the auth file is read each time");
  assert.match(h.statuses.at(-1)!, /^codex 20% wk/);
});

test("one read is in flight at a time", async () => {
  let release!: (r: Response) => void;
  const h = load(() => new Promise((resolve) => { release = resolve; }));
  await h.fire("session_start");
  h.advance(60 * MIN);
  await h.fire("agent_settled");
  assert.equal(h.reads.fetch, 1);
  release(usage(5));
  await flush();
  assert.match(h.statuses.at(-1)!, /^codex 5% wk/);
});

test("a failed read replaces the old number with codex ?", async () => {
  let ok = true;
  const h = load(() => ok ? usage(10) : new Response("no", { status: 401 }));
  await h.fire("session_start");
  ok = false;
  h.advance(5 * MIN);
  await h.fire("agent_settled");
  assert.equal(h.statuses.at(-1), "codex ?");
  await h.fire("agent_settled");
  assert.equal(h.statuses.at(-1), "codex ?", "and stays while throttled");
});

test("a reading past its window's reset shows codex ? even while throttled", async () => {
  const h = load(() => usage(10, START + 2 * MIN));
  await h.fire("session_start");
  h.advance(2 * MIN);
  await h.fire("agent_start");
  assert.equal(h.reads.fetch, 1);
  assert.equal(h.statuses.at(-1), "codex ?");
});

test("shutdown clears the key and drops a read that finishes after it", async () => {
  let release!: (r: Response) => void;
  let first = true;
  const h = load(() => first ? (first = false, usage(10)) : new Promise((resolve) => { release = resolve; }));
  await h.fire("session_start");
  h.advance(5 * MIN);
  await h.fire("agent_settled");
  assert.equal(h.reads.fetch, 2);
  await h.fire("session_shutdown");
  const after = [...h.statuses];
  assert.equal(after.at(-1), undefined);
  release(usage(90));
  await flush();
  assert.deepEqual(h.statuses, after);
});

test("off, unset or unreadable settings read and show nothing", async () => {
  for (const settings of [{}, { loopPi: {} }, { loopPi: { planUsage: { enabled: false } } }, { loopPi: { planUsage: { enabled: 1 } } }, { loopPi: null }]) {
    const h = load(() => usage(10), { settings });
    for (const name of ["session_start", "agent_start", "agent_settled", "session_shutdown"]) await h.fire(name);
    assert.deepEqual([h.reads, h.statuses], [{ auth: 0, fetch: 0 }, []]);
  }
});

test("switching it off clears the key", async () => {
  const h = load(() => usage(10));
  await h.fire("session_start");
  h.settings({});
  await h.fire("agent_settled");
  assert.equal(h.statuses.at(-1), undefined);
  assert.equal(h.statuses.length, 2);
});

test("switching it off during a read drops the read", async () => {
  const h = load(() => new Promise(() => {}));
  await h.fire("session_start");
  h.settings({});
  await h.fire("agent_settled");
  assert.deepEqual(h.statuses, []);
});

test("without a UI, and in a lane, nothing is read", async () => {
  const h = load(() => usage(10), { hasUI: false });
  await h.fire("session_start");
  await h.fire("agent_settled");
  assert.deepEqual(h.reads, { auth: 0, fetch: 0 });
  assert.equal(load(() => usage(10), { child: true }).handlers.size, 0);
});

test("the query answers the reading shown, and nothing once it is off", async () => {
  const h = load(() => usage(10));
  assert.equal(h.query(), undefined, "nothing read yet");
  await h.fire("session_start");
  assert.deepEqual((h.query() as { windows: unknown[] }).windows, [{ minutes: 10_080, usedPercent: 10, resetAt: START + 86_400_000 }]);
  h.settings({});
  await h.fire("agent_settled");
  assert.equal(h.query(), undefined);
});

test("a listener failure never reaches the session", async () => {
  const h = load(() => usage(10), { onChanged: () => { throw new Error("stale context"); } });
  await h.fire("session_start");
  await h.fire("agent_settled");
  await h.fire("session_shutdown");
});
