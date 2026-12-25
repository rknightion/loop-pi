// Terminal UI components for loop-questions (SEAMS.md "Loop questions"):
// - Above-editor compact banner (1-2 lines, truncated to terminal width)
// - Tabbed question overlay (direct submit on 1-question single-select, tabs + Submit otherwise,
//   1-7 quick keys, inline Editor for "Other", x dismiss, Esc/Ctrl+C minimise or dismiss).
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Editor,
  type EditorTheme,
  Key,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type {
  PendingQuestionsSummary,
  QuestionAnswer,
  QuestionBatch,
  QuestionDraft,
  QuestionItem,
} from "./core.ts";

export type OverlayOutcome =
  | { action: "submit"; answers: QuestionAnswer[] }
  | { action: "minimise"; draft: QuestionDraft }
  | { action: "dismiss" };

export interface QuestionOverlayOptions {
  mode: "async" | "sync";
  batchIndex: number;
  batchCount: number;
  initialDraft?: QuestionDraft;
}

export interface QuestionOverlayComponent extends Component {
  getDraft(): QuestionDraft;
  dispose(): void;
}

function makeEditorTheme(theme: Theme): EditorTheme {
  return {
    borderColor: (s: string) => theme.fg("borderAccent", s),
    selectList: {
      selectedPrefix: (s: string) => theme.fg("accent", s),
      selectedText: (s: string) => theme.fg("accent", s),
      description: (s: string) => theme.fg("muted", s),
      scrollInfo: (s: string) => theme.fg("dim", s),
      noMatch: (s: string) => theme.fg("warning", s),
    },
  };
}

function isAnswered(answer: QuestionAnswer | undefined): boolean {
  if (!answer) return false;
  return answer.selected.length > 0 || (typeof answer.otherText === "string" && answer.otherText.trim() !== "");
}

function summarizeAnswer(answer: QuestionAnswer | undefined): string {
  if (!isAnswered(answer) || !answer) return "(unanswered)";
  const parts = [...answer.selected];
  const other = answer.otherText?.trim();
  if (other) {
    const firstLine = other.split(/\r?\n/)[0] ?? other;
    parts.push(`[Other] ${firstLine}`);
  }
  return parts.join(", ");
}

function boxLine(inner: string, innerWidth: number, border: (s: string) => string): string {
  const truncated = truncateToWidth(inner, innerWidth, "…");
  const pad = Math.max(0, innerWidth - visibleWidth(truncated));
  return `${border("│")} ${truncated}${" ".repeat(pad)} ${border("│")}`;
}

function boxTop(title: string, width: number, border: (s: string) => string, titleStyle: (s: string) => string): string {
  const innerWidth = Math.max(4, width - 2);
  const label = truncateToWidth(` ${title} `, Math.max(1, innerWidth - 2), "…");
  const labelWidth = visibleWidth(label);
  const left = 1;
  const right = Math.max(0, innerWidth - left - labelWidth);
  return `${border(`╭${"─".repeat(left)}`)}${titleStyle(label)}${border(`${"─".repeat(right)}╮`)}`;
}

function boxDivider(width: number, border: (s: string) => string): string {
  return border(`├${"─".repeat(Math.max(1, width - 2))}┤`);
}

function boxBottom(width: number, border: (s: string) => string): string {
  return border(`╰${"─".repeat(Math.max(1, width - 2))}╯`);
}

/**
 * Compact 1-2 line above-editor widget showing pending async question count, oldest FIFO headline,
 * and keybinding hint. Returns empty lines when no async questions are pending.
 */
export function createBannerComponent(
  theme: Theme,
  getSummary: () => PendingQuestionsSummary | null,
): Component {
  return {
    render(width: number): string[] {
      const safeWidth = Math.max(1, width);
      let summary: PendingQuestionsSummary | null = null;
      try {
        summary = getSummary();
      } catch {
        return [];
      }
      if (!summary || summary.batchCount === 0) return [];
      const countText = summary.batchCount > 1
        ? `? ${summary.pendingCount} pending questions (${summary.batchCount} batches)`
        : summary.pendingCount > 1
          ? `? ${summary.pendingCount} pending questions`
          : "? Pending question";
      const line1 = `${theme.fg("warning", theme.bold(countText))} ${theme.fg("muted", "[Ctrl+Q or /q to answer]")}`;
      const line2 = `  ${theme.fg("text", summary.headline)}`;
      return [
        truncateToWidth(line1, safeWidth, "…"),
        truncateToWidth(line2, safeWidth, "…"),
      ];
    },
    invalidate(): void {
      // Dynamic per-render summary; no cached lines to clear.
    },
  };
}

