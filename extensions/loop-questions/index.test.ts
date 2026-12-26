import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import {
  CHANGED_CHANNEL,
  DISMISSED_MESSAGE_TYPE,
  MAX_PENDING_BATCHES,
  OWNER_INPUT_CHANNEL,
  type PendingQuestionsSummary,
  QUERY_CHANNEL,
  QUESTIONS_ENTRY_TYPE,
  type QuestionsState,
  WIDGET_KEY,
} from "./core.ts";
import loopQuestions, { type AskUserDetails } from "./index.ts";
import type { OverlayOutcome } from "./ui.ts";

// These tests cover the terminal interface, so a run started from an Orca chat must not look like one.
delete process.env.ORCA_STRUCTURED_SESSION;

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;
type BusHandler = (data: unknown) => void;
type CustomFactory<T> = (
  tui: TUI,
  theme: Theme,
  keybindings: unknown,
  done: (result: T) => void,
) => Component & { dispose?(): void };

interface RecordedWidget {
  key: string;
  content: unknown;
  options?: unknown;
}

interface ActiveCustom {
  component: Component & { dispose?(): void };
  done: (result: OverlayOutcome) => void;
  sendKey: (data: string) => void;
  render: (width?: number) => readonly string[];
}

function makeFakeTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    inverse: (text: string) => text,
    strikethrough: (text: string) => text,
  } as unknown as Theme;
}

