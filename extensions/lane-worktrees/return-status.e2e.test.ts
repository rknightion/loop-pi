import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { FAUX_EXTENSION, cleanupAll, freshDir, startPiRpc, writeFauxScript } from "../loop-guard/rpc-test-helpers.ts";

const LANE = fileURLToPath(new URL("../loop-wait/lane.ts", import.meta.url));
after(() => cleanupAll());

for (const [initial, retry] of [["done", "candidate"], ["done", "still-invalid"], ["candidate", null], ["partial", null]] as const) {
  test(`lane return status advisory: ${initial} -> ${retry ?? "no restatement"}`, { timeout: 30_000 }, async () => {
    const block = (status: string) => "```lane-return\n" + JSON.stringify({ v: 3, status, followups: [], questions: status === "partial" ? ["Finish documentation"] : [] }) + "\n```";
    const script = writeFauxScript([
      { match: "Restate your lane return", once: true, text: block(retry ?? "unexpected-restatement") },
      { match: "RETURN_NOW", once: true, text: block(initial) },
      { match: ".*", text: "unexpected turn" },
    ]);
    const session = startPiRpc({ extensions: [FAUX_EXTENSION, LANE], fauxScriptPath: script, cwd: freshDir(), agentDir: freshDir(), subagentTempRoot: freshDir(), sessionArgs: [] });
    try {
      session.send({ type: "prompt", message: "RETURN_NOW" });
      await session.waitFor((e) => e.type === "agent_settled", 20_000);
      const assistants = session.events.flatMap((e) => {
        const m = e.message as { role?: string; content?: { type: string; text?: string }[] } | undefined;
        return e.type === "message_end" && m?.role === "assistant" ? (m.content ?? []).filter((p) => p.type === "text").map((p) => p.text) : [];
      });
      assert.deepEqual(assistants, retry === null ? [block(initial)] : [block(initial), block(retry)]);
    } finally {
      await session.close();
    }
  });
}
