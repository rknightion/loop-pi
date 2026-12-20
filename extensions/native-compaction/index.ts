// Native OpenAI compaction (SEAMS.md "Native compaction"). OpenAI compacts the history pi would have
// summarised and returns an encrypted checkpoint. The checkpoint is kept in the compaction entry's
// details, a short marker stands in for pi's summary, and every later request sends the checkpoint
// where the marker is. Installed by loop-state (root) and loop-guard/lane.ts (children).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { convertToLlm, getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import { type Tier, withTier } from "../speed/tier.ts";

const DETAILS_KIND = "loop-pi-native-compaction";
const MARKER = "[loop-pi native checkpoint ";
const ATTEMPTS = 3;
/** Codex's budget for the user messages it keeps word for word beside a checkpoint: 64,000 tokens, at about four characters each. */
const RETAINED_CHARS = 64_000 * 4;

type Item = Record<string, unknown>;
type Body = Record<string, unknown> & { input: Item[] };
interface Checkpoint {
  kind: typeof DETAILS_KIND;
  v: 1;
  model: string;
  item: Item;
  /** The user's own messages from before the checkpoint, oldest first, sent ahead of it. */
  retained: Item[];
}

/** `loopPi.nativeCompaction: {enabled}` from a home's settings; on unless `enabled` is exactly false. */
export function nativeCompactionEnabled(settings: unknown): boolean {
  const loopPi = (settings as { loopPi?: { nativeCompaction?: { enabled?: unknown } } } | null)?.loopPi;
  return loopPi?.nativeCompaction?.enabled !== false;
}

function enabled(): boolean {
  try {
    return nativeCompactionEnabled(JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")));
  } catch {
    return nativeCompactionEnabled({});
  }
}

const markerFor = (id: string) =>
  `${MARKER}${id}] The earlier conversation is in an encrypted OpenAI checkpoint, sent to the model in place of this note. If you are reading this note as part of the conversation, the checkpoint was not sent: recover from the run folder's files and the state log.`;

/** Sent just before the trigger: unprompted, checkpoints lost ids, issue numbers and reasons that later work needed. */
const KEEP_PROMPT =
  "The context is about to be compacted, and the compacted state is all you will have of this conversation. Carry forward, from this stretch and from any earlier compacted state: the user's instructions and limits; each decision with its reason; causes found and approaches ruled out; open, parked and waiting work with its next step and owner; and the exact ids, issue and pull request numbers, full commit hashes, versions, paths and error text that later work may need. Keep exact values exact, tie each to what it belongs to, and drop routine status and superseded detail first.";

const RECOVERY_PROMPT =
  "Write a handover of this whole conversation, including everything from before its start that you still have, for a model that will continue the work without seeing any of it. Give the goal, constraints and the user's own instructions word for word where they matter, decisions and their reasons, what is done, what is in progress, the next steps, and exact paths, ids, numbers and errors still needed. Use at most 40,000 characters. Do not call tools and do not continue the work.";

/** Follows the checkpoint, so the model knows its exact values may be incomplete. */
const COMPACTED_NOTE =
  "<loop_pi_notice>The conversation before this point was compacted. Before you act on an exact id, commit, number or instruction from it, check it against the files that record it: in a loop run, the run folder's AUTHORITY.md, RESUME.md and ledgers.</loop_pi_notice>";

const userItem = (text: string): Item => ({ role: "user", content: [{ type: "input_text", text }] });

const isBody = (payload: unknown): payload is Body => !!payload && typeof payload === "object" && Array.isArray((payload as { input?: unknown }).input);

const hasMarker = (item: Item) =>
  item.role === "user" && Array.isArray(item.content) && item.content.some((part: { text?: unknown }) => typeof part?.text === "string" && part.text.includes(`<summary>\n${MARKER}`));

/** The newest compaction's checkpoint on this branch, or undefined when that compaction was a text summary. */
function currentCheckpoint(ctx: ExtensionContext): Checkpoint | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "compaction") continue;
    const details = entry.details as Checkpoint | undefined;
    return details?.kind === DETAILS_KIND && details.item?.type === "compaction" && Array.isArray(details.retained) ? details : undefined;
  }
  return undefined;
}

/** The input with the retained messages, the checkpoint and the note in the marker's place. */
const restore = (input: Item[], checkpoint: Checkpoint | undefined): Item[] =>
  checkpoint ? input.flatMap((item) => (hasMarker(item) ? [...checkpoint.retained, checkpoint.item, userItem(COMPACTED_NOTE)] : [item])) : input;

/** The text of what the user typed (a lane's brief included), newest first up to the budget. Notices are `custom` messages and are left to the checkpoint. */
function retain(previous: Item[], { messagesToSummarize, turnPrefixMessages }: SessionBeforeCompactEvent["preparation"]): Item[] {
  const typed = [...messagesToSummarize, ...turnPrefixMessages].flatMap((message) => {
    if (message.role !== "user") return [];
    const text = typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    return text.trim() ? [userItem(text)] : [];
  });
  const kept: Item[] = [];
  let room = RETAINED_CHARS;
  for (const item of [...previous, ...typed].reverse()) {
    room -= JSON.stringify(item).length;
    if (room < 0) break;
    kept.unshift(item);
  }
  return kept;
}

/** Instruction items at the head of a request, before any conversation. */
function leadLength(input: Item[]): number {
  const first = input.findIndex((item) => item.role !== "developer" && item.role !== "system");
  return first < 0 ? input.length : first;
}

export interface NativeCompaction {
  /** A `session_before_compact` handler; undefined leaves the compaction to the caller, then to pi. */
  compact(event: SessionBeforeCompactEvent, ctx: ExtensionContext): Promise<SessionBeforeCompactResult | undefined>;
}

