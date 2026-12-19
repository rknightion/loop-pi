// The root's program status (OSC 7501), as Orca and other supporting terminals read it.
//
// pi's interactive mode reports its own state through `terminal.setProgramStatus`: `working` during
// a run, `blocked` while a dialog waits, and `done`, `error` or `idle` once the run settles. A loop
// root settles on every wake cycle, and terminals such as Orca raise desktop or mobile notifications
// on `done`, `error` and `blocked`. This module wraps that one method on pi's terminal so a loop-pi
// root emits `working`, `idle`, `clear`, and `blocked` (kind `question`) ONLY while `loop-questions`
// has an open question for the owner (and the loop is not closed). Routine `done`, `error` and other
// dialogs (such as the startup `speed` selector) never emit `blocked`. Each live lane is reported as
// a child record (`working` while running, `clear` when ended) so the terminal sidebar still shows
// active work and lane count without raising notifications.
//
// A rebuild between pi's reports sends a `working` decision (a new note) at once, but one that
// leaves `working` only after REBUILD_HOLD_MS with no report from pi: when the last lane finishes,
// pi-subagents holds its completion notice for up to a second before it wakes the root, and a
// rebuild in that gap must not flicker the sidebar to `idle`.
import type { ProgramStatus, Terminal, TUI } from "@earendil-works/pi-tui";
import { clock, RESUME_RECHECK_GRACE_MS, waitingNote, type LoopFacts } from "./status.ts";

/** A longer delay makes setTimeout fire at once; a further-off resume is re-checked at this bound. */
const MAX_TIMER_MS = 2_147_483_647;
/** How long a rebuild that would leave `working` waits for pi's own report first (pi-subagents batches wakes for up to 1 s). */
export const REBUILD_HOLD_MS = 3_000;

/** A resume loop-continuation still means to send, as epoch ms, or null. */
function liveResume(facts: LoopFacts): number | null {
  const due = facts.resumeDueAt;
  return due !== null && due + RESUME_RECHECK_GRACE_MS > Date.now() ? due : null;
}

/**
 * The report a loop-pi root sends in place of pi's own.
 *
 * `clear` passes through. While `loop-questions` holds an open owner question (and the loop is not
 * closed), every non-clear root state is pinned to `blocked` (`kind: "question"`) with the FIFO
 * oldest headline so wake cycles do not flicker. Otherwise `working` passes through, and resting or
 * dialog reports (`done`, `error`, `blocked`, `idle`) become `working` while the loop has live work
 * (lanes, nested runs, timers, watchers or a due automatic resume, unless closed) and `idle`
 * otherwise. `done`, `error` and non-question `blocked` are never emitted.
 */
export function loopProgramStatus(raw: ProgramStatus, facts: LoopFacts): ProgramStatus {
  if (raw.state === "clear") return raw;
  const app = raw.app === undefined ? {} : { app: raw.app };
  if (!facts.closed && facts.pendingQuestion && facts.pendingQuestion.count > 0) {
    return {
      state: "blocked",
      kind: "question",
      ...app,
      message: facts.pendingQuestion.headline,
    };
  }
  if (raw.state === "working") return raw;
  if (!facts.closed) {
    const due = liveResume(facts);
    if (due !== null) return { state: "working", ...app, message: `Loop retrying at ${clock(due)}` };
    const note = waitingNote(facts);
    if (note) return { state: "working", ...app, message: note };
  }
  return { state: "idle", ...app };
}

const SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/;

/** A child record id the protocol accepts (one segment, `[A-Za-z0-9_.+-]{1,32}`), stable for a run id. */
export function childId(runId: string): string {
  const clean = runId.replace(/[^A-Za-z0-9_.+-]/g, "_");
  if (SEGMENT_RE.test(clean)) return clean;
  let hash = 0x811c9dc5;
  for (let i = 0; i < runId.length; i++) hash = Math.imul(hash ^ runId.charCodeAt(i), 0x01000193) >>> 0;
  return `${hash.toString(16).padStart(8, "0")}-${clean.slice(-23)}`;
}

const TITLE_MAX_BYTES = 192;
// C0, DEL and C1 controls: the protocol discards a report whose decoded text holds any.
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;

function encodeText(text: string, maxBytes: number): string {
  let out = "";
  for (const char of text.replace(CONTROL_RE, " ").trim()) {
    if (Buffer.byteLength(out + char, "utf8") > maxBytes) break;
    out += char;
  }
  return out ? Buffer.from(out, "utf8").toString("base64") : "";
}

