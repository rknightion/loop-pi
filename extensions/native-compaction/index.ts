// Native OpenAI compaction (SEAMS.md "Native compaction"). OpenAI compacts the history pi would have
// summarised and returns an encrypted checkpoint. The checkpoint is kept in the compaction entry's
// details, a short marker stands in for pi's summary, and every later request sends the checkpoint
// where the marker is. Installed by loop-state (root) and loop-guard/lane.ts (children).
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convertToLlm, getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import { loadModelFamilyConfig, takesServiceTier } from "../loop-guard/model-family.ts";
import { type Tier, withTier } from "../speed/tier.ts";

const DETAILS_KIND = "loop-pi-native-compaction";
const CACHE_DIAG_FILE = "compaction-cache.jsonl";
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
  durationMs?: number;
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

const textOf = (item: Item): string =>
  typeof item.content === "string" ? item.content : Array.isArray(item.content) ? item.content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("") : "";

/** Whether an item the model was sent is this item from the stored messages: a call may have another type, and a notice a wrapper. */
function sameItem(sent: Item, stored: Item): boolean {
  if (sent.call_id !== undefined || stored.call_id !== undefined) return sent.call_id === stored.call_id && "output" in sent === "output" in stored;
  if (sent.role !== stored.role || sent.type !== stored.type) return false;
  const text = textOf(stored);
  if (!text) return JSON.stringify(sent) === JSON.stringify(stored);
  const was = textOf(sent);
  return was === text || (/^<\w+_notice /.test(was) && was.includes(`\n${text}\n</`));
}

/** Items a request carries that are not stored messages: prompt updates, tool changes and effort changes. */
const isUpdate = (item: Item) => item.role === "developer" || item.role === "system" || (item.role === undefined && ["configuration_update", "tool_search_call", "tool_search_output"].includes(String(item.type)));

interface MatchedHistory {
  items: Item[];
  matchedSent: number;
  matchedStored: number;
}

/**
 * The stored history as the model was last sent it. pi hands compaction the stored messages, without the
 * request hooks' wrappers, the tool declarations or the prompt updates between them, and one item that
 * differs costs the prompt cache for everything after it. From the first item that has no match, the
 * stored form is used.
 */
function asSent(sent: Item[], stored: Item[]): MatchedHistory {
  let from = 0;
  let done = 0;
  for (; done < stored.length; done++) {
    let at = from;
    while (at < sent.length && isUpdate(sent[at]) && !sameItem(sent[at], stored[done])) at++;
    if (at >= sent.length) break;
    if (sameItem(sent[at], stored[done])) {
      from = at + 1;
      continue;
    }
    // Messages a request hook left out (including consecutive view-only or stripped notices):
    // skip consecutive user-role items in stored when a later item matches sent[at].
    let next = done;
    while (next < stored.length && stored[next].role === "user" && !sameItem(sent[at], stored[next])) next++;
    if (next === done || next >= stored.length || !sameItem(sent[at], stored[next])) break;
    done = next;
    from = at + 1;
  }
  return { items: [...sent.slice(0, from), ...stored.slice(done)], matchedSent: from, matchedStored: done };
}

const shortHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

function itemKind(item: Item | undefined): string {
  if (!item) return "missing";
  const type = typeof item.type === "string" ? item.type : "";
  const role = typeof item.role === "string" ? item.role : "";
  if (type && role) return `${type}:${role}`;
  return type || role || "unknown";
}

function firstMismatch(sent: Item[], history: Item[]) {
  for (let i = 0; i < history.length; i++) {
    if (i >= sent.length || JSON.stringify(history[i]) !== JSON.stringify(sent[i])) {
      return {
        index: i,
        lastKind: itemKind(sent[i]),
        compKind: itemKind(history[i]),
        lastHash: i < sent.length ? shortHash(sent[i]) : "missing",
        compHash: shortHash(history[i]),
      };
    }
  }
  return null;
}

function topDiffs(last: Body, body: Body): string[] {
  const keys = new Set([...Object.keys(last), ...Object.keys(body)]);
  const diffs: string[] = [];
  for (const key of [...keys].sort()) {
    if (key === "input" || key === "service_tier") continue;
    if (JSON.stringify(last[key]) !== JSON.stringify(body[key])) diffs.push(key);
  }
  return diffs;
}

function recordDiag(runDir: string | undefined, diag: Record<string, unknown> | undefined, message: { usage?: { input: number; cacheRead: number; output: number; totalTokens: number }; stopReason?: string }) {
  if (!runDir || !diag || !existsSync(runDir)) return;
  const row = {
    ...diag,
    usage: message.usage ? { input: message.usage.input, cacheRead: message.usage.cacheRead, output: message.usage.output, totalTokens: message.usage.totalTokens } : null,
    stopReason: message.stopReason ?? "unknown",
  };
  try {
    appendFileSync(join(runDir, CACHE_DIAG_FILE), `${JSON.stringify(row)}\n`);
  } catch {
    // Diagnostic capture is best-effort and must never fail compaction.
  }
}

export interface NativeCompaction {
  /** A `session_before_compact` handler; undefined leaves the compaction to the caller, then to pi. */
  compact(event: SessionBeforeCompactEvent, ctx: ExtensionContext): Promise<SessionBeforeCompactResult | undefined>;
}

