// Real-CLI test: the pinned pi in RPC mode with the faux provider, the real speed extension and loop-status,
// whose panel shows the tiers on its `root` line. /speed is
// a registered command that writes the run's speed file; an RPC launch is never asked a question.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupAll, FAUX_EXTENSION, freshDir, startPiRpc, writeFauxScript, type RpcEvent } from "../loop-guard/rpc-test-helpers.ts";
import { readEffort } from "./effort.ts";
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

test("an Orca chat: launch questions, Orca's effort picker and confirmations over the RPC frames Orca reads", { timeout: 60_000 }, async () => {
  const runDir = freshDir("speed-chat-run-");
  // A real Astra entry with a placeholder key: only commands run, so nothing is requested from a provider.
  const session = startPiRpc({
    extensions: [FAUX_EXTENSION, join(import.meta.dirname, "index.ts")], agentDir: freshDir("speed-chat-home-"), cwd: freshDir("speed-chat-cwd-"),
    subagentTempRoot: freshDir(), fauxScriptPath: writeFauxScript([{ match: ".*", text: "ok" }]),
    extraArgs: ["--provider", "openai", "--model", "gpt-6.3-astra", "--thinking", "high"],
    env: { LOOP_PI_RUN_DIR: runDir, ORCA_STRUCTURED_SESSION: "1", OPENAI_API_KEY: "placeholder" },
  });
  const answer = async (title: string, start: string) => {
    const ask = await session.waitFor((e) => e.type === "extension_ui_request" && e.method === "select" && String(e.title).startsWith(title));
    assert.equal(ask.timeout, undefined, "Orca would keep showing a question that pi had timed out");
    session.send({ type: "extension_ui_response", id: ask.id, value: (ask.options as string[]).find((o) => o.startsWith(start)) });
  };
  const shown = (text: string) => session.waitFor((e) => {
    const message = e.message as { role?: string; display?: boolean; content?: unknown } | undefined;
    return e.type === "message_end" && message?.role === "custom" && message.display === true && String(message.content).includes(text);
  });
  try {
    await answer("Reasoning effort", "Persistent");
    await answer("Speed for the root", "Fast");
    await answer("Speed for the lanes", "Standard");
    await shown("effort persistent · speed root fast · lanes std");
    assert.deepEqual(readSpeed(runDir), { root: "fast", lanes: "standard" });
    assert.equal(readEffort(runDir), "persistent");

    session.send({ type: "set_thinking_level", id: "same", level: "high" });
    await session.waitForResponse("same");
    assert.equal(readEffort(runDir), "persistent", "Orca resending the level in force changes nothing");
    session.send({ type: "set_thinking_level", id: "pick", level: "low" });
    await shown("effort low, from the next request; Orca's effort setting ended persistent");
    assert.equal(readEffort(runDir), "low");

    session.send({ type: "get_commands", id: "list" });
    const listed = (await session.waitForResponse("list")).data as { commands: { name: string }[] };
    assert.ok(["effort", "speed"].every((name) => listed.commands.some((c) => c.name === name)));
    session.send({ type: "prompt", id: "typed", message: "/speed both fast" });
    await shown("speed root fast · lanes fast, from the next request");
    assert.deepEqual(readSpeed(runDir), { root: "fast", lanes: "fast" });
    assert.equal(session.events.filter((e) => e.type === "agent_start").length, 0, "no confirmation starts a turn");
  } finally {
    await session.close();
  }
});
