// Orca structured chat runs pi as `--mode rpc`, where ctx.ui.custom() is unavailable (SEAMS.md "Loop
// questions", Orca chat). Questions there use pi's documented RPC dialogs, one per question.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { QuestionAnswer, QuestionBatch, QuestionItem } from "./core.ts";

export const OTHER_CHOICE = "Other (type an answer)";

export function isOrcaChat(ctx: Pick<ExtensionContext, "hasUI" | "mode"> | null | undefined): boolean {
  return Boolean(ctx?.hasUI && ctx.mode === "rpc" && process.env.ORCA_STRUCTURED_SESSION === "1");
}

function choiceText(option: QuestionItem["options"][number]): string {
  return option.recommended ? `${option.label} (Recommended)` : option.label;
}

export type MultiAnswer = { ok: true; selected: string[]; otherText?: string } | { ok: false; error: string };

/** "1, 3; my own text" picks options 1 and 3 and adds text. Text without leading numbers is all Other. */
export function parseMultiAnswer(question: QuestionItem, text: string): MultiAnswer {
  const split = text.indexOf(";");
  const head = (split === -1 ? text : text.slice(0, split)).trim();
  const tail = split === -1 ? "" : text.slice(split + 1).trim();
  const tokens = head.split(/[\s,]+/).filter(Boolean);
  if (tokens.some((token) => !/^\d+$/.test(token))) return { ok: true, selected: [], otherText: text.trim() };
  const indices = [...new Set(tokens.map(Number))];
  const unknown = indices.find((n) => n < 1 || n > question.options.length);
  if (unknown !== undefined) {
    return { ok: false, error: `There is no option ${unknown}. Use 1 to ${question.options.length}.` };
  }
  if (indices.length === 0 && !tail) return { ok: false, error: "Type at least one option number or an answer." };
  return {
    ok: true,
    selected: indices.sort((a, b) => a - b).map((n) => question.options[n - 1].label),
    ...(tail ? { otherText: tail } : {}),
  };
}

function dialogTitle(question: QuestionItem, index: number, count: number, numbered: boolean): string {
  const step = count > 1 ? `(${index + 1} of ${count}) ` : "";
  const lines = [`${step}${question.question}`];
  const details = question.options.flatMap((o, i) => {
    if (numbered) return [`${i + 1}. ${choiceText(o)}${o.description ? `: ${o.description}` : ""}`];
    return o.description ? [`- ${o.label}: ${o.description}`] : [];
  });
  if (details.length > 0) lines.push("", ...details);
  return lines.join("\n");
}

export interface DialogOutcome {
  action: "submit" | "dismiss";
  /** On dismissal, the answers given before it. */
  answers: QuestionAnswer[];
}

/** Walk a batch one dialog at a time. A cancelled question ends the walk; cancelling Other returns to the choices. */
export async function askThroughDialogs(
  ui: Pick<ExtensionContext["ui"], "select" | "input">,
  batch: QuestionBatch,
  signal: AbortSignal,
): Promise<DialogOutcome> {
  const answers: QuestionAnswer[] = [];
  const count = batch.questions.length;
  for (const [index, question] of batch.questions.entries()) {
    const base = { id: question.id, header: question.header };
    if (question.multiSelect) {
      let error = "";
      for (;;) {
        const title = dialogTitle(question, index, count, true);
        const text = await ui.input(error ? `${error}\n\n${title}` : title, "1, 3; your own text", { signal });
        if (text === undefined || signal.aborted) return { action: "dismiss", answers };
        const parsed = parseMultiAnswer(question, text);
        if (parsed.ok) {
          answers.push({
            ...base,
            selected: parsed.selected,
            ...(parsed.otherText ? { otherText: parsed.otherText } : {}),
          });
          break;
        }
        error = parsed.error;
      }
      continue;
    }
    const choices = question.options.map(choiceText);
    for (;;) {
      const picked = await ui.select(dialogTitle(question, index, count, false), [...choices, OTHER_CHOICE], { signal });
      if (picked === undefined || signal.aborted) return { action: "dismiss", answers };
      const choice = choices.indexOf(picked);
      if (choice !== -1) {
        answers.push({ ...base, selected: [question.options[choice].label] });
        break;
      }
      const other = (await ui.input(question.question, "Your answer", { signal }))?.trim();
      if (signal.aborted) return { action: "dismiss", answers };
      if (other) {
        answers.push({ ...base, selected: [], otherText: other });
        break;
      }
    }
  }
  return { action: "submit", answers };
}
