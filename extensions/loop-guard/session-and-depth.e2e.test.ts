import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { adoptNopushLauncher } from "../test-support/lane-agents.ts";
import { FAUX_EXTENSION, PI_SUBAGENTS_PACKAGE_DIR, ROOT_EXTENSION, cleanupAllAfterExit, expectDetachedRuns, freshDir, startPiRpc, waitForCondition, waitForDetachedWriters, writeFauxScript, type PiRpcSession } from "./rpc-test-helpers.ts";

after(() => cleanupAllAfterExit());

function rpc(session: PiRpcSession) {
  let sequence = 0;
  return async (type: string, fields: Record<string, unknown> = {}) => {
    const id = `request-${++sequence}`;
    session.send({ type, id, ...fields });
    const event = await session.waitFor(e => e.type === "response" && e.id === id).catch(error => {
      throw new Error(`${type}: ${error.message}; events: ${session.events.map(e => `${e.type}:${e.command ?? ""}`).join(", ")}`);
    });
    assert.equal(event.success, true, `${type} response must succeed`);
    return event.data;
  };
}

test("root shell receives only the current bare session id across new, resume and shutdown", { timeout: 45_000 }, async () => {
  const agentDir = freshDir();
  const cwd = freshDir();
  const observer = join(cwd, "lifecycle.ts");
  writeFileSync(observer, `import { appendFileSync } from "node:fs";
    export default function (pi) {
      pi.on("session_shutdown", (event, ctx) => {
        appendFileSync(ctx.cwd + "/shutdown", event.reason + ":" + (process.env.LOOP_PI_SESSION_ID === undefined) + "\\n");
      });
      pi.registerCommand("quit-fixture", { handler: (_args, ctx) => ctx.shutdown() });
    }`);
  const session = startPiRpc({
    agentDir, cwd, subagentTempRoot: freshDir(), sessionArgs: [],
    extensions: [FAUX_EXTENSION, ROOT_EXTENSION, observer],
    env: { HOME: cwd, USERPROFILE: cwd, LOOP_PI_SESSION_ID: "stale-fixture-value" },
    fauxScriptPath: writeFauxScript([
      { match: "PROBE_ENV", once: true, toolCalls: [{ name: "bash", args: { command: `printf '%s' "$LOOP_PI_SESSION_ID" > observed` } }] },
      { match: ".*", text: "done" },
    ]),
  });
  const request = rpc(session);
  try {
    await request("prompt", { message: "PROBE_ENV" });
    await session.waitFor(e => e.type === "agent_settled");
    const original = await request("get_state") as { sessionId: string; sessionFile: string };
    assert.match(original.sessionId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    assert.ok(readFileSync(join(cwd, "observed"), "utf8") === original.sessionId, "agent bash must get the current bare id, not an inherited value");
    const shellMatches = async (id: string) => {
      const { output, exitCode } = await request("bash", { command: `printf '%s' "$LOOP_PI_SESSION_ID"`, excludeFromContext: true }) as { output: string; exitCode: number };
      assert.equal(exitCode, 0);
      assert.ok(output === id, "new shell must get the replacement session id");
    };
    assert.deepEqual(await request("new_session"), { cancelled: false });
    const next = await request("get_state") as { sessionId: string };
    assert.ok(next.sessionId !== original.sessionId);
    await shellMatches(next.sessionId);
    assert.deepEqual(await request("switch_session", { sessionPath: original.sessionFile }), { cancelled: false });
    await shellMatches(original.sessionId);
    await request("prompt", { message: "/quit-fixture" });
    await waitForCondition(() => session.child.exitCode !== null || undefined, 5_000);
    assert.equal(session.child.exitCode, 0);
    assert.equal(readFileSync(join(cwd, "shutdown"), "utf8"), "new:true\nresume:true\nquit:true\n");
  } finally { await session.close(); }
});

for (const depthOverride of [undefined, "2"]) {
  test(`native lane cannot launch or resume children (${depthOverride ? "depth override" : "configured depth"})`, { timeout: 75_000 }, async () => {
    const agentDir = freshDir();
    const subagentTempRoot = freshDir();
    const cwd = freshDir();
    const configDir = join(agentDir, "extensions", "subagent");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(join(agentDir, "agents"));
    const template = readFileSync(new URL("../../home/extensions/subagent/config.json", import.meta.url), "utf8");
    writeFileSync(join(configDir, "config.json"), template.replaceAll("{{HOME}}", agentDir));
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [PI_SUBAGENTS_PACKAGE_DIR], defaultProjectTrust: "never", subagents: { disableBuiltins: true, agentExcludeDirs: ["~/.agents"] } }));
    // Give the fixture lane the native management tool even if shipped prompts or agent files change.
    for (const agent of ["senior", "worker"]) writeFileSync(join(agentDir, "agents", `${agent}.md`), [
      "---", `name: ${agent}`, "description: Fixture lane", "tools: bash, subagent, subagent_resume, subagent_status", "extensions: []",
      `subagentOnlyExtensions: ${FAUX_EXTENSION}`, "model: faux/faux-1", "---", "Fixture.",
    ].join("\n"));
    adoptNopushLauncher(agentDir);
    const session = startPiRpc({
      agentDir, cwd, subagentTempRoot, sessionArgs: [], extensions: [FAUX_EXTENSION, ROOT_EXTENSION], extraArgs: ["--exclude-tools", "subagents_enable"],
      env: { HOME: cwd, USERPROFILE: cwd, PI_SUBAGENT_MAX_DEPTH: depthOverride, LOOP_PI_SESSION_ID: "stale-fixture-value" },
      fauxScriptPath: writeFauxScript([
        { match: "ROOT_START", once: true, toolCalls: [{ name: "subagent", args: { agent: "senior", task: "LANE_PROBE" } }] },
        { match: "LANE_PROBE", once: true, toolCalls: [
          { name: "subagent", args: { agent: "worker", task: "NESTED_PROBE", async: true } },
          { name: "subagent_resume", args: { id: "fixture-run-not-present", message: "continue" } },
          { name: "subagent_status", args: {} },
          { name: "bash", args: { command: 'test "${LOOP_PI_SESSION_ID+x}" != x' } },
        ] },
        { match: ".*", text: "done" },
      ]),
    });
    try {
      await rpc(session)("prompt", { message: "ROOT_START" });
      const launch = await session.waitFor(e => e.type === "tool_execution_end" && e.toolName === "subagent");
      assert.ok(!launch.isError, `the root can still launch a native lane: ${JSON.stringify(launch.result)}`);
      expectDetachedRuns(subagentTempRoot, 1);
      await waitForDetachedWriters(subagentTempRoot, 1, 40_000);
      const sessions = join(agentDir, "sessions");
      const tools = readdirSync(sessions, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name === "session.jsonl")
        .flatMap(entry => readFileSync(join(entry.parentPath, entry.name), "utf8").trim().split("\n"))
        .map(line => JSON.parse(line).message)
        .filter(message => message?.role === "toolResult");
      const results = tools.filter(message => ["subagent", "subagent_resume", "subagent_status"].includes(message.toolName));
      assert.equal(results.filter(message => message.isError && /only the root may launch or resume lanes/.test(message.content[0].text)).length, 2, "both native execution requests must be refused by the lane guard");
      assert.equal(results.filter(message => !message.isError).length, 1, "lane management remains available");
      assert.ok(tools.some(message => message.toolName === "bash" && !message.isError), "the native child shell must not inherit a session id");
      const [run] = readdirSync(join(subagentTempRoot, "async-subagent-runs")).filter(name => !name.startsWith("."));
      const launchRecord = JSON.parse(readFileSync(join(subagentTempRoot, "async-subagent-launches", run, "recovery-descriptor.json"), "utf8"));
      assert.equal(launchRecord.maxSubagentDepth, depthOverride ? 2 : 1, "guard refusals hold even when the native override reached the runner");
    } finally { await session.close(); }
  });
}
