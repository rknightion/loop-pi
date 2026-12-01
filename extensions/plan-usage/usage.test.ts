// Plan usage parsing, the one read and its formatting (SEAMS.md "Plan usage"). fetch and the auth file
// read are injected: never the network, never a real Codex home.
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import { formatPlanUsage, parsePlanUsage, PLAN_USAGE_URL, planUsageConfig, readPlanUsage, windowLabel, type PlanUsage, type PlanUsageDeps } from "./usage.ts";

const NOW = new Date(2026, 10, 3, 12, 0).getTime(); // local time: the reset clock is local
const DAY = 86_400_000;
// Built at run time: no secret-shaped string in this file.
const TOKEN = ["ey", "J", "fixture".repeat(6), ".", "x".repeat(20)].join("");
const ACCOUNT = ["acct", "fixture"].join("-");
const CODEX = "/nonexistent/codex-home";
const previous = process.env.CODEX_HOME;
beforeEach(() => { process.env.CODEX_HOME = CODEX; });
afterEach(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });

const auth = (over: object = {}) => JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: TOKEN, account_id: ACCOUNT, refresh_token: "r" }, ...over });
const win = (used: number, seconds: number, resetMs: number) => ({ used_percent: used, limit_window_seconds: seconds, reset_after_seconds: 1, reset_at: resetMs / 1000 });
const body = (over: object = {}) => ({
  plan_type: "promax",
  rate_limit: { allowed: true, limit_reached: false, primary_window: win(82, 604800, NOW + 7 * DAY), secondary_window: null },
  credits: { has_credits: true, unlimited: false, balance: "20451.52" },
  rate_limit_reset_credits: { available_count: 2, applicable_available_count: 0 },
  ...over,
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const deps = (fetch: PlanUsageDeps["fetch"], over: Partial<PlanUsageDeps> = {}): PlanUsageDeps => ({ fetch, readFile: async () => auth(), now: () => NOW, ...over });
const parsed = (over: object = {}) => parsePlanUsage(body(over), NOW) as PlanUsage;

test("settings: off unless enabled is exactly true; the interval has a default and a floor", () => {
  assert.deepEqual(planUsageConfig({}), { enabled: false, minIntervalMs: 300_000 });
  assert.deepEqual(planUsageConfig(null), { enabled: false, minIntervalMs: 300_000 });
  assert.equal(planUsageConfig({ loopPi: { planUsage: { enabled: "true" } } }).enabled, false);
  assert.deepEqual(planUsageConfig({ loopPi: { planUsage: { enabled: true, minIntervalMs: 5 } } }), { enabled: true, minIntervalMs: 60_000 });
  assert.equal(planUsageConfig({ loopPi: { planUsage: { minIntervalMs: "x" } } }).minIntervalMs, 300_000);
  assert.equal(planUsageConfig({ loopPi: { planUsage: { minIntervalMs: 900_000 } } }).minIntervalMs, 900_000);
});

test("the proved response parses; one, two and swapped windows are named by length", () => {
  assert.deepEqual(parsed(), { ok: true, at: NOW, plan: "promax", windows: [{ minutes: 10080, usedPercent: 82, resetAt: NOW + 7 * DAY }], credits: 20451.52, resetCredits: 2 });
  const weekly = win(82, 604800, NOW + DAY);
  const short = win(40, 18000, NOW + 3_600_000);
  for (const rate_limit of [{ primary_window: short, secondary_window: weekly }, { primary_window: weekly, secondary_window: short }]) {
    assert.deepEqual(parsed({ rate_limit }).windows.map((w) => [w.minutes, w.usedPercent]), [[300, 40], [10080, 82]]);
  }
  assert.deepEqual([300, 10080, 20160, 1440, 90].map(windowLabel), ["5h", "wk", "2wk", "1d", "90m"]);
});

test("null or absent parts are null; nothing usable is shape", () => {
  const bare = parsePlanUsage({ rate_limit: { primary_window: win(1, 604800, NOW + DAY) } }, NOW) as PlanUsage;
  assert.deepEqual([bare.plan, bare.credits, bare.resetCredits, bare.windows.length], [null, null, null, 1]);
  const creditsOnly = parsed({ rate_limit: null, rate_limit_reset_credits: null });
  assert.deepEqual([creditsOnly.ok, creditsOnly.windows, creditsOnly.credits], [true, [], 20451.52]);
  for (const value of [null, [], "x", 1, {}, { rate_limit: null, credits: null }, { rate_limit: { primary_window: null, secondary_window: null }, credits: { has_credits: false, balance: "0" } }]) {
    assert.deepEqual(parsePlanUsage(value, NOW), { ok: false, reason: "shape" }, JSON.stringify(value));
  }
});

test("a malformed window is dropped, the other is kept", () => {
  const good = win(40, 18000, NOW + DAY);
  for (const bad of [{}, [], "x", { ...good, used_percent: "1" }, { ...good, used_percent: -1 }, { ...good, limit_window_seconds: 0 }, { ...good, reset_at: null }, { ...good, reset_at: NOW }, { ...good, reset_at: 1e300 }]) {
    assert.deepEqual(parsed({ rate_limit: { primary_window: bad, secondary_window: good } }).windows.map((w) => w.minutes), [300], JSON.stringify(bad));
  }
});

test("the read sends exactly one request, to the fixed URL, with redirects refused", async () => {
  const calls: [string, RequestInit][] = [];
  const files: string[] = [];
  const result = await readPlanUsage(deps(async (url, init) => { calls.push([url, init]); return json(body()); }, { readFile: async (path) => { files.push(path); return auth(); } }));
  assert.equal(result.ok, true);
  assert.deepEqual(files, [join(CODEX, "auth.json")]);
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
  assert.equal(url, PLAN_USAGE_URL);
  assert.equal(init.redirect, "error");
  assert.equal(init.method, "GET");
  assert.equal(init.body, undefined);
  assert.deepEqual(init.headers, { Authorization: `Bearer ${TOKEN}`, "ChatGPT-Account-Id": ACCOUNT, "User-Agent": "codex-cli", Accept: "application/json" });
  assert.doesNotMatch(inspect(result, { depth: 9 }), new RegExp(TOKEN.slice(0, 12)));
});

test("no usable ChatGPT sign-in is no-auth and sends nothing", async () => {
  for (const readFile of [
    async () => { throw new Error("ENOENT"); },
    async () => "{not json",
    async () => "null",
    async () => auth({ auth_mode: "apikey" }),
    async () => auth({ tokens: null }),
    async () => auth({ tokens: { access_token: TOKEN } }),
    async () => auth({ tokens: { access_token: "", account_id: ACCOUNT } }),
  ]) {
    assert.deepEqual(await readPlanUsage(deps(async () => assert.fail("sent"), { readFile })), { ok: false, reason: "no-auth" });
  }
});

test("failures are a reason only, and the token is in none of them", async (t) => {
  const output: string[] = [];
  for (const method of ["log", "warn", "error", "info", "debug"] as const) t.mock.method(console, method, (...args: unknown[]) => { output.push(inspect(args)); });
  const cases: [string, PlanUsageDeps["fetch"]][] = [
    ["unauthorised", async () => json({ error: TOKEN }, 401)],
    ["unauthorised", async () => json({ error: TOKEN }, 403)],
    ["http", async () => json({ error: TOKEN }, 500)],
    ["http", async () => new Response(null, { status: 302, headers: { location: "https://example.com/" } })],
    ["http", async () => ({ status: 200, redirected: true, body: null, text: async () => JSON.stringify(body()) }) as unknown as Response],
    ["network", async () => { throw new TypeError(`redirect refused, sent Bearer ${TOKEN}`); }],
    ["network", async () => ({ status: 200, redirected: false, body: null, text: async () => { throw new Error(TOKEN); } }) as unknown as Response],
    ["shape", async () => new Response(`<html>${TOKEN}`)],
    ["shape", async () => json({ token: TOKEN })],
  ];
  for (const [reason, fetch] of cases) {
    const result = await readPlanUsage(deps(fetch));
    assert.deepEqual(result, { ok: false, reason });
    output.push(inspect(result), formatPlanUsage(result, NOW));
  }
  assert.ok(!output.join("\n").includes(TOKEN) && !output.join("\n").includes(ACCOUNT));
});

test("a hung fetch, body or file read ends at the timeout, and the request is aborted", async () => {
  let signal: AbortSignal | null | undefined;
  const hung = () => new Promise<never>(() => {});
  assert.deepEqual(await readPlanUsage(deps((_url, init) => { signal = init.signal; return hung(); }, { timeoutMs: 20 })), { ok: false, reason: "network" });
  assert.equal(signal?.aborted, true);
  assert.deepEqual(await readPlanUsage(deps(async () => ({ status: 200, redirected: false, text: hung }) as unknown as Response, { timeoutMs: 20 })), { ok: false, reason: "network" });
  assert.deepEqual(await readPlanUsage(deps(async () => assert.fail("sent"), { readFile: hung, timeoutMs: 20 })), { ok: false, reason: "network" });
});

test("a cancelled read ends at once, and one cancelled during the file read never sends the token", async () => {
  const controller = new AbortController();
  let sent = 0;
  let release!: (text: string) => void;
  const pending = readPlanUsage(deps(async () => { sent++; return json(body()); }, { signal: controller.signal, readFile: () => new Promise((resolve) => { release = resolve; }) }));
  controller.abort();
  assert.deepEqual(await pending, { ok: false, reason: "network" });
  release(auth());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent, 0);
  assert.deepEqual(await readPlanUsage(deps(async () => { sent++; return json(body()); }, { signal: controller.signal })), { ok: false, reason: "network" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent, 0);
});

test("the status text", () => {
  const reset = new Date(2026, 10, 10, 17, 3).getTime(); // a Tuesday
  const weekly = { minutes: 10080, usedPercent: 82, resetAt: reset };
  const short = { minutes: 300, usedPercent: 40, resetAt: NOW + 3_600_000 };
  const usage = (over: Partial<PlanUsage> = {}): PlanUsage => ({ ok: true, at: NOW, plan: null, windows: [weekly], credits: 20451.52, resetCredits: 2, ...over });
  assert.equal(formatPlanUsage(usage(), NOW), "codex 82% wk · resets Tue 17:03 · 20.4k cr · 2 resets");
  assert.equal(formatPlanUsage(usage({ windows: [short, weekly], credits: null, resetCredits: null }), NOW), "codex 40% 5h / 82% wk · resets Tue 17:03");
  assert.equal(formatPlanUsage(usage({ windows: [{ ...short, usedPercent: 99.9 }, weekly], credits: 0, resetCredits: 0 }), NOW), "codex 99% 5h / 82% wk · resets Tue 13:00");
  assert.equal(formatPlanUsage(usage({ windows: [], resetCredits: 1 }), NOW), "codex 20.4k cr · 1 reset");
  for (const [credits, text] of [[812.9, "812 cr"], [9.57, "9.5 cr"], [1_250_000, "1.2M cr"]] as const) {
    assert.equal(formatPlanUsage(usage({ windows: [], credits, resetCredits: 0 }), NOW), `codex ${text}`);
  }
});

test("a failed read, or one older than a window's reset, is exactly codex ?", () => {
  for (const reason of ["no-auth", "unauthorised", "http", "network", "shape"] as const) assert.equal(formatPlanUsage({ ok: false, reason }, NOW), "codex ?");
  const reading = parsed({ rate_limit: { primary_window: win(40, 18000, NOW + 1000), secondary_window: win(82, 604800, NOW + DAY) } });
  assert.match(formatPlanUsage(reading, NOW + 999), /^codex 40%/);
  assert.equal(formatPlanUsage(reading, NOW + 1000), "codex ?");
});
