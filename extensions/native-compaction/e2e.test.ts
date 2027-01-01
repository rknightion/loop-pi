// Native compaction (SEAMS.md "Native compaction") end to end: real pi processes, pi's own OpenAI client,
// compaction and session file, against a local scripted Responses server.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Step, startResponsesServer } from "../call-timing/test-support/responses-server.ts";
import { cleanupAll, freshDir, PI_SUBAGENTS_PACKAGE_DIR, startPiRpc } from "../loop-guard/rpc-test-helpers.ts";
import { nativeCompactionEnabled } from "./index.ts";

const STATE = fileURLToPath(new URL("../loop-state/index.ts", import.meta.url));
const LANE = fileURLToPath(new URL("../loop-guard/lane.ts", import.meta.url));
after(() => cleanupAll());

type Item = { type?: string; role?: string; [key: string]: unknown };
type Body = { input: Item[]; tools?: unknown[]; tool_choice?: string; prompt_cache_key?: string; service_tier?: string };
type Kind = "turn" | "compact" | "handover" | "pi-summary";

const kindOf = (body: Body): Kind => {
  if (body.input.at(-1)?.type === "compaction_trigger") return "compact";
  const last = JSON.stringify(body.input.at(-1));
  if (last.includes("Write a handover of this whole conversation")) return "handover";
  return JSON.stringify(body.input).includes("context summarization assistant") ? "pi-summary" : "turn";
};
const response = (status: string, output: unknown[] = []) => ({
  id: "resp_1", object: "response", created_at: 1, status, model: "fixture", output,
  usage: status === "completed" ? { input_tokens: 10, output_tokens: 5, total_tokens: 15 } : null,
});
const reply = (...items: object[]): Step[] => [
  { frame: { type: "response.created", response: response("in_progress") } },
  ...items.map((item, output_index) => ({ frame: { type: "response.output_item.done", output_index, item } })),
  { frame: { type: "response.completed", response: response("completed", items) } },
];
const say = (text: string) => reply({ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
const checkpoint = (n: number) => ({ id: `cmp_${n}`, type: "compaction", encrypted_content: `ENCRYPTED-${n}` });
const refuse: Step[] = [{ http: 400, body: { error: { code: "refused", type: "invalid_request_error", message: "scripted refusal" } } }];

interface Opts { extension?: string; probe?: string; settings?: object; compat?: object; enabled?: boolean; env?: Record<string, string>; answer?: Partial<Record<Kind, (n: number) => Step[]>> }

async function harness(opts: Opts = {}) {
  const seen: { kind: Kind; body: Body }[] = [];
  const server = await startResponsesServer([], say("OK"), {
    respond: (body) => {
      const kind = kindOf(body);
      seen.push({ kind, body });
      const n = seen.filter((r) => r.kind === kind).length;
      const standard = { turn: (i: number) => say(`REPLY-${i}`), compact: (i: number) => reply(checkpoint(i)), handover: () => say("HANDOVER-TEXT"), "pi-summary": () => say("PI-SUMMARY") };
      return (opts.answer?.[kind] ?? standard[kind])(n);
    },
  });
  const agentDir = freshDir("native-compaction-home-");
  const cwd = freshDir("native-compaction-work-");
  const sessions = freshDir("native-compaction-sessions-");
  const provider = join(agentDir, "provider.ts");
  writeFileSync(provider, `export default function (pi) {
  pi.registerProvider("fixture", { baseUrl: ${JSON.stringify(server.baseUrl)}, apiKey: "test", api: "openai-responses",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000, compat: ${JSON.stringify(opts.compat ?? {})} }] });
}`);
  const probe = join(agentDir, "probe.ts");
  if (opts.probe) writeFileSync(probe, opts.probe);
  const settings = (enabled: boolean) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    retry: { enabled: false, provider: { maxRetries: 0 } },
    compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 2000 },
    // The lane guard renames a model outside the family, which would keep its requests from being reused.
    loopPi: { nativeCompaction: { enabled }, modelFamily: { provider: "fixture", pattern: "^fixture$", name: "fixture" } },
    ...opts.settings,
  }));
  settings(opts.enabled ?? true);
  let file: string | undefined;
  const open = () => {
    const session = startPiRpc({
      extensions: [provider, opts.extension ?? STATE, ...(opts.probe ? [probe] : [])],
      extraArgs: ["--provider", "fixture", "--model", "fixture"],
      sessionArgs: file ? ["--session", file] : ["--session-dir", sessions],
      env: opts.env, agentDir, subagentTempRoot: freshDir(), cwd, fauxScriptPath: "",
    });
    const call = async (type: string, extra: object = {}) => {
      const id = `${type}-${Math.random()}`;
      session.send({ type, id, ...extra });
      return session.waitFor((e) => e.type === "response" && e.id === id, 40_000);
    };
    return {
      session,
      prompt: async (message: string) => {
        const settled = () => session.events.filter((e) => e.type === "agent_settled").length;
        const before = settled();
        await call("prompt", { message });
        await session.waitFor(() => settled() > before, 30_000);
        return seen.findLast((r) => r.kind === "turn")!.body;
      },
      compact: async (customInstructions?: string) => {
        const result = await call("compact", { customInstructions });
        file = ((await call("get_state")).data as { sessionFile: string }).sessionFile;
        return result as unknown as { success: boolean; data?: { summary: string } };
      },
      close: () => session.close(),
    };
  };
  const entries = () => readFileSync(file!, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.type === "compaction");
  return { open, seen, entries, settings, sessionFile: () => file!, kinds: () => seen.map((r) => r.kind), close: () => server.close() };
}

