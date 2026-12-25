// Run lane ledger (SEAMS.md). Observe native metadata only; never reconcile native runs here.
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { finalMarker } from "../loop-continuation/report-status.ts";
import { lastAssistantText } from "../loop-continuation/stop-controls.ts";
import { subagentFields } from "../loop-guard/subagent-view.ts";
import { parseBrief } from "../loop-state/core.ts";
import { claimRunOwner, isForkedSession, readTextNoFollow, recordRunLineage, RUN_LINEAGE_CUSTOM_TYPE, syncAuditContinuity, verifiedPriorRunDirs } from "../lane-worktrees/run-lineage.ts";
import { activeOwnRunRecords, asyncRunsDir, ownRunRecord, type OwnRunRecord } from "./descendants.ts";
import { REFILL_IDLE_LIMIT, refillAllowed } from "./refill-policy.ts";

const POLL_MS = 2_000;
// A whole long run: a lane row is about 150 bytes, so this is under 1 MiB and each end rewrites it
// once. The read bound covers the longest legal rows at the limit.
const HISTORY_LIMIT = 5000;
const HISTORY_READ_BYTES = 4 * 1024 * 1024;
const LIVE_STATE = "loop-lane-ledger-live";
const REFILL_STATE = "loop-lane-refill-state";
const ROLES = new Set(["worker", "reviewer", "composer", "scout", "senior", "senior-escalation", "subagent"]);
const TERMINAL = new Set(["complete", "failed", "partial", "paused", "stopped", "rejected", "unknown"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ISSUE = /^(?:[1-9]\d{0,11}|(?:[A-Z][A-Z0-9]{0,15}-|(?:[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100})?#)[1-9]\d{0,11})$/;

type Target = { min: number; max: number };
type Live = { lane: string; kind: string; issue: string | null; started: string };
type Ending = Live & { status: string; ended: string };
type Identity = Pick<Live, "lane" | "issue">;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function matches(value: unknown, re: RegExp): value is string {
  return typeof value === "string" && re.test(value);
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function iso(value: unknown): string | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function role(value: unknown): string {
  return typeof value === "string" && ROLES.has(value) ? value : "subagent";
}

function liveRow(value: unknown): Live | null {
  const { lane, kind, issue, started } = object(value);
  const time = iso(started);
  if (!matches(lane, ID) || !time) return null;
  return { lane, kind: role(kind), issue: matches(issue, ISSUE) ? issue : null, started: time };
}

function identity(input: unknown, toolName?: string): Identity | null {
  const fields = subagentFields(input);
  const brief =
    toolName === "subagent_resume" || fields.action === "resume"
      ? parseBrief(fields.message)
      : fields.action === undefined
        ? parseBrief(fields.task)
        : null;
  return brief && matches(brief.lane, ID) ? { lane: brief.lane, issue: matches(brief.task, ISSUE) ? brief.task : null } : null;
}

function readJson(path: string, limit: number): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit) return null;
    const bytes = Buffer.alloc(st.size + 1);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    return read === st.size ? JSON.parse(bytes.toString("utf8", 0, read)) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeJson(path: string, value: unknown): boolean {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try { writeFileSync(fd, `${JSON.stringify(value)}\n`); }
    finally { closeSync(fd); }
    renameSync(temporary, path);
    return true;
  } catch {
    return false;
  } finally {
    if (created) {
      try { unlinkSync(temporary); } catch { /* Already renamed. */ }
    }
  }
}

type HistoryRead =
  | { status: "present"; rows: Ending[] }
  | { status: "missing" }
  | { status: "unreadable" };

const PRIOR_SESSION_STATE_TYPES = new Set([
  LIVE_STATE,
  REFILL_STATE,
  "lane-worktrees-state",
  "lane-worktrees-state-delta",
  "loop-continuation-state",
]);

function readHistoryFile(path: string): HistoryRead {
  const read = readTextNoFollow(path, HISTORY_READ_BYTES);
  if (read.status !== "present") return read;
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return { status: "unreadable" };
  }
  if (!Array.isArray(value)) return { status: "unreadable" };
  const rows = value.slice(-HISTORY_LIMIT).flatMap((raw: unknown) => {
    const live = liveRow(raw);
    const { status, ended } = object(raw);
    const time = iso(ended);
    return live && time && typeof status === "string" && TERMINAL.has(status) ? [{ ...live, status, ended: time }] : [];
  });
  return { status: "present", rows };
}

function mergeHistoryRows(groups: readonly Ending[][]): Ending[] {
  const merged: Ending[] = [];
  const seen = new Set<string>();
  for (const rows of groups) {
    for (const row of rows) {
      const key = `${row.lane}\0${row.started}\0${row.ended}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
    }
  }
  return merged.sort((a, b) => a.ended.localeCompare(b.ended)).slice(-HISTORY_LIMIT);
}

function hasPriorSessionActivity(
  branch: readonly unknown[],
  current: { sessionId: string; currentRunRoot: string | null },
): boolean {
  for (const raw of branch) {
    const entry = object(raw);
    if (entry.type === "message") return true;
    if (entry.type !== "custom" || typeof entry.customType !== "string") continue;
    if (entry.customType === RUN_LINEAGE_CUSTOM_TYPE) {
      const data = object(entry.data);
      // Exclude the lineage entry appended for this exact session and run directory during startup
      // (for example by loop-continuation running earlier in session_start).
      if (
        current.currentRunRoot !== null &&
        data.v === 1 &&
        data.sessionId === current.sessionId &&
        data.runRoot === current.currentRunRoot
      ) {
        continue;
      }
      return true;
    }
    if (PRIOR_SESSION_STATE_TYPES.has(entry.customType)) return true;
  }
  return false;
}

function readControl(path: string): { target: Target | null; kick: number } {
  const control = object(readJson(path, 4096));
  const { min, max } = object(control.target);
  const target = counter(min) && counter(max) && min <= max ? { min, max } : null;
  const kick = counter(control.kick) && (target !== null || control.target === null) ? control.kick : 0;
  return { target, kick };
}

function hasCleanReply(ctx: ExtensionContext): boolean {
  const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "message" &&
    (e.message.role === "assistant" || e.message.role === "user"));
  if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "stop") return false;
  return finalMarker(lastAssistantText([entry.message])) !== "paused";
}

export function installLaneLedger(pi: ExtensionAPI): void {
  const dir = process.env.LOOP_PI_RUN_DIR;
  if (!dir || process.env.PI_SUBAGENT_CHILD === "1") return;
  let ctx: ExtensionContext | undefined;
  let keys: string[] = [];
  const runs = asyncRunsDir() ?? join(tmpdir(), `pi-subagents-uid-${process.getuid?.() ?? 0}`, "async-subagent-runs");
  let folder: string;
  let timer: ReturnType<typeof setInterval> | undefined;
  let history: Ending[] = [];
  let historyDirty = true;
  let liveDirty = false;
  let snapshot = "";
  let lastKick = 0;
  let lastRefill = 0;
  let idleNudges = 0;
  let ready = false;
  let clean = false;
  let aborted = false;
  let waitingForUI = false;
  const live = new Map<string, Live>();
  const finished = new Set<string>();
  const calls = new Map<string, Identity>();

  function persist(type: string, value: unknown): void {
    try { pi.appendEntry(type, value); } catch { /* Native liveness can still be read. */ }
  }

  function publish(target: Target | null): boolean {
    if (historyDirty) historyDirty = !writeJson(join(folder, "lane-history.json"), history);
    if (!historyDirty && liveDirty) {
      persist(LIVE_STATE, [...live]);
      liveDirty = false;
    }
    const view = { target, live: [...live.values()].sort((a, b) => a.started.localeCompare(b.started) || a.lane.localeCompare(b.lane)) };
    const encoded = JSON.stringify(view);
    if (encoded === snapshot) return !historyDirty;
    if (!writeJson(join(folder, "lanes.json"), { at: new Date().toISOString(), ...view })) return false;
    snapshot = encoded;
    return !historyDirty;
  }

  function ended(id: string, status: string, at: number | null): void {
    const lane = live.get(id);
    if (!lane) return;
    live.delete(id);
    finished.add(id);
    if (finished.size > HISTORY_LIMIT) finished.delete(finished.values().next().value!);
    liveDirty = true;
    const time = iso(at) ?? new Date().toISOString();
    // If the root stopped between the history write and session-state append, do not duplicate
    // an already published native end when it reopens the saved set.
    const row = { ...lane, status, ended: time };
    if (history.some((known) => known.lane === row.lane && known.started === row.started && known.ended === row.ended)) return;
    history = [...history, row].sort((a, b) => a.ended.localeCompare(b.ended)).slice(-HISTORY_LIMIT);
    historyDirty = true;
  }

  function add(id: string, agent: unknown, native: OwnRunRecord | null, owner?: Identity): void {
    const known = live.get(id);
    if (known && (!owner || (known.lane === owner.lane && known.issue === owner.issue))) return;
    live.set(id, {
      lane: owner?.lane ?? id,
      kind: known?.kind ?? role(agent ?? native?.agent),
      issue: owner?.issue ?? null,
      started: known?.started ?? iso(native?.startedAt) ?? new Date().toISOString(),
    });
    liveDirty = true;
    if (!known) rearmRefill();
  }

  function reconcile(): void {
    for (const id of live.keys()) {
      const run = ownRunRecord(runs, keys, id);
      if (run?.state && TERMINAL.has(run.state)) ended(id, run.state, run.endedAt);
    }
    for (const run of activeOwnRunRecords(runs, keys)) {
      if (!finished.has(run.id)) add(run.id, run.agent, run);
    }
  }

  function refillFolder(): string | undefined {
    if (existsSync(join(folder, "CLOSEOUT.md"))) return;
    let run = folder;
    let blocked = false;
    pi.events.emit("loop-continuation:query-launch", { closed: true, reply: (launch: unknown) => {
      const { closed, resumeDueAt, reportPath } = object(launch);
      blocked ||= closed === true || typeof resumeDueAt === "string";
      // A folder launch can keep its report and queue outside the runtime ledger.
      if (typeof reportPath === "string" && basename(reportPath) === "CLOSEOUT.md") run = dirname(reportPath);
    } });
    if (blocked || existsSync(join(run, "CLOSEOUT.md"))) return;
    return run;
  }

  function blockedByUI(): boolean {
    if (!waitingForUI) return false;
    let asyncOverlayOpen = false;
    pi.events.emit("loop-questions:query", {
      reply: (r: { asyncOverlayOpen?: unknown } | null | undefined) => {
        asyncOverlayOpen = r?.asyncOverlayOpen === true;
      },
    });
    return !asyncOverlayOpen;
  }

  function poll(): void {
    if (!ctx) return;
    reconcile();
    const { target, kick } = readControl(join(folder, "lane-control.json"));
    if (!publish(target) || !ready || !clean || aborted || blockedByUI() || !ctx.isIdle()) return;
    const now = Date.now();
    const manual = kick > lastKick;
    if (!manual && !target) return;
    const run = refillFolder();
    if (!run) return;
    const freeSlots = target ? Math.max(0, target.max - live.size) : null;
    const count = object(readJson(join(run, "status.json"), 64 * 1024)).runnable;
    const runnable = counter(count) ? count : null;
    if (!refillAllowed({ manual, freeSlots, runnable, now, lastRefill, idleNudges })) return;
    if (!manual) idleNudges += 1;
    const summary = `Live ${live.size}${target ? `, ceiling ${target.max}` : ""}.`;
    const action = freeSlots !== null && runnable !== null
      ? `Check your live queue and authority rules. Recheck each candidate before dispatch. Start up to ${Math.min(freeSlots, runnable)} eligible lanes. Leave slots empty if no work qualifies.`
      : "Check your queue and report its state. No refill is requested.";
    const last = !manual && idleNudges >= REFILL_IDLE_LIMIT
      ? ` This is the last automatic refill until a lane starts or the owner prompts.`
      : "";
    pi.sendMessage({ customType: "loop-lane-refill", content: `${manual ? "Coordinator requested a queue check. " : ""}${summary} ${action}${last}`, display: true }, { triggerTurn: true });
    lastRefill = now;
    if (manual) lastKick = kick;
    persistRefill();
  }

  function persistRefill(): void {
    persist(REFILL_STATE, { at: lastRefill, kick: lastKick, idle: idleNudges });
  }

  // A started lane, or an owner prompt, shows the queue moved: re-arm automatic refills.
  function rearmRefill(): void {
    if (idleNudges === 0) return;
    idleNudges = 0;
    persistRefill();
  }

  function refresh(): void {
    if (ctx) publish(readControl(join(folder, "lane-control.json")).target);
  }

  pi.on("session_start", (_event, c) => {
    ctx = c;
    const sessionId = c.sessionManager.getSessionId();
    keys = [c.sessionManager.getSessionFile(), sessionId].filter((key): key is string => !!key);
    folder = resolve(c.cwd, process.env.LOOP_PI_RUN_DIR || dir);
    const entries = c.sessionManager.getEntries();
    const branch = c.sessionManager.getBranch?.() ?? entries;
    const isFork = isForkedSession(c);
    const claimed = claimRunOwner(folder, sessionId);
    const priorActivity = hasPriorSessionActivity(branch, { sessionId, currentRunRoot: claimed?.runRoot ?? null });
    const priorRunDirs = claimed ? verifiedPriorRunDirs({ branch, currentRunDir: folder, sessionId, isFork }) : [];
    if (claimed && priorRunDirs.length) syncAuditContinuity(claimed.runRoot, priorRunDirs);

    const verifiedSet = new Set(priorRunDirs);
    let hasUnverifiedPrior = false;
    for (const raw of branch) {
      const entry = object(raw);
      if (entry.type !== "custom" || entry.customType !== RUN_LINEAGE_CUSTOM_TYPE) continue;
      const data = object(entry.data);
      const isCurrent =
        claimed !== null &&
        data.v === 1 &&
        data.sessionId === sessionId &&
        data.runRoot === claimed.runRoot;
      if (isCurrent) continue;
      if (typeof data.runRoot !== "string" || !verifiedSet.has(data.runRoot) || data.sessionId !== sessionId) {
        hasUnverifiedPrior = true;
      }
    }

    const priorPresent: Ending[][] = [];
    let hasPriorHistoryGap = false;
    for (const prior of priorRunDirs) {
      const read = readHistoryFile(join(prior, "lane-history.json"));
      if (read.status === "present") priorPresent.push(read.rows);
      else hasPriorHistoryGap = true;
    }
    const mergedPrior = priorPresent.length ? mergeHistoryRows(priorPresent) : [];
    const verifiedZeroPrior =
      priorRunDirs.length > 0 && !hasUnverifiedPrior && !hasPriorHistoryGap && mergedPrior.length === 0;

    const currentHistory = readHistoryFile(join(folder, "lane-history.json"));
    if (currentHistory.status === "unreadable") {
      history = [];
      historyDirty = false;
    } else if (currentHistory.status === "present") {
      const merged = mergedPrior.length ? mergeHistoryRows([mergedPrior, currentHistory.rows]) : currentHistory.rows;
      history = merged;
      historyDirty = merged.length !== currentHistory.rows.length;
    } else if (mergedPrior.length > 0) {
      history = mergedPrior;
      historyDirty = true;
    } else if (verifiedZeroPrior) {
      history = [];
      historyDirty = true;
    } else if (isFork || priorActivity) {
      history = [];
      historyDirty = false;
    } else {
      history = [];
      historyDirty = true;
    }
    if (claimed) recordRunLineage(pi, c, claimed);

    liveDirty = false;
    snapshot = "";
    live.clear();
    calls.clear();
    finished.clear();
    const saved = entries.findLast((entry) => entry.type === "custom" && entry.customType === LIVE_STATE);
    if (saved?.type === "custom" && Array.isArray(saved.data)) {
      for (const pair of saved.data) {
        if (!Array.isArray(pair) || !matches(pair[0], ID) || !ownRunRecord(runs, keys, pair[0])) continue;
        const row = liveRow(pair[1]);
        if (row) live.set(pair[0], row);
      }
    }
    const refill = entries.findLast((entry) => entry.type === "custom" && entry.customType === REFILL_STATE);
    const state = object(refill?.type === "custom" ? refill.data : null);
    lastRefill = counter(state.at) ? state.at : 0;
    lastKick = counter(state.kick) ? state.kick : 0;
    idleNudges = counter(state.idle) ? state.idle : 0;
    restoreReply(c);
    aborted = false;
    waitingForUI = false;
    reconcile();
    refresh();
    clearInterval(timer);
    if (c.mode === "tui" || c.mode === "rpc") {
      timer = setInterval(() => {
        try { poll(); } catch { /* A status poll must not close the root. */ }
      }, POLL_MS).unref();
    }
  });
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    timer = undefined;
    ctx = undefined;
  });
  function restoreReply(c: ExtensionContext): void {
    ready = c.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "user");
    clean = hasCleanReply(c);
  }

  pi.on("session_tree", (_event, c) => { restoreReply(c); });
  pi.on("input", (event) => {
    if (event.source !== "extension") {
      ready = true;
      clean = false;
      aborted = false;
      rearmRefill();
    }
  });
  pi.events.on("loop-pi:owner-input", () => {
    ready = true;
    clean = false;
    aborted = false;
    rearmRefill();
  });
  pi.on("before_agent_start", () => { clean = false; });
  pi.on("agent_start", () => { clean = false; });
  // Refill is not recovery. Withhold both routes unless the final reply positively proves progress,
  // even when recovery has no timer (hard stop, cap, or a plan usage read still in flight).
  pi.on("agent_before_settle", (event, c) => { clean = event.outcome === "completed" && hasCleanReply(c); });
  pi.on("agent_settled", (event) => {
    if (event.aborted) {
      clean = false;
      aborted = true;
    }
  });
  pi.on("ui_prompt_start", () => { waitingForUI = true; });
  pi.on("ui_prompt_end", () => { waitingForUI = false; });

  // Native start events redact task text. Match only the exact launch call, never a display label,
  // and do not add a live row for a preflight or blocked invocation.
  pi.on("tool_call", (event) => {
    if (!ctx || (event.toolName !== "subagent" && event.toolName !== "subagent_resume")) return;
    const owner = identity(event.input, event.toolName);
    if (owner) calls.set(event.toolCallId, owner);
  });
  pi.on("tool_execution_end", (event) => { calls.delete(event.toolCallId); });
  pi.events.on("subagent:async-started", (data) => {
    const { id, sessionId, agent, toolCallId } = object(data);
    if (!ctx || !matches(id, ID) || typeof sessionId !== "string" || !keys.includes(sessionId)) return;
    finished.delete(id);
    add(id, agent, ownRunRecord(runs, keys, id), typeof toolCallId === "string" ? calls.get(toolCallId) : undefined);
    refresh();
  });
  pi.on("tool_result", (event) => {
    if (!ctx || (event.toolName !== "subagent" && event.toolName !== "subagent_resume") || event.isError) return;
    const details = object(event.details);
    const id = details.runId ?? details.asyncId;
    const owner = calls.get(event.toolCallId);
    if (!matches(id, ID) || !owner || !live.has(id)) return;
    add(id, null, null, owner);
    refresh();
  });
  pi.events.on("subagent:async-complete", (data) => {
    const { runId, sessionId, success } = object(data);
    if (!ctx || !matches(runId, ID) || !live.has(runId) || (typeof sessionId === "string" && !keys.includes(sessionId))) return;
    const native = ownRunRecord(runs, keys, runId);
    const state = native?.state;
    ended(runId, state && TERMINAL.has(state) ? state : success === true ? "complete" : success === false ? "failed" : "unknown", native?.endedAt ?? null);
    refresh();
  });
}
