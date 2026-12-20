// The hook's cases a real session cannot stage on demand: a split turn, an abort and a child lane.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import loopState from "./index.ts";

scrubCallerProcessEnv();

const message = (text: string) => ({ role: "user", content: text, timestamp: 1 });

function harness(reply: (abort: AbortController) => { stopReason: "stop" | "aborted"; text: string }) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const bus = new Map<string, ((d: unknown) => void)[]>();
  const api = {
    appendEntry: () => undefined,
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void handlers.set(event, handler),
    events: {
      on: (channel: string, handler: (d: unknown) => void) => void bus.set(channel, [...(bus.get(channel) ?? []), handler]),
      emit: (channel: string, data: unknown) => (bus.get(channel) ?? []).forEach((h) => h(data)),
    },
  };
  api.events.on("loop-continuation:query-launch", (d) =>
    (d as { reply: (r: unknown) => void }).reply({ reportPath: "/repo/codex/closeout-camp-loop1.md" }),
  );
  (loopState as (pi: unknown) => void)(api);
  const abort = new AbortController();
  const prompts: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const ctx = {
    model: { provider: "p", id: "m", api: "a", reasoning: false, maxTokens: 1000 },
    modelRegistry: {
      streamSimple: (_model: unknown, context: unknown, options: { signal?: AbortSignal }) => {
        prompts.push(JSON.stringify(context));
        signals.push(options.signal);
        const { stopReason, text } = reply(abort);
        const stream = createAssistantMessageEventStream();
        stream.end({ role: "assistant", content: [{ type: "text", text }], stopReason, usage: undefined } as never);
        return stream;
      },
    },
  };
  const preparation = {
    firstKeptEntryId: "e1",
    messagesToSummarize: [],
    turnPrefixMessages: [message("SPLIT-TURN-PREFIX")],
    isSplitTurn: true,
    tokensBefore: 100,
    previousSummary: "s".repeat(200_000),
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: {},
  };
  const fire = () => handlers.get("session_before_compact")!({ type: "session_before_compact", preparation, reason: "threshold", signal: abort.signal }, ctx);
  return { fire, abort, prompts, signals, preparation };
}

test("a split turn with no other new history still rewrites the whole summary in one request", async () => {
  const h = harness(() => ({ stopReason: "stop", text: "SHORT" }));
  const result = (await h.fire()) as { compaction: { summary: string } };
  assert.equal(result.compaction.summary, "SHORT");
  assert.equal(h.prompts.length, 1);
  assert.ok(h.prompts[0].includes("SPLIT-TURN-PREFIX") && h.prompts[0].includes("at most 40,000 characters"));
  assert.equal(h.signals[0], h.abort.signal, "the compaction's abort signal reaches the request");
  assert.equal(h.preparation.turnPrefixMessages.length, 1, "pi's own preparation is left for a fallback");
});

test("an abort cancels the compaction and keeps no partial summary", async () => {
  const h = harness((abort) => {
    abort.abort();
    return { stopReason: "aborted", text: "PARTIAL" };
  });
  assert.deepEqual(await h.fire(), { cancel: true });
});

test("a child lane is left to pi", async () => {
  const h = harness(() => ({ stopReason: "stop", text: "SHORT" }));
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    assert.equal(await h.fire(), undefined);
  } finally {
    delete process.env.PI_SUBAGENT_CHILD;
  }
  assert.equal(h.prompts.length, 0);
});