/** A child record: `working` while the lane runs, `clear` once it has ended. */
export function formatChildStatus(runId: string, state: "working" | "clear", title?: string): string {
  const pairs = [`id=${childId(runId)}`, `state=${state}`];
  const encoded = state === "working" && title ? encodeText(title, TITLE_MAX_BYTES) : "";
  if (encoded) pairs.push(`title=${encoded}`);
  return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

type ReportingTerminal = Terminal & {
  programStatus?: ProgramStatus;
  programStatusSupported?: unknown;
  writeProgramStatus?: unknown;
};
const WRAPPED = Symbol.for("loop-pi.loop-status.program-status");
type Wrapped = ReportingTerminal & { [WRAPPED]?: ProgramStatusWrapper };

function idleFallback(status: ProgramStatus): ProgramStatus {
  return status.app === undefined ? { state: "idle" } : { state: "idle", app: status.app };
}

/** Owns the wrap on one pi terminal. `facts` is read synchronously, inside pi's own report. */
export class ProgramStatusWrapper {
  private raw: ProgramStatus | null = null;
  private lastSent: string | null = null;
  private readonly children = new Map<string, string | undefined>();
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly terminal: Wrapped;
  private readonly original: (status: ProgramStatus) => void;
  private facts: () => LoopFacts;

  constructor(terminal: Wrapped, original: (status: ProgramStatus) => void, facts: () => LoopFacts) {
    this.terminal = terminal;
    this.original = original;
    this.facts = facts;
  }

  /** A reloaded extension instance takes over the wrap that outlived its predecessor. */
  setFacts(facts: () => LoopFacts): void {
    this.facts = facts;
  }

  /**
   * Adopt a status pi already buffered before attach. If it is already acceptable (for example the
   * initial `idle` with no live work), record it without writing a duplicate sequence; otherwise
   * re-decide and replace it immediately so no pre-wrap `blocked`, `done` or `error` can leak.
   */
  adopt(prior: ProgramStatus): void {
    const decided = this.decide(prior);
    if (JSON.stringify(decided) === JSON.stringify(prior)) {
      this.raw = prior;
      this.lastSent = JSON.stringify(prior);
      return;
    }
    this.report(prior);
  }

  /** pi's reporter calls this through the wrapped method. */
  report(status: ProgramStatus): void {
    this.raw = status;
    this.recheck();
  }

  /**
   * Re-decide pi's last report after a status-line rebuild. `working` and `blocked` decisions (or
   * any call with `immediate: true`, such as question dismissal/sync-end) are sent at once; other
   * transitions leaving `working` wait REBUILD_HOLD_MS unless pi reports first.
   */
  refresh(options?: { immediate?: boolean }): void {
    const raw = this.raw;
    if (!raw) return;
    const { status, due } = this.evaluate(raw);
    if (status.state === "working" || status.state === "blocked" || options?.immediate === true) {
      this.clearRecheck();
      this.send(status);
      if (due !== null) this.armRecheck(due);
      return;
    }
    if (JSON.stringify(status) === this.lastSent || this.holdTimer) return;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (this.raw === raw) this.recheck();
    }, REBUILD_HOLD_MS);
    this.holdTimer.unref?.();
  }

  /** Re-decide pi's last report with every outcome allowed, and arm the check after a due resume. */
  private recheck(): void {
    if (!this.raw) return;
    this.clearRecheck();
    const { status, due } = this.evaluate(this.raw);
    this.send(status);
    if (due !== null) this.armRecheck(due);
  }

  /** Arm a one-shot recheck after a due automatic resume in case it never starts a turn. */
  private armRecheck(due: number): void {
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = null;
      this.recheck();
    }, Math.min(Math.max(0, due - Date.now()) + RESUME_RECHECK_GRACE_MS, MAX_TIMER_MS));
    this.recheckTimer.unref?.();
  }

  /** Report each lane as a child record; ended lanes are cleared, never left as unread `done`. */
  laneStarted(runId: string, title?: string): void {
    if (this.children.has(runId)) return;
    this.children.set(runId, title);
    this.writeChild(runId, "working", title);
  }

  laneEnded(runId: string): void {
    if (!this.children.delete(runId)) return;
    this.writeChild(runId, "clear");
  }

  /** Match the child records to the live lanes: start the missing ones, clear the ended ones. */
  syncLanes(live: Map<string, string | undefined>): void {
    for (const [runId, title] of live) this.laneStarted(runId, title);
    for (const runId of [...this.children.keys()]) if (!live.has(runId)) this.laneEnded(runId);
  }

  /** Drop every child record this wrapper reported, and the pending check, for session shutdown. */
  clearLanes(): void {
    this.clearRecheck();
    for (const runId of this.children.keys()) this.writeChild(runId, "clear");
    this.children.clear();
  }

  private clearRecheck(): void {
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
    this.clearHold();
  }

  private clearHold(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
  }

  /**
   * Send the running lanes again. pi-tui re-sends its root report through `writeProgramStatus` when the
   * terminal confirms support and when it restarts after a suspend or an external editor; the wrap
   * calls this right after, so the child records follow the root's.
   */
  resendLanes(): void {
    for (const [runId, title] of this.children) this.writeChild(runId, "working", title);
  }

  private evaluate(status: ProgramStatus): { status: ProgramStatus; due: number | null } {
    if (status.state === "clear") return { status, due: null };
    const facts = this.readFacts();
    if (!facts) {
      return {
        status: status.state === "working" ? status : idleFallback(status),
        due: null,
      };
    }
    const decided = loopProgramStatus(status, facts);
    const due = status.state === "working" || decided.state === "blocked" || facts.closed ? null : liveResume(facts);
    return { status: decided, due };
  }

  private decide(status: ProgramStatus): ProgramStatus {
    return this.evaluate(status).status;
  }

  private readFacts(): LoopFacts | null {
    try {
      return this.facts();
    } catch {
      // A fact that cannot be read falls back to idle so no notifying state can leak.
      return null;
    }
  }

  private send(status: ProgramStatus): void {
    const key = JSON.stringify(status);
    if (key === this.lastSent) return;
    this.lastSent = key;
    this.original(status);
  }

  private writeChild(runId: string, state: "working" | "clear", title?: string): void {
    // Only once the terminal confirmed the protocol (or PI_PROGRAM_STATUS=1): pi's own rule for its reports.
    if (this.terminal.programStatusSupported !== true) return;
    try {
      this.terminal.write(formatChildStatus(runId, state, title));
    } catch {
      // A terminal write failure must never trap the session.
    }
  }
}

