// pi's native retry with the hard-stop list (SEAMS.md "Retry and hard stops"), end to end: a real pi
// process loads request-ceiling and talks to a local scripted Responses server through pi's own
// OpenAI client, Responses decoder, agent loop and retry machine. Only the network peer is scripted;
// the bash side effect in the replay test is real.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  cleanupAllAfterExit, expectDetachedRuns, FAUX_EXTENSION, freshDir, PI_SUBAGENTS_PACKAGE_DIR, ROOT_EXTENSION,
  startPiRpc, waitForCondition, waitForDetachedWriters, writeFauxScript, type PiRpcSession, type RpcEvent,
} from "../loop-guard/rpc-test-helpers.ts";
import { type Step, startResponsesServer } from "../call-timing/test-support/responses-server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTINUATION = join(HERE, "..", "loop-continuation", "index.ts");
after(() => cleanupAllAfterExit(60_000));

const response = (id: string, status: string, output: unknown[] = []) => ({
  id, object: "response", created_at: 1, status, model: "fixture", output,
  usage: status === "completed" ? { input_tokens: 1, output_tokens: 1, total_tokens: 2 } : null,
});
const answer = (text: string): Step[] => {
  const item = { id: "msg_ok", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { frame: { type: "response.created", response: response("resp_ok", "in_progress") } },
    { frame: { type: "response.output_item.done", output_index: 0, item } },
    { frame: { type: "response.completed", response: response("resp_ok", "completed", [item]) } },
  ];
};
const httpError = (status: number, code: string | null, type: string, message = "fixture upstream body, never retained"): Step[] =>
  [{ http: status, body: { error: { code, type, message } } }];
const authError = httpError(401, "authentication_error", "authentication_error");

const fixtureSettings = {
  retry: { enabled: true, maxRetries: 3, baseDelayMs: 20, maxAgentDelayMs: 20, provider: { maxRetries: 0 } },
  compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 2000 },
  // retryRecovery is the retired recovery controller's settings key: a home that still carries it behaves the same.
  loopPi: { retryBackoff: { rateLimitDelayMs: 20 }, requestCeiling: { maxFollowUps: 0 }, retryRecovery: { providerIds: ["fixture"], episodeMs: 20_000 } },
};

function writeProvider(home: string, baseUrl: string): string {
  const provider = join(home, "provider.ts");
  writeFileSync(provider, `export default function (pi) {
  pi.registerProvider("fixture", { baseUrl: ${JSON.stringify(baseUrl)}, apiKey: "test", api: "openai-responses",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }] });
}`);
  return provider;
}

interface Run { requests: number; bodies: any[]; events: RpcEvent[]; stderr: string[]; cwd: string; entries: any[]; runDir: string }
interface RetryCaseOptions {
  guarded?: boolean;
  retry?: Partial<typeof fixtureSettings.retry>;
  during?: (session: PiRpcSession) => Promise<void>;
}

