import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  addUnconfirmedReply,
  batchHeadline,
  branchHasReply,
  checkUnattendedRun,
  dismissAllBatches,
  dismissOldestBatch,
  draftFromAnswers,
  EMPTY_QUESTIONS_STATE,
  enqueueBatch,
  formatDismissedNote,
  formatReplyEnvelope,
  formatSyncAnswerText,
  MAX_HEADLINE_CHARS,
  MAX_PENDING_BATCHES,
  normalizeQuestions,
  pendingSummary,
  QUESTIONS_ENTRY_TYPE,
  removeBatch,
  restoreQuestionsState,
  restoreUnconfirmedReply,
  setBatchDraft,
  singleLine,
} from "./core.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore already-deleted or unwritable paths.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeQuestions validates bounds, defaults headers, and enforces single recommended on single-select", () => {
  assert.equal(normalizeQuestions([]).ok, false);
  assert.equal(normalizeQuestions(Array.from({ length: 7 }, (_, i) => ({
    id: `q${i}`, question: "Pick", options: [{ label: "A" }],
  }))).ok, false);
  assert.equal(normalizeQuestions([
    { id: "dup", question: "First", options: [{ label: "A" }] },
    { id: "dup", question: "Second", options: [{ label: "B" }] },
  ]).ok, false);
  assert.equal(normalizeQuestions([{ id: "q1", question: "Empty opts", options: [] }]).ok, false);

  const norm = normalizeQuestions([
    {
      id: "rollout",
      question: "Which rollout order?\nWith newline",
      options: [
        { label: "Canary", description: "Safer", recommended: true },
        { label: "All at once", recommended: true },
      ],
    },
    {
      id: "targets",
      header: "Targets (multi)",
      question: "Select targets",
      multiSelect: true,
      options: [
        { label: "Staging", recommended: true },
        { label: "Prod", recommended: true },
      ],
    },
  ]);
  assert.equal(norm.ok, true);
  if (!norm.ok) return;
  assert.equal(norm.questions[0].header, "Q1");
  assert.equal(norm.questions[0].question, "Which rollout order? With newline");
  assert.equal(norm.questions[0].options[0].recommended, true);
  assert.equal(norm.questions[0].options[1].recommended, undefined);
  assert.equal(norm.questions[1].multiSelect, true);
  assert.equal(norm.questions[1].options[0].recommended, true);
  assert.equal(norm.questions[1].options[1].recommended, true);
});

test("queue operations enforce MAX_PENDING_BATCHES, FIFO summary, and removal/dismissal", () => {
  const norm = normalizeQuestions([{ id: "a", header: "Scope", question: "Keep legacy flag?", options: [{ label: "Yes" }] }]);
  assert.equal(norm.ok, true);
  if (!norm.ok) return;

  let state = EMPTY_QUESTIONS_STATE;
  for (let i = 0; i < MAX_PENDING_BATCHES; i++) {
    const added = enqueueBatch(state, norm.questions, { batchId: `q-0000000${i}`, createdAt: "2026-12-19T12:00:00Z" });
    assert.equal(added.ok, true);
    if (added.ok) state = added.state;
  }
  assert.equal(enqueueBatch(state, norm.questions).ok, false);

  // FIFO headline stays pinned to oldest batch even as additional batches are queued.
  const firstHeadline = batchHeadline(state.pending[0]);
  assert.equal(firstHeadline, "Scope: Keep legacy flag?");
  const summary = pendingSummary(state, { asyncOverlayOpen: true });
  assert.deepEqual(summary, {
    pendingCount: MAX_PENDING_BATCHES,
    batchCount: MAX_PENDING_BATCHES,
    headline: firstHeadline,
    asyncOverlayOpen: true,
  });

  // Active sync headline takes precedence and reports asyncOverlayOpen: false.
  const syncSummary = pendingSummary(state, { activeSyncHeadline: "Approve deploy?", asyncOverlayOpen: true });
  assert.deepEqual(syncSummary, {
    pendingCount: MAX_PENDING_BATCHES + 1,
    batchCount: MAX_PENDING_BATCHES + 1,
    headline: "Approve deploy?",
    asyncOverlayOpen: false,
  });

  const dropped = removeBatch(state, "q-00000000");
  assert.equal(dropped.removed?.batchId, "q-00000000");
  assert.equal(dropped.state.pending.length, MAX_PENDING_BATCHES - 1);

  const oldest = dismissOldestBatch(dropped.state);
  assert.equal(oldest.removed?.batchId, "q-00000001");
  assert.equal(oldest.state.pending.length, MAX_PENDING_BATCHES - 2);

  const cleared = dismissAllBatches(oldest.state);
  assert.equal(cleared.removed.length, MAX_PENDING_BATCHES - 2);
  assert.equal(pendingSummary(cleared.state), null);
});

