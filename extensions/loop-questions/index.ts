// loop-questions (root only): structured async and sync user questions via ask_user
// (SEAMS.md "Loop questions"). Async mode (default when LOOP_PI_RUN_DIR is set) returns immediately
// so background lanes, refills and unblocked root turns continue while a compact above-editor
// banner and OSC 7501 blocked:question status wait for the owner. Sync mode (blocking: true or
// default without LOOP_PI_RUN_DIR) awaits the overlay in-place without entering the async queue.
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text, type TUI } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { captureTui } from "../loop-status/program-status.ts";
import { DeliveryQueue } from "../loop-wait/core.ts";
import {
  askThroughDialogs,
  CHAT_QUESTION_TOOL,
  type ChatQuestion,
  ChatQuestionParams,
  type DialogOutcome,
  fromChatQuestions,
  isOrcaChat,
  toChatQuestions,
} from "./chat.ts";
import {
  addUnconfirmedReply,
  answerChatBatches,
  batchHeadline,
  branchHasReply,
  CHANGED_CHANNEL,
  checkUnattendedRun,
  DISMISSED_MESSAGE_TYPE,
  dismissAllBatches,
  dismissOldestBatch,
  draftFromAnswers,
  EMPTY_QUESTIONS_STATE,
  enqueueBatch,
  extractMessageText,
  extractReplyBatchIds,
  findDeliveredReplyBatchIds,
  formatDismissedNote,
  formatReplyEnvelope,
  formatSyncAnswerText,
  generateBatchId,
  MAX_OPTIONS_PER_QUESTION,
  MAX_QUESTIONS_PER_BATCH,
  normalizeQuestions,
  OWNER_INPUT_CHANNEL,
  type PendingQuestionsSummary,
  pendingSummary,
  QUERY_CHANNEL,
  QUESTIONS_ENTRY_TYPE,
  type QuestionAnswer,
  type QuestionBatch,
  type QuestionsState,
  removeBatch,
  removeUnconfirmedReply,
  restoreQuestionsState,
  restoreUnconfirmedReply,
  setBatchDraft,
  singleLine,
  WIDGET_KEY,
} from "./core.ts";
import { createBannerComponent, createQuestionOverlay, type OverlayOutcome } from "./ui.ts";

const AskUserOptionSchema = Type.Object({
  label: Type.String({ description: "Short choice label (<= 80 chars)." }),
  description: Type.Optional(Type.String({ description: "Brief trade-off or detail (<= 200 chars)." })),
  recommended: Type.Optional(Type.Boolean({ description: "Mark true on the recommended choice." })),
});

const AskUserQuestionSchema = Type.Object({
  id: Type.String({ description: "Unique question id within this batch (<= 64 chars)." }),
  header: Type.Optional(Type.String({ description: "Short tab label (<= 24 chars, defaults to Q1..Q6)." })),
  question: Type.String({ description: "Clear question text (<= 500 chars)." }),
  options: Type.Array(AskUserOptionSchema, {
    minItems: 1,
    maxItems: MAX_OPTIONS_PER_QUESTION,
    description: "1 to 6 choices (an Other free-text option is always added).",
  }),
  multiSelect: Type.Optional(Type.Boolean({ description: "Allow selecting multiple options (default false)." })),
});

const AskUserParams = Type.Object({
  questions: Type.Array(AskUserQuestionSchema, {
    minItems: 1,
    maxItems: MAX_QUESTIONS_PER_BATCH,
    description: "1 to 6 structured questions for the owner.",
  }),
  blocking: Type.Optional(
    Type.Boolean({
      description: "Wait for the answer before returning. Default false in loops (LOOP_PI_RUN_DIR set), true otherwise.",
    }),
  ),
});

type AskUserInput = Static<typeof AskUserParams>;

export type AskUserDetails =
  | { status: "queued"; batchId: string; questionIds: string[]; pendingCount: number }
  | { status: "answered"; batchId: string; answers: QuestionAnswer[] }
  | { status: "dismissed"; batchId: string; reason: "dismissed" | "aborted" | "shutdown" }
  | { status: "unattended"; path?: string }
  | { status: "unavailable"; mode: string }
  | { status: "rejected"; reason: string };

type ChangedReason = "queued" | "answered" | "dismissed" | "restored" | "sync-start" | "sync-end";

interface QueuedReply {
  batchId: string;
  text: string;
}

export interface LoopQuestionsDeps {
  runDir?: () => string | undefined;
  flushRetryDelaysMs?: readonly number[];
  confirmDelayMs?: number;
  maxConfirmAttempts?: number;
}

