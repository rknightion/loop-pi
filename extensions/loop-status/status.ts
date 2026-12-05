// Pure formatting for the root status line. No pi imports, so it is unit-testable on its own.

export interface StatusInput {
  /** Async lanes this session launched that have not completed. */
  lanes: number;
  /** The goal's slot cap (`concurrency:`), or null/absent when unknown: shows as `N/cap lanes`. */
  laneCap?: number | null;
  /** Cost of this session's lane usage entries, in dollars; shown as `lanes $0.12` only when above 0. */
  laneCost?: number;
  /** Live runs below those lanes (a lane's own children), shown beside the lane count when any. */
  nested?: number;
  /** Armed loop-wait timers, or null when loop-wait did not reply. */
  timers: { at: string }[] | null;
  /** Active loop-wait watchers, or null when loop-wait did not reply. */
  watchers: { deadline?: string }[] | null;
  /** Nudges sent in the current unbroken continuation chain, or null when no state is recorded. */
  nudges: number | null;
  /** The continuation chain's cap. */
  maxNudges: number;
  /** Epoch ms of the last recorded heartbeat, or null when none is readable. */
  heartbeatAt: number | null;
  /** The root model-time segment (modeltime.ts `formatModelTime`), or null/absent when there is nothing to show. */
  modelTime?: string | null;
  now: number;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `45s`, `7m`, `2h05m`: the age as of `now`, never negative. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** Local `HH:MM`. */
export function clock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** The earliest valid deadline across timers and watchers, as epoch ms, or null. */
export function nextDeadline(timers: { at: string }[] | null, watchers: { deadline?: string }[] | null): number | null {
  let next: number | null = null;
  for (const raw of [...(timers ?? []).map((t) => t.at), ...(watchers ?? []).map((w) => w.deadline)]) {
    const ms = typeof raw === "string" ? Date.parse(raw) : NaN;
    if (Number.isFinite(ms) && (next === null || ms < next)) next = ms;
  }
  return next;
}

export function formatStatus(input: StatusInput): string {
  const cap = input.laneCap;
  const parts = [typeof cap === "number" && Number.isInteger(cap) && cap >= 1 ? `${input.lanes}/${cap} lanes` : plural(input.lanes, "lane")];
  if (input.nested) parts[0] += ` (+${input.nested} nested)`;
  if (input.laneCost !== undefined && input.laneCost > 0) parts.push(`lanes ${input.laneCost < 0.01 ? "<$0.01" : `$${input.laneCost.toFixed(2)}`}`);
  parts.push(input.timers === null ? "timers ?" : plural(input.timers.length, "timer"));
  parts.push(input.watchers === null ? "watchers ?" : plural(input.watchers.length, "watcher"));
  const next = nextDeadline(input.timers, input.watchers);
  if (next !== null) parts.push(`next ${clock(next)}`);
  if (input.modelTime) parts.push(input.modelTime);
  parts.push(`nudge ${input.nudges ?? 0}/${input.maxNudges}`);
  parts.push(input.heartbeatAt === null ? "hb -" : `hb ${formatAge(input.now - input.heartbeatAt)} ago`);
  return `loop: ${parts.join(" · ")}`;
}