function createHarness(opts: {
  runDir?: string;
  mode?: string;
  hasUI?: boolean;
  cwd?: string;
  editorText?: string;
  hasOverlay?: boolean;
  isIdle?: boolean;
  hasPendingMessages?: boolean;
  terminalRows?: number;
  confirmDelayMs?: number;
  sendUserMessageMode?: "deliver-void" | "drop-void";
  branchEntries?: Array<{ type: string; customType?: string; data?: unknown; message?: unknown }>;
  sendUserMessageImpl?: (content: unknown, options?: unknown) => Promise<void>;
} = {}) {
  const handlers = new Map<string, EventHandler[]>();
  const bus = new Map<string, BusHandler[]>();
  const tools = new Map<string, ToolDefinition>();
  const shortcuts = new Map<string, { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{ message: unknown; options?: unknown }> = [];
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  const changedEvents: Array<{ pendingCount: number; reason: string }> = [];
  const ownerInputEvents: Array<{ source: string; batchId: string }> = [];
  const notifications: Array<{ message: string; type?: string }> = [];
  const widgets: RecordedWidget[] = [];
  const customCalls: ActiveCustom[] = [];

  let editorText = opts.editorText ?? "";
  let hasOverlay = opts.hasOverlay ?? false;
  let idle = opts.isIdle ?? true;
  let pendingMessages = opts.hasPendingMessages ?? false;
  let branchEntries: Array<{ type: string; customType?: string; data?: unknown; message?: unknown }> =
    opts.branchEntries ? [...opts.branchEntries] : [];
  let customOpenCount = 0;

  const tui = {
    requestRender: () => {},
    hasOverlay: () => hasOverlay,
    ...(opts.terminalRows !== undefined ? { terminal: { rows: opts.terminalRows, columns: 80 } } : {}),
  } as unknown as TUI;

  const theme = makeFakeTheme();

  const emitBus = (channel: string, data: unknown) => {
    for (const h of bus.get(channel) ?? []) h(data);
  };

  const api = {
    on: (name: string, handler: EventHandler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {};
    },
    events: {
      on: (channel: string, handler: BusHandler) => {
        const list = bus.get(channel) ?? [];
        list.push(handler);
        bus.set(channel, list);
        return () => {};
      },
      emit: emitBus,
    },
    registerTool: (def: ToolDefinition) => {
      tools.set(def.name, def);
    },
    registerShortcut: (key: string, options: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }) => {
      shortcuts.set(key, options);
    },
    registerCommand: (name: string, options: { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => {
      commands.set(name, options);
    },
    appendEntry: (customType: string, data: unknown) => {
      appendedEntries.push({ customType, data });
      branchEntries.push({ type: "custom", customType, data });
    },
    sendMessage: (message: unknown, options?: unknown) => {
      sentMessages.push({ message, options });
    },
    sendUserMessage: (content: unknown, options?: unknown) => {
      const deliverToSession = () => {
        sentUserMessages.push({ content, options });
        const message = {
          role: "user",
          content: [{ type: "text", text: String(content) }],
        };
        branchEntries.push({ type: "message", message });
        for (const h of handlers.get("message_start") ?? []) {
          void h({ type: "message_start", message }, ctx);
        }
        for (const h of handlers.get("message_end") ?? []) {
          void h({ type: "message_end", message }, ctx);
        }
      };
      if (opts.sendUserMessageImpl) {
        return opts.sendUserMessageImpl(content, options).then(deliverToSession);
      }
      if (opts.sendUserMessageMode === "drop-void") {
        sentUserMessages.push({ content, options });
        return undefined;
      }
      deliverToSession();
      return undefined;
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    hasUI: opts.hasUI ?? true,
    mode: opts.mode ?? "tui",
    cwd: opts.cwd ?? "/tmp",
    isIdle: () => idle,
    hasPendingMessages: () => pendingMessages,
    sessionManager: {
      getBranch: () => branchEntries,
    },
    ui: {
      notify: (message: string, type?: string) => {
        notifications.push({ message, type });
      },
      setWidget: (key: string, content: unknown, options?: unknown) => {
        widgets.push({ key, content, options });
        if (typeof content === "function") {
          (content as (t: TUI, th: Theme) => Component)(tui, theme);
        }
      },
      getEditorText: () => editorText,
      custom: <T>(factory: CustomFactory<T>) => {
        customOpenCount++;
        return new Promise<T>((resolve) => {
          let resolved = false;
          const done = (result: T) => {
            if (resolved) return;
            resolved = true;
            resolve(result);
          };
          const component = factory(tui, theme, {}, done);
          const active: ActiveCustom = {
            component,
            done: done as unknown as (result: OverlayOutcome) => void,
            sendKey: (data: string) => {
              component.handleInput?.(data);
            },
            render: (width = 80) => component.render(width),
          };
          customCalls.push(active);
        });
      },
    },
  } as unknown as ExtensionContext;

  const deps = {
    runDir: () => opts.runDir,
    flushRetryDelaysMs: [0],
    confirmDelayMs: opts.confirmDelayMs ?? 5,
  };
  loopQuestions(api, deps as Parameters<typeof loopQuestions>[1]);

  api.events.on(CHANGED_CHANNEL, (d) => {
    changedEvents.push(d as { pendingCount: number; reason: string });
  });
  api.events.on(OWNER_INPUT_CHANNEL, (d) => {
    ownerInputEvents.push(d as { source: string; batchId: string });
  });

  const fire = async (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) {
      await h(event, ctx);
    }
  };

  const query = (): PendingQuestionsSummary | null => {
    let reply: PendingQuestionsSummary | null = null;
    emitBus(QUERY_CHANNEL, {
      reply: (r: PendingQuestionsSummary | null) => {
        reply = r;
      },
    });
    return reply;
  };

  const callAskUser = async (
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<AskUserDetails>> => {
    const tool = tools.get("ask_user");
    assert.ok(tool, "ask_user tool must be registered");
    return (await tool.execute(
      "tc-1",
      params,
      signal,
      undefined,
      ctx as never,
    )) as AgentToolResult<AskUserDetails>;
  };

  return {
    api,
    ctx,
    tools,
    shortcuts,
    commands,
    appendedEntries,
    sentMessages,
    sentUserMessages,
    changedEvents,
    ownerInputEvents,
    notifications,
    widgets,
    customCalls,
    get customOpenCount() {
      return customOpenCount;
    },
    setEditorText: (text: string) => {
      editorText = text;
    },
    setHasOverlay: (value: boolean) => {
      hasOverlay = value;
    },
    setIdle: (value: boolean) => {
      idle = value;
    },
    setHasPendingMessages: (value: boolean) => {
      pendingMessages = value;
    },
    setBranchEntries: (entries: Array<{ type: string; customType?: string; data?: unknown; message?: unknown }>) => {
      branchEntries = [...entries];
    },
    emitBus,
    fire,
    query,
    callAskUser,
  };
}

const SAMPLE_QUESTION = {
  id: "rollout",
  header: "Rollout",
  question: "Proceed with canary rollout?",
  options: [
    { label: "Canaries first", description: "10% traffic", recommended: true },
    { label: "Hold", description: "Wait for metrics" },
  ],
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("PI_SUBAGENT_CHILD=1 disables loop-questions completely", () => {
  const prev = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    const h = createHarness({ runDir: "/tmp/run" });
    assert.equal(h.tools.size, 0);
    assert.equal(h.shortcuts.size, 0);
    assert.equal(h.commands.size, 0);
    assert.equal(h.query(), null);
  } finally {
    if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prev;
  }
});

test("async mode queues immediately, auto-opens on empty editor, delivers a steer message + owner-input on submit", async () => {
  const h = createHarness({ runDir: "/tmp/run-1" });
  await h.fire("session_start");

  const tool = h.tools.get("ask_user");
  assert.equal(tool?.exposure, "model-only");
  assert.ok(tool?.promptSnippet && tool.promptSnippet.includes("ask_user"));

  const res = await h.callAskUser({ questions: [SAMPLE_QUESTION] });
  assert.equal(res.details.status, "queued");
  if (res.details.status !== "queued") throw new Error("unreachable");
  assert.deepEqual(res.details.questionIds, ["rollout"]);
  assert.equal(res.details.pendingCount, 1);

  assert.equal(h.appendedEntries.at(-1)?.customType, QUESTIONS_ENTRY_TYPE);
  assert.equal(h.changedEvents.at(-1)?.reason, "queued");
  assert.equal(h.query()?.pendingCount, 1);

  const bannerCall = h.widgets.filter((w) => w.key === WIDGET_KEY).at(-1);
  assert.ok(bannerCall?.content, "above-editor banner widget must be set");
  assert.deepEqual(bannerCall?.options, { placement: "aboveEditor" });

  // Coalesced microtask auto-opens immediately once execute() returns.
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);
  assert.equal(h.query()?.asyncOverlayOpen, true);
  assert.ok(h.customCalls[0].render(80).some((l) => l.includes("Proceed with canary rollout?")));

  // Pick option 1 (direct submit for 1-question single-select).
  h.customCalls[0].sendKey("1");
  await flushMicrotasks();

  assert.equal(h.query(), null);
  assert.equal(h.changedEvents.at(-1)?.reason, "answered");
  assert.equal(h.sentUserMessages.length, 1);
  assert.deepEqual(h.sentUserMessages[0].options, { deliverAs: "steer" });
  const replyText = String(h.sentUserMessages[0].content);
  assert.match(replyText, /^<loop_pi_question_reply batch="q-[0-9a-f]{8}">/);
  assert.ok(replyText.includes('rollout ("Rollout"): Canaries first (Recommended)'));
  assert.equal(h.ownerInputEvents.length, 1);
  assert.equal(h.ownerInputEvents[0].batchId, res.details.batchId);

  const clearedWidget = h.widgets.filter((w) => w.key === WIDGET_KEY).at(-1);
  assert.equal(clearedWidget?.content, undefined);
});

test("auto-open respects non-empty editor, piPromptActive, tui.hasOverlay, and coalesces double calls", async () => {
  // 1. Non-empty editor blocks auto-open
  const h1 = createHarness({ runDir: "/tmp/run-a", editorText: "draft message" });
  await h1.fire("session_start");
  await h1.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.equal(h1.customOpenCount, 0);

  // 2. piPromptActive blocks auto-open
  const h2 = createHarness({ runDir: "/tmp/run-b" });
  await h2.fire("session_start");
  await h2.fire("ui_prompt_start");
  await h2.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.equal(h2.customOpenCount, 0);
  await h2.fire("ui_prompt_end");

  // 3. tui.hasOverlay blocks auto-open
  const h3 = createHarness({ runDir: "/tmp/run-c", hasOverlay: true });
  await h3.fire("session_start");
  await h3.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.equal(h3.customOpenCount, 0);

  // 4. Two ask_user calls in the same turn coalesce into one auto-open
  const h4 = createHarness({ runDir: "/tmp/run-d" });
  await h4.fire("session_start");
  await h4.callAskUser({ questions: [SAMPLE_QUESTION] });
  await h4.callAskUser({
    questions: [{ ...SAMPLE_QUESTION, id: "second", question: "Second question?" }],
  });
  await flushMicrotasks();
  assert.equal(h4.customOpenCount, 1);
  assert.equal(h4.query()?.batchCount, 2);
  // Headline stays pinned FIFO to the first batch
  assert.ok(h4.query()?.headline.includes("Proceed with canary rollout?"));
});

test("compaction defers reply delivery and owner-input emission until session_compact flush", async () => {
  const h = createHarness({ runDir: "/tmp/run-compact" });
  await h.fire("session_start");

  await h.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  await h.fire("session_before_compact");
  h.customCalls[0].sendKey("1");
  await flushMicrotasks();

  // Held in DeliveryQueue during compaction; neither sendUserMessage nor owner-input fired yet.
  assert.equal(h.sentUserMessages.length, 0);
  assert.equal(h.ownerInputEvents.length, 0);
  assert.equal(h.query(), null);

  await h.fire("session_compact");
  await sleep(25);

  assert.equal(h.sentUserMessages.length, 1);
  assert.equal(h.ownerInputEvents.length, 1);
});

test("transient compaction rejection in sendUserMessage re-queues and retries cleanly", async () => {
  let attempts = 0;
  const h = createHarness({
    runDir: "/tmp/run-retry",
    sendUserMessageImpl: async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error("Cannot submit a prompt while compaction is in progress.");
      }
    },
  });
  await h.fire("session_start");

  await h.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  h.customCalls[0].sendKey("1");
  await sleep(30);

  assert.equal(attempts, 2);
  assert.equal(h.sentUserMessages.length, 1);
});