const DEFAULT_FLUSH_RETRY_DELAYS_MS = [0, 20, 50, 100, 250];
const DEFAULT_CONFIRM_DELAY_MS = 1000;
const DEFAULT_MAX_CONFIRM_ATTEMPTS = 2;
const OVERLAY_OPTIONS = {
  width: "85%" as const,
  maxHeight: "80%" as const,
  anchor: "center" as const,
  margin: 1,
};

function isTuiContext(ctx: ExtensionContext | null | undefined): boolean {
  return Boolean(ctx && ctx.hasUI && ctx.mode === "tui");
}

export default function (pi: ExtensionAPI, deps: LoopQuestionsDeps = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  const runDir = deps.runDir ?? (() => process.env.LOOP_PI_RUN_DIR || undefined);
  const flushDelays = deps.flushRetryDelaysMs ?? DEFAULT_FLUSH_RETRY_DELAYS_MS;
  const confirmDelayMs = Math.max(1, deps.confirmDelayMs ?? DEFAULT_CONFIRM_DELAY_MS);
  const maxConfirmAttempts = Math.max(1, deps.maxConfirmAttempts ?? DEFAULT_MAX_CONFIRM_ATTEMPTS);

  let state: QuestionsState = EMPTY_QUESTIONS_STATE;
  let liveCtx: ExtensionContext | null = null;
  let cachedTui: TUI | null = null;
  let piPromptActive = false;
  let compacting = false;
  let treeBusy = false;
  let overlayOpen = false;
  let overlayScheduled = false;
  let branchGeneration = 0;
  let closeAsyncOverlay: (() => void) | null = null;
  let activeSyncQuestion: { headline: string; cancel: () => void } | null = null;
  const flushTimers = new Set<ReturnType<typeof setTimeout>>();
  const confirmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const attemptCounts = new Map<string, number>();
  const confirmedBatchIds = new Set<string>();
  const emittedOwnerInputIds = new Set<string>();

  const ensureTui = (ctx: ExtensionContext | null): TUI | null => {
    if (cachedTui) return cachedTui;
    if (!ctx || !isTuiContext(ctx)) return null;
    cachedTui = captureTui(ctx.ui as never);
    return cachedTui;
  };

  const currentSummary = (): PendingQuestionsSummary | null =>
    pendingSummary(state, {
      activeSyncHeadline: activeSyncQuestion?.headline ?? null,
      asyncOverlayOpen: overlayOpen,
    });

  const bannerSummary = (): PendingQuestionsSummary | null =>
    pendingSummary(state, { asyncOverlayOpen: overlayOpen });

  const emitChanged = (reason: ChangedReason): void => {
    const summary = currentSummary();
    try {
      pi.events.emit(CHANGED_CHANNEL, {
        pendingCount: summary?.pendingCount ?? 0,
        reason,
      });
    } catch {
      // A listener error must never trap the question lifecycle.
    }
  };

  const persist = (): void => {
    try {
      pi.appendEntry(QUESTIONS_ENTRY_TYPE, state);
    } catch {
      // Persistence before a session opens is best-effort.
    }
  };

  const syncBanner = (ctx: ExtensionContext | null): void => {
    if (!ctx || !isTuiContext(ctx)) return;
    try {
      if (state.pending.length === 0) {
        ctx.ui.setWidget(WIDGET_KEY, undefined);
      } else {
        ctx.ui.setWidget(
          WIDGET_KEY,
          (tui, theme) => {
            cachedTui = tui;
            return createBannerComponent(theme, () => bannerSummary());
          },
          { placement: "aboveEditor" },
        );
      }
    } catch {
      // Widget errors must never trap the session.
    }
  };

  const sendDismissedNotice = (removed: readonly QuestionBatch[]): void => {
    if (removed.length === 0) return;
    try {
      pi.sendMessage(
        {
          customType: DISMISSED_MESSAGE_TYPE,
          content: formatDismissedNote(removed),
          display: true,
          details: { batchIds: removed.map((b) => b.batchId) },
        },
        { triggerTurn: false },
      );
    } catch {
      // Ignore if session cannot accept notices (for example during shutdown).
    }
  };

  const clearFlushTimers = (): void => {
    for (const timer of flushTimers) clearTimeout(timer);
    flushTimers.clear();
  };

  const clearConfirmTimers = (): void => {
    for (const timer of confirmTimers.values()) clearTimeout(timer);
    confirmTimers.clear();
  };

  const canDeliver = (): boolean => {
    if (compacting) return false;
    if (treeBusy) {
      // A cancelled session_before_tree clears Pi's branch-summary guard without firing session_tree.
      if (liveCtx?.isIdle() === true) treeBusy = false;
      else return false;
    }
    return true;
  };

  const isSeenInSession = (batchId: string): boolean => {
    if (confirmedBatchIds.has(batchId)) return true;
    const entries = liveCtx?.sessionManager?.getBranch?.();
    if (Array.isArray(entries) && branchHasReply(entries, batchId)) {
      confirmedBatchIds.add(batchId);
      return true;
    }
    return false;
  };

  const confirmReply = (batchId: string): void => {
    confirmedBatchIds.add(batchId);
    const timer = confirmTimers.get(batchId);
    if (timer) {
      clearTimeout(timer);
      confirmTimers.delete(batchId);
    }
    attemptCounts.delete(batchId);
    deliveryQueue.removePending((item) => item.batchId === batchId);
    const { state: next, removed } = removeUnconfirmedReply(state, batchId);
    if (removed) {
      state = next;
      persist();
    }
  };

  const restoreFailedReply = (batchId: string, reason: string): void => {
    const timer = confirmTimers.get(batchId);
    if (timer) {
      clearTimeout(timer);
      confirmTimers.delete(batchId);
    }
    attemptCounts.delete(batchId);
    emittedOwnerInputIds.delete(batchId);
    deliveryQueue.removePending((item) => item.batchId === batchId);
    const { state: next, restored } = restoreUnconfirmedReply(state, batchId);
    if (!restored) return;
    state = next;
    persist();
    syncBanner(liveCtx);
    emitChanged("restored");
    if (liveCtx?.hasUI) {
      try {
        liveCtx.ui.notify(
          `Answer for batch ${batchId} was not delivered (${reason}); restored to pending questions.`,
          "warning",
        );
      } catch {
        // Ignore notify errors during teardown.
      }
    }
  };

  const scheduleConfirmCheck = (batchId: string): void => {
    const existing = confirmTimers.get(batchId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      confirmTimers.delete(batchId);
      verifyOrRetryReply(batchId);
    }, confirmDelayMs);
    timer.unref?.();
    confirmTimers.set(batchId, timer);
  };

  const verifyOrRetryReply = (batchId: string, opts: { aborted?: boolean } = {}): void => {
    const entry = state.unconfirmed?.find((u) => u.batch.batchId === batchId);
    if (!entry) return;
    if (isSeenInSession(batchId)) {
      confirmReply(batchId);
      return;
    }
    if (deliveryQueue.pendingMatching((item) => item.batchId === batchId).length > 0) {
      return;
    }
    if (opts.aborted) {
      restoreFailedReply(batchId, "run aborted");
      return;
    }
    // Never resend while compaction/tree is running, the agent is streaming, or pi holds a queued steer message.
    if (
      compacting ||
      treeBusy ||
      liveCtx?.isIdle?.() === false ||
      liveCtx?.hasPendingMessages?.() === true
    ) {
      return;
    }
    const attempts = attemptCounts.get(batchId) ?? 0;
    if (attempts < maxConfirmAttempts) {
      deliveryQueue.send({ batchId, text: entry.text });
      return;
    }
    restoreFailedReply(batchId, "delivery not confirmed");
  };

  const reconcileUnconfirmed = (opts: { aborted?: boolean } = {}): void => {
    const list = state.unconfirmed;
    if (!list || list.length === 0) return;
    for (const entry of [...list]) {
      verifyOrRetryReply(entry.batch.batchId, opts);
    }
  };

  const scheduleFlush = (): void => {
    for (const delayMs of flushDelays) {
      const timer = setTimeout(() => {
        flushTimers.delete(timer);
        deliveryQueue.flush();
      }, delayMs);
      timer.unref?.();
      flushTimers.add(timer);
    }
  };

  const emitOwnerInputOnce = (batchId: string): void => {
    if (emittedOwnerInputIds.has(batchId)) return;
    emittedOwnerInputIds.add(batchId);
    try {
      pi.events.emit(OWNER_INPUT_CHANNEL, { source: "loop-questions", batchId });
    } catch {
      // A listener error must never block reply delivery.
    }
  };

  const deliveryQueue = new DeliveryQueue<QueuedReply>({
    isIdle: canDeliver,
    deliver: (item) => {
      if (isSeenInSession(item.batchId)) {
        confirmReply(item.batchId);
        return;
      }
      attemptCounts.set(item.batchId, (attemptCounts.get(item.batchId) ?? 0) + 1);
      emitOwnerInputOnce(item.batchId);
      // "steer" lands after the current turn's tool calls, before the next model request, so a root that
      // keeps calling tools still sees the answer; "followUp" would wait until it stopped calling tools.
      // In pi 1.10.0, pi.sendUserMessage returns void and catches prompt errors internally, so delivery
      // recovery confirms the user message via session events/transcript instead of relying on a promise.
      try {
        const pending = pi.sendUserMessage(item.text, { deliverAs: "steer" });
        void Promise.resolve(pending).catch(() => {});
      } catch {
        // Handled uniformly by session-confirmation tracking below.
      }
      if (isSeenInSession(item.batchId)) {
        confirmReply(item.batchId);
        return;
      }
      scheduleConfirmCheck(item.batchId);
    },
  });

  const queryLaunchReportPath = (cwd: string): string | null => {
    let reportPath: string | null = null;
    try {
      pi.events.emit("loop-continuation:query-launch", {
        cwd,
        reply: (r: { reportPath?: string | null } | null | undefined) => {
          reportPath = typeof r?.reportPath === "string" ? r.reportPath : null;
        },
      });
    } catch {
      // Missing or throwing launch provider falls back to LOOP_PI_RUN_DIR check only.
    }
    return reportPath;
  };

  const openAsyncOverlay = async (ctx: ExtensionContext, opts: { auto: boolean }): Promise<void> => {
    if (!isTuiContext(ctx)) {
      if (!opts.auto && ctx.hasUI) ctx.ui.notify("Interactive terminal UI is unavailable.", "warning");
      return;
    }
    if (state.pending.length === 0) {
      if (!opts.auto) ctx.ui.notify("No pending questions.", "info");
      return;
    }
    if (overlayOpen || activeSyncQuestion) return;

    if (opts.auto) {
      if (piPromptActive) return;
      const tui = ensureTui(ctx);
      if (tui?.hasOverlay?.()) return;
      const editorText = typeof ctx.ui.getEditorText === "function" ? ctx.ui.getEditorText() : "";
      if (editorText.trim() !== "") return;
    }

    while (state.pending.length > 0 && !activeSyncQuestion && liveCtx) {
      const batch = state.pending[0];
      const batchCount = state.pending.length;
      const generation = branchGeneration;
      overlayOpen = true;
      let outcome: OverlayOutcome;
      try {
        outcome = await ctx.ui.custom<OverlayOutcome>(
          (tui, theme, _kb, done) => {
            cachedTui = tui;
            const component = createQuestionOverlay(
              batch,
              {
                mode: "async",
                batchIndex: 0,
                batchCount,
                initialDraft: state.drafts?.[batch.batchId],
              },
              tui,
              theme,
              done,
            );
            closeAsyncOverlay = () => {
              const draft = component.getDraft();
              component.dispose();
              done({ action: "minimise", draft });
            };
            return component;
          },
          { overlay: true, overlayOptions: OVERLAY_OPTIONS },
        );
      } catch {
        overlayOpen = false;
        closeAsyncOverlay = null;
        syncBanner(liveCtx ?? ctx);
        return;
      }
      overlayOpen = false;
      closeAsyncOverlay = null;
      if (!liveCtx || generation !== branchGeneration) return;

      if (outcome.action === "minimise") {
        if (state.pending.some((b) => b.batchId === batch.batchId)) {
          state = setBatchDraft(state, batch.batchId, outcome.draft);
          persist();
        }
        syncBanner(liveCtx ?? ctx);
        return;
      }

      if (outcome.action === "dismiss") {
        const { state: next, removed } = removeBatch(state, batch.batchId);
        state = next;
        if (removed) {
          persist();
          syncBanner(liveCtx ?? ctx);
          sendDismissedNotice([removed]);
          emitChanged("dismissed");
        }
        continue;
      }

      // Submitted
      const { state: next, removed } = removeBatch(state, batch.batchId);
      state = next;
      if (removed) {
        const replyText = formatReplyEnvelope(removed, outcome.answers);
        state = addUnconfirmedReply(state, {
          batch: removed,
          draft: draftFromAnswers(removed, outcome.answers),
          text: replyText,
        });
        persist();
        syncBanner(liveCtx ?? ctx);
        emitChanged("answered");
        deliveryQueue.send({
          batchId: removed.batchId,
          text: replyText,
        });
      }
    }
  };

  const scheduleAutoOpen = (ctx: ExtensionContext): void => {
    if (overlayScheduled || overlayOpen || activeSyncQuestion) return;
    if (!isTuiContext(ctx)) return;
    overlayScheduled = true;
    queueMicrotask(() => {
      overlayScheduled = false;
      const target = liveCtx ?? ctx;
      void openAsyncOverlay(target, { auto: true });
    });
  };

  const restoreFromBranch = (ctx: ExtensionContext): void => {
    branchGeneration++;
    liveCtx = ctx;
    clearConfirmTimers();
    attemptCounts.clear();
    emittedOwnerInputIds.clear();
    confirmedBatchIds.clear();
    deliveryQueue.removePending(() => true);
    if (closeAsyncOverlay) closeAsyncOverlay();

    const entries = ctx.sessionManager?.getBranch?.() ?? [];
    for (const id of findDeliveredReplyBatchIds(entries)) {
      confirmedBatchIds.add(id);
    }
    state = restoreQuestionsState(entries);

    if (state.unconfirmed && state.unconfirmed.length > 0) {
      const recovered = [...state.unconfirmed];
      for (const item of recovered) {
        state = restoreUnconfirmedReply(state, item.batch.batchId).state;
      }
      persist();
      if (ctx.hasUI) {
        try {
          ctx.ui.notify(
            `Recovered ${recovered.length} undelivered question answer(s) into pending questions.`,
            "warning",
          );
        } catch {
          // Ignore notify errors.
        }
      }
    }

    syncBanner(ctx);
    emitChanged("restored");
  };

  const unattendedResult = (ctx: ExtensionContext): AgentToolResult<AskUserDetails> | null => {
    const unattended = checkUnattendedRun({
      reportPath: queryLaunchReportPath(ctx.cwd),
      runDir: runDir(),
      cwd: ctx.cwd,
    });
    if (!unattended.unattended) return null;
    return {
      content: [
        {
          type: "text",
          text:
            "This run is marked UNATTENDED — interactive prompting is disabled. " +
            "Record the decision with your recommendation in PARKED.md and continue independent work.",
        },
      ],
      details: { status: "unattended", ...(unattended.path ? { path: unattended.path } : {}) },
    };
  };

  const queueBatch = (
    ctx: ExtensionContext,
    questions: QuestionBatch["questions"],
    opts: { chat: boolean },
  ): AgentToolResult<AskUserDetails> => {
    const enqueued = enqueueBatch(state, questions, opts);
    if (!enqueued.ok) {
      return {
        content: [{ type: "text", text: enqueued.error }],
        details: { status: "rejected", reason: enqueued.error },
        isError: true,
      };
    }
    state = enqueued.state;
    const { batch } = enqueued;
    const totalPending = state.pending.reduce((sum, b) => sum + b.questions.length, 0);
    persist();
    syncBanner(ctx);
    emitChanged("queued");
    const arrival = opts.chat
      ? "the answer will arrive as the owner's next chat message, quoting each question it answers."
      : "answers will arrive in a <loop_pi_question_reply> message at the next turn boundary.";
    return {
      content: [
        {
          type: "text",
          text:
            `Queued question batch ${batch.batchId} (${batch.questions.length} question(s); ${totalPending} total pending). ` +
            `Continue unblocked work; ${arrival}`,
        },
      ],
      details: {
        status: "queued",
        batchId: batch.batchId,
        questionIds: batch.questions.map((q) => q.id),
        pendingCount: totalPending,
      },
    };
  };

  const recordUserMessage = (message: unknown): void => {
    if (!message || typeof message !== "object") return;
    const msg = message as { role?: unknown; content?: unknown };
    if (msg.role !== "user") return;
    const text = extractMessageText(msg.content);
    for (const batchId of extractReplyBatchIds(text)) {
      confirmReply(batchId);
    }
  };

  // --- Cross-extension contract ---

  pi.events.on(QUERY_CHANNEL, (data) => {
    try {
      (data as { reply?: (r: PendingQuestionsSummary | null) => void } | null)?.reply?.(currentSummary());
    } catch {
      // Ignore malformed query callers.
    }
  });

  // --- Lifecycle hooks ---

  pi.on("session_start", (_event, ctx) => {
    piPromptActive = false;
    compacting = false;
    treeBusy = false;
    cachedTui = null;
    ensureTui(ctx);
    restoreFromBranch(ctx);
    if (isOrcaChat(ctx)) registerChatQuestionTool();
  });

  pi.on("input", (event, ctx) => {
    if ((event as { source?: unknown }).source === "extension" || !isOrcaChat(ctx)) return;
    const { state: next, answered } = answerChatBatches(state);
    if (answered.length === 0) return;
    liveCtx = ctx;
    state = next;
    persist();
    emitChanged("answered");
  });

  pi.on("session_before_tree", (event, ctx) => {
    liveCtx = ctx;
    treeBusy = true;
    const signal = (event as { signal?: AbortSignal } | undefined)?.signal;
    signal?.addEventListener(
      "abort",
      () => {
        treeBusy = false;
        scheduleFlush();
        reconcileUnconfirmed();
      },
      { once: true },
    );
  });

  pi.on("session_tree", (_event, ctx) => {
    treeBusy = false;
    restoreFromBranch(ctx);
    scheduleFlush();
  });

  pi.on("session_before_compact", (event, ctx) => {
    liveCtx = ctx;
    compacting = true;
    const signal = (event as { signal?: AbortSignal } | undefined)?.signal;
    signal?.addEventListener(
      "abort",
      () => {
        compacting = false;
        scheduleFlush();
        reconcileUnconfirmed();
      },
      { once: true },
    );
  });

  pi.on("session_compact", (_event, ctx) => {
    liveCtx = ctx;
    compacting = false;
    scheduleFlush();
    reconcileUnconfirmed();
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    liveCtx = ctx;
    compacting = false;
    scheduleFlush();
    reconcileUnconfirmed();
  });

  pi.on("message_start", (event, ctx) => {
    liveCtx = ctx;
    recordUserMessage((event as { message?: unknown } | undefined)?.message);
  });

  pi.on("message_end", (event, ctx) => {
    liveCtx = ctx;
    recordUserMessage((event as { message?: unknown } | undefined)?.message);
  });

  pi.on("agent_settled", (event, ctx) => {
    liveCtx = ctx;
    const aborted = (event as { aborted?: unknown } | undefined)?.aborted === true;
    reconcileUnconfirmed({ aborted });
  });

  pi.on("ui_prompt_start", () => {
    piPromptActive = true;
  });

  pi.on("ui_prompt_end", () => {
    piPromptActive = false;
  });

  pi.on("session_shutdown", () => {
    branchGeneration++;
    clearFlushTimers();
    clearConfirmTimers();
    attemptCounts.clear();
    confirmedBatchIds.clear();
    emittedOwnerInputIds.clear();
    deliveryQueue.removePending(() => true);
    activeSyncQuestion?.cancel();
    activeSyncQuestion = null;
    if (closeAsyncOverlay) closeAsyncOverlay();
    closeAsyncOverlay = null;
    overlayOpen = false;
    overlayScheduled = false;
    state = EMPTY_QUESTIONS_STATE;
    piPromptActive = false;
    compacting = false;
    treeBusy = false;
    if (liveCtx && isTuiContext(liveCtx)) {
      try {
        liveCtx.ui.setWidget(WIDGET_KEY, undefined);
      } catch {
        // Ignore teardown UI errors.
      }
    }
    liveCtx = null;
    cachedTui = null;
    emitChanged("restored");
  });

  // --- Tool registration ---

  // Registered only inside an Orca chat, because only Orca draws this tool's call as a question card.
  const registerChatQuestionTool = (): void => {
    pi.registerTool({
      name: CHAT_QUESTION_TOOL,
      label: "Ask user",
      exposure: "model-only",
      description:
        "Ask the owner 1 to 6 questions on a card in this chat without waiting. Returns immediately, so lanes and " +
        "independent work continue; the answer arrives as the owner's next message. Use ask_user with blocking: true " +
        "when no independent work can proceed until answered.",
      promptSnippet: `${CHAT_QUESTION_TOOL}(questions) - in this chat, use this instead of ask_user for questions that need not block`,
      parameters: ChatQuestionParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<AskUserDetails>> {
        liveCtx = ctx;
        const norm = normalizeQuestions(fromChatQuestions(params.questions as ChatQuestion[]));
        if (!norm.ok) {
          return {
            content: [{ type: "text", text: `Invalid ${CHAT_QUESTION_TOOL} arguments: ${norm.error}` }],
            details: { status: "rejected", reason: norm.error },
            isError: true,
          };
        }
        const unattended = unattendedResult(ctx);
        if (unattended) return unattended;
        return queueBatch(ctx, norm.questions, { chat: true });
      },
    });
  };

  pi.registerTool({
    name: "ask_user",
    label: "Ask user",
    exposure: "model-only",
    description:
      "Ask the owner 1 to 6 structured questions (single-select or multi-select; an Other free-text choice is always added). " +
      "Non-blocking by default in loop runs (queues the prompt and returns immediately so lanes and independent work continue; " +
      "answers arrive at the next turn boundary in a <loop_pi_question_reply> message). Pass blocking: true only when no independent work " +
      "can proceed until answered. Refuses prompting and directs to PARKED.md when an UNATTENDED file is present.",
    promptSnippet:
      "ask_user(questions, blocking?) - ask the owner structured questions (non-blocking by default in loops; blocking: true only for hard gates)",
    parameters: AskUserParams,

    async execute(_toolCallId, params: AskUserInput, signal, _onUpdate, ctx): Promise<AgentToolResult<AskUserDetails>> {
      liveCtx = ctx;
      const norm = normalizeQuestions(params.questions);
      if (!norm.ok) {
        return {
          content: [{ type: "text", text: `Invalid ask_user arguments: ${norm.error}` }],
          details: { status: "rejected", reason: norm.error },
          isError: true,
        };
      }

      const activeRunDir = runDir();
      const unattended = unattendedResult(ctx);
      if (unattended) return unattended;

      const blocking = params.blocking ?? !activeRunDir;
      const orcaChat = isOrcaChat(ctx);
      if (orcaChat && !blocking) {
        const args = JSON.stringify({ questions: toChatQuestions(norm.questions) });
        const reason = `ask_user cannot show a non-blocking question in this chat. Call ${CHAT_QUESTION_TOOL} with ${args}`;
        return {
          content: [{ type: "text", text: reason }],
          details: { status: "rejected", reason },
          isError: true,
        };
      }

      if (!orcaChat && !isTuiContext(ctx)) {
        const mode = typeof ctx.mode === "string" ? ctx.mode : "headless";
        return {
          content: [
            {
              type: "text",
              text:
                `Interactive terminal UI is unavailable (mode: ${mode}). ` +
                "Record the decision with your recommendation in PARKED.md or ask in plain text when appropriate.",
            },
          ],
          details: { status: "unavailable", mode },
        };
      }

      if (!blocking) {
        const result = queueBatch(ctx, norm.questions, { chat: false });
        if (result.details?.status === "queued") scheduleAutoOpen(ctx);
        return result;
      }

      // Synchronous (blocking) mode: ephemeral in-memory slot, never persisted to QUESTIONS_ENTRY_TYPE.
      if (activeSyncQuestion) {
        const reason = "Another blocking ask_user call is already waiting for the owner.";
        return {
          content: [{ type: "text", text: reason }],
          details: { status: "rejected", reason },
          isError: true,
        };
      }

      const syncBatch: QuestionBatch = {
        batchId: generateBatchId(),
        createdAt: new Date().toISOString(),
        questions: norm.questions,
      };

      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Question cancelled before prompting." }],
          details: { status: "dismissed", batchId: syncBatch.batchId, reason: "aborted" },
        };
      }

      // If an async overlay is currently open, minimise it (preserving its draft) before opening the sync modal.
      if (closeAsyncOverlay) {
        closeAsyncOverlay();
        await Promise.resolve();
      }

      const dialogs = new AbortController();
      let finishSync: ((outcome: OverlayOutcome) => void) | null = null;
      let cancelReason: "aborted" | "shutdown" | null = null;

      const onAbort = () => {
        cancelReason = "aborted";
        dialogs.abort();
        finishSync?.({ action: "dismiss" });
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      activeSyncQuestion = {
        headline: batchHeadline(syncBatch),
        cancel: () => {
          cancelReason ??= "shutdown";
          dialogs.abort();
          finishSync?.({ action: "dismiss" });
        },
      };
      emitChanged("sync-start");

      try {
        const outcome: OverlayOutcome | DialogOutcome = orcaChat
          ? await askThroughDialogs(ctx.ui, syncBatch, dialogs.signal)
          : await ctx.ui.custom<OverlayOutcome>(
            (tui, theme, _kb, done) => {
              cachedTui = tui;
              finishSync = done;
              const component = createQuestionOverlay(
                syncBatch,
                { mode: "sync", batchIndex: 0, batchCount: 1 },
                tui,
                theme,
                done,
              );
              if (cancelReason !== null) {
                done({ action: "dismiss" });
              }
              return component;
            },
            { overlay: true, overlayOptions: OVERLAY_OPTIONS },
          );

        if (outcome.action === "submit") {
          return {
            content: [{ type: "text", text: formatSyncAnswerText(syncBatch, outcome.answers) }],
            details: { status: "answered", batchId: syncBatch.batchId, answers: outcome.answers },
          };
        }
        const reason = cancelReason ?? "dismissed";
        const partial = "answers" in outcome && outcome.answers.length > 0
          ? ` Answers given before that:\n${formatSyncAnswerText(
              { ...syncBatch, questions: syncBatch.questions.filter((q) => outcome.answers.some((a) => a.id === q.id)) },
              outcome.answers,
            )}`
          : "";
        return {
          content: [
            {
              type: "text",
              text:
                (reason === "dismissed"
                  ? partial ? "Owner dismissed the remaining questions." : "Owner dismissed the question without answering."
                  : `Question cancelled (${reason}).`) + partial,
            },
          ],
          details: { status: "dismissed", batchId: syncBatch.batchId, reason },
        };
      } finally {
        signal?.removeEventListener("abort", onAbort);
        finishSync = null;
        activeSyncQuestion = null;
        emitChanged("sync-end");
      }
    },

    renderCall(args: AskUserInput, theme: Theme) {
      const count = Array.isArray(args.questions) ? args.questions.length : 0;
      const first = Array.isArray(args.questions) && args.questions[0]?.question
        ? ` — ${singleLine(args.questions[0].question, 70)}`
        : "";
      const modeTag = args.blocking === true ? ", blocking" : "";
      const text =
        `${theme.fg("toolTitle", theme.bold("ask_user"))} ` +
        `${theme.fg("muted", `(${count} question${count === 1 ? "" : "s"}${modeTag})`)}${theme.fg("dim", first)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result: AgentToolResult<AskUserDetails>, _options: ToolRenderResultOptions, theme: Theme) {
      const details = result.details;
      if (!details) {
        const firstText = result.content[0]?.type === "text" ? result.content[0].text : "";
        return new Text(theme.fg("muted", singleLine(firstText, 120)), 0, 0);
      }
      switch (details.status) {
        case "queued":
          return new Text(
            `${theme.fg("warning", "? Queued")} ${theme.fg("muted", `${details.batchId} (${details.questionIds.length} question${details.questionIds.length === 1 ? "" : "s"}, ${details.pendingCount} pending)`)}`,
            0,
            0,
          );
        case "answered": {
          const summary = details.answers
            .map((a) => {
              const vals = [...a.selected, ...(a.otherText ? [`[Other] ${singleLine(a.otherText, 40)}`] : [])];
              return `${a.header}: ${vals.join(", ") || "(none)"}`;
            })
            .join("; ");
          return new Text(`${theme.fg("success", "✓ Answered")} ${theme.fg("text", singleLine(summary, 110))}`, 0, 0);
        }
        case "dismissed":
          return new Text(theme.fg("muted", `× Dismissed (${details.reason})`), 0, 0);
        case "unattended":
          return new Text(theme.fg("muted", "⊘ Unattended run — park in PARKED.md"), 0, 0);
        case "unavailable":
          return new Text(theme.fg("muted", `⊘ Interactive TUI unavailable (${details.mode})`), 0, 0);
        case "rejected":
          return new Text(`${theme.fg("error", "✗ Rejected")} ${theme.fg("muted", singleLine(details.reason, 100))}`, 0, 0);
      }
    },
  });

  // --- Shortcut and slash command ---

  pi.registerShortcut("ctrl+q", {
    description: "Answer pending questions",
    handler: async (ctx) => {
      liveCtx = ctx;
      await openAsyncOverlay(ctx, { auto: false });
    },
  });

  pi.registerCommand("q", {
    description: "Answer or dismiss pending questions: /q | /q dismiss [all]",
    getArgumentCompletions: (prefix: string) => {
      const lower = prefix.toLowerCase();
      const trimmed = lower.trim();
      if (trimmed === "dismiss all") return null;
      if (trimmed === "dismiss" && !lower.endsWith(" ")) return null;
      const options = [
        { value: "dismiss", label: "dismiss — dismiss oldest pending batch" },
        { value: "dismiss all", label: "dismiss all — dismiss all pending batches" },
      ];
      const matches = options.filter((o) => o.value.startsWith(trimmed) && o.value !== trimmed);
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      liveCtx = ctx;
      const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) {
        await openAsyncOverlay(ctx, { auto: false });
        return;
      }
      if (words[0].toLowerCase() === "dismiss" && words.length === 1) {
        const { state: next, removed } = dismissOldestBatch(state);
        state = next;
        if (!removed) {
          ctx.ui.notify("No pending questions.", "info");
          return;
        }
        persist();
        syncBanner(ctx);
        sendDismissedNotice([removed]);
        emitChanged("dismissed");
        ctx.ui.notify(`Dismissed pending question ${removed.batchId}.`, "info");
        return;
      }
      if (words[0].toLowerCase() === "dismiss" && words.length === 2 && words[1].toLowerCase() === "all") {
        const { state: next, removed } = dismissAllBatches(state);
        state = next;
        if (removed.length === 0) {
          ctx.ui.notify("No pending questions.", "info");
          return;
        }
        persist();
        syncBanner(ctx);
        sendDismissedNotice(removed);
        emitChanged("dismissed");
        ctx.ui.notify(`Dismissed ${removed.length} pending question batch(es).`, "info");
        return;
      }
      ctx.ui.notify("usage: /q | /q dismiss [all]", "warning");
    },
  });
}
