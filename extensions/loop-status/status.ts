// Pure formatting for the root's loop panel (SEAMS.md "Loop status line"). No pi imports, so it is
// unit-testable on its own. A panel is a few labelled lines of toned spans: the TUI colours each tone
// from the theme, RPC and tests read the plain text.
import { ROOT_MODEL_TIME_NOTICE_SHARE, type ModelTime } from "./modeltime.ts";
import type { PlanUsageParts } from "../plan-usage/usage.ts";

export type Tone = "text" | "dim" | "accent" | "success" | "warning" | "error";
export interface Span { text: string; tone: Tone }
export interface PanelLine { label: string; spans: Span[] }

/** What the loop is doing, from the root's own run state and its loop facts (`loopState` below). */
export type LoopState =
  | { kind: "working" }
  | { kind: "waiting" }
  | { kind: "retrying"; at: number }
  | { kind: "owner" }
  | { kind: "closed" }
  | { kind: "none" };

export interface LaneInfo { agent: string | null; startedAt: number | null }

/** What the root's loop is waiting on, read whenever the panel is rebuilt. */
export interface LoopFacts {
  /** A launch is armed in this session (loop-continuation answered a `reportPath`). */
  armed: boolean;
  /** The launch's closeout report counts: the loop is finished. */
  closed: boolean;
  /** This session's live async lanes. */
  lanes: number;
  /** Live runs below those lanes. */
  nested: number;
  timers: { at: string }[] | null;
  watchers: { deadline?: string }[] | null;
  /** Epoch ms of loop-continuation's pending automatic resume, or null. */
  resumeDueAt: number | null;
  /** Pending owner question summary from loop-questions:query, or null/absent when none. */
  pendingQuestion?: { count: number; headline: string } | null;
}

/** How long after a due automatic resume the loop still counts as retrying; a resume due longer ago than this is stale. */
export const RESUME_RECHECK_GRACE_MS = 5_000;

/** One line naming what the loop waits on, or null when it waits on nothing. */
export function waitingNote(facts: LoopFacts): string | null {
  const parts: string[] = [];
  if (facts.lanes > 0) parts.push(plural(facts.lanes, "lane") + (facts.nested > 0 ? ` (+${facts.nested} nested)` : ""));
  else if (facts.nested > 0) parts.push(plural(facts.nested, "nested run"));
  if (facts.timers?.length) parts.push(plural(facts.timers.length, "timer"));
  if (facts.watchers?.length) parts.push(plural(facts.watchers.length, "watcher"));
  if (parts.length === 0) return null;
  const next = nextDeadline(facts.timers, facts.watchers);
  return `Loop waiting on ${parts.join(", ")}${next === null ? "" : `, next ${clock(next)}`}`;
}

/** A resume loop-continuation still means to send, as epoch ms, or null. */
function liveResume(facts: LoopFacts): number | null {
  const due = facts.resumeDueAt;
  return due !== null && due + RESUME_RECHECK_GRACE_MS > Date.now() ? due : null;
}

/**
 * What the panel says the loop is doing. A running root is working; a resting armed loop is retrying
 * when loop-continuation still means to resume it, waiting when it waits on something, and otherwise
 * needs the owner.
 */
export function loopState(facts: LoopFacts, running: boolean): LoopState {
  if (facts.armed && facts.closed) return { kind: "closed" };
  if (running) return { kind: "working" };
  if (!facts.armed) return { kind: "none" };
  const due = liveResume(facts);
  if (due !== null) return { kind: "retrying", at: due };
  return waitingNote(facts) ? { kind: "waiting" } : { kind: "owner" };
}

export interface PanelInput {
  state: LoopState;
  /** This session's live async lanes, oldest first. */
  lanes: LaneInfo[];
  /** The goal's slot cap (`concurrency:`), or null/absent when unknown: shows as `N/cap`. */
  laneCap?: number | null;
  /** Live runs below those lanes (a lane's own children). */
  nested?: number;
  /** Cost of this session's lane usage entries, in dollars; shown only when above 0. */
  laneCost?: number;
  /** Armed loop-wait timers, or null when loop-wait did not reply. */
  timers: { at: string }[] | null;
  /** Active loop-wait watchers, or null when loop-wait did not reply. */
  watchers: { deadline?: string }[] | null;
  /** Nudges sent in the current unbroken continuation chain, or null when no state is recorded. */
  nudges: number | null;
  maxNudges: number;
  /** Epoch ms of the last recorded heartbeat, or null when none is readable. */
  heartbeatAt: number | null;
  /** The root's active model id (e.g. `gpt-6.2-sol`), or null/absent when unknown. */
  model?: string | null;
  /** The root's active thinking level (e.g. `high`), or null/absent when unknown. */
  effort?: string | null;
  /** The root's model-time share (modeltime.ts); absent or `none` shows nothing. */
  modelTime?: ModelTime;
  /** The speed extension's tiers, short names, or null/absent when it shows none. */
  speed?: { root: string; lanes: string } | null;
  /** plan-usage's reading: absent when it is off, null when it shows `codex ?`. */
  plan?: PlanUsageParts | null;
  now: number;
}

/** Lanes named on the lanes line before the rest are counted as `+N more`. */
export const MAX_NAMED_LANES = 3;
/** Plan window percentages at or above these show as a warning, then an error. */
export const PLAN_WARN_PERCENT = 75;
export const PLAN_ERROR_PERCENT = 90;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const span = (text: string, tone: Tone = "text"): Span => ({ text, tone });
const SEP = span(" · ", "dim");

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

