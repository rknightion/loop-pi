// Real-CLI proof on the faux provider: a loop root whose previous compaction summary is over the limit
// gets one added rewrite instruction in the summariser's request, through pi's own compact() and the
// session's model; a failed request falls back to pi's normal compaction; a short summary and a
// session that is not a loop root are summarised as before.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanupAll, FAUX_EXTENSION, freshDir, startPiRpc, writeFauxScript } from "../loop-guard/rpc-test-helpers.ts";

const STATE = fileURLToPath(new URL("./index.ts", import.meta.url));
const LIMIT_TEXT = "at most 40,000 characters";
after(() => cleanupAll());

/** Seeds a first summary of `seedChars` characters, then compacts again. */
async function compactTwice(opts: { loopRoot: boolean; seedChars: number; limited?: Record<string, unknown> }) {
  const repo = freshDir("loop-state-limit-repo-");
  const agentDir = freshDir("loop-state-limit-agent-");
  mkdirSync(join(repo, "codex"));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 20 } }));
  const stub = join(freshDir("loop-state-limit-stub-"), "launch-stub.ts");
  writeFileSync(
    stub,
    `export default function (pi) { pi.events.on("loop-continuation:query-launch", (d) => d.reply({ reportPath: ${JSON.stringify(join(repo, "codex", "closeout-camp-loop1.md"))} })); }\n`,
  );
  const requests = join(agentDir, "requests.jsonl");
  const session = startPiRpc({
    extensions: [FAUX_EXTENSION, STATE, ...(opts.loopRoot ? [stub] : [])],
    fauxScriptPath: writeFauxScript([
      { match: LIMIT_TEXT, text: "LIMITED-SUMMARY", ...opts.limited },
      { match: "<previous-summary>", text: "NORMAL-UPDATE" },
      { match: "context checkpoint", text: "s".repeat(opts.seedChars) },
      { match: ".*", text: "FAUX reply" },
    ]),
    agentDir,
    subagentTempRoot: freshDir("loop-state-limit-sub-"),
    cwd: repo,
    env: { LOOP_PI_FAUX_REQUEST_LOG: requests },
  });
  const prompt = async (message: string) => {
    const settled = session.events.filter((e) => e.type === "agent_settled").length;
    session.send({ type: "prompt", id: message, message });
    await session.waitFor(() => session.events.filter((e) => e.type === "agent_settled").length > settled);
  };
  const compact = async (id: string) => {
    session.send({ type: "compact", id });
    const response = await session.waitFor((e) => e.type === "response" && e.id === id);
    assert.equal(response.success, true, JSON.stringify(response).slice(0, 400));
    return (response.data as { summary: string }).summary;
  };
  try {
    await prompt("first message " + "a".repeat(400));
    await prompt("second message " + "b".repeat(400));
    await compact("c1");
    await prompt("third message " + "c".repeat(400));
    await prompt("fourth message " + "d".repeat(400));
    const summary = await compact("c2");
    const updates = readFileSync(requests, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.stringify(JSON.parse(line)))
      .filter((request) => request.includes("<previous-summary>"));
    return { summary, updates, repo };
  } finally {
    await session.close();
  }
}

test("a loop root's 200,000-character summary is rewritten under the added limit", { timeout: 90_000 }, async () => {
  const r = await compactTwice({ loopRoot: true, seedChars: 200_000 });
  assert.equal(r.updates.length, 1, "one summariser request rewrites the whole summary");
  assert.ok(r.updates[0].includes(LIMIT_TEXT), "the limit reaches the summariser");
  assert.ok(r.updates[0].includes(join(r.repo, "codex", "state-camp-loop1.jsonl")), "the request names the run's state log");
  assert.ok(r.updates[0].includes("s".repeat(200_000)), "the previous summary is in the request to be rewritten");
  assert.ok(r.summary.startsWith("LIMITED-SUMMARY"), r.summary.slice(0, 200));
});

test("a failed limited request falls back to pi's normal compaction", { timeout: 90_000 }, async () => {
  const r = await compactTwice({ loopRoot: true, seedChars: 200_000, limited: { stopReason: "error", errorMessage: "scripted refusal" } });
  assert.ok(r.updates.some((request) => request.includes(LIMIT_TEXT)), "the limited request was tried");
  assert.ok(!r.updates.at(-1)!.includes(LIMIT_TEXT), "the fallback request carries no added limit");
  assert.ok(r.summary.includes("NORMAL-UPDATE"), r.summary.slice(0, 200));
});

for (const [name, opts] of [
  ["a short summary", { loopRoot: true, seedChars: 39_000 }],
  ["a session that is not a loop root", { loopRoot: false, seedChars: 200_000 }],
] as const) {
  test(`${name} is compacted as before`, { timeout: 90_000 }, async () => {
    const r = await compactTwice(opts);
    assert.ok(r.updates.length > 0, "the second compaction updated the previous summary");
    assert.ok(r.updates.every((request) => !request.includes(LIMIT_TEXT)), "no added limit");
    assert.ok(r.summary.includes("NORMAL-UPDATE"), r.summary.slice(0, 200));
  });
}