const has = (body: Body, text: string) => JSON.stringify(body.input).includes(text);

test("a checkpoint replaces the summary, survives a restart and is compacted again", { timeout: 120_000 }, async () => {
  const delayMs = 80;
  const h = await harness({
    answer: {
      compact: (n) => {
        const steps = reply(checkpoint(n));
        if (n === 2) steps.splice(-1, 0, { sleepMs: delayMs });
        return steps;
      },
    },
  });
  let pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    const turn = await pi.prompt("SECOND-MESSAGE");
    assert.equal((await pi.compact()).success, true);
    const sent = h.seen.at(-1)!;
    assert.equal(sent.kind, "compact");
    assert.ok(has(sent.body, "FIRST-MESSAGE"));
    assert.deepEqual(sent.body.tools, turn.tools, "the model's own tools and instructions are reused");
    assert.deepEqual(sent.body.input[0], turn.input[0]);
    assert.equal(sent.body.prompt_cache_key, turn.prompt_cache_key);

    const next = await pi.prompt("THIRD-MESSAGE");
    assert.equal(next.input.filter((i) => i.type === "compaction").length, 1);
    assert.deepEqual(next.input.find((i) => i.type === "compaction"), checkpoint(1));
    const at = next.input.findIndex((i) => i.type === "compaction");
    assert.ok(JSON.stringify(next.input[at + 1]).includes("loop_pi_notice"), "the model is told its exact values may be incomplete");
    assert.ok(JSON.stringify(sent.body.input.at(-2)).includes("Carry forward"), "the request says what must survive");
    const typed = next.input.filter((i) => i.role === "user").map((i) => JSON.stringify(i.content));
    assert.ok(typed[0].includes("FIRST-MESSAGE") && typed.at(-1)!.includes("THIRD-MESSAGE"), "the user's own messages are kept word for word");
    assert.ok(!has(next, "REPLY-1") && !has(next, "loop-pi native checkpoint"), "neither the old replies nor the marker is sent");
    await pi.close();

    // Simulate an older checkpoint in the closed fixture session.
    const file = h.sessionFile();
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((line) => {
      const entry = JSON.parse(line);
      if (entry.type !== "compaction") return line;
      delete entry.details.durationMs;
      return JSON.stringify(entry);
    });
    writeFileSync(file, `${lines.join("\n")}\n`);

    pi = h.open();
    const resumed = await pi.prompt("FOURTH-MESSAGE");
    assert.deepEqual(resumed.input.find((i) => i.type === "compaction"), checkpoint(1));
    assert.equal((await pi.compact()).success, true);
    const again = h.seen.at(-1)!;
    assert.equal(again.kind, "compact");
    assert.deepEqual(again.body.input.find((i) => i.type === "compaction"), checkpoint(1));
    assert.equal(again.body.input.filter((i) => JSON.stringify(i).includes("FIRST-MESSAGE")).length, 1);
    const last = await pi.prompt("FIFTH-MESSAGE");
    for (const text of ["FIRST", "SECOND", "THIRD", "FOURTH", "FIFTH"]) {
      assert.equal(last.input.filter((i) => JSON.stringify(i).includes(`${text}-MESSAGE`)).length, 1, `${text} is sent once`);
    }
    assert.deepEqual(last.input.filter((i) => i.type === "compaction"), [checkpoint(2)]);
    const entries = h.entries();
    assert.deepEqual(entries.map((e) => e.details.item.id), ["cmp_1", "cmp_2"]);
    const { v, durationMs } = entries[1].details;
    assert.equal(v, 1);
    assert.ok(
      Number.isSafeInteger(durationMs) && durationMs >= delayMs - 10,
      `native checkpoint must record the streamed request time in integer milliseconds (got ${durationMs})`,
    );
  } finally {
    await pi.close();
    await h.close();
  }
});