/**
 * Interactive tabbed question picker overlay.
 * - Single-question single-select submits directly without a Submit tab.
 * - Multi-question or multi-select uses question tabs + a Submit review tab.
 * - Every question includes an "Other (type answer)" item opening an inline Pi Editor.
 * - Esc / Ctrl+C minimises (preserving draft) in async mode, or dismisses in sync mode.
 * - `x` explicitly dismisses the batch in both modes.
 */
export function createQuestionOverlay(
  batch: QuestionBatch,
  opts: QuestionOverlayOptions,
  tui: TUI,
  theme: Theme,
  done: (outcome: OverlayOutcome) => void,
): QuestionOverlayComponent {
  const directSubmit = batch.questions.length === 1 && !batch.questions[0].multiSelect;
  const totalTabs = directSubmit ? 1 : batch.questions.length + 1;
  const submitTabIndex = batch.questions.length;

  const answers = new Map<string, QuestionAnswer>();
  if (opts.initialDraft) {
    for (const q of batch.questions) {
      const saved = opts.initialDraft.answers[q.id];
      if (saved) {
        answers.set(q.id, {
          id: q.id,
          header: q.header,
          selected: [...saved.selected],
          ...(saved.otherText !== undefined ? { otherText: saved.otherText } : {}),
        });
      }
    }
  }

  let currentTab = Math.min(Math.max(0, opts.initialDraft?.currentTab ?? 0), totalTabs - 1);
  let optionIndex = 0;
  let scrollOffset = 0;
  let manualScroll = false;
  let lastWindowRows = 6;
  let editingOther = false;
  let validationError: string | null = null;
  let finished = false;
  let cachedLines: string[] | null = null;
  let cachedWidth = -1;
  let cachedMaxRows = -1;

  const editor = new Editor(tui, makeEditorTheme(theme));
  editor.focused = false;

  const invalidate = () => {
    cachedLines = null;
    cachedWidth = -1;
    cachedMaxRows = -1;
  };

  const snapshotDraft = (): QuestionDraft => {
    const record: Record<string, QuestionAnswer> = {};
    for (const [id, ans] of answers.entries()) {
      record[id] = {
        id: ans.id,
        header: ans.header,
        selected: [...ans.selected],
        ...(ans.otherText !== undefined ? { otherText: ans.otherText } : {}),
      };
    }
    const q = currentQuestion();
    const openOther = editingOther && q ? { questionId: q.id, text: editor.getText() } : undefined;
    return {
      currentTab,
      answers: record,
      ...(openOther ? { openOther } : {}),
    };
  };

  const buildAnswers = (): QuestionAnswer[] =>
    batch.questions.map((q) => {
      const existing = answers.get(q.id);
      if (existing) return existing;
      return { id: q.id, header: q.header, selected: [] };
    });

  const finish = (outcome: OverlayOutcome) => {
    if (finished) return;
    finished = true;
    editingOther = false;
    editor.focused = false;
    done(outcome);
  };

  const currentQuestion = (): QuestionItem | undefined =>
    !directSubmit && currentTab === submitTabIndex ? undefined : batch.questions[currentTab];

  const moveToTab = (nextTab: number) => {
    currentTab = ((nextTab % totalTabs) + totalTabs) % totalTabs;
    optionIndex = 0;
    scrollOffset = 0;
    manualScroll = false;
    validationError = null;
    invalidate();
  };

  const enterOtherEdit = (question: QuestionItem, initialText?: string) => {
    const existing = answers.get(question.id);
    editingOther = true;
    manualScroll = false;
    validationError = null;
    editor.focused = true;
    editor.setText(initialText ?? existing?.otherText ?? "");
    editor.onSubmit = (rawText: string) => {
      const trimmed = rawText.trim();
      editingOther = false;
      editor.focused = false;
      if (trimmed === "") {
        if (existing) {
          if (existing.selected.length > 0) {
            answers.set(question.id, { id: question.id, header: question.header, selected: [...existing.selected] });
          } else {
            answers.delete(question.id);
          }
        }
        invalidate();
        tui.requestRender();
        return;
      }
      if (question.multiSelect) {
        answers.set(question.id, {
          id: question.id,
          header: question.header,
          selected: [...(existing?.selected ?? [])],
          otherText: trimmed,
        });
        invalidate();
        tui.requestRender();
        return;
      }
      const next: QuestionAnswer = {
        id: question.id,
        header: question.header,
        selected: [],
        otherText: trimmed,
      };
      answers.set(question.id, next);
      if (directSubmit) {
        finish({ action: "submit", answers: [next] });
        return;
      }
      moveToTab(currentTab + 1);
      tui.requestRender();
    };
    invalidate();
  };

  const initialOpenOther = opts.initialDraft?.openOther;
  if (initialOpenOther) {
    const qIdx = batch.questions.findIndex((q) => q.id === initialOpenOther.questionId);
    if (qIdx >= 0) {
      currentTab = qIdx;
      const q = batch.questions[qIdx];
      optionIndex = q.options.length;
      enterOtherEdit(q, initialOpenOther.text);
    }
  }

  const activateOption = (question: QuestionItem, idx: number) => {
    validationError = null;
    if (idx === question.options.length) {
      enterOtherEdit(question);
      return;
    }
    const option = question.options[idx];
    if (!option) return;
    if (question.multiSelect) {
      const existing = answers.get(question.id);
      const selected = new Set(existing?.selected ?? []);
      if (selected.has(option.label)) selected.delete(option.label);
      else selected.add(option.label);
      const ordered = question.options.map((o) => o.label).filter((l) => selected.has(l));
      const otherText = existing?.otherText;
      if (ordered.length === 0 && !otherText) {
        answers.delete(question.id);
      } else {
        answers.set(question.id, {
          id: question.id,
          header: question.header,
          selected: ordered,
          ...(otherText ? { otherText } : {}),
        });
      }
      invalidate();
      return;
    }
    const chosen: QuestionAnswer = {
      id: question.id,
      header: question.header,
      selected: [option.label],
    };
    answers.set(question.id, chosen);
    if (directSubmit) {
      finish({ action: "submit", answers: [chosen] });
      return;
    }
    moveToTab(currentTab + 1);
  };

  const trySubmitAll = () => {
    const missing = batch.questions.filter((q) => !isAnswered(answers.get(q.id)));
    if (missing.length > 0) {
      validationError = `Answer all questions before submitting (missing: ${missing.map((q) => q.header).join(", ")}).`;
      invalidate();
      return;
    }
    finish({ action: "submit", answers: buildAnswers() });
  };

  const renderTabs = (innerWidth: number): string => {
    const parts: string[] = [];
    for (let i = 0; i < batch.questions.length; i++) {
      const q = batch.questions[i];
      const answered = isAnswered(answers.get(q.id));
      const prefix = answered ? "✓ " : "";
      const raw = `[${prefix}${q.header}]`;
      if (i === currentTab) parts.push(theme.fg("accent", theme.bold(raw)));
      else if (answered) parts.push(theme.fg("success", raw));
      else parts.push(theme.fg("muted", raw));
    }
    const submitRaw = "[Submit]";
    parts.push(
      currentTab === submitTabIndex
        ? theme.fg("accent", theme.bold(submitRaw))
        : theme.fg("muted", submitRaw),
    );

    // One row: show a run of tabs around the selected one, with ‹ and › for those left out.
    const row = (first: number, last: number) =>
      `${first > 0 ? "‹ " : ""}${parts.slice(first, last + 1).join(" ")}${last < parts.length - 1 ? " ›" : ""}`;
    const fits = (first: number, last: number) => visibleWidth(row(first, last)) <= innerWidth;
    let first = currentTab;
    let last = currentTab;
    for (;;) {
      if (last < parts.length - 1 && fits(first, last + 1)) last++;
      else if (first > 0 && fits(first - 1, last)) first--;
      else break;
    }
    return truncateToWidth(row(first, last), innerWidth, "…");
  };

  const computeMaxOverlayRows = (): number | null => {
    const rows = (tui as { terminal?: { rows?: unknown } }).terminal?.rows;
    if (typeof rows !== "number" || !Number.isFinite(rows) || rows <= 0) return null;
    return Math.max(8, Math.min(Math.floor(rows * 0.8), rows - 2));
  };

  const renderBody = (width: number, maxOverlayRows: number | null): string[] => {
    const safeWidth = Math.max(20, width);
    const innerWidth = Math.max(10, safeWidth - 4);
    const border = (s: string) => theme.fg("borderAccent", s);
    const headerLines: string[] = [];
    const bodyLines: string[] = [];
    const footerLines: string[] = [];

    const title = opts.mode === "sync"
      ? "Question (blocking)"
      : opts.batchCount > 1
        ? `Pending question (${opts.batchIndex + 1}/${opts.batchCount})`
        : "Pending question";
    headerLines.push(boxTop(title, safeWidth, border, (s) => theme.fg("accent", theme.bold(s))));

    if (!directSubmit) {
      headerLines.push(boxLine(renderTabs(innerWidth), innerWidth, border));
      headerLines.push(boxDivider(safeWidth, border));
    }

    // A choice that is wider than the box wraps under its own text, past the pointer and number.
    const pushItem = (prefix: string, text: string) => {
      const indent = visibleWidth(prefix);
      wrapTextWithAnsi(text, Math.max(1, innerWidth - indent)).forEach((line, n) => {
        // Close bold and colour, so that a style carried over a wrap does not reach the border.
        const closed = line.includes("\x1b") ? `${line}\x1b[22;39m` : line;
        bodyLines.push(boxLine(`${n === 0 ? prefix : " ".repeat(indent)}${closed}`, innerWidth, border));
      });
    };

    let focusStart = 0;
    let focusEnd = 1;
    const question = currentQuestion();
    if (!question) {
      bodyLines.push(boxLine(theme.bold("Review & submit"), innerWidth, border));
      bodyLines.push(boxLine("", innerWidth, border));
      for (const q of batch.questions) {
        const ans = answers.get(q.id);
        const summary = summarizeAnswer(ans);
        const rendered = isAnswered(ans)
          ? `${theme.fg("accent", "•")} ${theme.bold(q.header)}: ${theme.fg("text", summary)}`
          : `${theme.fg("warning", "•")} ${theme.bold(q.header)}: ${theme.fg("warning", summary)}`;
        for (const wrapped of wrapTextWithAnsi(rendered, innerWidth)) {
          bodyLines.push(boxLine(wrapped, innerWidth, border));
        }
      }
      focusStart = bodyLines.length;
      if (validationError) {
        bodyLines.push(boxLine("", innerWidth, border));
        for (const wrapped of wrapTextWithAnsi(theme.fg("warning", validationError), innerWidth)) {
          bodyLines.push(boxLine(wrapped, innerWidth, border));
        }
      }
      bodyLines.push(boxLine("", innerWidth, border));
      bodyLines.push(boxLine(theme.fg("success", "Press Enter to submit answers"), innerWidth, border));
      focusEnd = bodyLines.length;
    } else {
      for (const wrapped of wrapTextWithAnsi(theme.bold(question.question), innerWidth)) {
        bodyLines.push(boxLine(wrapped, innerWidth, border));
      }
      if (question.multiSelect) {
        bodyLines.push(
          boxLine(theme.fg("muted", "Multi-select: Space/Enter to toggle, Tab/→ to continue"), innerWidth, border),
        );
      }
      bodyLines.push(boxLine("", innerWidth, border));

      const currentAns = answers.get(question.id);
      const selectedSet = new Set(currentAns?.selected ?? []);
      const totalItems = question.options.length + 1;

      for (let i = 0; i < totalItems; i++) {
        const focused = i === optionIndex;
        const itemStart = bodyLines.length;
        const pointer = focused ? theme.fg("accent", "▸ ") : "  ";
        const keyHint = theme.fg("muted", `${i + 1}. `);
        if (i < question.options.length) {
          const opt = question.options[i];
          const isPicked = selectedSet.has(opt.label);
          const marker = question.multiSelect
            ? (isPicked ? theme.fg("success", "[x] ") : theme.fg("muted", "[ ] "))
            : !directSubmit
              ? (isPicked ? theme.fg("success", "● ") : theme.fg("muted", "○ "))
              : (isPicked ? theme.fg("success", "● ") : "");
          const label = focused ? theme.fg("accent", theme.bold(opt.label)) : theme.fg("text", opt.label);
          const rec = opt.recommended ? ` ${theme.fg("success", "(Recommended)")}` : "";
          pushItem(`${pointer}${keyHint}${marker}`, `${label}${rec}`);
          if (opt.description) {
            for (const descLine of wrapTextWithAnsi(theme.fg("muted", opt.description), Math.max(8, innerWidth - 6))) {
              bodyLines.push(boxLine(`      ${descLine}`, innerWidth, border));
            }
          }
        } else {
          const hasOther = Boolean(currentAns?.otherText?.trim());
          const marker = question.multiSelect
            ? (hasOther ? theme.fg("success", "[x] ") : theme.fg("muted", "[ ] "))
            : !directSubmit
              ? (hasOther ? theme.fg("success", "● ") : theme.fg("muted", "○ "))
              : (hasOther ? theme.fg("success", "● ") : "");
          const labelText = "Other (type answer)";
          const label = focused ? theme.fg("accent", theme.bold(labelText)) : theme.fg("text", labelText);
          const preview = hasOther && currentAns?.otherText
            ? ` ${theme.fg("muted", `— ${currentAns.otherText.split(/\r?\n/)[0]}`)}`
            : "";
          pushItem(`${pointer}${keyHint}${marker}`, `${label}${preview}`);
        }
        if (focused && !editingOther) {
          focusStart = i === 0 ? 0 : itemStart;
          focusEnd = bodyLines.length;
        }
      }

      if (editingOther) {
        bodyLines.push(boxLine("", innerWidth, border));
        focusStart = bodyLines.length;
        bodyLines.push(boxLine(theme.fg("accent", "Type your answer (Enter submits, Esc cancels):"), innerWidth, border));
        for (const editorLine of editor.render(innerWidth)) {
          bodyLines.push(boxLine(editorLine, innerWidth, border));
        }
        focusEnd = bodyLines.length;
      }
    }

    footerLines.push(boxDivider(safeWidth, border));
    const maxKey = question ? question.options.length + 1 : 0;
    const escAction = opts.mode === "async" ? "Esc minimise" : "Esc dismiss";
    const help = editingOther
      ? "Enter submit text • Esc cancel edit"
      : !question
        ? `Enter submit • ←/→/Tab tabs • x dismiss • ${escAction}`
        : directSubmit
          ? `↑/↓ move • 1-${maxKey}/Space/Enter pick • x dismiss • ${escAction}`
          : `↑/↓ move • 1-${maxKey}/Space/Enter select • ←/→/Tab tabs • x dismiss • ${escAction}`;
    const rawHelpLines = wrapTextWithAnsi(help, innerWidth);
    const minBodyRows = Math.min(bodyLines.length, 1);
    // Reserve at least one body row when terminal height is tight by capping wrapped footer rows.
    const helpBudget =
      maxOverlayRows === null
        ? rawHelpLines.length
        : Math.max(1, maxOverlayRows - headerLines.length - 2 - minBodyRows);
    const helpLines =
      rawHelpLines.length > helpBudget
        ? [...rawHelpLines.slice(0, helpBudget - 1), rawHelpLines.slice(helpBudget - 1).join(" ")]
        : rawHelpLines;
    for (const line of helpLines) {
      footerLines.push(boxLine(theme.fg("dim", line), innerWidth, border));
    }
    footerLines.push(boxBottom(safeWidth, border));

    let visibleBody = bodyLines;
    if (maxOverlayRows !== null) {
      const maxBodyRows = Math.max(0, maxOverlayRows - headerLines.length - footerLines.length);
      if (bodyLines.length > maxBodyRows) {
        if (maxBodyRows === 0) {
          lastWindowRows = 0;
          scrollOffset = 0;
          visibleBody = [];
        } else {
          const showScrollHint = maxBodyRows >= 2;
          const windowRows = showScrollHint ? maxBodyRows - 1 : 1;
          lastWindowRows = windowRows;
          const maxOffset = Math.max(0, bodyLines.length - windowRows);
          scrollOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
          if (!manualScroll) {
            if (focusEnd > scrollOffset + windowRows) {
              scrollOffset = Math.min(maxOffset, focusEnd - windowRows);
            }
            if (focusStart < scrollOffset) {
              scrollOffset = Math.max(0, focusStart);
            }
          }
          const slice = bodyLines.slice(scrollOffset, scrollOffset + windowRows);
          if (showScrollHint) {
            const above = scrollOffset;
            const below = Math.max(0, bodyLines.length - (scrollOffset + slice.length));
            const hints: string[] = [];
            if (above > 0) hints.push(`↑ ${above} more above`);
            if (below > 0) hints.push(`↓ ${below} more below`);
            hints.push("PgUp/PgDn scroll");
            visibleBody = [...slice, boxLine(theme.fg("dim", hints.join(" • ")), innerWidth, border)];
          } else {
            visibleBody = slice;
          }
        }
      } else {
        scrollOffset = 0;
        manualScroll = false;
      }
    }

    return [...headerLines, ...visibleBody, ...footerLines];
  };

  return {
    render(width: number): string[] {
      const maxRows = computeMaxOverlayRows();
      const cacheKey = maxRows ?? -1;
      if (cachedLines && cachedWidth === width && cachedMaxRows === cacheKey) return cachedLines;
      cachedLines = renderBody(width, maxRows);
      cachedWidth = width;
      cachedMaxRows = cacheKey;
      return cachedLines;
    },

    invalidate(): void {
      invalidate();
    },

    handleInput(data: string): void {
      if (finished) return;

      if (editingOther) {
        // Editor has no onEscape hook: intercept Esc and Ctrl+C before forwarding to editor.
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
          editingOther = false;
          editor.focused = false;
          invalidate();
          tui.requestRender();
          return;
        }
        editor.handleInput(data);
        invalidate();
        tui.requestRender();
        return;
      }

      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        if (opts.mode === "async") {
          finish({ action: "minimise", draft: snapshotDraft() });
        } else {
          finish({ action: "dismiss" });
        }
        return;
      }

      if (data === "x" || data === "X") {
        finish({ action: "dismiss" });
        return;
      }

      if (matchesKey(data, Key.pageUp)) {
        manualScroll = true;
        scrollOffset = Math.max(0, scrollOffset - Math.max(1, lastWindowRows - 1));
        invalidate();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.pageDown)) {
        manualScroll = true;
        scrollOffset = scrollOffset + Math.max(1, lastWindowRows - 1);
        invalidate();
        tui.requestRender();
        return;
      }

      if (!directSubmit) {
        if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
          moveToTab(currentTab + 1);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
          moveToTab(currentTab - 1);
          tui.requestRender();
          return;
        }
      }

      const question = currentQuestion();
      if (!question) {
        if (matchesKey(data, Key.enter)) {
          trySubmitAll();
          tui.requestRender();
        }
        return;
      }

      const totalItems = question.options.length + 1;
      if (matchesKey(data, Key.up)) {
        manualScroll = false;
        optionIndex = (optionIndex - 1 + totalItems) % totalItems;
        invalidate();
        tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.down)) {
        manualScroll = false;
        optionIndex = (optionIndex + 1) % totalItems;
        invalidate();
        tui.requestRender();
        return;
      }
      if (/^[1-7]$/.test(data)) {
        const picked = Number(data) - 1;
        if (picked < totalItems) {
          manualScroll = false;
          optionIndex = picked;
          activateOption(question, picked);
          tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
        manualScroll = false;
        activateOption(question, optionIndex);
        tui.requestRender();
      }
    },

    getDraft(): QuestionDraft {
      return snapshotDraft();
    },

    dispose(): void {
      editingOther = false;
      editor.focused = false;
    },
  };
}
