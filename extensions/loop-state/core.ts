// Pure helpers for the loop-state extension: brief header parsing, lane-return parsing, and the
// state log path. No pi imports, so they are unit-testable on their own.

import { isAbsolute } from "node:path";

export interface Brief {
  lane: string;
  task: string;
  tier: "routine" | "guarded";
  deadline?: string;
  surface?: string;
  /** Explicit constituent task ids for a batch review, never inferred from prose. */
  tasks?: string[];
}

const HEADER_RE = /^Lane:\s*(\S+?)\s*·\s*Task:\s*(\S+?)(?:\s*\([^·]*\))?\s*·\s*Tier:\s*(routine|guarded)\b/;

/** The exact first line of a lane brief, for refusals that must name it. */
export const BRIEF_HEADER_FORM = "Lane: <id> · Task: <ID> (<title>) · Tier: routine|guarded";

/** The brief's first non-empty line is `Lane: <id> · Task: <id> [(<title>)] · Tier: routine|guarded`. */
export function parseBrief(text: unknown): Brief | null {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/);
  const first = lines.find((line) => line.trim() !== "");
  if (first === undefined) return null;
  const m = HEADER_RE.exec(first.trim());
  if (!m) return null;
  const brief: Brief = { lane: m[1], task: m[2], tier: m[3] as Brief["tier"] };
  const deadline = lines.map((l) => /^Deadline:\s*(\S+)\s*$/.exec(l.trim())).find((x) => x !== null);
  if (deadline) brief.deadline = deadline[1];
  const surface = lines.map((l) => /^Surface:\s*(\S+)\s*$/.exec(l.trim())).find((match) => match !== null);
  if (surface) brief.surface = surface[1];
  const tasks = lines.map((line) => /^Tasks:\s*(.+)\s*$/.exec(line.trim())).find((match) => match !== null);
  if (tasks) {
    const ids = tasks[1].split(",").map((id) => id.trim());
    if (ids.every((id) => /^\S+$/.test(id))) brief.tasks = [...new Set(ids)];
  }
  return brief;
}

/** Frozen v3 seam S3: `closeout-<name>.md` becomes `state-<name>.jsonl` in the same directory. Null
 *  for any other name, including a `report-<name>.md`. */
export function deriveLogPath(closeoutPath: string): string | null {
  const slash = closeoutPath.lastIndexOf("/");
  const dir = slash >= 0 ? closeoutPath.slice(0, slash + 1) : "";
  const base = closeoutPath.slice(slash + 1);
  const m = /^closeout-(.+)\.md$/.exec(base);
  return m ? `${dir}state-${m[1]}.jsonl` : null;
}

/** The run id in pi-subagents' launch result text, `Async: <agent> [<id>]`. */
export function runIdFromText(text: string): string | null {
  const m = /Async[^:\n]*:[^\[\n]*\[([^\]\s]+)\]/.exec(text);
  return m ? m[1] : null;
}

const STATUSES = new Set(["complete", "candidate", "partial", "blocked", "failed"]);
const VERDICTS = new Set(["PASS", "FAIL"]);

export function isLaneReturnStatus(value: unknown): value is string {
  return typeof value === "string" && STATUSES.has(value);
}

export function isReviewVerdict(value: unknown): value is "PASS" | "FAIL" {
  return typeof value === "string" && VERDICTS.has(value);
}

function proseReviewVerdict(text: string): "PASS" | "FAIL" | null {
  const re = /```lane-return[^\n]*\n[\s\S]*?```/g;
  let after = text;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    after = text.slice(m.index + m[0].length);
  }
  const lines = after.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const candidate of [lines[0], lines.at(-1)]) {
    if (candidate === "PASS" || candidate === "FAIL") return candidate;
  }
  return null;
}

/** For a reviewer, `status` says whether the review finished; `verdict` (PASS or FAIL) is separate. */
export function normalizeReviewerBlock(block: Record<string, unknown> | null, text: string): Record<string, unknown> | null {
  if (!block) return block;
  if (block.verdict !== undefined && block.verdict !== null) {
    if (isReviewVerdict(block.verdict) && block.status === "failed") {
      return { ...block, status: "complete" };
    }
    return block;
  }
  if (typeof block.status === "string") {
    const upper = block.status.toUpperCase();
    if (isReviewVerdict(upper)) return { ...block, status: "complete", verdict: upper };
  }
  const verdict = proseReviewVerdict(text);
  if (!verdict) return block;
  if (block.status === "failed" || block.status === "complete") {
    return { ...block, status: "complete", verdict };
  }
  return { ...block, verdict };
}

/** The last ```lane-return block that holds a JSON object: v3 (lane.md), v2, or legacy without `v`. */
export function parseLaneReturn(text: string): Record<string, unknown> | null {
  const re = /```lane-return[^\n]*\n([\s\S]*?)```/g;
  let last: Record<string, unknown> | null = null;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    try {
      const parsed: unknown = JSON.parse(m[1]);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const v = (parsed as Record<string, unknown>).v;
        if (v === undefined || v === 2 || v === 3) last = parsed as Record<string, unknown>;
      }
    } catch {
      // A malformed block is ignored; the notify status stands.
    }
  }
  return last;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";

/** True when pi-subagents reports the run failed, timed out or ended mid-reply (async-complete payload). */
export function runFailed(data: Record<string, unknown>): boolean {
  const first = Array.isArray(data.results) ? (data.results[0] as Record<string, unknown> | undefined) : undefined;
  return data.success === false || first?.success === false || first?.timedOut === true || first?.outputPartial === true;
}

/** A failed run's block is evidence only: never complete. Its `landed` claim is kept, so the digest never
 *  re-admits a task whose lane may already have pushed. */
export function failedRunBlock(block: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!block) return block;
  return { ...block, status: block.status === "complete" || block.status === "candidate" ? "failed" : block.status };
}

/** The `return` event for a finished run. The status is the block's: a run with no block, or with
 *  a block whose status is not recognised, is `failed` whatever pi-subagents reported, as the
 *  root reads it. Fields of a block that do not fit the schema are dropped. */
export function returnEvent(lane: string, run: string, block: Record<string, unknown> | null, artifact?: string | null): Record<string, unknown> {
  const ev: Record<string, unknown> = { ev: "return", lane, run };
  const fromBlock = block && isLaneReturnStatus(block.status) ? block.status : null;
  ev.status = fromBlock ?? "failed";
  if (typeof artifact === "string" && isAbsolute(artifact) && !artifact.includes("\0")) ev.artifact = artifact;
  if (!block) return ev;
  if (isReviewVerdict(block.verdict)) ev.verdict = block.verdict;
  if (block.sha === null || isStr(block.sha)) ev.sha = block.sha;
  if (typeof block.landed === "boolean") ev.landed = block.landed;
  if (isStr(block.check)) ev.check = block.check;
  if (block.exit === null || isInt(block.exit)) ev.exit = block.exit;
  if (block.ci === null || isStr(block.ci)) ev.ci = block.ci;
  else if (isInt(block.ci)) ev.ci = String(block.ci);
  if (isStr(block.base)) ev.base = block.base;
  if (Array.isArray(block.questions) && block.questions.every((q) => typeof q === "string")) {
    ev.questions = block.questions;
  }
  return ev;
}