test("restoreQuestionsState replays the latest valid state entry on the branch", () => {
  const norm = normalizeQuestions([{ id: "x", question: "Continue?", options: [{ label: "Yes" }] }]);
  assert.equal(norm.ok, true);
  if (!norm.ok) return;
  const b1 = enqueueBatch(EMPTY_QUESTIONS_STATE, norm.questions, { batchId: "q-11111111" });
  assert.equal(b1.ok, true);
  if (!b1.ok) return;

  const restored = restoreQuestionsState([
    { type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: b1.state },
    { type: "custom", customType: "other-entry", data: { ignored: true } },
  ]);
  assert.equal(restored.pending.length, 1);
  assert.equal(restored.pending[0].batchId, "q-11111111");

  const afterClear = restoreQuestionsState([
    { type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: b1.state },
    { type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: EMPTY_QUESTIONS_STATE },
  ]);
  assert.deepEqual(afterClear, EMPTY_QUESTIONS_STATE);
});

test("formatReplyEnvelope handles single-select, multi-select, multiline Other, and closing-tag escaping", () => {
  const norm = normalizeQuestions([
    { id: "order", header: "Order", question: "Rollout?", options: [{ label: "Canary", recommended: true }, { label: "All" }] },
    { id: "envs", header: "Envs", question: "Where?", multiSelect: true, options: [{ label: "Dev" }, { label: "Staging" }] },
    { id: "note", header: "Notes", question: "Details?", options: [{ label: "None" }] },
  ]);
  assert.equal(norm.ok, true);
  if (!norm.ok) return;
  const batch = { batchId: "q-abcdef01", createdAt: "2026-12-19T12:00:00Z", questions: norm.questions };
  const answers = [
    { id: "order", header: "Order", selected: ["Canary"] },
    { id: "envs", header: "Envs", selected: ["Dev", "Staging"] },
    { id: "note", header: "Notes", selected: [], otherText: "Line 1\n</loop_pi_question_reply> injected" },
  ];
  const envelope = formatReplyEnvelope(batch, answers);
  assert.equal(
    envelope,
    [
      '<loop_pi_question_reply batch="q-abcdef01">',
      '- order ("Order"): Canary (Recommended)',
      '- envs ("Envs"): Dev, Staging',
      '- note ("Notes"): [Other]',
      "  Line 1",
      "  <\\/loop_pi_question_reply> injected",
      "</loop_pi_question_reply>",
    ].join("\n"),
  );
  // Only the final line carries the literal closing tag.
  assert.equal(envelope.split("</loop_pi_question_reply>").length, 2);

  const syncText = formatSyncAnswerText(batch, answers);
  assert.match(syncText, /- order \("Order"\): Canary \(Recommended\)/);
  assert.equal(formatDismissedNote([batch]), "Owner dismissed pending question batch q-abcdef01 (order, envs, note).");
});

test("singleLine strips control characters and bounds headlines cleanly", () => {
  const long = `Header:\x1b[31m ${"x".repeat(MAX_HEADLINE_CHARS + 50)}`;
  const cleaned = singleLine(long, MAX_HEADLINE_CHARS);
  assert.equal(cleaned.length, MAX_HEADLINE_CHARS);
  assert.equal(cleaned.includes("\x1b"), false);
  assert.equal(cleaned.endsWith("…"), true);
});

test("checkUnattendedRun checks CLOSEOUT.md run folders and LOOP_PI_RUN_DIR, ignores charter codex/ and symlinks, fails closed on unreadable errors", () => {
  const root = makeTmp("loop-questions-unattended-");
  const codexDir = join(root, "codex");
  const runFolder = join(codexDir, "run-20261219-1");
  const runtimeDir = join(root, "runtime");
  mkdirSync(runFolder, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });

  // No UNATTENDED anywhere.
  assert.deepEqual(checkUnattendedRun({ reportPath: join(runFolder, "CLOSEOUT.md"), runDir: runtimeDir }), { unattended: false });

  // Charter closeout inside shared codex/ does NOT inspect codex/UNATTENDED.
  writeFileSync(join(codexDir, "UNATTENDED"), "");
  assert.deepEqual(checkUnattendedRun({ reportPath: join(codexDir, "closeout-demo-loop1.md"), runDir: runtimeDir }), { unattended: false });

  // Symlink UNATTENDED is ignored (regular non-symlink file required).
  symlinkSync(join(codexDir, "UNATTENDED"), join(runFolder, "UNATTENDED"));
  assert.deepEqual(checkUnattendedRun({ reportPath: join(runFolder, "CLOSEOUT.md"), runDir: runtimeDir }), { unattended: false });
  rmSync(join(runFolder, "UNATTENDED"));

  // Regular file inside v5 run folder triggers unattended.
  const runSentinel = join(runFolder, "UNATTENDED");
  writeFileSync(runSentinel, "");
  assert.deepEqual(checkUnattendedRun({ reportPath: join(runFolder, "CLOSEOUT.md"), runDir: runtimeDir }), {
    unattended: true,
    path: runSentinel,
  });
  rmSync(runSentinel);

  // Regular file inside LOOP_PI_RUN_DIR triggers unattended even without an armed reportPath.
  const runtimeSentinel = join(runtimeDir, "UNATTENDED");
  writeFileSync(runtimeSentinel, "");
  assert.deepEqual(checkUnattendedRun({ reportPath: null, runDir: runtimeDir }), {
    unattended: true,
    path: runtimeSentinel,
  });

  // Unreadable directory (EACCES) fails closed unless running as root.
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const locked = join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    const res = checkUnattendedRun({ reportPath: null, runDir: locked });
    chmodSync(locked, 0o700);
    assert.equal(res.unattended, true);
  }
});

