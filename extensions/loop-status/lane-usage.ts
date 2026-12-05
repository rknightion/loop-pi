// Lane usage in the root's footer (SEAMS.md "Lane usage"). pi-subagents' `subagent:async-complete`
// carries each step's usage; the root records it with `pi.appendUsage` so the footer and session
// stats count it. The entries are not sent to the model.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const USAGE_KIND = "subagent";

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/;

type UsageRecord = Parameters<ExtensionAPI["appendUsage"]>[0];

/** `openai/gpt-6.2-sol:medium` is provider `openai`, model `gpt-6.2-sol`: split on the first "/". */
export function splitModel(raw: unknown): { provider: string; model: string } {
  const text = typeof raw === "string" ? raw.trim().replace(THINKING_SUFFIX, "") : "";
  if (!text) return { provider: "unknown", model: "unknown" };
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) return { provider: "unknown", model: text };
  return { provider: text.slice(0, slash), model: text.slice(slash + 1) };
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

export const usageNote = (runId: string, index: number): string => `run ${runId} step ${index}`;

/** One result of an async-complete payload as a usage record, or null when it carries no usage. */
export function toUsageRecord(runId: string, result: unknown, position: number): UsageRecord | null {
  const r = result as { usage?: Record<string, unknown> | null; model?: unknown; index?: unknown } | null;
  const u = r?.usage;
  if (!u || typeof u !== "object") return null;
  const input = num(u.input);
  const output = num(u.output);
  const cacheRead = num(u.cacheRead);
  const cacheWrite = num(u.cacheWrite);
  const index = typeof r?.index === "number" && Number.isInteger(r.index) ? r.index : position;
  return {
    kind: USAGE_KIND,
    ...splitModel(r?.model),
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: num(u.cost) },
    },
    note: usageNote(runId, index),
  };
}

type Entry = { type?: string; kind?: string; note?: unknown; usage?: { cost?: { total?: unknown } } };

/** Sum of this session's lane usage entries' `cost.total`. */
export function laneCost(entries: readonly unknown[] | undefined): number {
  let total = 0;
  for (const raw of entries ?? []) {
    const e = raw as Entry;
    if (e?.type === "usage" && e.kind === USAGE_KIND) total += num(e.usage?.cost?.total);
  }
  return total;
}

/** Records each completed lane step once. `getCtx` is the root's latest context. */
export function installLaneUsage(pi: ExtensionAPI, getCtx: () => Pick<ExtensionContext, "sessionManager"> | null): void {
  const seen = new Set<string>();
  pi.on("session_start", () => seen.clear());
  pi.events.on("subagent:async-complete", (data) => {
    try {
      const d = data as { runId?: unknown; sessionId?: unknown; results?: unknown } | null;
      if (typeof d?.runId !== "string" || !Array.isArray(d.results)) return;
      const ctx = getCtx();
      if (!ctx) return;
      // Only this root's own completions: a late one from another session must not charge this root.
      if (typeof d.sessionId === "string") {
        const keys = [ctx.sessionManager.getSessionFile?.(), ctx.sessionManager.getSessionId?.()];
        if (!keys.includes(d.sessionId)) return;
      }
      let recorded: Set<string> | null = null;
      d.results.forEach((result, position) => {
        const record = toUsageRecord(d.runId as string, result, position);
        if (!record || !record.note || seen.has(record.note)) return;
        recorded ??= new Set(
          (ctx.sessionManager.getEntries() as Entry[]).filter((e) => e?.type === "usage" && e.kind === USAGE_KIND && typeof e.note === "string").map((e) => e.note as string),
        );
        seen.add(record.note);
        if (recorded.has(record.note)) return;
        try {
          pi.appendUsage(record);
        } catch {
          // A stale pi after session replacement throws; the usage is not recorded.
        }
      });
    } catch {
      // Usage accounting must never disturb the loop.
    }
  });
}