export function installNativeCompaction(pi: ExtensionAPI, opts: { tier: () => Tier; retryDelayMs?: number }): NativeCompaction {
  // The last agent request without its conversation: reusing it keeps the model's instructions, tools,
  // effort and cached prefix for the compaction request.
  let shape: Body | undefined;
  let inTurn = false;
  pi.on("session_start", () => {
    shape = undefined;
    inTurn = false;
  });
  pi.on("turn_start", () => {
    inTurn = true;
  });
  pi.on("turn_end", () => {
    inTurn = false;
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!isBody(payload)) return undefined;
    if (inTurn) {
      shape = { ...payload, input: payload.input.slice(0, leadLength(payload.input)) };
      // The tier is read again for each compaction, so a change of speed applies to it.
      delete shape.service_tier;
    }
    // Replay does not depend on the setting: a session that holds a checkpoint always needs it.
    if (!payload.input.some(hasMarker)) return undefined;
    const checkpoint = currentCheckpoint(ctx);
    if (!checkpoint) ctx.ui.notify("native compaction: this session's checkpoint is missing; earlier context was not sent", "error");
    return checkpoint && { ...payload, input: restore(payload.input, checkpoint) };
  });

  async function request(event: SessionBeforeCompactEvent, ctx: ExtensionContext, checkpoint: Checkpoint | undefined, last: Item[], extra: Item = {}) {
    const model = ctx.model!;
    const { previousSummary, messagesToSummarize, turnPrefixMessages } = event.preparation;
    const messages = convertToLlm([
      ...(previousSummary ? [{ role: "compactionSummary" as const, summary: previousSummary, tokensBefore: 0, timestamp: 0 }] : []),
      ...messagesToSummarize,
      ...turnPrefixMessages,
    ]);
    const items: Item[] = [];
    const stream = ctx.modelRegistry.streamSimple(model, { systemPrompt: ctx.getSystemPrompt(), messages }, {
      signal: event.signal,
      sessionId: ctx.sessionManager.getSessionId(),
      ...(ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? { reasoning: ctx.thinkingLevel } : {}),
      onPayload: (payload) => {
        if (!isBody(payload)) throw new Error("the provider exposed no Responses request");
        const lead = leadLength(payload.input);
        const same = shape?.model === payload.model ? shape : undefined;
        const body = {
          ...(same ?? payload),
          ...extra,
          input: [...(same?.input ?? payload.input.slice(0, lead)), ...restore(payload.input.slice(lead), checkpoint), ...last],
        };
        return withTier(body, opts.tier(), model.id) ?? body;
      },
      onProviderStreamEvent: (data) => {
        const { type, item } = data as { type?: string; item?: Item };
        if (type === "response.output_item.done" && item) items.push(item);
      },
    });
    const message = await stream.result();
    if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
      throw new Error(message.errorMessage ?? message.stopReason);
    }
    return { message, items };
  }

  async function retried<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        if (signal.aborted || attempt >= ATTEMPTS) throw error;
        await new Promise((done) => setTimeout(done, (opts.retryDelayMs ?? 2_000) * attempt));
        if (signal.aborted) throw error;
      }
    }
  }

  return {
    async compact(event, ctx) {
      const { signal, preparation } = event;
      const checkpoint = preparation.previousSummary?.startsWith(MARKER) ? currentCheckpoint(ctx) : undefined;
      const model = ctx.model;
      if (model?.api !== "openai-responses") {
        if (!checkpoint) return undefined;
        ctx.ui.notify("native compaction: only an OpenAI model can read this session's checkpoint; not compacted", "error");
        return { cancel: true };
      }
      const on = enabled();
      if (!on && !checkpoint) return undefined;
      const { firstKeptEntryId, tokensBefore } = preparation;
      const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
      // Turned off, a session that holds a checkpoint moves back to a text summary.
      // A request for a focused summary needs readable text, which a checkpoint cannot take instructions for.
      if (on && !event.customInstructions) {
        try {
          return await retried(signal, async () => {
            const { message, items } = await request(event, ctx, checkpoint, [userItem(KEEP_PROMPT), { type: "compaction_trigger" }]);
            const found = items.filter((item) => item.type === "compaction" && typeof item.encrypted_content === "string");
            if (found.length !== 1) throw new Error(`expected one checkpoint, got ${found.length}`);
            const details: Checkpoint = { kind: DETAILS_KIND, v: 1, model: model.id, item: found[0], retained: retain(checkpoint?.retained ?? [], preparation) };
            const id = typeof found[0].id === "string" ? found[0].id : firstKeptEntryId;
            return { compaction: { summary: markerFor(id), firstKeptEntryId, tokensBefore, usage: message.usage, details } };
          });
        } catch (error) {
          if (signal.aborted) return { cancel: true };
          ctx.ui.notify(`native compaction failed: ${text(error)}; writing a text summary instead`, "warning");
        }
      }
      if (!checkpoint) return undefined;
      // pi's summariser cannot read the checkpoint, so the model that can writes the summary.
      const prompt = [RECOVERY_PROMPT, event.customInstructions].filter(Boolean).join("\n\n");
      try {
        return await retried(signal, async () => {
          const { message } = await request(event, ctx, checkpoint, [userItem(prompt)], { tool_choice: "none" });
          const summary = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
          if (!summary) throw new Error("the summary was empty");
          return { compaction: { summary, firstKeptEntryId, tokensBefore, usage: message.usage } };
        });
      } catch (error) {
        // Never hand the marker to pi's summariser: that would drop everything the checkpoint holds.
        if (!signal.aborted) ctx.ui.notify(`native compaction: the checkpoint could not be summarised: ${text(error)}; not compacted`, "error");
        return { cancel: true };
      }
    },
  };
}