test("async Esc minimises keeping multi-question draft; Ctrl+Q reopens and Other editor handles Esc and submit", async () => {
  const h = createHarness({ runDir: "/tmp/run-draft" });
  await h.fire("session_start");

  await h.callAskUser({
    questions: [
      { id: "q1", header: "Env", question: "Target env?", options: [{ label: "Staging" }, { label: "Prod" }] },
      { id: "q2", header: "Note", question: "Any extra note?", options: [{ label: "None" }] },
    ],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  // Pick Q1 option 2 ("Prod") -> auto-advances to Q2 tab; then Esc minimises without dismissing.
  h.customCalls[0].sendKey("2");
  h.customCalls[0].sendKey("\x1b");
  await flushMicrotasks();

  assert.equal(h.query()?.batchCount, 1, "Esc must minimise, not dismiss");
  assert.equal(h.sentUserMessages.length, 0);
  assert.equal(h.sentMessages.length, 0);

  // Reopen via ctrl+q shortcut -> resumes on Q2 tab with Q1 preserved.
  const shortcut = h.shortcuts.get("ctrl+q");
  assert.ok(shortcut);
  const reopenPromise = shortcut.handler(h.ctx);
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 2);

  // Press "2" on Q2 (N+1 = Other) -> opens inline editor; press Esc -> cancels edit without closing overlay.
  h.customCalls[1].sendKey("2");
  h.customCalls[1].sendKey("a");
  h.customCalls[1].sendKey("\x1b");
  assert.equal(h.customOpenCount, 2);
  assert.equal(h.query()?.asyncOverlayOpen, true, "Esc inside Other editor must not close overlay");

  // Re-enter Other ("2"), type "Check dashboards", press Enter -> advances to Submit tab; press Enter -> submits!
  h.customCalls[1].sendKey("2");
  for (const ch of "Check dashboards") h.customCalls[1].sendKey(ch);
  h.customCalls[1].sendKey("\r");
  h.customCalls[1].sendKey("\r");
  await reopenPromise;

  assert.equal(h.sentUserMessages.length, 1);
  const text = String(h.sentUserMessages[0].content);
  assert.ok(text.includes('q1 ("Env"): Prod'));
  assert.ok(text.includes('q2 ("Note"): [Other] Check dashboards'));
});

test("overlay x and /q dismiss commands dismiss batches and send loop-questions-dismissed notice", async () => {
  const h = createHarness({ runDir: "/tmp/run-dismiss" });
  await h.fire("session_start");

  await h.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  h.customCalls[0].sendKey("x");
  await flushMicrotasks();

  assert.equal(h.query(), null);
  assert.equal(h.changedEvents.at(-1)?.reason, "dismissed");
  assert.equal(h.sentMessages.length, 1);
  assert.equal((h.sentMessages[0].message as { customType?: string }).customType, DISMISSED_MESSAGE_TYPE);
  assert.deepEqual(h.sentMessages[0].options, { triggerTurn: false });

  // Now test /q dismiss and /q dismiss all without auto-open
  h.setEditorText("typing");
  await h.callAskUser({ questions: [SAMPLE_QUESTION] });
  await h.callAskUser({ questions: [{ ...SAMPLE_QUESTION, id: "q2" }] });
  await h.callAskUser({ questions: [{ ...SAMPLE_QUESTION, id: "q3" }] });
  await flushMicrotasks();
  assert.equal(h.query()?.batchCount, 3);

  const cmd = h.commands.get("q");
  assert.ok(cmd);
  await cmd.handler("dismiss", h.ctx);
  assert.equal(h.query()?.batchCount, 2);

  await cmd.handler("dismiss all", h.ctx);
  assert.equal(h.query(), null);
  assert.equal(h.sentMessages.length, 3);
});

test("sync mode (blocking: true or unset LOOP_PI_RUN_DIR) stays ephemeral, minimises open async overlay, and handles abort/shutdown", async () => {
  // Without LOOP_PI_RUN_DIR, blocking defaults to true
  const h = createHarness({ runDir: undefined });
  await h.fire("session_start");

  const syncPromise = h.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);
  assert.equal(h.query()?.asyncOverlayOpen, false);
  assert.ok(h.query()?.headline.includes("Proceed with canary rollout?"));
  assert.equal(h.changedEvents.at(-1)?.reason, "sync-start");
  assert.equal(h.appendedEntries.length, 0, "sync question must not persist to loop-questions-state");

  h.customCalls[0].sendKey("2");
  const result = await syncPromise;
  assert.equal(result.details.status, "answered");
  if (result.details.status !== "answered") throw new Error("unreachable");
  assert.deepEqual(result.details.answers[0].selected, ["Hold"]);
  assert.equal(h.query(), null);
  assert.equal(h.changedEvents.at(-1)?.reason, "sync-end");

  // AbortSignal cancels an active sync prompt cleanly
  const ac = new AbortController();
  const abortedPromise = h.callAskUser({ questions: [SAMPLE_QUESTION], blocking: true }, ac.signal);
  await flushMicrotasks();
  ac.abort();
  const aborted = await abortedPromise;
  assert.equal(aborted.details.status, "dismissed");
  if (aborted.details.status !== "dismissed") throw new Error("unreachable");
  assert.equal(aborted.details.reason, "aborted");
  assert.equal(h.query(), null);

  // Sync prompt arriving while an async overlay is open minimises the async overlay first
  const h2 = createHarness({ runDir: "/tmp/run-mix" });
  await h2.fire("session_start");
  await h2.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.equal(h2.query()?.asyncOverlayOpen, true);

  const sync2 = h2.callAskUser({
    questions: [{ id: "gate", header: "Gate", question: "Approve prod deploy?", options: [{ label: "Yes" }] }],
    blocking: true,
  });
  await flushMicrotasks();
  assert.equal(h2.customOpenCount, 2);
  assert.equal(h2.query()?.asyncOverlayOpen, false);
  assert.ok(h2.query()?.headline.includes("Approve prod deploy?"));

  // session_shutdown tears down the waiting sync call cleanly
  await h2.fire("session_shutdown");
  const shutResult = await sync2;
  assert.equal(shutResult.details.status, "dismissed");
  if (shutResult.details.status !== "dismissed") throw new Error("unreachable");
  assert.equal(shutResult.details.reason, "shutdown");
});

