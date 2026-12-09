// Canonical `[guard:<id>] ` prefix helper for loop-guard block/deny reasons.
// Keeps the closed loop-guard ID allowlist in one place and preserves any inner
// `[guard:<id>] ` tag emitted by a delegated guard or external hook script.

export type LoopGuardId = "loop-lane" | "loop-root" | "loop-hook" | "loop-rule";

const GUARD_TAG_PREFIX_RE = /^\[guard:[a-z0-9-]+\] /;

/** Prepend `[guard:<id>] ` to a block/deny reason unless it already starts with a canonical `[guard:<id>] ` tag. */
export function prefixGuardReason(id: LoopGuardId, reason: string | undefined): string {
  const text = reason ?? "";
  if (GUARD_TAG_PREFIX_RE.test(text)) return text;
  return `[guard:${id}] ${text}`;
}

/** Strip a leading canonical `[guard:<id>] ` tag before embedding a sub-reason inside a wrapper message. */
export function stripGuardPrefix(reason: string): string {
  return reason.replace(GUARD_TAG_PREFIX_RE, "");
}

/** Return a `{ block: true, reason }` verdict tagged with `[guard:<id>] ` without double-wrapping. */
export function guardBlock(id: LoopGuardId, reason: string | undefined): { block: true; reason: string } {
  return { block: true, reason: prefixGuardReason(id, reason) };
}