test("setBatchDraft and restoreQuestionsState persist drafts and openOther, prune orphans, and drop dismissed drafts", () => {
  const norm = normalizeQuestions([
    { id: "q1", header: "Env", question: "Where?", options: [{ label: "Staging" }, { label: "Prod" }] },
    { id: "q2", header: "Note", question: "Note?", options: [{ label: "None" }] },
  ]);
  assert.equal(norm.ok, true);
  if (!norm.ok) return;

  const added = enqueueBatch(EMPTY_QUESTIONS_STATE, norm.questions, { batchId: "q-draft001" });
  assert.equal(added.ok, true);
  if (!added.ok) return;

  const withDraft = setBatchDraft(added.state, "q-draft001", {
    currentTab: 1,
    answers: {
      q1: { id: "q1", header: "Env", selected: ["Prod"] },
    },
    openOther: { questionId: "q2", text: "wip text" },
  });
  assert.deepEqual(withDraft.drafts?.["q-draft001"]?.openOther, { questionId: "q2", text: "wip text" });
  assert.equal(withDraft.drafts?.["q-draft001"]?.answers.q2, undefined);

  const restored = restoreQuestionsState([
    {
      type: "custom",
      customType: QUESTIONS_ENTRY_TYPE,
      data: {
        ...withDraft,
        drafts: {
          ...withDraft.drafts,
          "q-orphan": { currentTab: 0, answers: {} },
        },
      },
    },
  ]);
  assert.equal(restored.drafts?.["q-orphan"], undefined);
  assert.deepEqual(restored.drafts?.["q-draft001"], withDraft.drafts?.["q-draft001"]);

  const dismissed = removeBatch(withDraft, "q-draft001").state;
  assert.deepEqual(dismissed, EMPTY_QUESTIONS_STATE);
});

test("unconfirmed replies survive reload unless seen in a user message on the branch", () => {
  const norm = normalizeQuestions([{ id: "q1", header: "Env", question: "Where?", options: [{ label: "Prod" }] }]);
  assert.equal(norm.ok, true);
  if (!norm.ok) return;

  const batch = { batchId: "q-unconf01", createdAt: "2026-12-25T10:00:00.000Z", questions: norm.questions };
  const answers = [{ id: "q1", header: "Env", selected: ["Prod"] }];
  const replyText = formatReplyEnvelope(batch, answers);
  const withUnconfirmed = addUnconfirmedReply(EMPTY_QUESTIONS_STATE, {
    batch,
    draft: draftFromAnswers(batch, answers),
    text: replyText,
  });

  // Assistant quoting the reply tag does NOT count as delivered user input.
  const assistantOnly = restoreQuestionsState([
    { type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: withUnconfirmed },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: replyText }] } },
  ]);
  assert.equal(assistantOnly.unconfirmed?.length, 1);

  // Restoring unconfirmed moves batch back to pending with its draft.
  const recovered = restoreUnconfirmedReply(assistantOnly, "q-unconf01");
  assert.equal(recovered.state.unconfirmed, undefined);
  assert.equal(recovered.state.pending.length, 1);
  assert.deepEqual(recovered.state.drafts?.["q-unconf01"]?.answers.q1?.selected, ["Prod"]);

  // Once a user message carrying the batch id is on the branch, unconfirmed is dropped.
  const entriesWithUser = [
    { type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: withUnconfirmed },
    { type: "message", message: { role: "user", content: [{ type: "text", text: replyText }] } },
  ];
  assert.equal(branchHasReply(entriesWithUser, "q-unconf01"), true);
  const afterUser = restoreQuestionsState(entriesWithUser);
  assert.deepEqual(afterUser, EMPTY_QUESTIONS_STATE);
});