// The prompt cache matches from the first token, so any item sent differently makes the provider read the
// rest of the conversation again at full price. Each prompt below adds one thing pi hands to compaction
// in another form than the model was sent: a grammar tool call, a wrapped notice from loop-pi and from
// pi-subagents, a prompt-section update, and a view-only report the model never saw.
const PROBE = `export default function (pi) {
  pi.registerTool({ name: "code", label: "Code", description: "Run code",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
    constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /[\\\\s\\\\S]+/" } },
    async execute() { return { content: [{ type: "text", text: "CODE-RESULT" }], details: {} }; } });
  const notices = { LOOP_NOTICE: ["loop-wake"], LANE_NOTICE: ["subagent-notify"], VIEW_ONLY: ["subagent-slash-text-result", { viewOnly: true }] };
  pi.on("context_with_system", (e) => {
    const filtered = e.messages.filter((m) => !(m.role === "custom" && m.customType === "lane-stripped"));
    return filtered.length === e.messages.length ? undefined : { messages: filtered };
  });
  pi.on("before_agent_start", (e) => {
    if (e.prompt.includes("NEW_SECTION")) e.systemPromptOptions.sections.probe = "SECTION-UPDATE";
    if (e.prompt.includes("TWO_VIEW_ONLY")) {
      pi.sendMessage({ customType: "subagent-slash-text-result", content: "VIEW_ONLY_A", display: true, details: { viewOnly: true } }, { triggerTurn: false });
      pi.sendMessage({ customType: "subagent-slash-text-result", content: "VIEW_ONLY_B", display: true, details: { viewOnly: true } }, { triggerTurn: false });
      return;
    }
    if (e.prompt.includes("TWO_LANE_STRIPPED")) {
      pi.sendMessage({ customType: "lane-stripped", content: "LANE_STRIPPED_A", display: false }, { triggerTurn: false });
      pi.sendMessage({ customType: "lane-stripped", content: "LANE_STRIPPED_B", display: false }, { triggerTurn: false });
      return;
    }
    for (const [name, [customType, details]] of Object.entries(notices)) {
      if (e.prompt.includes(name)) return { message: { customType, content: name + "-TEXT", display: true, details } };
    }
  });
}`;

