// ChatGPT plan usage (SEAMS.md "Plan usage"): parsing, formatting and the one read. No pi runtime
// imports. The Codex CLI's access token goes only into the one request to PLAN_USAGE_URL: it is never
// logged, returned, put in an error, refreshed or written.
import { homedir } from "node:os";
import { join } from "node:path";

/** Fixed, with no override: the token is sent nowhere else. */
export const PLAN_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const READ_TIMEOUT_MS = 10_000;
export const DEFAULT_MIN_INTERVAL_MS = 300_000;
export const MIN_INTERVAL_FLOOR_MS = 60_000;
export const UNKNOWN_TEXT = "codex ?";

export interface PlanUsageConfig {
  enabled: boolean;
  minIntervalMs: number;
}

/** `loopPi.planUsage: {enabled, minIntervalMs}`; off unless `enabled` is exactly true. */
export function planUsageConfig(settings: unknown): PlanUsageConfig {
  const raw = ((settings as { loopPi?: { planUsage?: Record<string, unknown> } } | null)?.loopPi?.planUsage ?? {}) as Record<string, unknown>;
  const interval = typeof raw.minIntervalMs === "number" && Number.isFinite(raw.minIntervalMs) ? raw.minIntervalMs : DEFAULT_MIN_INTERVAL_MS;
  return { enabled: raw.enabled === true, minIntervalMs: Math.max(MIN_INTERVAL_FLOOR_MS, interval) };
}

export interface UsageWindow {
  /** The window's length, its only name: 300 is the 5-hour window, 10080 the weekly one. */
  minutes: number;
  usedPercent: number;
  /** Epoch ms. */
  resetAt: number;
}

export interface PlanUsage {
  ok: true;
  /** When it was read (epoch ms). */
  at: number;
  plan: string | null;
  windows: UsageWindow[];
  credits: number | null;
  resetCredits: number | null;
}

export interface PlanUsageFailure {
  ok: false;
  reason: "no-auth" | "unauthorised" | "http" | "network" | "shape";
}

export type PlanUsageReading = PlanUsage | PlanUsageFailure;

export interface PlanUsageDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  readFile: (path: string) => Promise<string>;
  now: () => number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const failure = (reason: PlanUsageFailure["reason"]): PlanUsageFailure => ({ ok: false, reason });
const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The latest reset that is still epoch seconds (year 5138); more is not a date this can show or wait for. */
const MAX_RESET_S = 1e11;

function usageWindow(raw: unknown): UsageWindow | null {
  const w = record(raw);
  if (!w) return null;
  const { used_percent: used, limit_window_seconds: length, reset_at: reset } = w;
  if (!finite(used) || used < 0 || !finite(length) || length <= 0 || !finite(reset) || reset <= 0 || reset > MAX_RESET_S) return null;
  return { minutes: Math.max(1, Math.round(length / 60)), usedPercent: used, resetAt: Math.round(reset * 1000) };
}

function creditBalance(raw: unknown): number | null {
  const c = record(raw);
  if (!c) return null;
  if (c.has_credits === false) return 0;
  const balance = typeof c.balance === "string" && /^\d+(\.\d+)?$/.test(c.balance) ? Number(c.balance) : c.balance;
  return finite(balance) && balance >= 0 ? balance : null;
}

/** The response body as a reading; no valid window and no credits is `shape`. */
export function parsePlanUsage(body: unknown, at: number): PlanUsageReading {
  const root = record(body);
  if (!root) return failure("shape");
  const limit = record(root.rate_limit);
  const windows = [limit?.primary_window, limit?.secondary_window]
    .map(usageWindow).filter((w): w is UsageWindow => w !== null).sort((a, b) => a.minutes - b.minutes);
  const credits = creditBalance(root.credits);
  if (windows.length === 0 && !credits) return failure("shape");
  const resets = record(root.rate_limit_reset_credits)?.available_count;
  return {
    ok: true,
    at,
    plan: typeof root.plan_type === "string" ? root.plan_type : null,
    windows,
    credits,
    resetCredits: finite(resets) && Number.isInteger(resets) && resets >= 0 ? resets : null,
  };
}

function authPath(): string {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
}