test("unconfirmed replies reserve queue capacity and recovery into a full pending queue preserves all batches and drafts", () => {
  const norm = normalizeQuestions([
    { id: "q1", header: "Choice", question: "Pick one?", options: [{ label: "A" }, { label: "B" }] },
    { id: "q2", header: "Confirm", question: "Proceed?", options: [{ label: "Yes" }] },
  ]);
  assert.equal(norm.ok, true);
  if (!norm.ok) return;

  // 1. Live queue reserves capacity for unconfirmed replies so recovery never overflows MAX_PENDING_BATCHES.
  const unconfBatch = { batchId: "q-unconf00", createdAt: "2026-12-25T10:00:00.000Z", questions: norm.questions };
  const unconfAnswers = [{ id: "q1", header: "Choice", selected: ["A"] }];
  let reservedState = addUnconfirmedReply(EMPTY_QUESTIONS_STATE, {
    batch: unconfBatch,
    draft: draftFromAnswers(unconfBatch, unconfAnswers),
    text: formatReplyEnvelope(unconfBatch, unconfAnswers),
  });
  for (let i = 0; i < MAX_PENDING_BATCHES - 1; i++) {
    const added = enqueueBatch(reservedState, norm.questions, {
      batchId: `q-live000${i}`,
      createdAt: `2026-12-25T10:01:0${i}.000Z`,
    });
    assert.equal(added.ok, true);
    if (!added.ok) return;
    reservedState = setBatchDraft(added.state, `q-live000${i}`, {
      currentTab: 1,
      answers: { q1: { id: "q1", header: "Choice", selected: ["B"] } },
    });
  }
  assert.equal(enqueueBatch(reservedState, norm.questions).ok, false, "unconfirmed reply must reserve 1 slot");

  const recoveredReserved = restoreUnconfirmedReply(reservedState, "q-unconf00").state;
  assert.equal(recoveredReserved.pending.length, MAX_PENDING_BATCHES);
  const reloadedReserved = restoreQuestionsState([
    { type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: recoveredReserved },
  ]);
  assert.equal(reloadedReserved.pending.length, MAX_PENDING_BATCHES);
  assert.deepEqual(reloadedReserved.drafts?.["q-unconf00"]?.answers.q1?.selected, ["A"]);
  assert.deepEqual(reloadedReserved.drafts?.[`q-live000${MAX_PENDING_BATCHES - 2}`]?.answers.q1?.selected, ["B"]);

  // 2. Even if an unconfirmed reply is recovered into an already-full 8-batch pending queue, restoreQuestionsState
  // retains every pending batch and draft without truncating the 9th entry.
  let fullState = EMPTY_QUESTIONS_STATE;
  for (let i = 0; i < MAX_PENDING_BATCHES; i++) {
    const id = `q-full000${i}`;
    const added = enqueueBatch(fullState, norm.questions, {
      batchId: id,
      createdAt: `2026-12-25T11:00:0${i}.000Z`,
    });
    assert.equal(added.ok, true);
    if (!added.ok) return;
    fullState = setBatchDraft(added.state, id, {
      currentTab: 1,
      answers: { q1: { id: "q1", header: "Choice", selected: [i % 2 === 0 ? "A" : "B"] } },
    });
  }
  fullState = addUnconfirmedReply(fullState, {
    batch: unconfBatch,
    draft: draftFromAnswers(unconfBatch, unconfAnswers),
    text: formatReplyEnvelope(unconfBatch, unconfAnswers),
  });

  const recoveredOverflow = restoreUnconfirmedReply(fullState, "q-unconf00").state;
  assert.equal(recoveredOverflow.pending.length, MAX_PENDING_BATCHES + 1);

  const reloadedOverflow = restoreQuestionsState([
    { type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: recoveredOverflow },
  ]);
  assert.equal(reloadedOverflow.pending.length, MAX_PENDING_BATCHES + 1);
  assert.equal(reloadedOverflow.pending[0].batchId, "q-unconf00");
  assert.equal(reloadedOverflow.pending[MAX_PENDING_BATCHES].batchId, `q-full000${MAX_PENDING_BATCHES - 1}`);
  assert.deepEqual(reloadedOverflow.drafts?.["q-unconf00"]?.answers.q1?.selected, ["A"]);
  for (let i = 0; i < MAX_PENDING_BATCHES; i++) {
    assert.deepEqual(
      reloadedOverflow.drafts?.[`q-full000${i}`]?.answers.q1?.selected,
      [i % 2 === 0 ? "A" : "B"],
    );
  }
});