test("session_start and session_tree restore pending batches from getBranch without auto-opening", async () => {
  const saved: QuestionsState = {
    v: 1,
    pending: [
      {
        batchId: "q-restored",
        createdAt: "2026-12-19T10:00:00.000Z",
        questions: [
          {
            id: "r1",
            header: "Restored",
            question: "Still needed after reload?",
            options: [{ label: "Yes" }],
            multiSelect: false,
          },
        ],
      },
    ],
  };

  const h = createHarness({
    runDir: "/tmp/run-restore",
    branchEntries: [{ type: "custom", customType: QUESTIONS_ENTRY_TYPE, data: saved }],
  });
  await h.fire("session_start");
  await flushMicrotasks();

  assert.equal(h.query()?.batchCount, 1);
  assert.equal(h.customOpenCount, 0, "restore must never auto-open overlay");

  // Switching branches via session_tree updates state to the new branch
  h.setBranchEntries([]);
  await h.fire("session_tree");
  await flushMicrotasks();
  assert.equal(h.query(), null);
  assert.equal(h.customOpenCount, 0);
});

test("UNATTENDED refuses prompting, non-TUI returns unavailable, and full queue returns isError rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loop-q-unattended-"));
  try {
    writeFileSync(join(dir, "UNATTENDED"), "");
    const h = createHarness({ runDir: dir, cwd: dir });
    await h.fire("session_start");

    const res = await h.callAskUser({ questions: [SAMPLE_QUESTION] });
    assert.equal(res.details.status, "unattended");
    assert.equal(res.isError, undefined);
    assert.equal(h.query(), null);
    assert.equal(h.customOpenCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Non-TUI mode (for example rpc/print)
  const hRpc = createHarness({ runDir: "/tmp/run-rpc", mode: "rpc", hasUI: true });
  await hRpc.fire("session_start");
  const rpcRes = await hRpc.callAskUser({ questions: [SAMPLE_QUESTION] });
  assert.equal(rpcRes.details.status, "unavailable");
  assert.equal(hRpc.query(), null);

  // Full queue rejects with isError: true
  const hFull = createHarness({ runDir: "/tmp/run-full", editorText: "busy" });
  await hFull.fire("session_start");
  for (let i = 0; i < MAX_PENDING_BATCHES; i++) {
    const ok = await hFull.callAskUser({ questions: [{ ...SAMPLE_QUESTION, id: `q-${i}` }] });
    assert.equal(ok.details.status, "queued");
  }
  const overflow = await hFull.callAskUser({ questions: [{ ...SAMPLE_QUESTION, id: "overflow" }] });
  assert.equal(overflow.details.status, "rejected");
  assert.equal(overflow.isError, true);
});