test("the compaction request starts with exactly what the model was last sent", { timeout: 120_000 }, async () => {
  const h = await harness({
    probe: PROBE,
    compat: { supportsOpenAIGrammarTools: true, supportsMidConvoSystemMessages: true },
    settings: { packages: [PI_SUBAGENTS_PACKAGE_DIR], defaultProjectTrust: "never", subagents: { agentExcludeDirs: ["~/.agents"] } },
    answer: { turn: (n) => (n === 1 || n === 8 ? reply({ id: `ctc_${n}`, type: "custom_tool_call", call_id: `call_${n}`, name: "code", input: `run(${n})`, status: "completed" }) : say(`REPLY-${n}`)) },
  });
  const pi = h.open();
  const compacted = async (sent: Body) => {
    assert.equal((await pi.compact()).success, true);
    const { kind, body } = h.seen.at(-1)!;
    assert.equal(kind, "compact");
    const history = body.input.slice(0, -2);
    const differs = history.findIndex((item, i) => JSON.stringify(item) !== JSON.stringify(sent.input[i]));
    assert.deepEqual(history[differs], sent.input[differs], `item ${differs} of ${history.length} was sent differently`);
    return JSON.stringify(history);
  };
  try {
    for (const message of ["ONE", "TWO LOOP_NOTICE", "THREE LANE_NOTICE", "FOUR VIEW_ONLY", "FIVE NEW_SECTION"]) await pi.prompt(message);
    const first = await compacted(await pi.prompt("SIX"));
    for (const text of ["custom_tool_call_output", "<loop_pi_notice", "<pi_subagents_notice", "SECTION-UPDATE", "SIX"]) assert.ok(first.includes(text), `${text} is in the compacted history`);
    assert.ok(!first.includes("VIEW_ONLY-TEXT"), "a report the model never saw stays out");

    await pi.prompt("SEVEN LANE_NOTICE");
    const second = await compacted(await pi.prompt("EIGHT"));
    for (const text of ["ENCRYPTED-1", "call_8", "<pi_subagents_notice", "EIGHT"]) assert.ok(second.includes(text), `${text} is in the second compacted history`);
  } finally {
    await pi.close();
    await h.close();
  }
});

test("a resumed session can be compacted before its first request", { timeout: 60_000 }, async () => {
  const h = await harness();
  let pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    await pi.compact();
    await pi.prompt("THIRD-MESSAGE");
    await pi.compact();
    await pi.prompt("FOURTH-MESSAGE");
    await pi.close();
    pi = h.open();
    assert.equal((await pi.compact()).success, true);
    const { kind, body } = h.seen.at(-1)!;
    assert.equal(kind, "compact");
    assert.deepEqual(body.input.find((i) => i.type === "compaction"), checkpoint(2));
    assert.ok(["developer", "system"].includes(body.input[0].role ?? ""));
  } finally {
    await pi.close();
    await h.close();
  }
});

test("a refused first checkpoint falls back to pi's summary", { timeout: 60_000 }, async () => {
  const h = await harness({ answer: { compact: () => refuse } });
  const pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    const result = await pi.compact();
    assert.equal(result.success, true);
    assert.ok(result.data!.summary.includes("PI-SUMMARY"), result.data!.summary);
    assert.ok(has(await pi.prompt("THIRD-MESSAGE"), "PI-SUMMARY"));
  } finally {
    await pi.close();
    await h.close();
  }
});

test("a later refusal has the model write the checkpoint out as text", { timeout: 60_000 }, async () => {
  const h = await harness({ answer: { compact: (n) => (n === 1 ? reply(checkpoint(1)) : refuse) } });
  const pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    await pi.compact();
    await pi.prompt("THIRD-MESSAGE");
    const result = await pi.compact();
    assert.equal(result.data?.summary, "HANDOVER-TEXT");
    const handover = h.seen.at(-1)!;
    assert.equal(handover.kind, "handover");
    assert.equal(handover.body.tool_choice, "none");
    assert.deepEqual(handover.body.input.find((i) => i.type === "compaction"), checkpoint(1));
    const next = await pi.prompt("FOURTH-MESSAGE");
    assert.ok(has(next, "HANDOVER-TEXT") && !next.input.some((i) => i.type === "compaction"));
    assert.ok(!h.kinds().includes("pi-summary"), "pi's summariser never sees the marker");
  } finally {
    await pi.close();
    await h.close();
  }
});