export function installNativeCompaction(
  pi: ExtensionAPI,
  opts: { tier: () => Tier; role?: "root" | "lane"; runDir?: () => string | undefined; retryDelayMs?: number },
): NativeCompaction {
  // The last agent request as sent: reusing it keeps the model's instructions, tools, effort and cached
  // prefix for the compaction request.
  let last: Body | undefined;
  let lastAt: number | undefined;
  let lastTier: Tier | undefined;
  const family = loadModelFamilyConfig(getAgentDir());
  const tierFor = (provider: string | undefined): Tier => (takesServiceTier(provider, family) ? opts.tier() : "standard");
  let inTurn = false;
  pi.on("session_start", () => {
    last = undefined;
    lastAt = undefined;
    lastTier = undefined;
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
    // Replay does not depend on the setting: a session that holds a checkpoint always needs it.
    const marked = payload.input.some(hasMarker);
    const checkpoint = marked ? currentCheckpoint(ctx) : undefined;
    if (marked && !checkpoint) ctx.ui.notify("native compaction: this session's checkpoint is missing; earlier context was not sent", "error");
    const sent = checkpoint ? { ...payload, input: restore(payload.input, checkpoint) } : payload;
    if (inTurn) {
      last = { ...sent, input: [...sent.input] };
      lastAt = Date.now();
      lastTier = tierFor(ctx.model?.provider);
      // The tier is read again for each compaction, so a change of speed applies to it.
      delete last.service_tier;
    }
    return checkpoint && sent;
  });

  async function request(
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
    checkpoint: Checkpoint | undefined,
    ending: Item[],
    kind: "compact" | "handover",
    extra: Item = {},
  ) {
    const model = ctx.model!;
    const { previousSummary, messagesToSummarize, turnPrefixMessages } = event.preparation;
    const messages = convertToLlm([
      ...(previousSummary ? [{ role: "compactionSummary" as const, summary: previousSummary, tokensBefore: 0, timestamp: 0 }] : []),
      ...messagesToSummarize,
      ...turnPrefixMessages,
    ]);
    const items: Item[] = [];
    let diag: Record<string, unknown> | undefined;
    const startedAt = performance.now();
    const stream = ctx.modelRegistry.streamSimple(model, { systemPrompt: ctx.getSystemPrompt(), messages }, {
      signal: event.signal,
      sessionId: ctx.sessionManager.getSessionId(),
      ...(ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? { reasoning: ctx.thinkingLevel } : {}),
      onPayload: (payload) => {
        if (!isBody(payload)) throw new Error("the provider exposed no Responses request");
        const lead = leadLength(payload.input);
        const stored = restore(payload.input.slice(lead), checkpoint);
        const same = last?.model === payload.model ? last : undefined;
        const sentLead = same ? leadLength(same.input) : 0;
        const matched = same ? asSent(same.input.slice(sentLead), stored) : undefined;
        const history = same && matched ? [...same.input.slice(0, sentLead), ...matched.items] : [...payload.input.slice(0, lead), ...stored];
        const compTier = tierFor(model.provider);
        const body = { ...(same ?? payload), ...extra, input: [...history, ...ending] };
        const finalBody = (withTier(body, compTier, model.id) ?? body) as Body;
        const mismatch = same ? firstMismatch(same.input, history) : null;
        diag = {
          v: 1,
          ts: new Date().toISOString(),
          sessionHash: shortHash(ctx.sessionManager.getSessionId()),
          role: opts.role ?? "root",
          kind,
          model: model.id,
          hadLast: last !== undefined,
          sameModel: same !== undefined,
          lastAgeMs: lastAt !== undefined ? Math.max(0, Date.now() - lastAt) : null,
          lastTier: lastTier ?? null,
          compTier,
          promptCacheKeyMatch: last ? last.prompt_cache_key === finalBody.prompt_cache_key : null,
          topDiffs: last ? topDiffs(last, finalBody) : [],
          toolsHash: {
            last: last?.tools !== undefined ? shortHash(last.tools) : null,
            comp: finalBody.tools !== undefined ? shortHash(finalBody.tools) : null,
          },
          leadHash: {
            last: last ? shortHash(last.input.slice(0, leadLength(last.input))) : null,
            comp: shortHash(finalBody.input.slice(0, leadLength(finalBody.input))),
          },
          sentLead,
          compLead: lead,
          lastInputLen: last ? last.input.length : null,
          compHistoryLen: history.length,
          storedLen: stored.length,
          matchedSent: matched?.matchedSent ?? 0,
          matchedStored: matched?.matchedStored ?? 0,
          asSentComplete: matched ? matched.matchedStored === stored.length : false,
          exactPrefixMatch: same ? mismatch === null : null,
          firstMismatch: mismatch,
        };
        return finalBody;
      },
      onProviderStreamEvent: (data) => {
        const { type, item } = data as { type?: string; item?: Item };
        if (type === "response.output_item.done" && item) items.push(item);
      },
    });
    const message = await stream.result();
    const durationMs = Math.round(performance.now() - startedAt);
    recordDiag(opts.runDir?.(), diag, message);
    if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
      throw new Error(message.errorMessage ?? message.stopReason);
    }
    return { message, items, durationMs };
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
            const { message, items, durationMs } = await request(event, ctx, checkpoint, [userItem(KEEP_PROMPT), { type: "compaction_trigger" }], "compact");
            const found = items.filter((item) => item.type === "compaction" && typeof item.encrypted_content === "string");
            if (found.length !== 1) throw new Error(`expected one checkpoint, got ${found.length}`);
            const details: Checkpoint = { kind: DETAILS_KIND, v: 1, model: model.id, item: found[0], retained: retain(checkpoint?.retained ?? [], preparation), durationMs };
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
          const { message } = await request(event, ctx, checkpoint, [userItem(prompt)], "handover", { tool_choice: "none" });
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