test("multi-select overlay toggles options, requires all questions answered on Submit tab, and supports renderCall/renderResult", async () => {
  const h = createHarness({ runDir: "/tmp/run-multi" });
  await h.fire("session_start");

  await h.callAskUser({
    questions: [
      {
        id: "targets",
        header: "Targets",
        question: "Which environments?",
        options: [{ label: "Staging" }, { label: "Canary" }, { label: "Prod" }],
        multiSelect: true,
      },
    ],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  // Tab to Submit while unanswered -> Enter shows validation error instead of submitting
  h.customCalls[0].sendKey("\t");
  h.customCalls[0].sendKey("\r");
  assert.ok(h.customCalls[0].render(80).some((l) => l.includes("Answer all questions before submitting")));
  assert.equal(h.sentUserMessages.length, 0);

  // Switch back, toggle options 1 and 2, tab to Submit, press Enter
  h.customCalls[0].sendKey("\x1b[Z");
  h.customCalls[0].sendKey("1");
  h.customCalls[0].sendKey("2");
  h.customCalls[0].sendKey("\t");
  h.customCalls[0].sendKey("\r");
  await flushMicrotasks();

  assert.equal(h.sentUserMessages.length, 1);
  assert.ok(String(h.sentUserMessages[0].content).includes('targets ("Targets"): Staging, Canary'));
});

test("overlay viewport bounds height to 80% on 80x24 terminals and scrolls to keep focused options and Other editor visible", async () => {
  const h = createHarness({ runDir: "/tmp/run-scroll", terminalRows: 24 });
  await h.fire("session_start");

  const longDesc = "Detailed trade-off explanation ".repeat(6).trim(); // ~186 chars each
  const options = Array.from({ length: 6 }, (_, i) => ({
    label: `Choice ${i + 1}`,
    description: `Option ${i + 1}: ${longDesc}`,
  }));

  await h.callAskUser({
    questions: [{ id: "big", header: "Big", question: "Pick one of six detailed options?", options }],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  const maxAllowed = Math.floor(24 * 0.8); // 19 rows
  const initialLines = h.customCalls[0].render(68);
  assert.ok(initialLines.length <= maxAllowed, `expected <= ${maxAllowed} lines, got ${initialLines.length}`);
  assert.ok(initialLines.some((l) => l.includes("Choice 1")));
  assert.ok(initialLines.some((l) => l.includes("more below")));
  assert.ok(initialLines.some((l) => l.includes("Esc minimise")), "footer help stays inside viewport");

  // Move focus down to Choice 6 (5 Down presses) -> viewport scrolls to show Choice 6.
  for (let i = 0; i < 5; i++) h.customCalls[0].sendKey("\x1b[B");
  const atSix = h.customCalls[0].render(68);
  assert.ok(atSix.length <= maxAllowed);
  assert.ok(atSix.some((l) => l.includes("Choice 6")), "focused Choice 6 must be visible in viewport");
  assert.ok(atSix.some((l) => l.includes("more above")));

  // Move down once more to Other and press Enter -> inline editor stays inside viewport.
  h.customCalls[0].sendKey("\x1b[B");
  const atOther = h.customCalls[0].render(68);
  assert.ok(atOther.length <= maxAllowed);
  assert.ok(atOther.some((l) => l.includes("Other (type answer)")));

  h.customCalls[0].sendKey("\r");
  for (const ch of "Custom viewport answer") h.customCalls[0].sendKey(ch);
  const editing = h.customCalls[0].render(68);
  assert.ok(editing.length <= maxAllowed, `editing viewport exceeded maxHeight: ${editing.length}`);
  assert.ok(editing.some((l) => l.includes("Type your answer")));
  assert.ok(editing.some((l) => l.includes("Custom viewport answer")));

  // Submit custom answer directly
  h.customCalls[0].sendKey("\r");
  await flushMicrotasks();
  assert.equal(h.sentUserMessages.length, 1);
  assert.ok(String(h.sentUserMessages[0].content).includes("[Other] Custom viewport answer"));
});

test("long multi-question prompt keeps top of question visible initially and supports PgUp/PgDn scrolling", async () => {
  const h = createHarness({ runDir: "/tmp/run-pgscroll", terminalRows: 24 });
  await h.fire("session_start");

  const longQuestion = `OPENING_MARKER ${"Background context explaining the trade-off in detail. ".repeat(8).trim()}`;
  const longDesc = `FIRST_DESC ${"Detailed impact of option one across services. ".repeat(4).trim()}`;
  await h.callAskUser({
    questions: [
      {
        id: "q1",
        header: "Rollout",
        question: longQuestion,
        options: [
          { label: "Option A", description: longDesc },
          { label: "Option B", description: "Shorter fallback option" },
        ],
      },
      {
        id: "q2",
        header: "Followup",
        question: "Confirm timing?",
        options: [{ label: "Now" }, { label: "Later" }],
      },
    ],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  const maxAllowed = Math.floor(24 * 0.8);
  const initial = h.customCalls[0].render(68);
  assert.ok(initial.length <= maxAllowed);
  assert.ok(initial.some((l) => l.includes("OPENING_MARKER")), "top of long question must stay visible on initial render");
  assert.ok(initial.some((l) => l.includes("PgUp/PgDn scroll")));

  // PageDown scrolls down to reveal later choices; PageUp scrolls back up to OPENING_MARKER.
  h.customCalls[0].sendKey("\x1b[6~");
  const pagedDown = h.customCalls[0].render(68);
  assert.ok(pagedDown.length <= maxAllowed);
  assert.ok(pagedDown.some((l) => l.includes("Option B") || l.includes("Other (type answer)")));

  h.customCalls[0].sendKey("\x1b[5~");
  const pagedUp = h.customCalls[0].render(68);
  assert.ok(pagedUp.length <= maxAllowed);
  assert.ok(pagedUp.some((l) => l.includes("OPENING_MARKER")), "PgUp must return to the start of the question text");

  // Arrow navigation still resumes focus-following cleanly.
  h.customCalls[0].sendKey("\x1b[B");
  const focusedB = h.customCalls[0].render(68);
  assert.ok(focusedB.some((l) => l.includes("Option B")));
});

// Box interiors joined into one line, so that wrapped text can be matched whole.
const flattenBox = (lines: readonly string[]) =>
  lines
    .filter((l) => l.startsWith("│"))
    .map((l) => l.slice(1, -1).trim())
    .join(" ")
    .replace(/\s+/g, " ");

test("overlay legibility: long labels and Other previews wrap in full and the focused option stays on screen", async () => {
  const h = createHarness({ runDir: "/tmp/run-wrap", terminalRows: 24 });
  await h.fire("session_start");

  const options = Array.from({ length: 6 }, (_, i) => ({
    label: `Choice ${i + 1} ${"keeps every word readable ".repeat(4)}`.slice(0, 74).trimEnd() + ` end${i + 1}`,
    description: "Trade-off detail for this choice. ".repeat(3).trim(),
    recommended: i === 0,
  }));
  assert.ok(options.every((o) => o.label.length >= 75 && o.label.length <= 80));
  const custom = `${"a custom answer that runs well past one row ".repeat(3)}previewend`;

  await h.callAskUser({ questions: [{ id: "q1", header: "Long", question: "Which one?", options }] });
  await flushMicrotasks();
  const overlay = h.customCalls[0];
  const view = () => {
    const lines = overlay.render(68); // 85% of an 80-column terminal
    assert.ok(lines.length <= Math.floor(24 * 0.8));
    return flattenBox(lines);
  };

  assert.ok(view().includes(`${options[0].label} (Recommended)`));
  for (let i = 1; i < options.length; i++) {
    overlay.sendKey("\x1b[B");
    assert.ok(view().includes(options[i].label), `option ${i + 1} must show in full when focused`);
  }

  // A saved Other preview on a multi-question batch.
  const h2 = createHarness({ runDir: "/tmp/run-preview" });
  await h2.fire("session_start");
  await h2.callAskUser({
    questions: [
      { id: "q1", header: "One", question: "First?", options: [{ label: "Yes" }] },
      { id: "q2", header: "Two", question: "Second?", options: [{ label: "No" }] },
    ],
  });
  await flushMicrotasks();
  const second = h2.customCalls[0];
  second.sendKey("2");
  for (const ch of custom) second.sendKey(ch);
  second.sendKey("\r");
  second.sendKey("\x1b[D");
  assert.ok(flattenBox(second.render(68)).includes(custom));
});

test("overlay legibility: the selected tab stays visible with six long headers", async () => {
  const h = createHarness({ runDir: "/tmp/run-tabs" });
  await h.fire("session_start");
  const headers = Array.from({ length: 6 }, (_, i) => `Header number ${i + 1}`.padEnd(24, "x"));
  await h.callAskUser({
    questions: headers.map((header, i) => ({ id: `q${i}`, header, question: "Pick?", options: [{ label: "Ok" }] })),
  });
  await flushMicrotasks();
  const overlay = h.customCalls[0];
  const tabRow = () => overlay.render(68)[1];

  // Answer every question so that each tab also carries its tick, ending on [Submit].
  for (const header of headers) {
    assert.ok(tabRow().includes(`[${header}]`), `tab ${header} must be visible when selected`);
    overlay.sendKey("1");
  }
  assert.ok(tabRow().includes("[Submit]"), "[Submit] must be visible when selected");
  for (const header of [...headers].reverse()) {
    overlay.sendKey("\x1b[D");
    assert.ok(tabRow().includes(`[✓ ${header}]`), `answered tab ${header} must be visible when selected`);
    assert.equal(visibleWidth(tabRow()), 68);
  }
});

test("overlay legibility: a blank Other answer clears the saved single-select Other text", async () => {
  const h = createHarness({ runDir: "/tmp/run-clear" });
  await h.fire("session_start");
  await h.callAskUser({
    questions: [
      { id: "q1", header: "One", question: "First?", options: [{ label: "Yes" }] },
      { id: "q2", header: "Two", question: "Second?", options: [{ label: "No" }] },
    ],
  });
  await flushMicrotasks();
  const overlay = h.customCalls[0];
  const view = () => flattenBox(overlay.render(68));
  const blankOther = () => {
    overlay.sendKey("2");
    for (let i = 0; i < 5; i++) overlay.sendKey("\x7f");
    overlay.sendKey("\r");
  };

  overlay.sendKey("2");
  for (const ch of "stale") overlay.sendKey(ch);
  overlay.sendKey("\r");
  overlay.sendKey("\x1b[D");
  blankOther();
  assert.ok(!view().includes("stale"), "the old Other text must be cleared");
  assert.ok(view().includes("2. ○ Other"), "the question must be unanswered");

  // An ordinary option already chosen survives a blank Other.
  overlay.sendKey("1");
  overlay.sendKey("\x1b[D");
  blankOther();
  assert.ok(view().includes("1. ● Yes"));
});

test("overlay legibility: the direct-submit footer lists Space", async () => {
  const h = createHarness({ runDir: "/tmp/run-space" });
  await h.fire("session_start");
  await h.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.ok(flattenBox(h.customCalls[0].render(68)).includes("1-3/Space/Enter pick"));
});

test("overlay legibility: multi-question footer wraps at 80 columns showing every key including Esc minimise and Esc dismiss", async () => {
  const questions = [
    SAMPLE_QUESTION,
    { id: "q2", header: "Confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] },
  ];

  // Async mode -> Esc minimise
  const hAsync = createHarness({ runDir: "/tmp/run-footer-async" });
  await hAsync.fire("session_start");
  await hAsync.callAskUser({ questions });
  await flushMicrotasks();
  const asyncLines = hAsync.customCalls[0].render(68);
  for (const line of asyncLines) {
    assert.equal(visibleWidth(line), 68);
  }
  assert.ok(
    flattenBox(asyncLines).includes("↑/↓ move • 1-3/Space/Enter select • ←/→/Tab tabs • x dismiss • Esc minimise"),
    `expected full async footer, got: ${flattenBox(asyncLines)}`,
  );

  // Sync mode -> Esc dismiss
  const hSync = createHarness({ runDir: undefined });
  await hSync.fire("session_start");
  const pending = hSync.callAskUser({ questions, blocking: true });
  await flushMicrotasks();
  const syncLines = hSync.customCalls[0].render(68);
  for (const line of syncLines) {
    assert.equal(visibleWidth(line), 68);
  }
  assert.ok(
    flattenBox(syncLines).includes("↑/↓ move • 1-3/Space/Enter select • ←/→/Tab tabs • x dismiss • Esc dismiss"),
    `expected full sync footer, got: ${flattenBox(syncLines)}`,
  );
  hSync.customCalls[0].sendKey("x");
  await pending;
});

test("overlay legibility: wrapped footer stays within small terminal row limits", async () => {
  const questions = [
    {
      id: "q1",
      header: "Choice",
      question: "Pick one option?",
      options: Array.from({ length: 6 }, (_, i) => ({
        label: `Option ${i + 1}`,
        description: `Description for option ${i + 1}`,
      })),
    },
    { id: "q2", header: "Next", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] },
  ];

  for (const terminalRows of [24, 10]) {
    const h = createHarness({ runDir: `/tmp/run-footer-rows-${terminalRows}`, terminalRows });
    await h.fire("session_start");
    await h.callAskUser({ questions });
    await flushMicrotasks();
    const lines = h.customCalls[0].render(68);
    const maxAllowed = Math.max(8, Math.min(Math.floor(terminalRows * 0.8), terminalRows - 2));
    assert.ok(lines.length <= maxAllowed, `rows=${terminalRows}: expected <= ${maxAllowed} lines, got ${lines.length}`);
    assert.ok(lines.at(-1)?.startsWith("╰"), `rows=${terminalRows}: bottom border must remain intact`);
    assert.ok(flattenBox(lines).includes("Esc minimise"), `rows=${terminalRows}: Esc minimise must remain visible`);
  }
});

test("overlay legibility: extreme 40x10 terminal keeps a usable scrollable body row within row limit", async () => {
  const questions = [
    {
      id: "q1",
      header: "Choice",
      question: "Pick one option?",
      options: [
        { label: "Option 1", description: "First choice" },
        { label: "Option 2", description: "Second choice" },
      ],
    },
    { id: "q2", header: "Next", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] },
  ];

  // Simulate 40x10 terminal: 85% overlay width is floor(40 * 0.85) = 34 (30 inner cells).
  const h = createHarness({ runDir: "/tmp/run-footer-40x10", terminalRows: 10 });
  await h.fire("session_start");
  await h.callAskUser({ questions });
  await flushMicrotasks();

  const overlay = h.customCalls[0];
  const initial = overlay.render(34);
  assert.ok(initial.length <= 8, `expected <= 8 lines, got ${initial.length}`);
  assert.ok(initial.at(-1)?.startsWith("╰"), "bottom border must remain intact");
  assert.ok(flattenBox(initial).includes("Pick one option?"), "body must keep a visible row on initial render");

  // Moving Down focuses Option 2 and keeps it visible in the 1-row body viewport.
  overlay.sendKey("\x1b[B");
  const movedDown = overlay.render(34);
  assert.ok(movedDown.length <= 8);
  assert.ok(flattenBox(movedDown).includes("Option 2"), "focused Option 2 must stay visible");

  // PgDn still scrolls body content rather than resetting to an empty body.
  overlay.sendKey("\x1b[6~");
  const pagedDown = overlay.render(34);
  assert.ok(pagedDown.length <= 8);
  assert.ok(flattenBox(pagedDown).includes("Second choice"), "PgDn must reveal scrolled body content");
});

test("AC1: void sendUserMessage that never delivers resends and restores batch and draft with warning", async () => {
  const h = createHarness({
    runDir: "/tmp/run-ac1",
    sendUserMessageMode: "drop-void",
    confirmDelayMs: 5,
  });
  await h.fire("session_start");

  await h.callAskUser({
    questions: [
      { id: "q1", header: "Env", question: "Target env?", options: [{ label: "Staging" }, { label: "Prod" }] },
      { id: "q2", header: "Note", question: "Extra note?", options: [{ label: "None" }] },
    ],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  // Pick option 2 ("Prod") on Q1, enter Other on Q2 and submit.
  h.customCalls[0].sendKey("2");
  h.customCalls[0].sendKey("2");
  for (const ch of "verify canary") h.customCalls[0].sendKey(ch);
  h.customCalls[0].sendKey("\r");
  h.customCalls[0].sendKey("\r");
  await sleep(60);

  // sendUserMessage returned nothing and never delivered to the session: must retry and restore with warning.
  assert.ok(h.sentUserMessages.length >= 2, `expected resend attempt, got ${h.sentUserMessages.length} call(s)`);
  assert.equal(h.query()?.batchCount, 1, "undelivered batch must be restored to pending");
  assert.ok(
    h.notifications.some((n) => n.type === "warning"),
    "operator must receive a warning when reply delivery fails",
  );

  // Reopening restores the submitted answers in the draft.
  const shortcut = h.shortcuts.get("ctrl+q");
  assert.ok(shortcut);
  const reopen = shortcut.handler(h.ctx);
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 2);
  h.customCalls[1].sendKey("\t");
  h.customCalls[1].sendKey("\t");
  const review = flattenBox(h.customCalls[1].render(80));
  assert.ok(review.includes("Env: Prod"), `expected restored selection, got: ${review}`);
  assert.ok(review.includes("Note: [Other] verify canary"), `expected restored Other text, got: ${review}`);
  h.customCalls[1].sendKey("\x1b");
  await reopen;
});

test("AC2: delivered reply is sent exactly once across compaction between submit and flush", async () => {
  const h = createHarness({
    runDir: "/tmp/run-ac2",
    sendUserMessageMode: "deliver-void",
    confirmDelayMs: 5,
  });
  await h.fire("session_start");

  await h.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  await h.fire("session_before_compact");
  h.customCalls[0].sendKey("1");
  await flushMicrotasks();
  assert.equal(h.sentUserMessages.length, 0);

  await h.fire("session_compact");
  await sleep(60);

  assert.equal(h.sentUserMessages.length, 1, "delivered reply must be sent exactly once");
  assert.equal(h.query(), null);
  assert.equal(h.notifications.filter((n) => n.type === "warning").length, 0);

  // Reloading on the same branch after delivery restores nothing.
  await h.fire("session_start");
  await flushMicrotasks();
  assert.equal(h.query(), null);
});

test("AC3: force-minimise while typing in Other restores text into editor without marking question answered", async () => {
  const h = createHarness({
    runDir: "/tmp/run-ac3",
    terminalRows: 24,
    sendUserMessageMode: "deliver-void",
    confirmDelayMs: 5,
  });
  await h.fire("session_start");

  await h.callAskUser({
    questions: [
      { id: "q1", header: "Env", question: "Target env?", options: [{ label: "Staging" }, { label: "Prod" }] },
      { id: "q2", header: "Note", question: "Extra note?", options: [{ label: "None" }] },
    ],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  // Open Other editor on Q1 and type text without submitting it.
  h.customCalls[0].sendKey("3");
  for (const ch of "staging-west") h.customCalls[0].sendKey(ch);

  // Blocking question arrives and force-minimises the async overlay.
  const syncPromise = h.callAskUser({
    questions: [{ id: "gate", header: "Gate", question: "Approve?", options: [{ label: "Yes" }] }],
    blocking: true,
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 2);
  h.customCalls[1].sendKey("x");
  await syncPromise;

  // Reopen the async overlay: text must be back in the inline editor and Q1 must NOT be marked answered.
  const shortcut = h.shortcuts.get("ctrl+q");
  assert.ok(shortcut);
  const reopen = shortcut.handler(h.ctx);
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 3);

  const reopenedRender = h.customCalls[2].render(80);
  const flatReopened = flattenBox(reopenedRender);
  assert.ok(flatReopened.includes("Type your answer"), `expected inline editor open, got: ${flatReopened}`);
  assert.ok(flatReopened.includes("staging-west"), `expected open editor text preserved, got: ${flatReopened}`);
  assert.equal(reopenedRender[1]?.includes("✓ Env"), false, "question must not be marked answered while editing");

  // Cancelling the restored edit leaves Q1 unanswered.
  h.customCalls[2].sendKey("\x1b");
  assert.equal(h.query()?.asyncOverlayOpen, true, "Esc from restored editor must keep overlay open");
  assert.equal(h.customCalls[2].render(80)[1]?.includes("✓ Env"), false);
  h.customCalls[2].sendKey("\x1b");
  await reopen;
});

test("AC4: minimised draft persists across session_start on same branch; dismissed or submitted batch restores no draft", async () => {
  const h = createHarness({
    runDir: "/tmp/run-ac4",
    sendUserMessageMode: "deliver-void",
    confirmDelayMs: 5,
  });
  await h.fire("session_start");

  await h.callAskUser({
    questions: [
      { id: "q1", header: "Env", question: "Target env?", options: [{ label: "Staging" }, { label: "Prod" }] },
      { id: "q2", header: "Note", question: "Extra note?", options: [{ label: "None" }] },
      { id: "q3", header: "Confirm", question: "Proceed?", options: [{ label: "Yes" }] },
    ],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1);

  // Answer Q1 ("Prod") and Q2 (Other: "check logs"), leaving Q3 unanswered, then minimise with Esc.
  h.customCalls[0].sendKey("2");
  h.customCalls[0].sendKey("2");
  for (const ch of "check logs") h.customCalls[0].sendKey(ch);
  h.customCalls[0].sendKey("\r");
  h.customCalls[0].sendKey("\x1b");
  await flushMicrotasks();

  // Simulate reload / resume via session_start on the same branch.
  await h.fire("session_start");
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 1, "session_start must not auto-open overlay");
  assert.equal(h.query()?.batchCount, 1);

  // Reopen via Ctrl+Q and check Submit review tab shows persisted selection and Other text.
  const shortcut = h.shortcuts.get("ctrl+q");
  assert.ok(shortcut);
  const reopen1 = shortcut.handler(h.ctx);
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 2);
  h.customCalls[1].sendKey("\t");
  const review1 = flattenBox(h.customCalls[1].render(80));
  assert.ok(review1.includes("Env: Prod"), `expected persisted selection, got: ${review1}`);
  assert.ok(review1.includes("Note: [Other] check logs"), `expected persisted Other text, got: ${review1}`);
  assert.ok(review1.includes("Confirm: (unanswered)"), `expected Q3 unanswered, got: ${review1}`);

  // Dismiss the batch and reload: restores no batch and no draft.
  h.customCalls[1].sendKey("x");
  await reopen1;
  await h.fire("session_start");
  await flushMicrotasks();
  assert.equal(h.query(), null);
  const afterDismissState = h.appendedEntries.filter((e) => e.customType === QUESTIONS_ENTRY_TYPE).at(-1)?.data as
    | { pending?: unknown[]; drafts?: Record<string, unknown> }
    | undefined;
  assert.equal(afterDismissState?.pending?.length ?? 0, 0);
  assert.equal(Object.keys(afterDismissState?.drafts ?? {}).length, 0);

  // Minimise a second batch with a draft, reopen, finish & submit it, then reload: restores no batch and no draft.
  await h.callAskUser({
    questions: [
      { id: "q1", header: "Env", question: "Target env?", options: [{ label: "Staging" }, { label: "Prod" }] },
      { id: "q2", header: "Confirm", question: "Proceed?", options: [{ label: "Yes" }] },
    ],
  });
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 3);
  h.customCalls[2].sendKey("1");
  h.customCalls[2].sendKey("\x1b");
  await flushMicrotasks();

  const reopen2 = shortcut.handler(h.ctx);
  await flushMicrotasks();
  assert.equal(h.customOpenCount, 4);
  h.customCalls[3].sendKey("1");
  h.customCalls[3].sendKey("\r");
  await reopen2;
  await sleep(30);

  await h.fire("session_start");
  await flushMicrotasks();
  assert.equal(h.query(), null);
  const afterSubmitState = h.appendedEntries.filter((e) => e.customType === QUESTIONS_ENTRY_TYPE).at(-1)?.data as
    | { pending?: unknown[]; drafts?: Record<string, unknown> }
    | undefined;
  assert.equal(afterSubmitState?.pending?.length ?? 0, 0);
  assert.equal(Object.keys(afterSubmitState?.drafts ?? {}).length, 0);
});

test("queued steering reply while streaming is not resent before delivery, and aborted run restores batch and draft", async () => {
  // 1. Streaming + hasPendingMessages holds off resend across confirmDelayMs ticks until message_start arrives.
  const h1 = createHarness({
    runDir: "/tmp/run-queued-steer",
    sendUserMessageMode: "drop-void",
    isIdle: false,
    hasPendingMessages: true,
    confirmDelayMs: 5,
  });
  await h1.fire("session_start");
  await h1.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();

  h1.customCalls[0].sendKey("1");
  await sleep(40);
  assert.equal(h1.sentUserMessages.length, 1, "must not resend while reply is queued in pi steering queue");
  assert.equal(h1.notifications.filter((n) => n.type === "warning").length, 0);

  // Now pi drains steering and emits message_start.
  h1.setHasPendingMessages(false);
  h1.setIdle(true);
  await h1.fire("message_start", { message: { role: "user", content: [{ type: "text", text: String(h1.sentUserMessages[0].content) }] } });
  await h1.fire("agent_settled", { aborted: false });
  await sleep(20);
  assert.equal(h1.sentUserMessages.length, 1);
  assert.equal(h1.query(), null);

  // 2. If the run aborts before draining steering, agent_settled(aborted: true) restores batch + draft with warning.
  const h2 = createHarness({
    runDir: "/tmp/run-aborted-steer",
    sendUserMessageMode: "drop-void",
    isIdle: false,
    hasPendingMessages: true,
    confirmDelayMs: 5,
  });
  await h2.fire("session_start");
  await h2.callAskUser({ questions: [SAMPLE_QUESTION] });
  await flushMicrotasks();

  h2.customCalls[0].sendKey("1");
  await sleep(20);
  assert.equal(h2.sentUserMessages.length, 1);

  h2.setHasPendingMessages(false);
  h2.setIdle(true);
  await h2.fire("agent_settled", { aborted: true });
  assert.equal(h2.query()?.batchCount, 1);
  assert.ok(h2.notifications.some((n) => n.type === "warning"));
});

test("session_tree restores minimised drafts on target branch and drops them when switching away", async () => {
  const h = createHarness({
    runDir: "/tmp/run-tree-draft",
    sendUserMessageMode: "deliver-void",
    confirmDelayMs: 5,
  });
  await h.fire("session_start");

  await h.callAskUser({
    questions: [
      { id: "q1", header: "Env", question: "Target env?", options: [{ label: "Staging" }, { label: "Prod" }] },
      { id: "q2", header: "Confirm", question: "Proceed?", options: [{ label: "Yes" }] },
    ],
  });
  await flushMicrotasks();
  h.customCalls[0].sendKey("2");
  h.customCalls[0].sendKey("\x1b");
  await flushMicrotasks();

  const savedBranch = h.ctx.sessionManager.getBranch() as Array<{ type: string; customType?: string; data?: unknown; message?: unknown }>;

  // Switch to an empty branch -> clears pending & drafts.
  h.setBranchEntries([]);
  await h.fire("session_tree");
  assert.equal(h.query(), null);

  // Switch back to the branch with the minimised draft -> restores selection.
  h.setBranchEntries(savedBranch);
  await h.fire("session_tree");
  assert.equal(h.query()?.batchCount, 1);
  const shortcut = h.shortcuts.get("ctrl+q");
  assert.ok(shortcut);
  const reopen = shortcut.handler(h.ctx);
  await flushMicrotasks();
  h.customCalls[1].sendKey("\t");
  assert.ok(flattenBox(h.customCalls[1].render(80)).includes("Env: Prod"));
  h.customCalls[1].sendKey("\x1b");
  await reopen;
});