test("when nothing can read the checkpoint the session is left as it was", { timeout: 60_000 }, async () => {
  const h = await harness({ answer: { compact: (n) => (n === 1 ? reply(checkpoint(1)) : reply()), handover: () => refuse } });
  const pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    await pi.compact();
    await pi.prompt("THIRD-MESSAGE");
    assert.equal((await pi.compact()).success, false);
    assert.equal(h.entries().length, 1);
    const next = await pi.prompt("FOURTH-MESSAGE");
    assert.deepEqual(next.input.find((i) => i.type === "compaction"), checkpoint(1));
    assert.ok(has(next, "THIRD-MESSAGE"));
    assert.ok(!h.kinds().includes("pi-summary"));
  } finally {
    await pi.close();
    await h.close();
  }
});

test("turned off, a new session is untouched and one with a checkpoint moves back to text", { timeout: 90_000 }, async () => {
  const off = await harness({ enabled: false });
  let pi = off.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    assert.ok((await pi.compact()).data!.summary.includes("PI-SUMMARY"));
    assert.ok(!off.kinds().includes("compact"));
  } finally {
    await pi.close();
    await off.close();
  }
  const h = await harness();
  pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    await pi.compact();
    h.settings(false);
    assert.deepEqual((await pi.prompt("THIRD-MESSAGE")).input.find((i) => i.type === "compaction"), checkpoint(1));
    assert.equal((await pi.compact()).data?.summary, "HANDOVER-TEXT");
  } finally {
    await pi.close();
    await h.close();
  }
});

test("/compact with instructions writes text that follows them", { timeout: 60_000 }, async () => {
  const h = await harness();
  const pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    await pi.compact();
    await pi.prompt("THIRD-MESSAGE");
    await pi.compact("KEEP-ONLY-THIS");
    assert.ok(h.seen.at(-1)!.kind === "handover" && has(h.seen.at(-1)!.body, "KEEP-ONLY-THIS"));
  } finally {
    await pi.close();
    await h.close();
  }
});

test("a lane compacts natively at the lanes' speed tier", { timeout: 60_000 }, async () => {
  const runDir = freshDir("native-compaction-run-");
  writeFileSync(join(runDir, "speed.json"), JSON.stringify({ root: "standard", lanes: "fast" }));
  const h = await harness({ extension: LANE, env: { PI_SUBAGENT_CHILD: "1", LOOP_PI_RUN_DIR: runDir } });
  const pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    assert.equal((await pi.compact()).success, true);
    assert.equal(h.seen.at(-1)!.kind, "compact");
    assert.equal(h.seen.at(-1)!.body.service_tier, "priority");
    const turns = h.seen.filter((r) => r.kind === "turn");
    assert.deepEqual(h.seen.at(-1)!.body.tools, turns.at(-1)!.body.tools, "the lane's own request is reused");
    const next = await pi.prompt("THIRD-MESSAGE");
    assert.deepEqual(next.input.find((i) => i.type === "compaction"), checkpoint(1));
    assert.equal(next.service_tier, "priority");
    writeFileSync(join(runDir, "speed.json"), JSON.stringify({ root: "standard", lanes: "standard" }));
    assert.equal((await pi.compact()).success, true);
    assert.equal(h.seen.at(-1)!.kind, "compact");
    assert.equal(h.seen.at(-1)!.body.service_tier, undefined, "a change of speed applies to the next compaction");
  } finally {
    await pi.close();
    await h.close();
  }
});

test("a provider marked serviceTier false is sent no tier, compaction included", { timeout: 60_000 }, async () => {
  const runDir = freshDir("native-compaction-run-");
  writeFileSync(join(runDir, "speed.json"), JSON.stringify({ root: "standard", lanes: "fast" }));
  const also = [{ provider: "fixture", pattern: "^fixture$", serviceTier: false }];
  const settings = { loopPi: { nativeCompaction: { enabled: true }, modelFamily: { also } } };
  const h = await harness({ extension: LANE, env: { PI_SUBAGENT_CHILD: "1", LOOP_PI_RUN_DIR: runDir }, settings });
  const pi = h.open();
  try {
    await pi.prompt("FIRST-MESSAGE");
    await pi.prompt("SECOND-MESSAGE");
    assert.equal((await pi.compact()).success, true);
    assert.equal(h.seen.at(-1)!.kind, "compact");
    assert.deepEqual(h.seen.map((r) => r.body.service_tier), h.seen.map(() => undefined));
  } finally {
    await pi.close();
    await h.close();
  }
});