/**
 * Wrap `setProgramStatus` on the terminal of `tui`, once per terminal. Returns the wrapper, or null when
 * the terminal has no such method (a pi without OSC 7501 reporting). Any status pi already buffered on
 * the terminal before attach is re-decided immediately so no pre-wrap `blocked`, `done` or `error` leaks.
 */
export function wrapProgramStatus(tui: Pick<TUI, "terminal"> | null | undefined, facts: () => LoopFacts): ProgramStatusWrapper | null {
  const terminal = tui?.terminal as Wrapped | undefined;
  if (!terminal || typeof terminal.setProgramStatus !== "function") return null;
  const existing = terminal[WRAPPED];
  if (existing) {
    existing.setFacts(facts);
    return existing;
  }
  const original = terminal.setProgramStatus.bind(terminal);
  const prior = terminal.programStatus;
  const wrapper = new ProgramStatusWrapper(terminal, original, facts);
  terminal[WRAPPED] = wrapper;
  terminal.setProgramStatus = (status: ProgramStatus) => wrapper.report(status);
  const rewrite = terminal.writeProgramStatus;
  if (typeof rewrite === "function") {
    terminal.writeProgramStatus = (...args: unknown[]) => {
      const result = rewrite.apply(terminal, args);
      wrapper.resendLanes();
      return result;
    };
  }
  if (prior) wrapper.adopt(prior);
  return wrapper;
}

const CAPTURE_WIDGET_KEY = "loop-status-program-status";

/**
 * pi gives an extension its TUI only through a component factory. Set an empty widget, keep the TUI the
 * factory receives, and remove the widget in the same call. Modes without a TUI (RPC, print) ignore
 * factories, so this returns null there.
 */
export function captureTui(ui: { setWidget: (key: string, content: unknown) => void }): TUI | null {
  let captured: TUI | null = null;
  try {
    ui.setWidget(CAPTURE_WIDGET_KEY, (tui: TUI) => {
      captured = tui;
      return { render: () => [], invalidate: () => {} };
    });
    ui.setWidget(CAPTURE_WIDGET_KEY, undefined);
  } catch {
    return null;
  }
  return captured;
}
