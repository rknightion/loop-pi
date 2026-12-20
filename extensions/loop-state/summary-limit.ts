// pi's update prompt keeps everything in the previous compaction summary, so in a long loop run the
// summary, and the time each compaction takes, only grow. Above the limit, loop-state has pi's own
// compact() rewrite the whole summary, with one added instruction.
import { dirname } from "node:path";
import { compact, type CompactionResult, type ExtensionContext, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

export const SUMMARY_LIMIT_CHARS = 40_000;
/** pi's default retry settings, which an extension cannot read: a dropped stream must not cost the limit. */
const RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 2_000 };

function limitInstruction(stateLog: string): string {
  return `This overrides the rule to preserve all existing information: rewrite the whole summary in at most 40,000 characters. Drop finished work and superseded detail, keep what is still open, and point to the files in the run folder ${dirname(stateLog)} (state log ${stateLog}) for detail.`;
}

/** Undefined with no model selected, which leaves the compaction to pi. Throws when the request fails. */
export async function compactWithinLimit(event: SessionBeforeCompactEvent, ctx: ExtensionContext, stateLog: string): Promise<CompactionResult | undefined> {
  if (!ctx.model) return undefined;
  const { preparation, signal } = event;
  // compact() summarises a split turn's prefix apart, and with no other new history keeps the previous
  // summary verbatim. Fold the prefix in, so one request rewrites all of it.
  const whole = preparation.isSplitTurn
    ? { ...preparation, messagesToSummarize: [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages], turnPrefixMessages: [], isSplitTurn: false }
    : preparation;
  const instructions = [event.customInstructions, limitInstruction(stateLog)].filter(Boolean).join("\n\n");
  // No key or headers: the registry resolves the session's credentials per request, as pi's own stream does.
  return compact(whole, ctx.model, undefined, undefined, instructions, signal, ctx.thinkingLevel,
    (model, context, options) => ctx.modelRegistry.streamSimple(model, context, options), undefined, RETRY);
}