/** One prompt against the scripted peer: `first` serves the first request(s), every later one gets `then`. */
async function retryCase(first: Step[][], then: Step[] = answer("RECOVERED"), options: RetryCaseOptions = {}): Promise<Run> {
  const server = await startResponsesServer(first, then, { keepBodies: true });
  const home = freshDir("native-retry-home-");
  const cwd = freshDir("native-retry-work-");
  const runDir = freshDir("native-retry-run-");
  const provider = writeProvider(home, server.baseUrl);
  writeFileSync(join(home, "settings.json"), JSON.stringify({
    ...fixtureSettings, retry: { ...fixtureSettings.retry, ...options.retry },
    loopPi: { ...fixtureSettings.loopPi, rootRecovery: { baseDelayMs: 25, maxDelayMs: 25, maxResumes: 1 } },
  }));
  const session = startPiRpc({
    extensions: [provider, ...(options.guarded ? [ROOT_EXTENSION, CONTINUATION] : [join(HERE, "index.ts")])],
    extraArgs: ["--provider", "fixture", "--model", "fixture"],
    sessionArgs: options.guarded ? [] : undefined,
    env: options.guarded ? { LOOP_PI_RUN_DIR: runDir } : undefined,
    agentDir: home, subagentTempRoot: freshDir(), cwd, fauxScriptPath: "",
  });
  try {
    session.send({ type: "prompt", id: "go", message: "Run the scripted step." });
    await options.during?.(session);
    await session.waitFor((e) => e.type === "agent_settled", 30_000);
    // Let a compaction or follow-up that settles later finish too.
    await new Promise((resolve) => setTimeout(resolve, 300));
    session.send({ type: "get_state", id: "state" });
    const { data } = await session.waitFor((e) => e.type === "response" && e.id === "state");
    const file = (data as { sessionFile?: string }).sessionFile;
    return { requests: server.requests(), bodies: server.bodies() as any[], events: session.events, stderr: session.stderr, cwd,
      entries: file ? sessionEntries(file) : [], runDir };
  } finally {
    await session.close();
    await server.close();
  }
}

const assistants = (run: Run) => run.events.filter((e) => e.type === "message_end" && (e.message as any)?.role === "assistant").map((e) => e.message as any);
const lastText = (run: Run) => (assistants(run).at(-1)?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");

function sessionEntries(file: string): any[] {
  return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}
const authRecords = (entries: any[]) => entries.flatMap((e) => e.message?.loopPiAuthRetry ? [e.message.loopPiAuthRetry] : []);
const expectedAuthRecords = [1, 2].map((attempt) => ({ attempt, limit: 2, status: 401 }));

test("root: structured 401 retries twice in the same run after a completed tool", { timeout: 40_000 }, async () => {
  const call = { id: "fc_once", type: "function_call", call_id: "call_once", name: "bash", arguments: JSON.stringify({ command: "printf x >> side-effect" }) };
  const tool: Step[] = [
    { frame: { type: "response.created", response: response("resp_tool", "in_progress") } },
    { frame: { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } } },
    { frame: { type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta: call.arguments } },
    { frame: { type: "response.output_item.done", output_index: 0, item: call } },
    { frame: { type: "response.completed", response: response("resp_tool", "completed", [call]) } },
  ];
  const run = await retryCase([tool, authError, httpError(401, null, "authentication_error")], undefined, { guarded: true });
  assert.equal(run.requests, 4, run.stderr.join(""));
  assert.deepEqual(run.bodies.slice(1), Array(3).fill(run.bodies[1]), "the request containing the tool result is unchanged");
  assert.ok(run.bodies[1].input.some((item: any) => item.type === "function_call_output" && item.call_id === "call_once"));
  assert.equal(readFileSync(join(run.cwd, "side-effect"), "utf8"), "x", "the completed tool ran once");
  assert.equal(lastText(run), "RECOVERED");
  const [, first, second, recovered] = assistants(run);
  // Responses stamps each assistant at request creation. The fixture's native delay alone is 20 ms.
  assert.ok(second.timestamp - first.timestamp >= 950 && recovered.timestamp - second.timestamp >= 950,
    "both repeats wait about a second or more");
  assert.equal(run.events.filter((e) => e.type === "agent_settled").length, 1, "first settle is after success");
  assert.deepEqual(authRecords(run.entries), expectedAuthRecords);
  assert.ok(!assistants(run).some((m) => m.loopPiHardStop));
  assert.doesNotMatch(JSON.stringify(run.entries), /fixture upstream body|loop-root-recovery/);
  assert.equal(existsSync(join(run.runDir, "incidents")), false, "no root recovery stop");
});

