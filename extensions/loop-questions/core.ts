// Pure state machine, validation, reply/dismiss formatting, and UNATTENDED check for loop-questions
// (SEAMS.md "Loop questions"). Zero pi runtime imports so everything here is unit-testable directly.
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Session entry type for persisted async batches (distinct from speed's ENTRY_TYPE). */
export const QUESTIONS_ENTRY_TYPE = "loop-questions-state";
/** Custom message type sent with triggerTurn: false when an async batch is dismissed. */
export const DISMISSED_MESSAGE_TYPE = "loop-questions-dismissed";
export const QUERY_CHANNEL = "loop-questions:query";
export const CHANGED_CHANNEL = "loop-questions:changed";
export const OWNER_INPUT_CHANNEL = "loop-pi:owner-input";
export const WIDGET_KEY = "loop-questions";

export const MAX_PENDING_BATCHES = 8;
export const MAX_QUESTIONS_PER_BATCH = 6;
export const MAX_OPTIONS_PER_QUESTION = 6;
export const MAX_ID_CHARS = 64;
export const MAX_HEADER_CHARS = 24;
export const MAX_QUESTION_CHARS = 500;
export const MAX_OPTION_LABEL_CHARS = 80;
export const MAX_OPTION_DESC_CHARS = 200;
export const MAX_HEADLINE_CHARS = 140;

export interface QuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface QuestionItem {
  id: string;
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface QuestionBatch {
  batchId: string;
  createdAt: string;
  questions: QuestionItem[];
}

export interface QuestionAnswer {
  id: string;
  header: string;
  selected: string[];
  otherText?: string;
}

export interface QuestionDraft {
  currentTab: number;
  answers: Record<string, QuestionAnswer>;
}

export interface QuestionsState {
  v: 1;
  pending: QuestionBatch[];
}

export interface PendingQuestionsSummary {
  pendingCount: number;
  batchCount: number;
  headline: string;
  asyncOverlayOpen: boolean;
}

export interface RawQuestionOption {
  label?: unknown;
  description?: unknown;
  recommended?: unknown;
}

export interface RawQuestionInput {
  id?: unknown;
  header?: unknown;
  question?: unknown;
  options?: unknown;
  multiSelect?: unknown;
}

export type NormalizeResult =
  | { ok: true; questions: QuestionItem[] }
  | { ok: false; error: string };

export const EMPTY_QUESTIONS_STATE: QuestionsState = { v: 1, pending: [] };

const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]+/g;
const CLOSING_REPLY_TAG = "</loop_pi_question_reply>";
const ESCAPED_CLOSING_REPLY_TAG = "<\\/loop_pi_question_reply>";

/** Collapse whitespace and control characters to one single-line string bounded to maxChars. */
export function singleLine(text: string, maxChars: number): string {
  const cleaned = text.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, maxChars);
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

export function generateBatchId(): string {
  return `q-${randomBytes(4).toString("hex")}`;
}

export function normalizeQuestions(raw: unknown): NormalizeResult {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: "questions must be a non-empty array." };
  }
  if (raw.length > MAX_QUESTIONS_PER_BATCH) {
    return { ok: false, error: `At most ${MAX_QUESTIONS_PER_BATCH} questions per ask_user call.` };
  }
  const seenIds = new Set<string>();
  const questions: QuestionItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `questions[${i}] must be an object.` };
    }
    const q = item as RawQuestionInput;
    if (typeof q.id !== "string" || q.id.trim() === "") {
      return { ok: false, error: `questions[${i}].id must be a non-empty string.` };
    }
    const id = singleLine(q.id, MAX_ID_CHARS);
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate question id "${id}" in batch.` };
    }
    seenIds.add(id);

    if (typeof q.question !== "string" || q.question.trim() === "") {
      return { ok: false, error: `questions[${i}].question must be a non-empty string.` };
    }
    const question = singleLine(q.question, MAX_QUESTION_CHARS);
    const header = typeof q.header === "string" && q.header.trim() !== ""
      ? singleLine(q.header, MAX_HEADER_CHARS)
      : `Q${i + 1}`;
    const multiSelect = q.multiSelect === true;

    if (!Array.isArray(q.options) || q.options.length === 0) {
      return { ok: false, error: `questions[${i}].options must be a non-empty array.` };
    }
    if (q.options.length > MAX_OPTIONS_PER_QUESTION) {
      return { ok: false, error: `questions[${i}].options allows at most ${MAX_OPTIONS_PER_QUESTION} options.` };
    }
    const options: QuestionOption[] = [];
    let sawRecommended = false;
    for (let j = 0; j < q.options.length; j++) {
      const optRaw = q.options[j];
      if (!optRaw || typeof optRaw !== "object" || Array.isArray(optRaw)) {
        return { ok: false, error: `questions[${i}].options[${j}] must be an object.` };
      }
      const o = optRaw as RawQuestionOption;
      if (typeof o.label !== "string" || o.label.trim() === "") {
        return { ok: false, error: `questions[${i}].options[${j}].label must be a non-empty string.` };
      }
      const label = singleLine(o.label, MAX_OPTION_LABEL_CHARS);
      const description = typeof o.description === "string" && o.description.trim() !== ""
        ? singleLine(o.description, MAX_OPTION_DESC_CHARS)
        : undefined;
      // Single-select highlights at most one recommended choice; multi-select may recommend several.
      const recommended = o.recommended === true && (multiSelect || !sawRecommended);
      if (recommended) sawRecommended = true;
      options.push({
        label,
        ...(description !== undefined ? { description } : {}),
        ...(recommended ? { recommended: true } : {}),
      });
    }
    questions.push({ id, header, question, options, multiSelect });
  }
  return { ok: true, questions };
}

export function enqueueBatch(
  state: QuestionsState,
  questions: QuestionItem[],
  opts: { batchId?: string; createdAt?: string } = {},
): { ok: true; state: QuestionsState; batch: QuestionBatch } | { ok: false; error: string } {
  if (state.pending.length >= MAX_PENDING_BATCHES) {
    return {
      ok: false,
      error: `Pending question queue is full (${MAX_PENDING_BATCHES} unanswered batches). Wait for the user to answer or dismiss existing questions.`,
    };
  }
  const batch: QuestionBatch = {
    batchId: opts.batchId ?? generateBatchId(),
    createdAt: opts.createdAt ?? new Date().toISOString(),
    questions,
  };
  return {
    ok: true,
    state: { v: 1, pending: [...state.pending, batch] },
    batch,
  };
}

export function removeBatch(
  state: QuestionsState,
  batchId: string,
): { state: QuestionsState; removed: QuestionBatch | null } {
  const index = state.pending.findIndex((b) => b.batchId === batchId);
  if (index === -1) return { state, removed: null };
  const removed = state.pending[index];
  const pending = [...state.pending.slice(0, index), ...state.pending.slice(index + 1)];
  return { state: { v: 1, pending }, removed };
}

export function dismissOldestBatch(
  state: QuestionsState,
): { state: QuestionsState; removed: QuestionBatch | null } {
  if (state.pending.length === 0) return { state, removed: null };
  const [removed, ...rest] = state.pending;
  return { state: { v: 1, pending: rest }, removed };
}

export function dismissAllBatches(
  state: QuestionsState,
): { state: QuestionsState; removed: QuestionBatch[] } {
  if (state.pending.length === 0) return { state, removed: [] };
  return { state: EMPTY_QUESTIONS_STATE, removed: [...state.pending] };
}

function isValidBatch(raw: unknown): raw is QuestionBatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const b = raw as { batchId?: unknown; createdAt?: unknown; questions?: unknown };
  if (typeof b.batchId !== "string" || b.batchId.trim() === "") return false;
  if (typeof b.createdAt !== "string" || b.createdAt.trim() === "") return false;
  const norm = normalizeQuestions(b.questions);
  return norm.ok;
}

/** Restore the latest persisted QuestionsState from active-branch session entries. */
export function restoreQuestionsState(
  entries: readonly { type?: unknown; customType?: unknown; data?: unknown }[],
): QuestionsState {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== QUESTIONS_ENTRY_TYPE) continue;
    const data = entry.data as { v?: unknown; pending?: unknown } | null | undefined;
    if (!data || data.v !== 1 || !Array.isArray(data.pending)) return EMPTY_QUESTIONS_STATE;
    const pending: QuestionBatch[] = [];
    for (const raw of data.pending) {
      if (!isValidBatch(raw)) continue;
      const norm = normalizeQuestions(raw.questions);
      if (norm.ok) pending.push({ batchId: raw.batchId, createdAt: raw.createdAt, questions: norm.questions });
      if (pending.length >= MAX_PENDING_BATCHES) break;
    }
    return { v: 1, pending };
  }
  return EMPTY_QUESTIONS_STATE;
}

export function batchHeadline(batch: QuestionBatch): string {
  const first = batch.questions[0];
  if (!first) return "Pending question";
  const prefix = batch.questions.length > 1 ? `${batch.questions.length} questions: ` : "";
  const label = first.header && first.header !== "Q1" ? `${first.header}: ` : "";
  return singleLine(`${prefix}${label}${first.question}`, MAX_HEADLINE_CHARS);
}

/**
 * FIFO summary for OSC 7501 and sibling queries: an active sync prompt takes precedence;
 * otherwise pins the headline to the oldest pending async batch so later queued batches
 * do not churn the OSC 7501 msg string.
 */
export function pendingSummary(
  state: QuestionsState,
  opts: { activeSyncHeadline?: string | null; asyncOverlayOpen?: boolean } = {},
): PendingQuestionsSummary | null {
  const asyncQuestions = state.pending.reduce((sum, b) => sum + b.questions.length, 0);
  const syncHeadline = typeof opts.activeSyncHeadline === "string" && opts.activeSyncHeadline.trim() !== ""
    ? singleLine(opts.activeSyncHeadline, MAX_HEADLINE_CHARS)
    : null;
  if (syncHeadline) {
    return {
      pendingCount: Math.max(1, asyncQuestions + 1),
      batchCount: state.pending.length + 1,
      headline: syncHeadline,
      asyncOverlayOpen: false,
    };
  }
  if (state.pending.length === 0) return null;
  return {
    pendingCount: asyncQuestions,
    batchCount: state.pending.length,
    headline: batchHeadline(state.pending[0]),
    asyncOverlayOpen: opts.asyncOverlayOpen === true,
  };
}

function escapeReplyText(text: string): string {
  return text.replaceAll(CLOSING_REPLY_TAG, ESCAPED_CLOSING_REPLY_TAG);
}

function formatAnswerLines(question: QuestionItem, answer: QuestionAnswer | undefined): string[] {
  const head = `- ${question.id} ("${escapeReplyText(question.header)}"):`;
  if (!answer || (answer.selected.length === 0 && !answer.otherText)) {
    return [`${head} (no answer)`];
  }
  const recLabels = new Set(question.options.filter((o) => o.recommended).map((o) => o.label));
  const parts = answer.selected.map((label) => {
    const safe = escapeReplyText(label);
    return recLabels.has(label) ? `${safe} (Recommended)` : safe;
  });
  const other = answer.otherText?.trim();
  if (!other) {
    return [`${head} ${parts.join(", ")}`];
  }
  const safeOther = escapeReplyText(other);
  const otherLines = safeOther.split(/\r?\n/);
  if (otherLines.length === 1 && parts.length === 0) {
    return [`${head} [Other] ${otherLines[0]}`];
  }
  const firstLine = parts.length > 0 ? `${head} ${parts.join(", ")}, [Other]` : `${head} [Other]`;
  return [firstLine, ...otherLines.map((line) => `  ${line}`)];
}

/** Structured reply envelope delivered as an owner follow-up message for async batches. */
export function formatReplyEnvelope(batch: QuestionBatch, answers: readonly QuestionAnswer[]): string {
  const byId = new Map(answers.map((a) => [a.id, a]));
  const lines = [`<loop_pi_question_reply batch="${batch.batchId}">`];
  for (const question of batch.questions) {
    lines.push(...formatAnswerLines(question, byId.get(question.id)));
  }
  lines.push(CLOSING_REPLY_TAG);
  return lines.join("\n");
}

/** Concise plain-text summary returned directly inside a synchronous ask_user tool result. */
export function formatSyncAnswerText(batch: QuestionBatch, answers: readonly QuestionAnswer[]): string {
  const byId = new Map(answers.map((a) => [a.id, a]));
  const lines: string[] = [];
  for (const question of batch.questions) {
    lines.push(...formatAnswerLines(question, byId.get(question.id)));
  }
  return lines.join("\n");
}

/** Context note appended with triggerTurn: false when the operator explicitly dismisses async batches. */
export function formatDismissedNote(batches: readonly QuestionBatch[]): string {
  if (batches.length === 1) {
    const b = batches[0];
    const ids = b.questions.map((q) => q.id).join(", ");
    return `Owner dismissed pending question batch ${b.batchId} (${ids}).`;
  }
  const ids = batches.map((b) => b.batchId).join(", ");
  return `Owner dismissed ${batches.length} pending question batches (${ids}).`;
}

// --- Filesystem check (isolated from pure reducers above) ---

function probeUnattendedPath(filePath: string): { unattended: boolean; path?: string } {
  try {
    const st = lstatSync(filePath);
    if (st.isFile() && !st.isSymbolicLink()) return { unattended: true, path: filePath };
    return { unattended: false };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { unattended: false };
    // Unreadable error (for example EACCES): fail closed to unattended so prompting never bypasses the gate.
    return { unattended: true, path: filePath };
  }
}

/**
 * Checks whether an UNATTENDED sentinel file is active for this run:
 * 1. `<dirname(reportPath)>/UNATTENDED` only when `basename(reportPath) === "CLOSEOUT.md"`
 *    (v5/v5.5 run folders; v3/v4 charters keep reports in shared `codex/`).
 * 2. `<runDir>/UNATTENDED` when `LOOP_PI_RUN_DIR` is set.
 * Uses `lstatSync` (regular non-symlink file). Fails closed (`unattended: true`) on non-ENOENT errors.
 */
export function checkUnattendedRun(opts: {
  reportPath?: string | null;
  runDir?: string | null;
  cwd?: string;
}): { unattended: boolean; path?: string } {
  const candidates: string[] = [];
  if (typeof opts.reportPath === "string" && opts.reportPath.trim() !== "") {
    const resolvedReport = isAbsolute(opts.reportPath)
      ? opts.reportPath
      : resolve(opts.cwd ?? ".", opts.reportPath);
    if (basename(resolvedReport) === "CLOSEOUT.md") {
      candidates.push(join(dirname(resolvedReport), "UNATTENDED"));
    }
  }
  if (typeof opts.runDir === "string" && opts.runDir.trim() !== "") {
    const resolvedRun = isAbsolute(opts.runDir)
      ? opts.runDir
      : resolve(opts.cwd ?? ".", opts.runDir);
    const candidate = join(resolvedRun, "UNATTENDED");
    if (!candidates.includes(candidate)) candidates.push(candidate);
  }
  for (const candidate of candidates) {
    const res = probeUnattendedPath(candidate);
    if (res.unattended) return res;
  }
  return { unattended: false };
}