test("the oldest user messages are dropped once they pass the budget", { timeout: 60_000 }, async () => {
  const h = await harness();
  const pi = h.open();
  try {
    await pi.prompt("OLDEST " + "a".repeat(100_000));
    await pi.prompt("MIDDLE " + "b".repeat(100_000));
    await pi.prompt("NEWEST " + "c".repeat(100_000));
    await pi.prompt("LATEST");
    await pi.compact();
    const [{ details }] = h.entries();
    assert.deepEqual(details.retained.map((i: Item) => /OLDEST|MIDDLE|NEWEST|LATEST/.exec(JSON.stringify(i.content))?.[0]), ["MIDDLE", "NEWEST", "LATEST"]);
  } finally {
    await pi.close();
    await h.close();
  }
});

test("only an explicit false turns it off", () => {
  assert.equal(nativeCompactionEnabled({}), true);
  assert.equal(nativeCompactionEnabled(null), true);
  assert.equal(nativeCompactionEnabled({ loopPi: { nativeCompaction: { enabled: "no" } } }), true);
  assert.equal(nativeCompactionEnabled({ loopPi: { nativeCompaction: { enabled: false } } }), false);
});

test("consecutive omitted messages preserve the cached prefix and record wire parity in the run dir", { timeout: 120_000 }, async () => {
  const runDir = freshDir("native-compaction-diag-root-");
  const h = await harness({
    probe: PROBE,
    env: { LOOP_PI_RUN_DIR: runDir },
    compat: { supportsOpenAIGrammarTools: true, supportsMidConvoSystemMessages: true },
    settings: { packages: [PI_SUBAGENTS_PACKAGE_DIR], defaultProjectTrust: "never", subagents: { agentExcludeDirs: ["~/.agents"] } },
    answer: { turn: (n) => (n === 1 ? reply({ id: `ctc_${n}`, type: "custom_tool_call", call_id: `call_${n}`, name: "code", input: `run(${n})`, status: "completed" }) : say(`REPLY-${n}`)) },
  });
  const pi = h.open();
  try {
    for (const message of ["ONE", "TWO TWO_VIEW_ONLY", "THREE LOOP_NOTICE", "FOUR NEW_SECTION"]) await pi.prompt(message);
    const sent = await pi.prompt("FIVE");
    assert.equal((await pi.compact()).success, true);
    const { kind, body } = h.seen.at(-1)!;
    assert.equal(kind, "compact");
    const history = body.input.slice(0, -2);
    const differs = history.findIndex((item, i) => JSON.stringify(item) !== JSON.stringify(sent.input[i]));
    assert.deepEqual(history[differs], sent.input[differs], `item ${differs} of ${history.length} was sent differently`);
    const text = JSON.stringify(history);
    assert.ok(text.includes("<loop_pi_notice") && text.includes("SECTION-UPDATE") && text.includes("custom_tool_call_output"));
    assert.ok(!text.includes("VIEW_ONLY_A") && !text.includes("VIEW_ONLY_B"), "consecutive omitted reports stay out");

    const raw = readFileSync(join(runDir, "compaction-cache.jsonl"), "utf8").trim();
    const rows = raw.split("\n").map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].v, 1);
    assert.equal(rows[0].role, "root");
    assert.equal(rows[0].kind, "compact");
    assert.equal(rows[0].hadLast, true);
    assert.equal(rows[0].sameModel, true);
    assert.equal(rows[0].asSentComplete, true);
    assert.equal(rows[0].exactPrefixMatch, true);
    assert.equal(rows[0].firstMismatch, null);
    assert.deepEqual(rows[0].topDiffs, []);
    assert.equal(rows[0].promptCacheKeyMatch, true);
    assert.equal(rows[0].stopReason, "stop");
    assert.deepEqual(rows[0].usage, { input: 10, cacheRead: 0, output: 5, totalTokens: 15 });
    for (const forbidden of ["ONE", "TWO_VIEW_ONLY", "VIEW_ONLY_A", "LOOP_NOTICE-TEXT", "SECTION-UPDATE", "ENCRYPTED-1", sent.prompt_cache_key ?? "__none__"]) {
      assert.ok(!raw.includes(forbidden), `diagnostic capture must stay content-free (found ${forbidden})`);
    }
  } finally {
    await pi.close();
    await h.close();
  }
});