async function request(deps: PlanUsageDeps, signal: AbortSignal): Promise<PlanUsageReading> {
  let token: unknown;
  let account: unknown;
  try {
    const auth = record(JSON.parse(await deps.readFile(authPath())));
    const tokens = record(auth?.tokens);
    if (auth?.auth_mode !== undefined && auth.auth_mode !== "chatgpt") return failure("no-auth");
    token = tokens?.access_token;
    account = tokens?.account_id;
  } catch {
    return failure("no-auth");
  }
  if (typeof token !== "string" || !token || typeof account !== "string" || !account) return failure("no-auth");
  if (signal.aborted) return failure("network");
  let text: string;
  try {
    const response = await deps.fetch(PLAN_USAGE_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": account, "User-Agent": "codex-cli", Accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      return failure(response.status === 401 || response.status === 403 ? "unauthorised" : "http");
    }
    text = await response.text();
  } catch {
    // The cause is dropped: a fetch error can quote a header value.
    return failure("network");
  }
  try {
    return parsePlanUsage(JSON.parse(text), deps.now());
  } catch {
    return failure("shape");
  }
}

/** One read of the plan usage, bounded by `timeoutMs` even when the file read or the fetch hangs. Never rejects. */
export async function readPlanUsage(deps: PlanUsageDeps): Promise<PlanUsageReading> {
  const controller = new AbortController();
  const stopped = new Promise<PlanUsageReading>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(failure("network")), { once: true });
  });
  const abort = () => controller.abort();
  const timer = setTimeout(abort, deps.timeoutMs ?? READ_TIMEOUT_MS);
  if (deps.signal?.aborted) abort();
  else deps.signal?.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([stopped, request(deps, controller.signal)]);
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", abort);
  }
}

/** A window's name from its length: `5h`, `wk`, `2wk`, `1d`, `90m`. */
export function windowLabel(minutes: number): string {
  if (minutes % 10_080 === 0) return minutes === 10_080 ? "wk" : `${minutes / 10_080}wk`;
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n: number): string => String(n).padStart(2, "0");

function resetClock(ms: number): string {
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Truncated, never rounded up: `9.5`, `812`, `20.4k`, `1.2M`; null when nothing is left to show. */
function creditText(credits: number | null): string | null {
  if (credits === null) return null;
  const tenths = (n: number) => String(Math.floor(n * 10) / 10);
  const text = credits >= 1e6 ? `${tenths(credits / 1e6)}M` : credits >= 1e3 ? `${tenths(credits / 1e3)}k`
    : credits >= 10 ? String(Math.floor(credits)) : tenths(credits);
  return text === "0" ? null : `${text} cr`;
}

/** A reading's pieces as shown: each window's whole percent and name, the fuller window's reset, credits and resets. */
export interface PlanUsageParts {
  windows: { percent: number; label: string }[];
  /** `Tue 17:03` (local time), or null with no window. */
  reset: string | null;
  credits: string | null;
  resetCredits: string | null;
}

/** The pieces of a reading, or null when it shows as `codex ?`: failed, older than a window's reset, or empty. */
export function planUsageParts(reading: PlanUsageReading, now: number): PlanUsageParts | null {
  if (!reading.ok || reading.windows.some((w) => w.resetAt <= now)) return null;
  const windows = reading.windows.map((w) => ({ percent: Math.floor(w.usedPercent), label: windowLabel(w.minutes) }));
  const fuller = reading.windows.length > 0 ? reading.windows.reduce((a, b) => (b.usedPercent >= a.usedPercent ? b : a)) : null;
  const credits = creditText(reading.credits);
  const resetCredits = reading.resetCredits ? `${reading.resetCredits} ${reading.resetCredits === 1 ? "reset" : "resets"}` : null;
  if (windows.length === 0 && !credits && !resetCredits) return null;
  return { windows, reset: fuller ? resetClock(fuller.resetAt) : null, credits, resetCredits };
}

/** The status text. A failed reading, or one older than a window's reset, is `codex ?`, never an old number. */
export function formatPlanUsage(reading: PlanUsageReading, now: number): string {
  const p = planUsageParts(reading, now);
  if (!p) return UNKNOWN_TEXT;
  const parts: string[] = [];
  if (p.windows.length > 0) parts.push(p.windows.map((w) => `${w.percent}% ${w.label}`).join(" / "));
  if (p.reset) parts.push(`resets ${p.reset}`);
  if (p.credits) parts.push(p.credits);
  if (p.resetCredits) parts.push(p.resetCredits);
  return `codex ${parts.join(" · ")}`;
}
