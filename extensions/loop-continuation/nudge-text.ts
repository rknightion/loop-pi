import type { NudgeReason } from "./state.ts";

export const NUDGE_TEXT = [
  "## Turn endings",
  "",
  "Keep working until closeout, a deliberate pause or a wait. A running lane, watch_start watcher",
  "or wake_at timer will wake you. No status line is needed. Use PAUSED: <reason> for a deliberate",
  "pause. Launch each lane as its own subagent call.",
].join("\n");

/** Sent when no lane is live and nothing is armed to wake the session. It never leads with an owner
 *  control phrase: the root decides from the board whether work remains (contract sections 2, 12). */
export const IDLE_TEXT = [
  "## No lane is live and nothing will wake this session",
  "",
  "Dispatch the next ready task within your authority. If none remains in scope, run the closeout",
  "sweep and write the closeout file. For a deliberate pause use PAUSED: <reason>.",
].join("\n");

export const EXPIRED_PARK_NOTE = [
  "## A time-gated park deadline has passed",
  "",
  "Reevaluate the recorded evidence-later park now. Its clock is a wake source, not permission to",
  "bypass evidence or authority: resume work if its condition is satisfied, otherwise record a fresh",
  "condition and deadline or PAUSED reason. Do not close out merely because the task is parked.",
].join("\n");

/** The nudge message body for a given nudge reason. */
export function nudgeTextFor(reason: NudgeReason): string {
  if (reason === "idle") return IDLE_TEXT;
  if (reason === "expired-park") return `${EXPIRED_PARK_NOTE}\n\n${NUDGE_TEXT}`;
  return NUDGE_TEXT;
}
