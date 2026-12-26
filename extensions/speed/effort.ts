// The root's reasoning effort (SEAMS.md "Root effort"): a pi thinking level, or persistent reasoning, which
// pi 1.12.0 has no level for. The owner's choice is kept in `<run dir>/effort.json` so a restarted root keeps it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max", "persistent"] as const;
export type Effort = (typeof EFFORTS)[number];
export const EFFORT_FILE = "effort.json";

export const EFFORT_LABELS: Record<Effort, string> = {
  low: "Low (quickest)",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high (what Codex Ultra sends for Astra; the loop already delegates)",
  max: "Max (deepest fixed effort)",
  persistent: "Persistent (keeps iterating on its own, can use many more tokens)",
};

/** Only this model takes persistent reasoning. */
export const takesPersistent = (model: unknown): boolean => model === "gpt-6.3-astra" || model === "openai/gpt-6.3-astra";

/** The choices for a model: its thinking levels, plus persistent where the model takes it. */
export function effortsFor(model: { id?: string; thinkingLevelMap?: Partial<Record<string, string | null>> } | undefined): Effort[] {
  const map = model?.thinkingLevelMap;
  return EFFORTS.filter((e) => {
    if (e === "persistent") return takesPersistent(model?.id);
    // pi's rule: xhigh and max exist only when mapped; the others unless mapped to null.
    return e === "xhigh" || e === "max" ? typeof map?.[e] === "string" : map?.[e] !== null;
  });
}

/** An effort from what the owner typed. Codex's `ultra` is Extra high plus delegation, so it means `xhigh`. */
export function parseEffort(raw: unknown): Effort | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return EFFORTS.find((e) => e === (value === "ultra" ? "xhigh" : value));
}

/** The payload asking for persistent reasoning (`effort: "disabled"` on the wire, as Codex sends it),
 *  or undefined (unchanged) for a model without it or a payload with no reasoning settings. */
export function withPersistent(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const body = payload as Record<string, unknown>;
  if (!takesPersistent(body.model) || !body.reasoning || typeof body.reasoning !== "object") return undefined;
  return { ...body, reasoning: { ...body.reasoning, effort: "disabled" } };
}

/** Persistent reasoning relies on instructions as well as the wire value. These keep the run's own rules in charge. */
export const PERSISTENT_PROMPT = `## Persistent mode

The owner chose persistent reasoning for this root. Keep advancing the run until its goal or a stop condition
is met: after each result take the next in-scope step instead of stopping at the first good answer, follow
long operations through to their end, and verify outcomes. The run's protocol, scope, limits and approvals
still decide what is allowed and when to stop; add no work outside them. Wait the way this home does, by
ending the turn with a lane, watcher or timer armed, never by sleeping inside a turn.`;

/** The run's saved effort, or undefined when there is no run dir, no file or it does not parse. */
export function readEffort(runDir: string | undefined): Effort | undefined {
  if (!runDir) return undefined;
  try {
    return parseEffort((JSON.parse(readFileSync(join(runDir, EFFORT_FILE), "utf8")) as { effort?: unknown } | null)?.effort);
  } catch {
    return undefined;
  }
}

/** Replace the run's saved effort atomically. */
export function writeEffort(runDir: string, effort: Effort, now = Date.now()): void {
  mkdirSync(runDir, { recursive: true });
  const tmp = join(runDir, `.${EFFORT_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ effort, at: new Date(now).toISOString() }) + "\n");
  renameSync(tmp, join(runDir, EFFORT_FILE));
}
