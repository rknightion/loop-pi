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
import { askThroughDialogs, CHAT_QUESTION_TOOL, OTHER_CHOICE, parseMultiAnswer, toChatQuestions } from "./chat.ts";
import { answerChatBatches, EMPTY_QUESTIONS_STATE, enqueueBatch, type QuestionItem, restoreQuestionsState } from "./core.ts";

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

test("only chat batches are answered by a chat message, and the mark survives a restore", () => {
  const first = enqueueBatch(EMPTY_QUESTIONS_STATE, [single], { batchId: "q-tui" });
  assert.ok(first.ok);
  const second = enqueueBatch(first.state, [single], { batchId: "q-chat", chat: true });
  assert.ok(second.ok);
  const restored = restoreQuestionsState([{ type: "custom", customType: "loop-questions-state", data: second.state }]);
  const { state, answered } = answerChatBatches(restored);
  assert.deepEqual(answered.map((b) => b.batchId), ["q-chat"]);
  assert.deepEqual(state.pending.map((b) => b.batchId), ["q-tui"]);
});

// The rest drives the real pi CLI over RPC, as Orca does.
const PROBE = new URL("../test-support/question-probe-extension.ts", import.meta.url).pathname;
const QUESTIONS = new URL("./index.ts", import.meta.url).pathname;
const ASK = { questions: [{ id: "drink", header: "Drink", question: "Tea or coffee?", options: [{ label: "Tea" }, { label: "Coffee" }] }] };
const CARD = { questions: [{ title: "Tea or coffee?", options: ["Tea (Recommended)", "Coffee"] }] };

function chat(name: string, args: Record<string, unknown>, env: Record<string, string>): PiRpcSession {
  return startPiRpc({
    extensions: [FAUX_EXTENSION, QUESTIONS, PROBE],
    fauxScriptPath: writeFauxScript([
      { match: "ASK_NOW", once: true, toolCalls: [{ name, args }] },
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
const pending = (n: number) => (e: RpcEvent) => e.statusKey === "probe-pending" && e.statusText === String(n);
const resultText = (e: RpcEvent) => (e.result as { content: Array<{ text: string }> }).content[0].text;
const ORCA = { ORCA_STRUCTURED_SESSION: "1" };

test("Orca chat: a blocking ask_user opens a dialog and returns its answer", async () => {
  const pi = chat("ask_user", { ...ASK, blocking: true }, { ...ORCA, LOOP_PI_RUN_DIR: freshDir() });
  pi.send({ id: "1", type: "prompt", message: "ASK_NOW" });
  const request = await pi.waitFor(dialog("select"));
  assert.deepEqual(request.options, ["Tea", "Coffee", OTHER_CHOICE]);
  pi.send({ type: "extension_ui_response", id: request.id, value: "Coffee" });
  assert.match(resultText(await pi.waitFor(toolEnd)), /drink \("Drink"\): Coffee/);
  await pi.close();
});

test("Orca chat: the card tool returns at once and the next message clears it", async () => {
  const pi = chat(CHAT_QUESTION_TOOL, CARD, { ...ORCA, LOOP_PI_RUN_DIR: freshDir() });
  pi.send({ id: "1", type: "prompt", message: "ASK_NOW" });
  const start = await pi.waitFor((e) => e.type === "tool_execution_start");
  assert.equal(start.toolName, "request_user_input_async");
  assert.deepEqual(start.args, CARD);
  assert.match(resultText(await pi.waitFor(toolEnd)), /Queued question batch/);
  await pi.waitFor(pending(1));
  await pi.waitFor((e) => e.type === "agent_settled");
  const before = pi.events.length;
  pi.send({ id: "2", type: "prompt", message: "> Tea or coffee?\n\nCoffee" });
  await pi.waitFor((e) => pi.events.indexOf(e) >= before && pending(0)(e));
  await pi.close();
});

test("Orca chat: a non-blocking ask_user hands back a ready card call", async () => {
  const pi = chat("ask_user", ASK, { ...ORCA, LOOP_PI_RUN_DIR: freshDir() });
  pi.send({ id: "1", type: "prompt", message: "ASK_NOW" });
  const end = await pi.waitFor(toolEnd);
  assert.equal(end.isError, true);
  assert.ok(resultText(end).endsWith(JSON.stringify({ questions: [{ title: "Tea or coffee?", options: ["Tea", "Coffee"] }] })));
  await pi.close();
});

test("another RPC host keeps the unavailable result and has no card tool", async () => {
  const pi = chat("ask_user", { ...ASK, blocking: true }, {});
  pi.send({ id: "1", type: "prompt", message: "ASK_NOW" });
  assert.match(resultText(await pi.waitFor(toolEnd)), /unavailable \(mode: rpc\)/);
  assert.ok(pi.events.some((e) => e.statusKey === "probe-tools" && !String(e.statusText).includes(CHAT_QUESTION_TOOL)));
  await pi.close();
});

test("toChatQuestions folds descriptions and multi-select into the text", () => {
  assert.deepEqual(toChatQuestions([multi]), [
    { title: "Extras? (more than one may apply)", options: ["Tea (Recommended): calmer", "Coffee"] },
  ]);
});
