import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupAll as loopGuardCleanupAll } from "../loop-guard/rpc-test-helpers.ts";
import { cleanupAll as loopWaitCleanupAll } from "../loop-wait/test-helpers.ts";
import {
  cleanupAll,
  cleanupAllAfterExit,
  expectDetachedRuns,
  freshDir,
  startPiRpc,
  writeFauxScript,
} from "./rpc-harness.ts";

after(() => cleanupAllAfterExit());

test("close keeps child tracked until exit event and cleanupAll refuses while a writer is live", async () => {
  const scratchDir = freshDir("rpc-harness-test-");
  const scriptPath = writeFauxScript([{ match: ".*", text: "ok" }]);
  const mockCliPath = join(scratchDir, "mock-rpc-cli.mjs");

  // Emits a split JSONL line, a malformed line, responds to ping, and delays exit on stdin EOF
  // so the test can observe the window between close() start and the child's exit event.
  writeFileSync(
    mockCliPath,
    [
      'process.stdout.write("not-json\\n");',
      'process.stdout.write(\'{"type":\');',
      'setTimeout(() => process.stdout.write(\'"ready"}\\r\\n\'), 10);',
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk.toString("utf8");',
      '  let idx;',
      '  while ((idx = buf.indexOf("\\n")) >= 0) {',
      '    const line = buf.slice(0, idx).trim();',
      '    buf = buf.slice(idx + 1);',
      '    if (!line) continue;',
      '    const cmd = JSON.parse(line);',
      '    if (cmd.type === "ping") {',
      '      process.stdout.write(JSON.stringify({ type: "response", id: cmd.id, ok: true }) + "\\n");',
      "    }",
      "  }",
      "});",
      'process.stdin.on("end", () => {',
      '  setTimeout(() => process.exit(0), 200);',
      "});",
    ].join("\n"),
  );

  const session = startPiRpc({
    extensions: [],
    fauxScriptPath: scriptPath,
    agentDir: scratchDir,
    subagentTempRoot: scratchDir,
    cwd: scratchDir,
    cliPath: mockCliPath,
    label: "rpc-harness test",
  });

  await session.waitFor((e) => e.type === "ready");
  session.send({ type: "ping", id: "p1" });
  const response = await session.waitForResponse("p1");
  assert.equal(response.ok, true);

  assert.throws(() => cleanupAll(), /retaining fixture directories: writers require asynchronous cleanup/);
  assert.throws(() => loopGuardCleanupAll(), /retaining fixture directories: writers require asynchronous cleanup/);
  assert.throws(() => loopWaitCleanupAll(), /retaining fixture directories: writers require asynchronous cleanup/);
  assert.equal(existsSync(scratchDir), true);

  const closing = session.close();
  assert.equal(session.child.exitCode, null);
  assert.equal(session.child.signalCode, null);
  assert.throws(() => cleanupAll(), /retaining fixture directories: writers require asynchronous cleanup/);
  assert.throws(() => loopWaitCleanupAll(), /retaining fixture directories: writers require asynchronous cleanup/);
  assert.equal(existsSync(scratchDir), true);

  await closing;
  assert.equal(session.child.exitCode, 0);

  cleanupAll();
  assert.equal(existsSync(scratchDir), false);
});

test("cleanupAll refuses while detached runs are expected until cleanupAllAfterExit drains", async () => {
  const root = freshDir("rpc-harness-detached-");
  mkdirSync(join(root, "async-subagent-runs"), { recursive: true });
  expectDetachedRuns(root, 0);

  assert.throws(() => cleanupAll(), /retaining fixture directories: writers require asynchronous cleanup/);
  assert.equal(existsSync(root), true);

  await cleanupAllAfterExit();
  assert.equal(existsSync(root), false);
});