test("root: structured 401 stops at two retries even across a server error", { timeout: 40_000 }, async () => {
  const run = await retryCase([authError, httpError(503, "overloaded", "server_error"), authError], authError,
    { guarded: true, retry: { maxRetries: 8 } });
  assert.equal(run.requests, 4, "the ordinary retry neither spends nor renews the separate 401 cap");
  assert.deepEqual(authRecords(run.entries), expectedAuthRecords);
  assert.deepEqual(assistants(run).at(-1)?.loopPiHardStop,
    { category: "authentication", status: 401, code: "authentication_error", type: "authentication_error" });
  assert.doesNotMatch(JSON.stringify(run.entries), /loop-root-recovery/);
  assert.match(readFileSync(join(run.runDir, "root-recovery.jsonl"), "utf8"), /recovery stopped: authentication/);
});

test("root: cancelling the 401 retry does not start another request or root recovery", { timeout: 40_000 }, async () => {
  const run = await retryCase([authError], undefined, {
    guarded: true, retry: { baseDelayMs: 2_000, maxAgentDelayMs: 2_000 },
    during: async (session) => {
      await session.waitFor((e) => e.type === "auto_retry_start" || e.type === "agent_settled");
      assert.ok(session.events.some((e) => e.type === "auto_retry_start"), "no cancellable retry was scheduled");
      session.send({ type: "abort_retry", id: "cancel" });
      await session.waitFor((e) => e.type === "response" && e.id === "cancel" && e.success === true);
    },
  });
  assert.equal(run.requests, 1);
  assert.deepEqual(authRecords(run.entries), expectedAuthRecords.slice(0, 1));
  assert.doesNotMatch(JSON.stringify(run.entries), /loop-root-recovery/);
  assert.equal(existsSync(join(run.runDir, "incidents")), false, "cancel is not a root recovery stop");
});

for (const persistent of [false, true]) {
  test(`lane: structured 401 ${persistent ? "stops after two retries" : "recovers without pausing"}`, { timeout: 60_000 }, async () => {
    const server = await startResponsesServer([authError, authError], persistent ? authError : answer("LANE RECOVERED"), { keepBodies: true });
    const agentDir = freshDir("native-retry-lane-home-");
    const subagentTempRoot = freshDir("native-retry-lane-runs-");
    const provider = writeProvider(agentDir, server.baseUrl);
    const launcher = join(HERE, "..", "..", "bin", "loop-pi-nopush");
    mkdirSync(join(agentDir, "agents"));
    mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
      ...fixtureSettings, packages: [PI_SUBAGENTS_PACKAGE_DIR], subagents: { agentExcludeDirs: ["~/.agents"] },
    }));
    writeFileSync(join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({ runnerLaunchers: { nopush: [launcher] } }));
    writeFileSync(join(agentDir, "agents", "worker.md"), [
      "---", "name: worker", "description: Authentication retry fixture", "extensions: []",
      `subagentOnlyExtensions: ${provider}`, "launcher: nopush", "model: fixture/fixture", "---", "Report the result.",
    ].join("\n"));
    const root = startPiRpc({
      extensions: [FAUX_EXTENSION, provider, ROOT_EXTENSION], agentDir, subagentTempRoot, cwd: freshDir("native-retry-lane-work-"),
      sessionArgs: [], extraArgs: ["--exclude-tools", "subagents_enable"],
      fauxScriptPath: writeFauxScript([
        { match: "Launch the fixture", once: true, toolCalls: [{ name: "subagent", args: { agent: "worker", task: "Report the result.", async: true } }] },
        { match: ".*", text: "Root is healthy." },
      ]),
    });
    expectDetachedRuns(subagentTempRoot, 0);
    try {
      root.send({ type: "prompt", id: "launch", message: "Launch the fixture" });
      const launch = await root.waitFor((e) => e.type === "tool_execution_end" && e.toolName === "subagent", 30_000);
      const runId = (launch.result as { details?: { runId?: string } }).details?.runId;
      assert.ok(runId, JSON.stringify(launch.result));
      expectDetachedRuns(subagentTempRoot, 1);
      const asyncDir = join(subagentTempRoot, "async-subagent-runs", runId);
      await waitForCondition(() => {
        const file = join(asyncDir, "process-terminal.json");
        return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).state === "observed";
      }, 30_000);
      await waitForDetachedWriters(subagentTempRoot, 1);
      const status = JSON.parse(readFileSync(join(asyncDir, "status.json"), "utf8"));
      assert.equal(server.requests(), 3, JSON.stringify({ state: status.state, error: status.error }));
      assert.deepEqual(server.bodies(), Array(3).fill(server.bodies()[0]));
      const entries = sessionEntries(status.sessionFile);
      assert.deepEqual(authRecords(entries), expectedAuthRecords);
      assert.doesNotMatch(JSON.stringify(entries), /fixture upstream body/);
      if (persistent) {
        assert.equal(status.state, "failed");
        assert.match(status.error, /^loop-pi hard stop \(authentication: authentication_error\)/);
      } else {
        assert.match(status.state, /^complete[d]?$/);
        assert.equal(status.error, undefined);
        assert.match(JSON.stringify(entries.at(-1)), /LANE RECOVERED/);
        assert.ok(!entries.some((entry) => entry.message?.loopPiHardStop));
      }
    } finally {
      await root.close();
      await server.close();
    }
  });
}

