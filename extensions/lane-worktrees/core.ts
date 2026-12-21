// Pure helpers for lane-worktrees (frozen seam S9). No pi imports.

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { BRIEF_HEADER_FORM, parseBrief } from "../loop-state/core.ts";

export const STATE_CUSTOM_TYPE = "lane-worktrees-state";

export interface LaneBrief {
  lane: string;
  task: string;
  landing: string;
}

const LANDING_RE = /^Landing:\s*(returns candidate|returns diagnosis|pushes branch \S+|lands-after-green)\s*$/m;
const LANDING_LINE_RE = /^Landing:.*$/m;
const LANE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Every refusal about the brief or the checkout starts with this, so a root does not read it as a permission block. */
export const BRIEF_REFUSAL_PREFIX =
  "Not launched: the brief or checkout needs correcting. This is not a permission block. Fix it and relaunch the same lane.";

/** A brief or checkout refusal: the fixed opening, then the specific reason and remedy. */
export function briefRefusal(detail: string): string {
  return `${BRIEF_REFUSAL_PREFIX} ${detail}`;
}

/** The `Landing:` lines the extension accepts, each alone on its line, with nothing after it. */
const LANDING_FORMS =
  "`Landing: returns candidate`, `Landing: returns diagnosis` (a read-only diagnosis that returns findings, no change to land), " +
  "`Landing: pushes branch <name>` or `Landing: lands-after-green`";

/** What is wrong with the brief's own `Landing:` line, cut to a readable length; "" when it is accepted. */
function landingGot(task: unknown): string {
  if (typeof task !== "string" || LANDING_RE.test(task)) return "";
  const line = LANDING_LINE_RE.exec(task)?.[0].trim() ?? "";
  if (!line) return " The brief has no `Landing:` line.";
  return ` The brief's line was \`${line.length > 100 ? `${line.slice(0, 100)}...` : line}\`; put nothing after the form on that line.`;
}

/** A brief whose header names the lane and task and whose `Landing:` is a candidate or a branch. */
export function parseLaneBrief(task: unknown): LaneBrief | null {
  const brief = parseBrief(task);
  if (!brief || typeof task !== "string") return null;
  const landing = LANDING_RE.exec(task);
  if (!landing) return null;
  return { lane: brief.lane, task: brief.task, landing: landing[1] };
}

/** Agents whose governed launches write code and so must run in a retained lane tree. */
export const IMPLEMENTATION_AGENTS: ReadonlySet<string> = new Set(["worker", "composer", "senior", "senior-escalation"]);

/** The refusal for a governed implementation launch that would not run in a retained lane tree. */
export function unretainedLaneReason(agent: string, lane: string, task?: unknown): string {
  return briefRefusal(
    `lane-worktrees: governed ${agent} lane '${lane}' would not run in a retained lane worktree, so it would share the root checkout ` +
    "(or a package worktree deleted when it finishes) and its gate cannot run from its own tree. Launch it as " +
    "`subagent {agent, task, worktree: true}` with one of these lines on its own in the brief: " + LANDING_FORMS + ". " +
    "Or pass an explicit `cwd` inside this lane's own retained worktree (same lane id and task); a `cwd` inside another lane's tree does not count. " +
    "Scout and reviewer lanes need neither." + (task === undefined ? "" : landingGot(task)),
  );
}

/** The refusal for an implementation launch that asks for its own worktree but whose header cannot be read. */
export function unreadableHeaderReason(agent: string, task: unknown): string {
  const first = typeof task === "string" ? (task.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "") : "";
  const seen = first.length > 100 ? `${first.slice(0, 100)}...` : first;
  return briefRefusal(
    `lane-worktrees: the brief header of this ${agent} launch cannot be read, so its worktree would not be retained and would be deleted ` +
    `when the lane returns. The first non-empty line of \`task\` must be exactly \`${BRIEF_HEADER_FORM}\`: the \`Lane:\` line comes first, ` +
    "Tier is only `routine` or `guarded`, ids have no spaces and the `(<title>)` is optional. Put one of these on a later line, alone: " + LANDING_FORMS + ". " +
    `Got: \`${seen}\`. Relaunch with the header corrected.`,
  );
}

/** A lane id that is one safe path component and one git ref component. */
export function safeLaneId(id: string): boolean {
  return LANE_ID_RE.test(id) && !id.includes("..") && !id.endsWith(".lock") && !id.endsWith(".");
}

/** Opaque stable allocation labels; neither private brief text nor labels appear in Git refs. */
function opaque(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** Pinned pi-subagents uses lane.key before task text for native worktree naming. */
export function nativeLaneKey(runDir: string, lane: string, task: string): string {
  return `r${opaque(resolve(runDir))}l${opaque(JSON.stringify([lane, task]))}`;
}

export function laneBranch(runDir: string, lane: string, allocation = ""): string {
  return `loop/r${opaque(resolve(runDir))}/l${opaque(allocation ? JSON.stringify([lane, allocation]) : lane)}`;
}

export function lanePath(runDir: string, lane: string, allocation = ""): string {
  return join(runDir, "worktrees", `l${opaque(allocation ? JSON.stringify([lane, allocation]) : lane)}`);
}

/** Root `land` and `park` events after `afterSeq` in a state log's text, with the highest seq seen. */
export function landParkEvents(logText: string, afterSeq: number): { events: { ev: "land" | "park"; task: string; seq: number }[]; maxSeq: number } {
  const events: { ev: "land" | "park"; task: string; seq: number }[] = [];
  let maxSeq = afterSeq;
  for (const line of logText.split("\n")) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const seq = typeof e.seq === "number" ? e.seq : 0;
    if (seq > maxSeq) maxSeq = seq;
    if (seq <= afterSeq || e.by !== "root") continue;
    if ((e.ev === "land" || e.ev === "park") && typeof e.task === "string") events.push({ ev: e.ev, task: e.task, seq });
  }
  return { events, maxSeq };
}

/** The run id of an async `subagent` launch from its tool result (`details.runId`, `details.asyncId`, or the text). */
export function launchedRunId(result: unknown): string | undefined {
  const r = result as { details?: { runId?: unknown; asyncId?: unknown }; content?: { text?: unknown }[] } | undefined;
  if (typeof r?.details?.runId === "string" && r.details.runId) return r.details.runId;
  if (typeof r?.details?.asyncId === "string" && r.details.asyncId) return r.details.asyncId;
  for (const part of r?.content ?? []) {
    const m = typeof part?.text === "string" ? /Async[^:\n]*:[^[\n]*\[([^\]\s]+)\]/.exec(part.text) : null;
    if (m) return m[1];
  }
  return undefined;
}