test("a lane preserves the cached prefix across grammar tools, system updates, omitted notices and a second compaction", { timeout: 120_000 }, async () => {
  const runDir = freshDir("native-compaction-diag-lane-");
  writeFileSync(join(runDir, "speed.json"), JSON.stringify({ root: "standard", lanes: "fast" }));
  const h = await harness({
    extension: LANE,
    probe: PROBE,
    env: { PI_SUBAGENT_CHILD: "1", LOOP_PI_RUN_DIR: runDir },
    compat: { supportsOpenAIGrammarTools: true, supportsMidConvoSystemMessages: true },
    answer: { turn: (n) => (n === 1 || n === 6 ? reply({ id: `ctc_${n}`, type: "custom_tool_call", call_id: `call_${n}`, name: "code", input: `run(${n})`, status: "completed" }) : say(`REPLY-${n}`)) },
  });
  const pi = h.open();
  const assertExactCompact = async (sent: Body) => {
    assert.equal((await pi.compact()).success, true);
    const { kind, body } = h.seen.at(-1)!;
    assert.equal(kind, "compact");
    assert.deepEqual(body.tools, sent.tools, "lane compaction reuses the lane tools");
    assert.equal(body.prompt_cache_key, sent.prompt_cache_key);
    assert.equal(body.service_tier, sent.service_tier);
    const history = body.input.slice(0, -2);
    const differs = history.findIndex((item, i) => JSON.stringify(item) !== JSON.stringify(sent.input[i]));
    assert.deepEqual(history[differs], sent.input[differs], `lane item ${differs} of ${history.length} was sent differently`);
    return JSON.stringify(history);
  };
  try {
    for (const message of ["LANE-ONE", "LANE-TWO TWO_LANE_STRIPPED", "LANE-THREE NEW_SECTION"]) await pi.prompt(message);
    const first = await assertExactCompact(await pi.prompt("LANE-FOUR"));
    assert.ok(first.includes("custom_tool_call_output") && first.includes("SECTION-UPDATE") && first.includes("LANE-FOUR"));
    assert.ok(!first.includes("LANE_STRIPPED_A") && !first.includes("LANE_STRIPPED_B"));

    await pi.prompt("LANE-FIVE");
    const second = await assertExactCompact(await pi.prompt("LANE-SIX"));
    assert.ok(second.includes("ENCRYPTED-1") && second.includes("call_6") && second.includes("LANE-SIX"));

    const raw = readFileSync(join(runDir, "compaction-cache.jsonl"), "utf8").trim();
    const rows = raw.split("\n").map((line) => JSON.parse(line));
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.v, 1);
      assert.equal(row.role, "lane");
      assert.equal(row.kind, "compact");
      assert.equal(row.hadLast, true);
      assert.equal(row.sameModel, true);
      assert.equal(row.asSentComplete, true);
      assert.equal(row.exactPrefixMatch, true);
      assert.equal(row.firstMismatch, null);
      assert.deepEqual(row.topDiffs, []);
      assert.equal(row.lastTier, "fast");
      assert.equal(row.compTier, "fast");
    }
    for (const forbidden of ["LANE-ONE", "LANE_STRIPPED_A", "SECTION-UPDATE", "ENCRYPTED-1", "ENCRYPTED-2"]) {
      assert.ok(!raw.includes(forbidden), `lane diagnostic capture must stay content-free (found ${forbidden})`);
    }
  } finally {
    await pi.close();
    await h.close();
  }
});