test("a 503 with an unknown JSON code and type before any output retries and then succeeds", { timeout: 40_000 }, async () => {
  const run = await retryCase([httpError(503, "mystery_code", "mystery_type", "Service temporarily unavailable")]);
  assert.equal(run.requests, 2, run.stderr.join(""));
  assert.equal(assistants(run).at(-1)?.stopReason, "stop");
  assert.equal(lastText(run), "RECOVERED");
  assert.ok(!assistants(run).some((m) => m.loopPiHardStop), "a transient failure is never a hard stop");
});

// The hard-stop list and pi's own refusals. `requests` 1 means stopped with no retry.
for (const c of [
  { name: "401 invalid_api_key stops", steps: httpError(401, "invalid_api_key", "authentication_error"), requests: 1, hard: "authentication" },
  { name: "401 with explicit incorrect key text stops", steps: httpError(401, "authentication_error", "authentication_error", "Incorrect API key provided"), requests: 1, hard: "authentication" },
  { name: "401 with no structured auth code or type stops", steps: httpError(401, "unknown", "unknown", "authentication_error"), requests: 1, hard: "authentication" },
  { name: "403 with auth code and type still stops", steps: httpError(403, "authentication_error", "authentication_error"), requests: 1, hard: "authentication" },
  { name: "403 permission stops", steps: httpError(403, "permission_denied", "permission_error"), requests: 1, hard: "authentication" },
  { name: "cyber_policy at 503 stops", steps: httpError(503, "cyber_policy", "server_error"), requests: 1, hard: "policy" },
  { name: "content_policy_violation at 500 stops", steps: httpError(500, "content_policy_violation", "server_error"), requests: 1, hard: "policy" },
  { name: "invalid_encrypted_content at 400 stops", steps: httpError(400, "invalid_encrypted_content", "invalid_request_error"), requests: 1, hard: "encrypted-content" },
  { name: "insufficient_quota stops (pi's own refusal)", steps: httpError(429, "insufficient_quota", "insufficient_quota"), requests: 1, hard: null },
  { name: "subscription_sharing_usage_limit_exceeded stops (pi's own refusal)", steps: httpError(429, "subscription_sharing_usage_limit_exceeded", "usage_limit_reached"), requests: 1, hard: null },
  { name: "429 rate limit retries", steps: httpError(429, "rate_limit_exceeded", "requests"), requests: 2, hard: null },
  { name: "500 retries", steps: httpError(500, "server_error", "server_error"), requests: 2, hard: null },
  { name: "502 retries", steps: httpError(502, "bad_gateway", "server_error"), requests: 2, hard: null },
  { name: "503 overloaded retries", steps: httpError(503, "server_is_overloaded", "service_unavailable_error"), requests: 2, hard: null },
  { name: "504 retries", steps: httpError(504, "gateway_timeout", "server_error"), requests: 2, hard: null },
  { name: "a connection reset before the response retries", steps: [{ destroy: true } as Step], requests: 2, hard: null },
  { name: "a stream cut after the response started retries", steps: [{ frame: { type: "response.created", response: response("resp_cut", "in_progress") } }, { destroy: true } as Step], requests: 2, hard: null },
]) {
  test(`deny-list: ${c.name}`, { timeout: 40_000 }, async () => {
    const run = await retryCase([c.steps]);
    assert.equal(run.requests, c.requests, `${run.stderr.join("")} ${JSON.stringify(assistants(run).map((m) => m.errorMessage))}`);
    const final = assistants(run).at(-1);
    if (c.requests === 1) {
      assert.equal(final?.stopReason, "error");
      assert.equal(run.events.filter((e) => e.type === "auto_retry_start").length, 0, "pi scheduled no retry");
      assert.equal(final?.loopPiHardStop?.category ?? null, c.hard);
      if (c.hard) {
        assert.match(final.errorMessage, /^loop-pi hard stop/);
        assert.doesNotMatch(JSON.stringify(final), /fixture upstream body/, "a hard stop keeps no error body");
      }
    } else {
      assert.equal(final?.stopReason, "stop");
      assert.equal(lastText(run), "RECOVERED");
    }
  });
}

