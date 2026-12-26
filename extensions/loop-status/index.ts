// Root-only live loop state in a panel below the editor (SEAMS.md "Loop status line"). It owns the
// widget key `loop-status`. Everything is read where it already lives, on events:
//  - lanes: `subagent:async-started` / `subagent:async-complete` for this session (its own set,
//    the way loop-continuation counts them);
//  - timers and watchers: loop-wait's `loop-wait:query-timers` / `loop-wait:query-watchers`;
//  - nudge chain: the latest `loop-continuation-state` session entry (`nudgeCount`);
//  - heartbeat: the last `heartbeat` row of the loop-state log beside the launch's report;
//  - root model time: call-timing's `loopPiProgress` on the session's own assistant messages
//    against the wall time since the launch (modeltime.ts), also behind the wake notice below;
//  - speed tiers and plan usage: `speed:query` and `plan-usage:query`.
// There is no timer here: the panel is rebuilt on those events, at agent start and settle, and
// after tool calls, so the heartbeat age is as of the last rebuild.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { MAX_NUDGES, STATE_CUSTOM_TYPE, isParentWake } from "../loop-continuation/state.ts";
import { deriveLogPath } from "../loop-state/core.ts";
import { asyncRunsDir, findNestedRun, formatNestedRun, formatNestedRuns, listNestedRuns, listOwnRuns } from "./descendants.ts";
import { MODEL_TIME_NOTICE_TYPE, NOTICE_GATE_START, WAKE_CUSTOM_TYPES, gateNotice, rootModelTime, wakeNotice, type ModelTime } from "./modeltime.ts";
import { formatPanel, loopState, plainPanel, styledPanel, type LaneInfo, type LoopFacts, type PanelLine } from "./status.ts";
import { captureTui, wrapProgramStatus, type ProgramStatusWrapper } from "./program-status.ts";
import { planUsageParts, type PlanUsageParts, type PlanUsageReading } from "../plan-usage/usage.ts";
import { installObservability } from "./observability.ts";
import { installLaneLedger } from "./lane-ledger.ts";
import { installLaneUsage, laneCost } from "./lane-usage.ts";

export const STATUS_KEY = "loop-status";
const TAIL_BYTES = 64 * 1024;

type Ctx = Pick<ExtensionContext, "ui" | "sessionManager" | "cwd" | "hasUI"> & { mode?: string; model?: ExtensionContext["model"] };
type EffortLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
const VALID_EFFORTS = new Set<EffortLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * On in-session `/resume`, pi 1.10.0 re-applies the startup CLI's `--thinking` flag over the
 * resumed session's stored level. Restore the branch's last `thinking_level_change` entry so an
 * owner's changed effort survives `/resume` too.
 */
function restoreResumedThinkingLevel(pi: ExtensionAPI, c: Ctx): void {
  try {
    const branch = c.sessionManager.getBranch?.() ?? [];
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as { type?: string; thinkingLevel?: unknown };
      if (entry.type !== "thinking_level_change") continue;
      if (
        typeof entry.thinkingLevel === "string" &&
        VALID_EFFORTS.has(entry.thinkingLevel as EffortLevel) &&
        pi.getThinkingLevel?.() !== entry.thinkingLevel
      ) {
        pi.setThinkingLevel?.(entry.thinkingLevel as EffortLevel);
      }
      return;
    }
  } catch {
    // Unreadable branch leaves the active thinking level as pi chose it.
  }
}

/** Epoch ms of the newest `heartbeat` row in the tail of a loop-state log, or null. */
export function lastHeartbeatMs(path: string): number | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const row = JSON.parse(lines[i]);
        if (row?.ev !== "heartbeat" || typeof row.at !== "string") continue;
        const ms = Date.parse(row.at);
        if (Number.isFinite(ms)) return ms;
      } catch {
        // A torn first line of the tail, or a line that is not a row.
      }
    }
  } catch {
    // No log yet.
  } finally {
    if (fd !== null) closeSync(fd);
  }
  return null;
}

/**
 * Show the panel below the editor. The terminal UI gets a component that colours each tone from the
 * theme and cuts each line to the width; other modes (RPC) take only plain lines.
 */
