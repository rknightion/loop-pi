import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  cleanupAllAfterExit,
  freshDir,
  type PiRpcSession,
  type RpcEvent,
  startPiRpc,
  writeFauxScript,
  FAUX_EXTENSION,
} from "../test-support/rpc-harness.ts";
import { askThroughDialogs, OTHER_CHOICE, parseMultiAnswer } from "./chat.ts";
import type { QuestionItem } from "./core.ts";

after(() => cleanupAllAfterExit());

const single: QuestionItem = {
  id: "drink",
  header: "Drink",
  question: "Tea or coffee?",
  multiSelect: false,
  options: [{ label: "Tea", description: "calmer", recommended: true }, { label: "Coffee" }],
};
const multi: QuestionItem = { ...single, id: "extras", header: "Extras", question: "Extras?", multiSelect: true };
const batch = (...questions: QuestionItem[]) => ({ batchId: "q-1", createdAt: "2030-01-01T00:00:00Z", questions });

test("parseMultiAnswer reads option numbers, typed text or both, and refuses unknown numbers", () => {
  assert.deepEqual(parseMultiAnswer(multi, "2, 1"), { ok: true, selected: ["Tea", "Coffee"] });
  assert.deepEqual(parseMultiAnswer(multi, "1; and milk"), { ok: true, selected: ["Tea"], otherText: "and milk" });
  assert.deepEqual(parseMultiAnswer(multi, "2 sugars; stirred"), { ok: true, selected: [], otherText: "2 sugars; stirred" });
  assert.equal(parseMultiAnswer(multi, "3").ok, false);
  assert.equal(parseMultiAnswer(multi, "  ").ok, false);
});

function scriptedUi(replies: Array<string | undefined>) {
  const asked: Array<{ kind: string; title: string; options?: string[] }> = [];
  return {
    asked,
    ui: {
      select: async (title: string, options: string[]) => {
        asked.push({ kind: "select", title, options });
        return replies.shift();
      },
      input: async (title: string) => {
        asked.push({ kind: "input", title });
        return replies.shift();
      },
    },
  };
}

test("dialogs walk every question, return from a cancelled Other, and re-ask an unknown number", async () => {
  const { ui, asked } = scriptedUi([OTHER_CHOICE, undefined, OTHER_CHOICE, "Water", "9", "1"]);
  const outcome = await askThroughDialogs(ui, batch(single, multi), new AbortController().signal);
  assert.deepEqual(outcome, {
    action: "submit",
    answers: [
      { id: "drink", header: "Drink", selected: [], otherText: "Water" },
      { id: "extras", header: "Extras", selected: ["Tea"] },
    ],
  });
  assert.deepEqual(asked.map((a) => a.kind), ["select", "input", "select", "input", "input", "input"]);
  assert.equal(asked[0].title, "(1 of 2) Tea or coffee?\n\n- Tea: calmer");
  assert.deepEqual(asked[0].options, ["Tea (Recommended)", "Coffee", OTHER_CHOICE]);
  assert.match(asked[5].title, /^There is no option 9\. Use 1 to 2\./);
});

test("a dismissed dialog keeps the answers already given", async () => {
  const { ui } = scriptedUi(["Coffee", undefined]);
  assert.deepEqual(await askThroughDialogs(ui, batch(single, multi), new AbortController().signal), {
    action: "dismiss",
    answers: [{ id: "drink", header: "Drink", selected: ["Coffee"] }],
  });
});

// The rest drives the real pi CLI over RPC, as Orca does.
const QUESTIONS = new URL("./index.ts", import.meta.url).pathname;
const ASK = { questions: [{ id: "drink", header: "Drink", question: "Tea or coffee?", options: [{ label: "Tea" }, { label: "Coffee" }] }] };

function chat(args: Record<string, unknown>, env: Record<string, string>): PiRpcSession {
  return startPiRpc({
    extensions: [FAUX_EXTENSION, QUESTIONS],
    fauxScriptPath: writeFauxScript([
      { match: "ASK_NOW", once: true, toolCalls: [{ name: "ask_user", args }] },
      { match: "", text: "done" },
    ]),
    agentDir: freshDir(),
    subagentTempRoot: freshDir(),
    cwd: freshDir(),
    env,
  });
}
const dialog = (method: string) => (e: RpcEvent) => e.type === "extension_ui_request" && e.method === method;
const toolEnd = (e: RpcEvent) => e.type === "tool_execution_end";
const resultText = (e: RpcEvent) => (e.result as { content: Array<{ text: string }> }).content[0].text;
const ORCA = { ORCA_STRUCTURED_SESSION: "1" };

for (const blocking of [true, false, undefined]) {
  test(`Orca chat: ask_user with blocking ${blocking} waits in a dialog and returns its answer`, async () => {
    const args = blocking === undefined ? ASK : { ...ASK, blocking };
    const pi = chat(args, { ...ORCA, LOOP_PI_RUN_DIR: freshDir() });
    pi.send({ id: "1", type: "prompt", message: "ASK_NOW" });
    const request = await pi.waitFor(dialog("select"));
    assert.deepEqual(request.options, ["Tea", "Coffee", OTHER_CHOICE]);
    assert.ok(!pi.events.some(toolEnd));
    pi.send({ type: "extension_ui_response", id: request.id, value: "Coffee" });
    assert.match(resultText(await pi.waitFor(toolEnd)), /drink \("Drink"\): Coffee/);
    await pi.close();
  });
}

test("another RPC host keeps the unavailable result", async () => {
  const pi = chat({ ...ASK, blocking: true }, {});
  pi.send({ id: "1", type: "prompt", message: "ASK_NOW" });
  assert.match(resultText(await pi.waitFor(toolEnd)), /unavailable \(mode: rpc\)/);
  await pi.close();
});
