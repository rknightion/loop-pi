// Real-CLI test: the pinned pi in RPC mode with the faux provider, the real speed extension and loop-status,
// whose panel shows the tiers on its `root` line. /speed is
// a registered command that writes the run's speed file; an RPC launch is never asked a question.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupAll, FAUX_EXTENSION, freshDir, startPiRpc, writeFauxScript, type RpcEvent } from "../loop-guard/rpc-test-helpers.ts";
import { readSpeed } from "./tier.ts";

after(cleanupAll);

test("/speed sets the lanes and the root in the run file and the loop panel; RPC asks nothing at launch", { timeout: 60_000 }, async () => {
  const runDir = freshDir("speed-run-");
  const session = startPiRpc({
    extensions: [FAUX_EXTENSION, join(import.meta.dirname, "index.ts"), join(import.meta.dirname, "..", "loop-status", "index.ts")], agentDir: freshDir("speed-home-"), cwd: freshDir("speed-cwd-"),
    subagentTempRoot: freshDir(), fauxScriptPath: writeFauxScript([{ match: ".*", text: "ok" }]), env: { LOOP_PI_RUN_DIR: runDir },
  });
  const isStatus = (text: string) => (e: RpcEvent) => e.type === "extension_ui_request" && e.method === "setWidget" && e.widgetKey === "loop-status"
    && Array.isArray(e.widgetLines) && (e.widgetLines as string[]).some((line) => line.startsWith("root ") && line.endsWith(` · ${text}`));
  try {
    await session.waitFor(isStatus("speed std · lanes std"), 30_000);
    session.send({ type: "prompt", id: "a", message: "/speed lanes ultrafast" });
    await session.waitFor(isStatus("speed std · lanes ultra"), 20_000);
    assert.deepEqual(readSpeed(runDir), { root: "standard", lanes: "ultrafast" });
    session.send({ type: "prompt", id: "b", message: "/speed root fast" });
    await session.waitFor(isStatus("speed fast · lanes ultra"), 20_000);
    assert.deepEqual(readSpeed(runDir), { root: "fast", lanes: "ultrafast" });
    assert.equal(session.events.filter((e) => e.type === "extension_ui_request" && e.method === "select").length, 0);
  } finally {
    await session.close();
  }
});