function showPanel(ctx: Ctx, lines: PanelLine[]): void {
  if (ctx.mode !== "tui") {
    ctx.ui.setWidget(STATUS_KEY, plainPanel(lines), { placement: "belowEditor" });
    return;
  }
  ctx.ui.setWidget(STATUS_KEY, (_tui: unknown, theme: Theme) => ({
    render: (width: number) => styledPanel(lines, (tone, text) => theme.fg(tone, text)).map((line) => truncateToWidth(line, width, theme.fg("dim", "…"))),
    invalidate: () => {},
  }), { placement: "belowEditor" });
}

export default function (pi: ExtensionAPI): void {
  installObservability(pi);
  installLaneLedger(pi);
  let ctx: Ctx | null = null;
  let sessionKey: string | null = null;
  const liveRuns = new Set<string>();
  let nudges: number | null = null;
  let logPath: string | null = null;
  let laneCap: number | null = null;
  let launchedAt: number | null = null;
  let noticeGate = NOTICE_GATE_START;
  let parentWakeInput = false;
  installLaneUsage(pi, () => ctx);
  let heartbeat: { stamp: string; at: number | null } | null = null;
  let lastText: string | undefined;
  let pending = false;
  let pendingImmediate = false;
  /** Between agent_start and agent_settled: the root is in a run. */
  let running = false;
  let programStatus: ProgramStatusWrapper | null = null;
  // The agent of each launch seen, and the runs seen to finish, so a run whose
  // status.json still says running for a moment after its completion event is not counted again.
  const runAgents = new Map<string, string | undefined>();
  const runStarts = new Map<string, number>();
  const endedRuns = new Set<string>();

  function remember(next: Ctx | undefined): void {
    if (next) ctx = next;
  }

  function readNudges(): void {
    nudges = null;
    try {
      const entries = ctx?.sessionManager.getEntries() ?? [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i] as { type?: string; customType?: string; data?: { nudgeCount?: unknown } };
        if (entry.type !== "custom" || entry.customType !== STATE_CUSTOM_TYPE) continue;
        const count = entry.data?.nudgeCount;
        nudges = typeof count === "number" && Number.isFinite(count) ? count : null;
        return;
      }
    } catch {
      // A stale session context shows no count.
    }
  }

  /** Reads the launch answer once per launch: the log path, the slot cap and when it launched. */
  function readLaunch(): void {
    if (logPath) return;
    let reportPath: unknown;
    let concurrency: unknown;
    let launchedAtIso: unknown;
    pi.events.emit("loop-continuation:query-launch", {
      cwd: ctx?.cwd,
      reply: (r: { reportPath?: unknown; concurrency?: unknown; launchedAt?: unknown } | null | undefined) => {
        reportPath = r?.reportPath;
        concurrency = r?.concurrency;
        launchedAtIso = r?.launchedAt;
      },
    });
    if (typeof reportPath !== "string" || reportPath === "") return;
    logPath = deriveLogPath(isAbsolute(reportPath) ? reportPath : resolve(ctx?.cwd ?? ".", reportPath));
    if (!logPath) return;
    // Frozen at arm, so they are read once with the launch, alongside the log path.
    laneCap = typeof concurrency === "number" && Number.isInteger(concurrency) && concurrency >= 1 ? concurrency : null;
    const launched = typeof launchedAtIso === "string" ? Date.parse(launchedAtIso) : NaN;
    launchedAt = Number.isFinite(launched) ? launched : null;
  }

  function heartbeatAt(): number | null {
    readLaunch();
    if (!logPath) return null;
    try {
      const st = statSync(logPath);
      const stamp = `${st.size}:${st.mtimeMs}`;
      if (heartbeat?.stamp !== stamp) heartbeat = { stamp, at: lastHeartbeatMs(logPath) };
      return heartbeat.at;
    } catch {
      return null;
    }
  }

  /** Root model time as of `now`: since the launch when known, else since the session began. */
  function modelTime(now: number): ModelTime {
    try {
      readLaunch();
      const header = Date.parse(ctx?.sessionManager.getHeader?.()?.timestamp ?? "");
      const since = launchedAt ?? (Number.isFinite(header) ? header : null);
      return rootModelTime(ctx?.sessionManager.getEntries(), since, now);
    } catch {
      // Unreadable session state is unknown, never a guessed number.
      return { state: "unknown" };
    }
  }

  function laneSpend(): number {
    try {
      return laneCost(ctx?.sessionManager.getEntries());
    } catch {
      return 0;
    }
  }

  function rootModel(): string | null {
    const id = ctx?.model?.id;
    return typeof id === "string" && id !== "" ? id : null;
  }

  function rootEffort(): string | null {
    try {
      let chosen: string | null = null;
      pi.events.emit("effort:query", { reply: (r: string | null) => { chosen = r; } });
      if (chosen) return chosen;
      const level: unknown = pi.getThinkingLevel?.();
      return typeof level === "string" && level !== "" ? level : null;
    } catch {
      return null;
    }
  }

  /** The speed extension's tiers, or null when it shows none (no run dir, or not loaded). */
  function speedTiers(): { root: string; lanes: string } | null {
    let speed: { root: string; lanes: string } | null = null;
    pi.events.emit("speed:query", {
      reply: (r: { root?: unknown; lanes?: unknown } | null | undefined) => {
        speed = typeof r?.root === "string" && typeof r.lanes === "string" ? { root: r.root, lanes: r.lanes } : null;
      },
    });
    return speed;
  }

  /** plan-usage's last reading: undefined when it is off, not loaded or not read yet, null when it shows `codex ?`. */
  function planUsage(now: number): PlanUsageParts | null | undefined {
    let reading: PlanUsageReading | undefined;
    pi.events.emit("plan-usage:query", { reply: (r: PlanUsageReading | null | undefined) => { reading = r ?? undefined; } });
    return reading === undefined ? undefined : planUsageParts(reading, now);
  }

  function query<T>(channel: string): T[] | null {
    let result: T[] | null = null;
    pi.events.emit(channel, {
      reply: (r: unknown) => {
        result = Array.isArray(r) ? (r as T[]) : null;
      },
    });
    return result;
  }

  /**
   * This session's live lanes: the launches seen here, plus the runs the
   * on-disk index still lists as live for this session (a reload or resume sees no launch events).
   */
  function liveLaneInfo(): Map<string, LaneInfo> {
    const live = new Map<string, LaneInfo>();
    const disk = new Map(listOwnRuns(asyncRunsDir(), sessionKey).map((run) => [run.id, run]));
    for (const id of liveRuns) live.set(id, { agent: runAgents.get(id) ?? null, startedAt: disk.get(id)?.startedAt ?? runStarts.get(id) ?? null });
    for (const run of disk.values()) {
      if (!endedRuns.has(run.id) && !live.has(run.id)) live.set(run.id, { agent: run.agent, startedAt: run.startedAt });
    }
    return live;
  }

  function liveLanes(): Map<string, string | undefined> {
    return new Map([...liveLaneInfo()].map(([id, lane]) => [id, lane.agent ?? undefined]));
  }

  function pendingQuestion(): { count: number; headline: string } | null {
    let summary: { count: number; headline: string } | null = null;
    pi.events.emit("loop-questions:query", {
      reply: (r: { pendingCount?: unknown; headline?: unknown } | null | undefined) => {
        if (
          typeof r?.pendingCount === "number" &&
          r.pendingCount > 0 &&
          typeof r.headline === "string" &&
          r.headline !== ""
        ) {
          summary = { count: r.pendingCount, headline: r.headline };
        }
      },
    });
    return summary;
  }

  /** The loop facts behind the panel and program status, read fresh each time (SEAMS.md "Loop status line"). */
  function loopFacts(): LoopFacts {
    let reportPath: unknown;
    let closed: unknown;
    let resumeDueAt: unknown;
    pi.events.emit("loop-continuation:query-launch", {
      cwd: ctx?.cwd,
      closed: true,
      reply: (r: { reportPath?: unknown; closed?: unknown; resumeDueAt?: unknown } | null | undefined) => {
        reportPath = r?.reportPath;
        closed = r?.closed;
        resumeDueAt = r?.resumeDueAt;
      },
    });
    const due = typeof resumeDueAt === "string" ? Date.parse(resumeDueAt) : NaN;
    return {
      armed: typeof reportPath === "string" && reportPath !== "",
      closed: closed === true,
      lanes: liveLaneInfo().size,
      nested: listNestedRuns(asyncRunsDir(), sessionKey).length,
      timers: query<{ at: string }>("loop-wait:query-timers"),
      watchers: query<{ deadline?: string }>("loop-wait:query-watchers"),
      resumeDueAt: Number.isFinite(due) ? due : null,
      pendingQuestion: pendingQuestion(),
    };
  }

  /** Wrap pi's program status reporter once a TUI exists (interactive mode only). */
  function attachProgramStatus(next: Ctx | undefined): void {
    if (!next?.hasUI) return;
    try {
      programStatus = wrapProgramStatus(captureTui(next.ui as never), loopFacts);
    } catch {
      programStatus = null;
    }
  }

  function render(immediate = false): void {
    if (programStatus) {
      try {
        programStatus.syncLanes(liveLanes());
      } catch {
        // An unreadable run index leaves the child records as they are.
      }
      programStatus.refresh(immediate ? { immediate: true } : undefined);
    }
    if (!ctx?.hasUI) return;
    const now = Date.now();
    const heartbeatMs = heartbeatAt();
    const facts = loopFacts();
    const lines = formatPanel({
      state: loopState(facts, running),
      lanes: [...liveLaneInfo().values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)),
      laneCost: laneSpend(),
      laneCap,
      nested: facts.nested,
      timers: facts.timers,
      watchers: facts.watchers,
      nudges,
      maxNudges: MAX_NUDGES,
      heartbeatAt: heartbeatMs,
      model: rootModel(),
      effort: rootEffort(),
      modelTime: modelTime(now),
      speed: speedTiers(),
      plan: planUsage(now),
      now,
    });
    const text = JSON.stringify(lines);
    if (text === lastText) return;
    try {
      showPanel(ctx, lines);
      lastText = text;
    } catch {
      // A widget failure must never trap the session.
    }
  }

  // Deferred to a microtask so a handler registered after this one (loop-wait arming a lane
  // deadline timer on the same event) has run before the timers are queried. Coalesces bursts.
  function refresh(next?: Ctx, options?: { immediate?: boolean }): void {
    remember(next);
    if (options?.immediate) pendingImmediate = true;
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      const immediate = pendingImmediate;
      pendingImmediate = false;
      render(immediate);
    });
  }

  pi.on("session_start", (event, c) => {
    remember(c);
    if ((event as { reason?: string }).reason === "resume") restoreResumedThinkingLevel(pi, c);
    running = false;
    runStarts.clear();
    sessionKey = c.sessionManager.getSessionFile?.() ?? c.sessionManager.getSessionId();
    liveRuns.clear();
    logPath = null;
    laneCap = null;
    launchedAt = null;
    noticeGate = NOTICE_GATE_START;
    parentWakeInput = false;
    heartbeat = null;
    lastText = undefined;
    runAgents.clear();
    endedRuns.clear();
    attachProgramStatus(c);
    readNudges();
    refresh();
  });
  pi.on("agent_start", (_event, c) => {
    remember(c);
    running = true;
    if (!programStatus) attachProgramStatus(c);
    readNudges();
    refresh();
  });
  pi.on("agent_settled", (_event, c) => {
    remember(c);
    running = false;
    parentWakeInput = false;
    readNudges();
    refresh();
  });
  pi.on("tool_execution_end", (_event, c) => refresh(c));
  pi.on("model_select", (_event, c) => refresh(c));
  pi.on("thinking_level_select", (_event, c) => refresh(c));
  // The wake notice (SEAMS.md "Loop status line"). pi-subagents wakes an idle root with an
  // extension-sourced user message; loop-wait wakes it with a `loop-watch` / `loop-wake` custom
  // message. Either starts a run through `before_agent_start`, which may add one message to that
  // run: at most one notice per wake, none at or below the threshold or while the share is unknown.
  pi.on("input", (event) => {
    if (isParentWake(event)) parentWakeInput = true;
  });
  pi.on("before_agent_start", (event, c) => {
    const fromInput = parentWakeInput;
    parentWakeInput = false;
    try {
      remember(c);
      const wake = event.messageType === "custom"
        ? WAKE_CUSTOM_TYPES.has(event.message.customType)
        : fromInput && isParentWake({ source: "extension", text: event.prompt });
      if (!wake) return;
      const time = modelTime(Date.now());
      // Loop-specific advice: only for an armed launch, never a plain session on this home.
      if (launchedAt === null || time.state !== "known") return;
      const notice = wakeNotice(time);
      if (!notice) return;
      const gated = gateNotice(noticeGate, time.share);
      noticeGate = gated.gate;
      if (gated.send) return { message: { customType: MODEL_TIME_NOTICE_TYPE, content: notice, display: true } };
    } catch {
      // A notice failure must never hold up the wake.
    }
    return undefined;
  });
  // pi-subagents' `subagent status` lists only runs this session launched as rows. A run a lane
  // launched (depth 2) is not a row; from 0.90.0 the listing projects it under its lane as
  // "↳ <label> [<id>] <state>" when it can resolve the lane's nested route. Append the nested runs
  // the listing does not already show, and answer an id that is one of them instead of "not found".
  pi.on("tool_result", (event) => {
    try {
      if (event.toolName !== "subagent_status" && event.toolName !== "subagent") return;
      const input = (event.input ?? {}) as { action?: unknown; id?: unknown; runId?: unknown; dir?: unknown; view?: unknown; options?: { view?: unknown } };
      if (event.toolName === "subagent" && input.action !== "status") return;
      if (input.dir !== undefined || input.view !== undefined || input.options?.view !== undefined) return;
      const first = event.content?.[0];
      const text = first?.type === "text" ? first.text : "";
      const requested = typeof input.id === "string" ? input.id : typeof input.runId === "string" ? input.runId : undefined;
      if (requested === undefined) {
        if (event.isError || event.content?.some((part) => part.type !== "text")) return;
        // A run counts as listed only on its own native nested row, "↳ <label> [<id>] <state>"
        // followed by optional " | ..." facts: the row's last bracket before the facts, with the state
        // the run's own record gives. An id in a progress line, a warning, another row's error text
        // or a forged row in a multi-line error with another state does not count.
        const shown = new Set<string>();
        for (const line of text.split("\n")) {
          if (!/^\s*↳ /.test(line)) continue;
          const row = /\[([^\]\s]+)\] (\S+)\s*$/.exec(line.split(" | ")[0]);
          if (row) shown.add(`${row[1]} ${row[2]}`);
        }
        const section = formatNestedRuns(listNestedRuns(asyncRunsDir(), sessionKey).filter((run) => !shown.has(`${run.id} ${run.state}`)));
        if (section) return { content: [{ type: "text" as const, text: `${text}\n\n${section}` }] };
        return;
      }
      if (!event.isError || !text.startsWith("Async run not found")) return;
      const run = findNestedRun(asyncRunsDir(), sessionKey, requested);
      if (run) return { content: [{ type: "text" as const, text: formatNestedRun(run) }], isError: false };
    } catch {
      // A lookup failure leaves pi-subagents' own answer untouched.
    }
    return undefined;
  });
  pi.on("session_shutdown", () => {
    try {
      ctx?.ui.setWidget(STATUS_KEY, undefined);
    } catch {
      // Already gone.
    }
    programStatus?.clearLanes();
    programStatus = null;
    ctx = null;
  });

  pi.events.on("subagent:async-started", (data) => {
    const d = data as { id?: unknown; sessionId?: unknown; agent?: unknown } | null;
    if (typeof d?.id === "string" && d.sessionId === sessionKey) {
      const agent = typeof d.agent === "string" ? d.agent : undefined;
      liveRuns.add(d.id);
      runAgents.set(d.id, agent);
      runStarts.set(d.id, Date.now());
      programStatus?.laneStarted(d.id, agent);
    }
    refresh();
  });
  // pi-subagents 0.83.0: one of this session's background runs started, moved to its next step,
  // reported progress or finished (its poller checks about every 5 s, and only with a UI, as the status
  // line needs). The nested count and the heartbeat age then stay current while the root waits idle.
  // `refresh` coalesces bursts and `render` skips an unchanged line.
  pi.events.on("subagent:jobs-changed", () => refresh());
  // A plan window reset wait is scheduled after agent_settled, once the usage was read.
  pi.events.on("loop-continuation:resume-changed", () => refresh());
  pi.events.on("speed:changed", () => refresh());
  pi.events.on("plan-usage:changed", () => refresh());
  pi.events.on("loop-questions:changed", (data) => {
    const reason = (data as { reason?: unknown } | null)?.reason;
    const immediate = reason === "dismissed" || reason === "sync-end";
    refresh(undefined, { immediate });
  });
  pi.events.on("subagent:async-complete", (data) => {
    const d = data as { runId?: unknown; id?: unknown } | null;
    const id = typeof d?.runId === "string" ? d.runId : typeof d?.id === "string" ? d.id : undefined;
    if (id) {
      liveRuns.delete(id);
      runAgents.delete(id);
      runStarts.delete(id);
      endedRuns.add(id);
      programStatus?.laneEnded(id);
    }
    refresh();
  });
}