test("a structured 401 does not override disabled or exhausted native retry", { timeout: 40_000 }, async () => {
  const disabled = await retryCase([authError], undefined, { retry: { enabled: false } });
  const exhausted = await retryCase([httpError(503, "overloaded", "server_error"), authError], undefined, { retry: { maxRetries: 1 } });
  assert.equal(disabled.requests, 1);
  assert.equal(exhausted.requests, 2);
  for (const run of [disabled, exhausted]) {
    assert.equal(assistants(run).at(-1)?.loopPiHardStop?.category, "authentication");
    assert.ok(!assistants(run).some((m) => m.loopPiAuthRetry));
  }
});

test("deny-list: context_length_exceeded goes to compaction, not to a retry or a hard stop", { timeout: 40_000 }, async () => {
  const run = await retryCase([httpError(400, "context_length_exceeded", "invalid_request_error", "Your input exceeds the context window of this model.")]);
  const failed = assistants(run)[0];
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.loopPiHardStop, undefined);
  assert.equal(run.events.filter((e) => e.type === "auto_retry_start").length, 0, "no plain retry of an overflow");
  assert.ok(run.events.some((e) => e.type === "compaction_start" && (e as any).reason === "overflow"), JSON.stringify(run.events.map((e) => e.type)));
});

test("a tool call in a failed stream never runs on replay", { timeout: 40_000 }, async () => {
  const call = { id: "fc_1", type: "function_call", call_id: "call_failed", name: "bash", arguments: JSON.stringify({ command: "printf ran > side-effect" }) };
  const run = await retryCase([[
    { frame: { type: "response.created", response: response("resp_1", "in_progress") } },
    { frame: { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } } },
    { frame: { type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta: call.arguments } },
    { frame: { type: "response.output_item.done", output_index: 0, item: call } },
    { frame: { type: "response.failed", response: { ...response("resp_1", "failed"), error: { code: "server_error", message: "The server had an error while processing your request." } } } },
  ]]);
  assert.equal(run.requests, 2, run.stderr.join(""));
  assert.equal(lastText(run), "RECOVERED");
  assert.equal(existsSync(join(run.cwd, "side-effect")), false, "the failed response's tool call never ran");
  assert.equal(run.events.filter((e) => e.type === "tool_execution_start").length, 0);
  const replay = JSON.stringify(run.bodies[1]?.input ?? []);
  assert.doesNotMatch(replay, /call_failed/, "the retry does not replay the failed attempt's tool call");
});
