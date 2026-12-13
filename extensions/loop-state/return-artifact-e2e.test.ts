// Native Pi RPC + public faux provider: no live runtime homes or model calls.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loopFixture, cleanupFixtures } from "../loop-continuation/test-fixture.ts";
import { cleanupAll, FAUX_EXTENSION, freshDir, PI_SUBAGENTS_PACKAGE_DIR, ROOT_EXTENSION, startPiRpc, waitForCondition, writeFauxScript } from "../loop-guard/rpc-test-helpers.ts";
import { hermeticFixtureEnv } from "../test-support/hermetic-env.ts";

const STATE = fileURLToPath(new URL("./index.ts", import.meta.url));
const CONTINUATION = fileURLToPath(new URL("../loop-continuation/index.ts", import.meta.url));
const BIN = fileURLToPath(new URL("../../bin/loop-state", import.meta.url));
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
after(() => { cleanupAll(); cleanupFixtures(); });
const append = (log: string, ...args: string[]) => execFileSync(BIN, ["append", log, ...args], { env: hermeticFixtureEnv(), timeout: 10_000, stdio: "pipe" });

// Prove native transport already meets the preview requirement; add no wrapper.
for (const explicitOutput of [true, false]) {
test(`native async public subagent return previews 2000 characters and retains the complete normalized package artifact: ${explicitOutput ? "explicit" : "default"}`, { timeout: 90_000 }, async (t) => {
  const s = loopFixture({ root: "faux/faux-1" });
  mkdirSync(join(s.agentDir, "agents"));
  writeFileSync(join(s.agentDir, "settings.json"), JSON.stringify({ packages: [PI_SUBAGENTS_PACKAGE_DIR], defaultProjectTrust: "never", subagents: { agentExcludeDirs: ["~/.agents"] } }));
  writeFileSync(join(s.agentDir, "agents", "worker.md"), ["---", "name: worker", "description: Fixture", "tools: read", "model: faux/faux-1", "extensions: []", `subagentOnlyExtensions: ${FAUX_EXTENSION}`, "---", "Fixture"].join("\n"));
  const block = '```lane-return\n' + JSON.stringify({ v: 2, lane: "L1", status: "complete", sha: null, landed: false, base: "fixture", check: "fixture", exit: 0, tail: "ok", ci: null, coderabbit: null, questions: [] }) + '\n```';
  const full = block + '\n' + "native-output-line\n".repeat(500);
  // Independent scripted expectation for the resolved artifact, not saved-file readback or
  // an imported/duplicated normalizer. Only the terminal newline is absent in this fixture;
  // all 500 lines and the complete structured lane-return block must remain.
  const expectedArtifact = [block, ...Array(500).fill("native-output-line")].join("\n");
  const assertArtifact = (bytes: string | Buffer) => assert.equal(hash(bytes), hash(expectedArtifact), "complete resolved artifact integrity");
  const observer = join(freshDir(), "observer.ts");
  const completions = join(s.repo, "completed.jsonl");
  const actualRequests = join(s.repo, "requests.jsonl");
  writeFileSync(observer, `import { appendFileSync } from "node:fs"; export default function(pi) { pi.events.on("subagent:async-complete", d => appendFileSync(${JSON.stringify(completions)}, JSON.stringify({runId:d.runId, sessionId:d.sessionId, path:d.results?.[0]?.savedOutputPath ?? d.results?.[0]?.artifactPaths?.outputPath, output:d.results?.[0]?.output}) + "\\n")); }`);
  const requestedOutput = explicitOutput ? join(s.runDir, "full-return.md") : undefined;
  const session = startPiRpc({ extensions: [FAUX_EXTENSION, CONTINUATION, STATE, observer], agentDir: s.agentDir, subagentTempRoot: freshDir(), cwd: s.repo, sessionArgs: [], extraArgs: ["--exclude-tools", "subagents_enable"], env: { LOOP_PI_RUN_DIR: s.runDir, LOOP_PI_FAUX_REQUEST_LOG: actualRequests },
    fauxScriptPath: writeFauxScript([
      { match: "NATIVE_PREVIEW", once: true, toolCalls: [{ name: "subagent", args: { agent: "worker", task: "Lane: L1 · Task: T-1 · Tier: routine\nObjective: CHILD_PREVIEW", async: true, worktree: false, ...(requestedOutput ? { output: requestedOutput } : {}) } }] },
      { match: "CHILD_PREVIEW", text: full },
      { match: ".*", text: "PAUSED: fixture awaits the next explicit input." },
    ]) });
  try {
    session.send({ type: "prompt", id: "arm", message: s.launch });
    await session.waitFor(e => e.type === "agent_settled");
    append(s.log, "admit", "task=T-1", "source=first-wave", "owned=a/**", "accept=fixture", "tier=routine");
    session.send({ type: "prompt", id: "spawn", message: "NATIVE_PREVIEW" });
    const ret = await waitForCondition(() => { try { return readFileSync(s.log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).find(r => r.ev === "return"); } catch { return undefined; } }, 60_000);
    assert.equal(ret.status, "complete", "the unpreviewed completion still supplies the return block");
    assert.equal(ret.check, "fixture");
    const output = ret.artifact;
    assert.ok(typeof output === "string" && output.startsWith("/"), "native full artifact path is durable in the strict state log");
    if (requestedOutput) assert.equal(output, requestedOutput);
    const saved = readFileSync(ret.artifact);
    // Fail-first evidence also runs this native boundary with the old raw-byte assertion.
    assert.throws(() => assert.equal(hash(saved), hash(full)), { code: "ERR_ASSERTION" }, "raw terminal bytes are not the resolved boundary");
    assertArtifact(saved);
    for (const damaged of [expectedArtifact.replace("native-output-line", "changed-output-line"),
      expectedArtifact.replace("\nnative-output-line\n", "\n native-output-line\n"), expectedArtifact.slice(0, 2000)]) {
      assert.throws(() => assertArtifact(damaged), { code: "ERR_ASSERTION" }, "substantive text, internal whitespace and truncation must fail");
    }
    t.diagnostic(JSON.stringify({ rawBytes: Buffer.byteLength(full), rawSha256: hash(full),
      expectedBytes: Buffer.byteLength(expectedArtifact), expectedSha256: hash(expectedArtifact), savedBytes: saved.length, savedSha256: hash(saved) }));
    const done = readFileSync(completions, "utf8").trim().split("\n").map(l => JSON.parse(l))[0];
    assert.equal(done.runId, ret.run);
    assert.equal(done.path, output);
    // Display is the complete normalized body plus native reference framing, not the artifact.
    const reference = `Output saved to: ${output} (${(Buffer.byteLength(expectedArtifact) / 1024).toFixed(1)} KB, ${expectedArtifact.split("\n").length} lines). Read this file if needed.`;
    assert.equal(done.output, explicitOutput ? expectedArtifact + "\n\n" + reference : expectedArtifact, "independent native display framing");
    assert.ok(done.output.startsWith(block), "completion retains the full structured return, not just preview metadata");
    // Idle notifications bypass extension message_end: read the real persisted/native projection.
    session.send({ type: "get_messages", id: "preview-projection" });
    const projected = await session.waitFor(e => e.type === "response" && e.id === "preview-projection");
    const content = (projected.data as any).messages.find((m: any) => m.customType === "subagent-notify").content as string;
    const start = content.indexOf(block);
    assert.ok(start >= 0, "preview retains the genuine leading return block");
    const cut = content.indexOf("\n…", start);
    assert.ok(cut > start && cut - start <= 2000, "native child-output preview is bounded independently of full bytes");
    assert.ok(content.includes(output), "preview points to the actual full output file");
    assert.ok(Buffer.byteLength(content) < 4000, "native framing plus preview stays bounded at root");
    const settledCount = session.events.filter(e => e.type === "agent_settled").length;
    session.send({ type: "prompt", id: "inspect", message: "inspect saved completion" });
    await session.waitFor(e => e.type === "agent_settled" && session.events.filter(x => x.type === "agent_settled").length > settledCount);
    const requests = readFileSync(actualRequests, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const request = requests.at(-1);
    // The faux provider logs what it receives, after every context and context_with_system handler.
    // pi sends the custom notice as a user message; pi-subagents 0.83.0 marks it in context_with_system.
    const marker = '<pi_subagents_notice type="subagent-notify" origin="automated message from the pi-subagents extension, not typed by the user">';
    const textOf = (m: any) => typeof m.content === "string" ? m.content : m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("");
    const notify = request.find((m: any) => m.role === "user" && textOf(m).startsWith(marker));
    assert.ok(notify, "the next actual provider request contains the marked native completion");
    assert.equal(textOf(notify), `${marker}\n${content}\n</pi_subagents_notice>`, "the real request receives the same bounded native preview and actual path");
    assert.ok(!JSON.stringify(request).includes(expectedArtifact), "the complete artifact must stay out of the next real request");
    assertArtifact(readFileSync(ret.artifact));
  } finally { await session.close(); }
});

}
// loop-state adds no compaction trigger of its own: pi's threshold alone decides when a root compacts.
// 900k characters reads as about 225k of the faux model's 272k window: past 80 percent, under pi's threshold.
test("neither high usage nor a landed push compacts a root below pi's own threshold", { timeout: 90_000 }, async () => {
  const s = loopFixture({ root: "faux/faux-1" });
  writeFileSync(join(s.agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false }, packages: [PI_SUBAGENTS_PACKAGE_DIR], defaultProjectTrust: "never", subagents: { agentExcludeDirs: ["~/.agents"] } }));
  const remote = freshDir("budget-remote-");
  execFileSync("git", ["init", "--bare", "-q"], { cwd: remote });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: s.repo });
  const session = startPiRpc({
    extensions: [FAUX_EXTENSION, ROOT_EXTENSION, CONTINUATION, STATE], agentDir: s.agentDir,
    subagentTempRoot: freshDir(), cwd: s.repo, sessionArgs: [], env: { LOOP_PI_RUN_DIR: s.runDir },
    fauxScriptPath: writeFauxScript([
      { match: "PUSH_NOW", once: true, toolCalls: [{ name: "bash", args: { command: "git push origin HEAD:refs/heads/main" } }] },
      { match: ".*", text: "PAUSED: fixture awaits the next explicit input." },
    ]),
  });
  const settled = () => session.events.filter(e => e.type === "agent_settled").length;
  try {
    session.send({ type: "prompt", id: "arm", message: s.launch });
    await session.waitFor(e => e.type === "agent_settled");
    append(s.log, "admit", "task=T-1", "source=first-wave", "owned=a/**", "accept=fixture", "tier=routine");
    session.send({ type: "prompt", id: "large", message: "history ".repeat(112_500) });
    await session.waitFor(e => e.type === "agent_settled" && settled() === 2);
    session.send({ type: "prompt", id: "push", message: "PUSH_NOW" });
    await session.waitFor(e => e.type === "agent_settled" && settled() === 3);
    const bash = session.events.find(e => e.type === "tool_execution_end" && e.toolName === "bash") as any;
    assert.equal(bash.isError, false, JSON.stringify(bash));
    // A trigger at a settled boundary would run before this later turn is answered.
    session.send({ type: "prompt", id: "after", message: "short follow-up" });
    await session.waitFor(e => e.type === "agent_settled" && settled() === 4);
    assert.equal(session.events.filter(e => e.type === "compaction_start").length, 0);
    session.send({ type: "get_session_stats", id: "stats" });
    const stats = await session.waitFor(e => e.type === "response" && e.id === "stats") as any;
    assert.ok(stats.data.contextUsage.percent >= 80, JSON.stringify(stats.data.contextUsage));
  } finally { await session.close(); }
});