function stateSpan(state: LoopState): Span {
  switch (state.kind) {
    case "working": return span("● working", "accent");
    case "waiting": return span("◐ waiting", "success");
    case "retrying": return span(`↻ retrying at ${clock(state.at)}`, "warning");
    case "owner": return span("■ needs you", "error");
    case "closed": return span("✓ closed", "dim");
    case "none": return span("○ no loop", "dim");
  }
}

function countSpan(list: unknown[] | null, word: string): Span {
  if (list === null) return span(`${word}s ?`, "warning");
  return span(plural(list.length, word), list.length ? "text" : "dim");
}

function loopLine(input: PanelInput): Span[][] {
  const parts: Span[][] = [[stateSpan(input.state)], [countSpan(input.timers, "timer")], [countSpan(input.watchers, "watcher")]];
  const next = nextDeadline(input.timers, input.watchers);
  if (next !== null) parts.push([span(`next ${clock(next)}`), span(` (in ${formatAge(next - input.now)})`, "dim")]);
  return parts;
}

function lanesLine(input: PanelInput): Span[][] {
  const cap = input.laneCap;
  const n = input.lanes.length;
  const capped = typeof cap === "number" && Number.isInteger(cap) && cap >= 1;
  const parts: Span[][] = [[span(capped ? `${n}/${cap}` : plural(n, "lane"), n ? "text" : "dim")]];
  for (const lane of input.lanes.slice(0, MAX_NAMED_LANES)) {
    const age = lane.startedAt === null ? [] : [span(` ${formatAge(input.now - lane.startedAt)}`, "dim")];
    parts.push([span(lane.agent ?? "subagent"), ...age]);
  }
  if (n > MAX_NAMED_LANES) parts.push([span(`+${n - MAX_NAMED_LANES} more`, "dim")]);
  if (input.nested) parts.push([span(`+${input.nested} nested`)]);
  if (input.laneCost !== undefined && input.laneCost > 0) {
    parts.push([span(input.laneCost < 0.01 ? "<$0.01" : `$${input.laneCost.toFixed(2)}`), span(" spent", "dim")]);
  }
  return parts;
}

const tierTone = (tier: string): Tone => (tier === "std" ? "dim" : "warning");

function rootLine(input: PanelInput): Span[][] {
  const parts: Span[][] = [];
  if (input.model || input.effort) {
    const route: Span[] = [];
    if (input.model) route.push(span(input.model));
    if (input.model && input.effort) route.push(SEP);
    if (input.effort) route.push(span(input.effort), span(input.effort === "persistent" ? " (/effort)" : " (/effort, Shift+Tab)", "dim"));
    parts.push(route);
  }
  const time = input.modelTime;
  if (time?.state === "unknown") parts.push([span("model ?", "warning")]);
  if (time?.state === "known") {
    parts.push([span("model "), span(`${Math.round(time.share * 100)}%`, time.share > ROOT_MODEL_TIME_NOTICE_SHARE ? "warning" : "text"), span(` of ${formatAge(time.wallMs)}`, "dim")]);
  }
  const nudges = input.nudges ?? 0;
  parts.push([span(`nudge ${nudges}/${input.maxNudges}`, nudges >= input.maxNudges ? "error" : nudges > 0 ? "warning" : "dim")]);
  parts.push([span(input.heartbeatAt === null ? "hb -" : `hb ${formatAge(input.now - input.heartbeatAt)} ago`, "dim")]);
  if (input.speed) {
    parts.push([span("speed ", "dim"), span(input.speed.root, tierTone(input.speed.root)), span(" · lanes ", "dim"), span(input.speed.lanes, tierTone(input.speed.lanes))]);
  }
  return parts;
}

const planTone = (percent: number): Tone => (percent >= PLAN_ERROR_PERCENT ? "error" : percent >= PLAN_WARN_PERCENT ? "warning" : "success");

function planLine(plan: PlanUsageParts | null): Span[][] {
  if (!plan) return [[span("codex ?", "warning")]];
  const parts: Span[][] = [];
  if (plan.windows.length) {
    parts.push(plan.windows.flatMap((w, i) => [...(i ? [span(" / ", "dim")] : []), span(`${w.percent}%`, planTone(w.percent)), span(` ${w.label}`, "dim")]));
  }
  if (plan.reset) parts.push([span("resets ", "dim"), span(plan.reset)]);
  if (plan.credits) parts.push([span(plan.credits)]);
  if (plan.resetCredits) parts.push([span(plan.resetCredits, "dim")]);
  return parts;
}

const joinParts = (parts: Span[][]): Span[] => parts.flatMap((p, i) => (i ? [SEP, ...p] : p));

/** The panel: `loop`, `lanes` and `root` always, `plan` when plan-usage answers. */
export function formatPanel(input: PanelInput): PanelLine[] {
  const lines: PanelLine[] = [
    { label: "loop", spans: joinParts(loopLine(input)) },
    { label: "lanes", spans: joinParts(lanesLine(input)) },
    { label: "root", spans: joinParts(rootLine(input)) },
  ];
  if (input.plan !== undefined) lines.push({ label: "plan", spans: joinParts(planLine(input.plan)) });
  return lines;
}

const LABEL_WIDTH = 6;

/** Each line as `label  text`, tones dropped: what RPC clients and tests read. */
export function plainPanel(lines: PanelLine[]): string[] {
  return lines.map((l) => l.label.padEnd(LABEL_WIDTH) + l.spans.map((s) => s.text).join(""));
}

/** Each line coloured: the label in the accent tone, each span in its own. */
export function styledPanel(lines: PanelLine[], fg: (tone: Tone, text: string) => string): string[] {
  return lines.map((l) => fg("accent", l.label.padEnd(LABEL_WIDTH)) + l.spans.map((s) => fg(s.tone, s.text)).join(""));
}
