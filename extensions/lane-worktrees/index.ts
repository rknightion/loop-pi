// Root-owned retention (SEAMS Lane worktrees): pi-subagents' single async finalizer captures a
// patch, then removes its native worktree/branch even after a blocked checkpoint. Named candidate,
// branch and lands-after-green lanes therefore run in our retained cwd with native worktree:false.
// Only root land/park or explicit closeout releases clean terminal trees; quit/reload and child
// completion do not. Opaque allocation metadata is mapped back to original lane/task in state.
//
// Retention touches `cwd`, `isolation` and `worktree`. Governed native/default allocations instead
// bind an opaque `lane.key` through the pinned package's public naming seam, keeping the original
// lane/task/run mapping in extension state. Brief text and guard-owned `extensionBindings` stay intact.
// Governed `worker`, `composer`, `senior` and `senior-escalation` launches never take the native path: they are
// refused unless retained (worktree:true plus a Landing line, or a cwd inside the lane's kept tree).
// In a loop run, those agents asking for their own worktree with an unreadable header are refused too.
//
// A worktree with uncommitted changes (`git status --porcelain` not empty) is never removed: it is
// kept and named "kept dirty" in the warning and the sweep line. After a session start (reload or
// resume) the runs recorded before it have unknown liveness: they count as live until pi-subagents'
// own status file for the run (`<async dir>/status.json`, `state` other than queued or running) says
// the run ended. No status file means unknown, and the worktree is kept.

import { execFile, type ExecFileOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { CustomEntry, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { deriveLogPath, parseBrief } from "../loop-state/core.ts";
import { briefRefusal, IMPLEMENTATION_AGENTS, landParkEvents, laneBranch, lanePath, launchedRunId, nativeLaneKey, parseLaneBrief, safeLaneId, STATE_CUSTOM_TYPE, unreadableHeaderReason, unretainedLaneReason } from "./core.ts";
import { relativeGitdir } from "./metadata.ts";
import { captureLanePatches, decideLanePatches, type PatchRun } from "./retention.ts";
import { registerScratch, RECEIPT_FILE, SCRATCH_KINDS, teardown, type ReceiptEntry } from "./teardown.ts";
import { applyDelta, type Collections, PATCH_STATE_DELTA_CUSTOM_TYPE, STATE_DELTA_CUSTOM_TYPE, StateJournal } from "./state-journal.ts";

export const PATCH_STATE_CUSTOM_TYPE = "lane-patches-state";
export const PATCH_DECISION_EVENT = "lane-worktrees:patch-decision";
import { allocationIdentity, confinedPath, confinedRoot, prepareParent, registerAllocation, verifyAllocation, verifyRunCwd, type AllocationIdentity } from "./identity.ts";
import { claimRunOwner, isForkedSession, isSameRunsParent, readRunOwner, readTextNoFollow, syncAuditContinuity, verifiedPriorRunDirs, verifyOwnedPriorRunRoot } from "./run-lineage.ts";
import { deleteSubagentField, subagentCallView } from "../loop-guard/subagent-view.ts";

/**
 * pi-subagents 0.90.0 names a run's session, its status row and the `subagent:async-started`
 * description by a top-level `label` (1 to 80 characters). An accepted governed launch without one
 * is named by its lane id. The task id stays out, as it does in the opaque native lane key, and the
 * key, not the label, still names a native worktree and branch. A caller's own label is kept.
 */
function labelLane(input: Record<string, unknown>, lane: string): void {
  const options = input.options;
  const nested = options && typeof options === "object" && !Array.isArray(options) ? (options as Record<string, unknown>).label : undefined;
  if (input.label !== undefined || nested !== undefined) return;
  input.label = lane.slice(0, 80);
}
export const SCRATCH_TOOL = "scratch_register";
const ScratchParams = Type.Object({
  path: Type.String({ description: "The scratch directory, absolute or relative to the session cwd. It must already exist." }),
  kind: Type.Union(SCRATCH_KINDS.map((kind) => Type.Literal(kind)), { description: "worktree, gate or cache." }),
  keep: Type.Optional(Type.Boolean({ description: "Never remove at closeout; list it in the receipt instead." })),
  disposable: Type.Optional(Type.Boolean({ description: "A plain (non-worktree) directory may be removed at closeout. Without it a plain directory is only listed." })),
});
const GIT_TIMEOUT_MS = 10 * 60_000;
export const LOOP_CLOSEOUT_EVENT = "loop-closeout";

interface Tree {
  lane: string;
  task: string;
  path: string;
  branch: string;
  repo: string;
  runs: string[];
  /** Resolved allocation base; failed-launch rollback cannot delete a branch that moved. */
  base?: string;
  /** Run id -> original cwd relative to this worktree (empty string means its root). */
  runCwds?: Record<string, string>;
  /** Non-reused allocation nonce and the exact filesystem/Git registration it owns. */
  allocation?: string;
  /** Session id that allocated or rebound this retained worktree. */
  ownerSessionId?: string;
  identity?: AllocationIdentity;
  /** Original gitdir pointer bytes, before verified relative conversion. */
  gitdirPreimage?: string;
  /** Run id -> the pi-subagents async directory its launch result named (`details.asyncDir`). */
  asyncDirs?: Record<string, string>;
  /** A land or park arrived while a run of this lane was live: remove once none is. */
  release?: "land" | "park";
  /** A release found uncommitted changes, so the worktree was kept. */
  keptDirty?: boolean;
  keptUnknown?: boolean;
  /** This allocation could not be verified and the lane was rebuilt at this path instead. */
  rebuiltAs?: string;
  /** A rebuild of this lane in progress, or one that failed and could not be undone (kept). */
  rebuildOf?: string;
}

interface NativeName {
  key: string;
  lane: string;
  task: string;
  runs: string[];
}

interface Persisted {
  nativeNames?: NativeName[];
  trees: Tree[];
  lastSeq: number | null;
  retiredRuns?: string[];
}

interface Git {
  code: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: string[], options: Pick<ExecFileOptions, "timeout" | "env" | "signal"> = {}): Promise<Git> {
  return new Promise((done) => {
    try {
      execFile("git", args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        done({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? error?.message ?? "") });
      });
    } catch (error) {
      done({ code: -1, stdout: "", stderr: String(error) });
    }
  });
}

function fullCommitId(ref: unknown): string | undefined {
  return typeof ref === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref) ? ref.toLowerCase() : undefined;
}

/** Native pi-subagents accepts only named refs. Consume a pin only against a verified allocation. */
function consumeRetainedPin(input: Record<string, unknown>, ref: unknown, tree: Tree): string | undefined {
  const pin = fullCommitId(ref);
  if (!pin) return;
  const nested = (input.options as Record<string, unknown> | undefined)?.baseRef;
  if (input.baseRef !== undefined && nested !== undefined && input.baseRef !== nested) {
    return "`baseRef` is given at the top level and in options with different values; give it once.";
  }
  if (pin !== tree.base) return "the requested commit does not match this allocation's recorded base; use a new lane for a different base.";
  deleteSubagentField(input, "baseRef");
  return undefined;
}

/** Resolve a retained allocation base without moving a local branch or relying on FETCH_HEAD. */
async function allocationBase(repo: string, ref: unknown, signal: AbortSignal | undefined): Promise<{ commit: string; pinned: boolean } | { reason: string }> {
  const pin = fullCommitId(ref);
  const pinned = pin !== undefined;
  if (typeof ref !== "string" || (!pinned && (await git(repo, ["check-ref-format", "--allow-onelevel", ref])).code !== 0)) {
    return { reason: "baseRef must be HEAD, a named Git ref or a full commit ID, not a revision expression." };
  }
  const branch = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(ref)?.[1];
  const tracking = branch ? `refs/remotes/origin/${branch}` : undefined;
  if (tracking && (branch === "HEAD" || (await git(repo, ["symbolic-ref", "--quiet", tracking])).code === 0)) {
    return { reason: `base '${ref}' is a remote alias; choose an explicit origin branch.` };
  }
  const revision = pin ?? tracking ?? ref;
  const resolveCommit = async () => {
    const result = await git(repo, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`]);
    const sha = result.stdout.trim();
    return result.code === 0 && (!pinned || sha === revision) ? sha : undefined;
  };
  const local = tracking ? undefined : await resolveCommit();
  if (local) return { commit: local, pinned };
  if (tracking || pinned) {
    const refspec = tracking ? `+refs/heads/${branch}:${tracking}` : revision;
    const fetch = await git(repo, ["fetch", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance", "--refmap=", "--", "origin", refspec], {
      timeout: 60_000, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    // Raw Git errors can contain remote URLs and transport credentials; do not echo them.
    if (fetch.code !== 0) return { reason: `base '${ref}' could not be fetched from origin; check the remote and base, then retry.` };
    const commit = await resolveCommit();
    if (commit) return { commit, pinned };
  }
  return { reason: `base '${ref}' could not be resolved to a commit; fetch the intended base or supply its explicit origin branch or full commit ID.` };
}

// pi-subagents' terminal run states (`runs/background/async-job-tracker.js`, isTerminalJobStatus);
// `queued` and `running` are its active states (`active-run-index.js`, isActiveAsyncState).
const ENDED_STATES = new Set(["complete", "failed", "partial", "paused", "stopped", "rejected"]);

/** pi-subagents' async run root (`src/shared/types.js`: PI_SUBAGENTS_TEMP_ROOT, else tmpdir/pi-subagents-uid-<uid>). */
function defaultAsyncRoot(): string | null {
  const configured = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  if (configured) return join(resolve(configured), "async-subagent-runs");
  if (typeof process.getuid === "function") return join(tmpdir(), `pi-subagents-uid-${process.getuid()}`, "async-subagent-runs");
  return null;
}

/** Whether pi-subagents' status file says the run ended; false when it is active, absent or unreadable. */
export function runEndedPerStatus(runId: string, asyncDir: string | undefined): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) return false;
  const dir = asyncDir && isAbsolute(asyncDir) && basename(asyncDir) === runId ? asyncDir : (() => {
    const root = defaultAsyncRoot();
    return root ? join(root, runId) : null;
  })();
  if (!dir) return false;
  try {
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as { state?: unknown };
    return typeof status?.state === "string" && ENDED_STATES.has(status.state);
  } catch {
    return false;
  }
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** True when `cwd` (resolved against `base`) is, or is inside, the worktree at `treePath`. */
function isInside(treePath: string, cwd: string, base: string): boolean {
  const rel = relative(real(treePath), real(resolve(base, cwd)));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export default function (pi: ExtensionAPI) {
  const trees = new Map<string, Tree>();
  const retiredRuns = new Set<string>();
  const nativeNames = new Map<string, NativeName>();
  const pendingNames = new Map<string, string>();
  let lastSeq: number | null = null;
  let sessionId = "";
  let sessionKey = "";
  let sessionKeys: string[] = [];
  let isFork = false;
  let lastCtx: ExtensionContext | null = null;
  const live = new Set<string>();
  // Runs recorded before the last session start whose end this runtime has not seen.
  const unknown = new Set<string>();
  // Tool call id -> the lane a launch or resume belongs to, and whether this call made its worktree.
  const pending = new Map<string, { lane: string; created: boolean; branchCreated: boolean; cwd: string }>();
  const patchRuns = new Map<string, PatchRun>();
  const patchCalls = new Map<string, { lane: string; task: string }>();
  const patchRpcReplies = new Map<string, { off: () => void; timer: ReturnType<typeof setTimeout> }>();
  const bashCalls = new Set<string>();
  const allocating = new Set<string>();
  const releasing = new Set<string>();

  const runDir = (): string | undefined => process.env.LOOP_PI_RUN_DIR || undefined;

  /** Pre-fix run-dir ownership fallback: only when no `session-owner.json` exists yet, verify
   *  that the run's native `status.json` is a regular non-symlink file owned by this session. */
  function hasOwnedNativeRunStatus(tree: Tree, targetRunId?: string): boolean {
    if (!sessionKeys.length) return false;
    const ids = targetRunId ? [targetRunId] : tree.runs;
    if (!ids.length) return false;
    for (const id of ids) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) continue;
      const explicit = tree.asyncDirs?.[id];
      const root = defaultAsyncRoot();
      const dir = explicit && isAbsolute(explicit) && basename(explicit) === id ? explicit : root ? join(root, id) : null;
      if (!dir) continue;
      const read = readTextNoFollow(join(dir, "status.json"), 256 * 1024);
      if (read.status !== "present") continue;
      try {
        const parsed = JSON.parse(read.text) as { sessionId?: unknown };
        if (typeof parsed?.sessionId === "string" && sessionKeys.includes(parsed.sessionId)) return true;
      } catch {
        // Malformed status cannot prove ownership.
      }
    }
    return false;
  }

  /** Verify a pre-fix retained allocation (no `session-owner.json` in its prior run dir):
   *  exact opaque path/branch, runs-parent confinement, non-symlink filesystem object IDs,
   *  matching `<gitdir>/loop-pi-allocation` token, and a native `status.json` owned by this session. */
  function verifyLegacyOwnedTree(tree: Tree, currentRoot: string, targetRunId?: string): boolean {
    if (isFork || !sessionId || !tree.identity || !tree.allocation) return false;
    if (tree.ownerSessionId && tree.ownerSessionId !== sessionId) return false;
    const id = tree.identity;
    if (id.runRoot === currentRoot || tree.path !== id.path) return false;
    const ownerLane = tree.rebuildOf ?? tree.lane;
    if (tree.path !== lanePath(id.runRoot, ownerLane, tree.allocation)) return false;
    if (tree.branch !== laneBranch(id.runRoot, ownerLane, tree.allocation)) return false;
    if (readRunOwner(id.runRoot).status !== "missing") return false;
    if (!isSameRunsParent(id.runRoot, currentRoot)) return false;
    const matchesObject = (path: string, kind: "file" | "directory", expected: { dev: number; ino: number }) => {
      try {
        const st = lstatSync(path);
        if (st.isSymbolicLink() || (kind === "file" ? !st.isFile() : !st.isDirectory())) return false;
        return st.dev === expected.dev && st.ino === expected.ino;
      } catch {
        return false;
      }
    };
    if (
      !matchesObject(id.runRoot, "directory", id.rootId) ||
      !matchesObject(join(id.runRoot, "worktrees"), "directory", id.parentId) ||
      !matchesObject(id.path, "directory", id.pathId) ||
      !matchesObject(join(id.path, ".git"), "file", id.pointerId) ||
      !matchesObject(id.gitdir, "directory", id.gitdirId)
    ) {
      return false;
    }
    const marker = readTextNoFollow(join(id.gitdir, "loop-pi-allocation"), 4096);
    if (marker.status !== "present" || marker.text !== id.token) return false;
    return hasOwnedNativeRunStatus(tree, targetRunId);
  }

  /** Verify ownership, confinement and exact Git/filesystem identity of a retained allocation,
   *  including verified cross-run-directory rebind after a managed session resume. */
  async function verifyRetainedAllocation(tree: Tree, targetRunId?: string): Promise<boolean> {
    const dir = runDir();
    if (!dir || !tree.identity) return false;
    if (tree.ownerSessionId && sessionId && tree.ownerSessionId !== sessionId) return false;
    if (isFork && (!sessionId || tree.ownerSessionId !== sessionId)) return false;
    if (tree.allocation) {
      const ownerLane = tree.rebuildOf ?? tree.lane;
      if (tree.path !== lanePath(tree.identity.runRoot, ownerLane, tree.allocation)) return false;
      if (tree.branch !== laneBranch(tree.identity.runRoot, ownerLane, tree.allocation)) return false;
    }
    let currentRoot: string;
    try {
      currentRoot = confinedRoot(dir);
    } catch {
      return false;
    }
    if (tree.identity.runRoot === currentRoot) {
      const owner = readRunOwner(currentRoot);
      if (owner.status === "invalid") return false;
      if (owner.status === "present" && sessionId && owner.owner.sessionId !== sessionId) return false;
      if (isFork && (owner.status !== "present" || owner.owner.sessionId !== sessionId)) return false;
      return verifyAllocation(tree.identity, dir, tree.path, tree.repo, tree.branch, git);
    }
    if (isFork) return false;
    const ownedPrior = verifyOwnedPriorRunRoot({
      candidateRoot: tree.identity.runRoot,
      currentRunDir: dir,
      sessionId,
      isFork,
      expectedRootId: tree.identity.rootId,
    });
    const legacyOwned = !ownedPrior && verifyLegacyOwnedTree(tree, currentRoot, targetRunId);
    if (!ownedPrior && !legacyOwned) return false;
    const ok = await verifyAllocation(tree.identity, dir, tree.path, tree.repo, tree.branch, git, tree.identity.runRoot);
    if (ok && legacyOwned) syncAuditContinuity(currentRoot, [tree.identity.runRoot]);
    return ok;
  }
  /** The worktree this extension still retains for this lane and task when `cwd` is, or is inside, it. */
  const retainedTreeContaining = (cwd: unknown, base: string, lane: string, task: string): Tree | undefined => {
    const tree = trees.get(lane);
    return typeof cwd === "string" && cwd !== "" && tree && tree.task === task && isInside(tree.path, cwd, base) ? tree : undefined;
  };

  /** A fresh launch into a tree already retained for the lane: the single-flight, ownership and
   *  confinement checks of an allocation or resume, then the package's own worktree is suppressed. */
  async function bindRetainedCwd(callId: string, input: Record<string, unknown>, tree: Tree, requested: string, baseRef: unknown) {
    const lane = tree.lane;
    const refuse = (why: string) => ({ block: true as const, reason: `lane-worktrees: ${why}` });
    const refuseBrief = (why: string) => ({ block: true as const, reason: briefRefusal(`lane-worktrees: ${why}`) });
    if (allocating.has(lane) || releasing.has(lane) || isLive(tree) || tree.release) return refuse("a lane allocation or run is already live; use disjoint lane ownership.");
    allocating.add(lane);
    try {
      if (!await verifyRetainedAllocation(tree)) return refuse(`${tree.path} is not this lane's recorded allocation; refusing reuse.`);
      const nested = relative(real(tree.path), real(requested));
      if (!verifyRunCwd(tree.path, nested)) return refuseBrief("the requested cwd is missing, linked or invalid inside the retained worktree; name a directory inside this lane's own worktree.");
      // `isLive` counts this call's own `allocating` entry, so look at the other signals directly.
      if (releasing.has(lane) || tree.release || !trees.has(lane) || [...pending.values()].some((p) => p.lane === lane) || tree.runs.some((id) => runLive(tree, id))) {
        return refuse("the allocation became live or was released during verification.");
      }
      const pinRefusal = consumeRetainedPin(input, baseRef, tree);
      if (pinRefusal) return refuseBrief(pinRefusal);
      deleteSubagentField(input, "isolation");
      deleteSubagentField(input, "worktree");
      deleteSubagentField(input, "cwd");
      input.cwd = requested;
      input.worktree = false; // Omission would re-enable the package's configured worktree default.
      labelLane(input, lane);
      pending.set(callId, { lane, created: false, branchCreated: false, cwd: nested });
      return undefined;
    } catch (error) {
      return refuse(`allocation verification failed: ${String(error)}`);
    } finally {
      allocating.delete(lane);
    }
  }

  // The session holds a full copy now and then and only the changed keys between (state-journal.ts).
  const journal = new StateJournal();
  const patchJournal = new StateJournal();

  function persist() {
    try {
      const now: Collections = { trees, nativeNames, retiredRuns: new Map([...retiredRuns].map((id) => [id, true])), lastSeq: new Map([["", lastSeq]]) };
      journal.write(now, (delta) => {
        if (delta) return pi.appendEntry(STATE_DELTA_CUSTOM_TYPE, delta);
        const data: Persisted = { trees: [...trees.values()], lastSeq, retiredRuns: [...retiredRuns], nativeNames: [...nativeNames.values()] };
        pi.appendEntry(STATE_CUSTOM_TYPE, data);
      });
    } catch {
      // State persistence is best effort.
    }
  }

  function warn(message: string) {
    try {
      lastCtx?.ui.notify(`lane-worktrees: ${message}`, "warning");
    } catch {
      // A warning must never trap the session.
    }
  }

  function stateLog(): string | null {
    let reportPath: unknown;
    pi.events.emit("loop-continuation:query-launch", {
      reply: (r: { reportPath?: unknown } | null | undefined) => {
        reportPath = r?.reportPath;
      },
    });
    return typeof reportPath === "string" && reportPath ? deriveLogPath(reportPath) : null;
  }

  function persistPatches() {
    try {
      patchJournal.write({ runs: patchRuns }, (delta) => {
        if (delta) return pi.appendEntry(PATCH_STATE_DELTA_CUSTOM_TYPE, delta);
        pi.appendEntry(PATCH_STATE_CUSTOM_TYPE, { runs: [...patchRuns.values()] });
      });
    } catch (error) {
      // A journal failure must not prevent byte capture or existing allocation bookkeeping.
      warn(`patch correlation persistence failed: ${String(error)}`);
    }
  }

  function capturePatches(run: PatchRun) {
    const dir = runDir();
    if (!dir) return;
    try {
      captureLanePatches(dir, run);
    } catch (error) {
      warn(`patch retention failed for ${run.runId}: ${String(error)}`);
    }
  }

  function recordPatchRun(owner: { lane: string; task: string }, result: unknown) {
    const id = launchedRunId(result);
    if (!id) return;
    const explicit = (result as { details?: { asyncDir?: unknown } } | undefined)?.details?.asyncDir;
    const root = defaultAsyncRoot();
    if ((typeof explicit === "string" && isAbsolute(explicit)) || root) {
      const run: PatchRun = { ...owner, runId: id, asyncDir: typeof explicit === "string" && isAbsolute(explicit) ? explicit : join(root!, id) };
      patchRuns.set(id, run);
      capturePatches(run);
      persistPatches();
    }
  }

  function clearPatchRpcReplies() {
    for (const reply of patchRpcReplies.values()) {
      clearTimeout(reply.timer);
      reply.off();
    }
    patchRpcReplies.clear();
  }

  // Supported package RPC bus. Observe the unredacted request and its
  // exact success reply; async-started.task is redacted and cannot establish lane/task identity.
  // This observer supplies no authority, changes no params, and never rewrites package refs.
  pi.events.on("subagents:rpc:v1:request", (data) => {
    const d = data as { version?: unknown; requestId?: unknown; method?: unknown; params?: Record<string, unknown> } | null;
    if (!runDir() || !d || d.version !== 1 || typeof d.requestId !== "string" || !d.requestId || patchRpcReplies.has(d.requestId)) return;
    const params = d.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) return;
    let owner: { lane: string; task: string } | undefined;
    if (d.method === "spawn" && typeof params.agent === "string" && params.workflow === undefined
      && params.script === undefined && params.tasks === undefined && params.chain === undefined) {
      owner = parseBrief(params.task) ?? undefined;
    } else if (d.method === "resume") {
      const target = typeof params.id === "string" ? params.id.trim() : typeof params.runId === "string" ? params.runId.trim()
        : typeof params.dir === "string" ? basename(resolve(params.dir)) : undefined;
      const matches = target ? [...patchRuns.values()].filter((run) => run.runId === target || run.runId.startsWith(target)) : [];
      if (matches.length === 1) owner = matches[0];
    }
    if (!owner) return;
    const requestId = d.requestId;
    const identity = { lane: owner.lane, task: owner.task };
    const dispose = () => {
      const pendingReply = patchRpcReplies.get(requestId);
      if (!pendingReply) return;
      clearTimeout(pendingReply.timer);
      pendingReply.off();
      patchRpcReplies.delete(requestId);
    };
    const off = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply) => {
      const r = reply as { version?: unknown; requestId?: unknown; success?: unknown; data?: unknown } | null;
      if (!r || r.version !== 1 || r.requestId !== requestId) return;
      dispose();
      if (r.success === true) recordPatchRun(identity, r.data);
    });
    const timer = setTimeout(dispose, 2 * 60_000);
    timer.unref?.();
    patchRpcReplies.set(requestId, { off, timer });
  });

  function readLog(): string {
    const log = stateLog();
    if (!log || !existsSync(log)) return "";
    try {
      return readFileSync(log, "utf8");
    } catch {
      return "";
    }
  }

  const runLive = (tree: Tree, id: string): boolean => {
    if (live.has(id)) return true;
    if (!unknown.has(id)) return false;
    if (runEndedPerStatus(id, tree.asyncDirs?.[id])) {
      unknown.delete(id);
      return false;
    }
    return true;
  };
  const isLive = (tree: Tree) => allocating.has(tree.lane) || [...pending.values()].some((p) => p.lane === tree.lane) || tree.runs.some((id) => runLive(tree, id));

  /** The default branch refs a lane branch may have been merged into: origin's HEAD, then the root's branch. */
  async function defaultRefs(repo: string): Promise<string[]> {
    const refs: string[] = [];
    const origin = await git(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    if (origin.code === 0 && origin.stdout.trim()) {
      const ref = origin.stdout.trim();
      refs.push(ref, `refs/heads/${ref.replace(/^refs\/remotes\/origin\//, "")}`);
    }
    const head = await git(repo, ["symbolic-ref", "--quiet", "HEAD"]);
    if (head.code === 0 && head.stdout.trim()) refs.push(head.stdout.trim());
    return [...new Set(refs)];
  }

  async function merged(repo: string, branch: string): Promise<boolean> {
    for (const ref of await defaultRefs(repo)) {
      if (ref === `refs/heads/${branch}`) continue;
      const exists = await git(repo, ["show-ref", "--verify", "--quiet", ref]);
      if (exists.code !== 0) continue;
      if ((await git(repo, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, ref])).code === 0) return true;
    }
    return false;
  }

  /** Deletion requires the exact recorded owner, canonical confinement and no local data at all. */
  async function removeWorktree(tree: Tree): Promise<"removed" | "dirty" | "unknown" | "failed"> {
    if (!await verifyRetainedAllocation(tree)) return "unknown";
    const status = await git(tree.path, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
    if (status.code !== 0 || status.stdout.trim() !== "") return "dirty";
    // Recheck after the asynchronous status read. Never follow a newly replaced parent/path.
    if (!await verifyRetainedAllocation(tree)) return "unknown";
    const r = await git(tree.repo, ["worktree", "remove", tree.path]);
    if (r.code !== 0) warn(`could not remove ${tree.path}: ${r.stderr.trim()}`);
    return r.code === 0 ? "removed" : "failed";
  }

  /** Compare-and-delete the unused allocation ref, retaining commits even after a launch error. */
  async function deleteUnusedBranch(tree: Tree) {
    if (!tree.base) return;
    const r = await git(tree.repo, ["update-ref", "-d", `refs/heads/${tree.branch}`, tree.base]);
    if (r.code !== 0) warn(`kept branch ${tree.branch}: allocation base changed or could not be verified`);
  }

  function retire(tree: Tree) {
    for (const id of tree.runs) retiredRuns.add(id);
    trees.delete(tree.lane);
    persist();
  }

  /** Remove a lane's worktree; after a land delete its branch when merged, after a park keep it. */
  async function release(tree: Tree, why: "land" | "park") {
    if (releasing.has(tree.lane)) return;
    if (isLive(tree)) {
      tree.release = why;
      persist();
      return;
    }
    releasing.add(tree.lane);
    try {
      const removed = await removeWorktree(tree);
      if (removed === "dirty") {
        delete tree.release;
        tree.keptDirty = true;
        persist();
        warn(`kept dirty: ${tree.lane} (${tree.path}) has uncommitted changes after the ${why} of ${tree.task}; not removed`);
        return;
      }
      if (removed === "unknown") {
        delete tree.release;
        tree.keptUnknown = true;
        persist();
        warn(`kept unknown: ${tree.lane} (${tree.path}) allocation ownership or confinement changed; not removed`);
        return;
      }
      if (removed !== "removed") return;
      retire(tree);
      if (why === "land" && (await merged(tree.repo, tree.branch))) {
        const r = await git(tree.repo, ["branch", "-D", tree.branch]);
        if (r.code !== 0) warn(`could not delete merged branch ${tree.branch}: ${r.stderr.trim()}`);
      }
    } finally {
      releasing.delete(tree.lane);
    }
  }

  /** The lane's candidate patch at the lane policy's path (`<run dir>/<lane>/candidate.patch`):
   *  a regular file inside the current run dir (or a verified prior run dir), never a link. */
  function candidatePatch(lane: string, priorRunRoot?: string): string | null {
    const dir = runDir();
    if (!dir || !safeLaneId(lane)) return null;
    const roots = [dir];
    if (
      priorRunRoot &&
      priorRunRoot !== real(dir) &&
      verifyOwnedPriorRunRoot({ candidateRoot: priorRunRoot, currentRunDir: dir, sessionId, isFork })
    ) {
      roots.push(priorRunRoot);
    }
    for (const root of roots) {
      const file = join(root, lane, "candidate.patch");
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size === 0 || stat.size > 128 * 1024 * 1024) continue;
        if (isInside(root, realpathSync(file), root) && realpathSync(file) === join(real(root), lane, "candidate.patch")) return file;
      } catch {
        // Missing or unreadable in this root; try next verified root if any.
      }
    }
    return null;
  }

  /** Nothing at the path, not even a dangling link; any other read error is not proof of absence. */
  function pathAbsent(path: string): boolean {
    try {
      lstatSync(path);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  /**
   * Drop a kept failed rebuild the operator has removed: its path is gone and git lists neither the
   * path nor its branch in any worktree. Removes no files; its branch goes only if still at the base.
   */
  async function reconcileFailedRebuild(failed: Tree): Promise<boolean> {
    if (allocating.has(failed.lane) || releasing.has(failed.lane) || !pathAbsent(failed.path)) return false;
    allocating.add(failed.lane);
    try {
      const list = await git(failed.repo, ["worktree", "list", "--porcelain"]);
      if (list.code !== 0) return false;
      const canonical = (path: string) => join(real(dirname(path)), basename(path));
      const lines = list.stdout.split("\n");
      const listed = lines.some((line) => line.startsWith("worktree ") && canonical(line.slice(9)) === canonical(failed.path));
      if (listed || lines.includes(`branch refs/heads/${failed.branch}`)) return false;
      if (trees.get(failed.lane) !== failed || !pathAbsent(failed.path)) return false;
      trees.delete(failed.lane);
      persist();
      await deleteUnusedBranch(failed);
      return true;
    } finally {
      allocating.delete(failed.lane);
    }
  }

  /**
   * A retained allocation that can no longer be verified is never reused, removed or repaired: it is
   * kept, recorded as unknown under its own key, and the lane gets a fresh allocation rebuilt from the
   * recorded base and the lane's candidate patch. A resumed session cannot move to another cwd, so the
   * caller refuses the resume and names the new worktree for a fresh launch. Returns the new tree,
   * or why nothing was rebuilt.
   */
  async function rebuildFromPatch(tree: Tree): Promise<{ tree: Tree; patch: string } | { why: string }> {
    const dir = runDir();
    const patch = candidatePatch(tree.lane, tree.identity?.runRoot);
    if (!dir || !patch) return { why: "there is no candidate patch to rebuild from" };
    if (!tree.base) return { why: "its base was not recorded" };
    if (allocating.has(tree.lane)) return { why: "an allocation for this lane is already in progress" };
    if (trees.get(tree.lane) !== tree) return { why: "the lane's allocation changed before the rebuild" };
    allocating.add(tree.lane);
    const allocation = randomUUID();
    // The new allocation is journalled under its own key before any fallible setup, so a rebuild that
    // fails and cannot be rolled back is still a recorded allocation for later resumes and closeout.
    const key = `${tree.lane}~rebuild-${allocation.slice(0, 8)}`;
    allocating.add(key);
    let made: Tree | undefined;
    try {
      // A failed rebuild that could not be undone stays recorded; never add another orphan beside it.
      for (const failed of [...trees.values()].filter((t) => t.rebuildOf === tree.lane && t.lane !== key)) {
        if (!await reconcileFailedRebuild(failed)) {
          return { why: `an earlier rebuild could not be undone and is kept at ${failed.path} (${failed.lane}); remove it with git worktree remove, or delete it and run git worktree prune, then resume` };
        }
      }
      const root = prepareParent(dir);
      const path = lanePath(root, tree.lane, allocation);
      const branch = laneBranch(root, tree.lane, allocation);
      confinedPath(root, path, true);
      if (existsSync(path) || (await git(tree.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0) {
        return { why: "the new allocation identity already exists" };
      }
      made = { lane: key, task: tree.task, path, branch, repo: tree.repo, runs: [], allocation, ownerSessionId: sessionId || undefined, base: tree.base, rebuildOf: tree.lane };
      trees.set(key, made);
      persist();
      const add = await git(tree.repo, ["worktree", "add", "-b", branch, path, tree.base]);
      if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim()}`);
      registerAllocation(root, path, allocation);
      const preimage = await relativeGitdir(path, async () => {
        const head = await git(path, ["rev-parse", "--verify", "HEAD"]);
        return head.code === 0 ? head.stdout.trim() : "";
      });
      made.gitdirPreimage = preimage;
      made.identity = await allocationIdentity(root, path, tree.repo, branch, allocation, git);
      const apply = await git(path, ["apply", "--binary", "--whitespace=nowarn", patch]);
      if (apply.code !== 0) throw new Error(`the candidate patch does not apply to the base: ${apply.stderr.trim()}`);
      if (!await verifyAllocation(made.identity, dir, path, tree.repo, branch, git)) throw new Error("the rebuilt allocation changed during setup");
      // The unverified allocation stays recorded (kept unknown) under its own key, never under the lane's.
      const stale: Tree = { ...tree, lane: `${tree.lane}~unverified-${(tree.allocation ?? randomUUID()).slice(0, 8)}`, keptUnknown: true, rebuiltAs: path };
      delete stale.release;
      trees.set(stale.lane, stale);
      trees.delete(key);
      made.lane = tree.lane;
      delete made.rebuildOf;
      trees.set(tree.lane, made);
      persist();
      return { tree: made, patch };
    } catch (error) {
      if (made) {
        // Nothing was made when neither the path nor the branch exists; otherwise undo it or keep it recorded.
        const branchExists = (await git(tree.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${made.branch}`])).code === 0;
        const outcome = existsSync(made.path) ? await removeWorktree(made) : "absent";
        if (outcome === "removed" || outcome === "absent") {
          if (outcome === "removed" || branchExists) await deleteUnusedBranch(made);
          trees.delete(key);
          persist();
        } else {
          if (outcome === "dirty") made.keptDirty = true;
          if (outcome === "unknown") made.keptUnknown = true;
          persist();
          warn(`kept ${made.path} (${key}): a failed rebuild could not be undone`);
        }
      }
      return { why: String(error instanceof Error ? error.message : error) };
    } finally {
      allocating.delete(tree.lane);
      allocating.delete(key);
    }
  }

  async function scanLog() {
    if (lastSeq === null || trees.size === 0) return;
    const { events, maxSeq } = landParkEvents(readLog(), lastSeq);
    lastSeq = maxSeq;
    persist();
    for (const event of events) {
      for (const tree of [...trees.values()]) if (tree.task === event.task) await release(tree, event.ev);
    }
    // A release that waited on a run whose end was only visible in pi-subagents' status file.
    for (const tree of [...trees.values()]) if (tree.release && !isLive(tree)) await release(tree, tree.release);
  }

  /** Explicit closeout removes only recorded allocations; never infer ownership from directory names. */
  async function sweep(): Promise<{ line: string; recorded: ReceiptEntry[] }> {
    const recorded: ReceiptEntry[] = [];
    const note = (tree: Tree, outcome: ReceiptEntry["outcome"], reason: string) => recorded.push({ path: tree.path, source: "lane-worktrees", kind: "worktree", outcome, reason });
    let removed = 0;
    let deleted = 0;
    const keptLive: string[] = [];
    const keptDirty: string[] = [];
    const keptUnknown: string[] = [];
    const failed: string[] = [];
    const unmerged: string[] = [];
    for (const tree of [...trees.values()]) {
      if (isLive(tree) || releasing.has(tree.lane)) {
        keptLive.push(tree.lane);
        note(tree, "kept", `lane ${tree.lane} retained allocation: a run is live or releasing`);
        continue;
      }
      releasing.add(tree.lane);
      try {
        const outcome = await removeWorktree(tree);
        if (outcome === "removed") {
          removed++;
          retire(tree);
          if (await merged(tree.repo, tree.branch)) {
            if ((await git(tree.repo, ["branch", "-D", tree.branch])).code === 0) deleted++;
            note(tree, "removed", `lane ${tree.lane} retained allocation released by the closeout sweep; its branch was merged`);
          } else {
            unmerged.push(tree.branch);
            note(tree, "removed", `lane ${tree.lane} retained allocation released by the closeout sweep; unmerged branch ${tree.branch} kept`);
          }
        } else if (outcome === "dirty") {
          keptDirty.push(tree.lane);
          tree.keptDirty = true;
          note(tree, "kept", `lane ${tree.lane} retained allocation is dirty`);
        } else if (outcome === "unknown") {
          keptUnknown.push(tree.lane);
          tree.keptUnknown = true;
          note(tree, "kept", `lane ${tree.lane} retained allocation ownership or confinement changed`);
        } else {
          failed.push(tree.lane);
          note(tree, "kept", `lane ${tree.lane} retained allocation could not be removed`);
        }
      } finally {
        releasing.delete(tree.lane);
      }
    }
    persist();
    const parts = [`lane-worktrees: removed ${removed} worktree(s), deleted ${deleted} merged branch(es)`];
    parts.push(unmerged.length ? `kept unmerged: ${unmerged.join(", ")}` : "no unmerged lane branches");
    if (keptLive.length) parts.push(`kept live: ${keptLive.join(", ")}`);
    if (keptDirty.length) parts.push(`kept dirty: ${keptDirty.join(", ")}`);
    if (keptUnknown.length) parts.push(`kept unknown: ${keptUnknown.join(", ")}`);
    if (failed.length) parts.push(`could not remove: ${failed.join(", ")}`);
    return { line: parts.join("; "), recorded };
  }

  /** Locations a removable scratch path may never contain. */
  function protectedPaths(cwd: string | undefined): string[] {
    const paths = [homedir()];
    try {
      paths.push(getAgentDir());
    } catch {
      // No agent dir resolved: the remaining fences still apply.
    }
    if (cwd) paths.push(cwd);
    return paths;
  }

  /** Close-time teardown of this run's ledger; returns the summary suffix for the sweep line. */
  async function scratchTeardown(recorded: ReceiptEntry[]): Promise<string> {
    const dir = runDir();
    if (!dir) return "";
    const cwd = lastCtx?.cwd ?? process.cwd();
    try {
      const { receipt, file } = await teardown({
        runDir: dir, cwd, protect: protectedPaths(cwd), git, recorded,
        recordedPaths: [...trees.values()].map((tree) => tree.path),
      });
      return `teardown removed ${receipt.counts.removed}, kept ${receipt.counts.kept}, absent ${receipt.counts.absent} (receipt ${file})`;
    } catch (error) {
      return `teardown failed, nothing further removed: ${String(error)} (no ${RECEIPT_FILE} written)`;
    }
  }

  async function toplevel(cwd: string): Promise<string | null> {
    const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }

  // A host API without tool registration still gets the retention and teardown hooks.
  if (typeof pi.registerTool === "function") pi.registerTool({
    name: SCRATCH_TOOL,
    label: "Register scratch path",
    description:
      "Record a scratch path this loop created (a worktree, gate dir or cache dir) in the run's " +
      "scratch ledger so closeout can tear it down. At closeout a registered linked worktree is removed " +
      "with git worktree remove only when it is clean and its HEAD is on origin's default branch; a plain " +
      "directory only when registered with disposable=true. keep=true always keeps it. Everything kept " +
      "is listed with its reason in <run dir>/teardown.json. Register again to change keep or disposable.",
    promptSnippet: "scratch_register(path, kind, keep?, disposable?) - record a scratch worktree/gate/cache dir for closeout teardown",
    parameters: ScratchParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      const dir = runDir();
      if (!dir) throw new Error("lane-worktrees: no loop run directory (LOOP_PI_RUN_DIR), so there is no scratch ledger");
      const entry = await registerScratch(dir, params, { cwd: ctx.cwd, protect: protectedPaths(ctx.cwd), git });
      const rule = entry.keep ? "kept at closeout"
        : entry.type === "worktree" ? "removed at closeout only if clean and landed on origin's default branch"
          : entry.disposable ? "removed at closeout as a disposable directory" : "listed, not removed, at closeout (not disposable)";
      return {
        content: [{ type: "text", text: `registered ${entry.type} ${entry.path} (${entry.kind}): ${rule}` }],
        details: entry,
      };
    },
  });

  // Moving to another branch of the session leaves what is in memory unrelated to what that branch holds.
  pi.on("session_tree", () => {
    journal.invalidate();
    patchJournal.invalidate();
  });

  pi.on("session_start", (_event, ctx) => {
    lastCtx = ctx;
    sessionId = ctx.sessionManager.getSessionId();
    sessionKey = ctx.sessionManager.getSessionFile?.() ?? sessionId;
    sessionKeys = [ctx.sessionManager.getSessionFile?.(), sessionId].filter((k): k is string => Boolean(k));
    isFork = isForkedSession(ctx);
    trees.clear();
    patchRuns.clear();
    patchCalls.clear();
    clearPatchRpcReplies();
    retiredRuns.clear();
    nativeNames.clear();
    pendingNames.clear();
    live.clear();
    unknown.clear();
    lastSeq = null;
    journal.invalidate();
    patchJournal.invalidate();
    // The branch in order: a full copy (the original entry shape) replaces, a delta changes keys.
    const state: Collections = { trees, nativeNames, retiredRuns: new Map(), lastSeq: new Map() };
    const patches: Collections = { runs: patchRuns };
    const branch = ctx.sessionManager.getBranch();
    for (const entry of branch) {
      if (entry.type !== "custom") continue;
      if (entry.customType === PATCH_STATE_CUSTOM_TYPE) {
        patchRuns.clear();
        for (const run of (entry as CustomEntry<{ runs?: PatchRun[] }>).data?.runs ?? []) patchRuns.set(run.runId, run);
      } else if (entry.customType === PATCH_STATE_DELTA_CUSTOM_TYPE) {
        applyDelta(patches, (entry as CustomEntry<unknown>).data);
      } else if (entry.customType === STATE_CUSTOM_TYPE) {
        const data = (entry as CustomEntry<Persisted>).data;
        trees.clear();
        for (const tree of data?.trees ?? []) trees.set(tree.lane, tree);
        state.retiredRuns.clear();
        for (const id of data?.retiredRuns ?? []) state.retiredRuns.set(id, true);
        nativeNames.clear();
        for (const name of data?.nativeNames ?? []) nativeNames.set(name.key, name);
        state.lastSeq.set("", typeof data?.lastSeq === "number" ? data.lastSeq : null);
      } else if (entry.customType === STATE_DELTA_CUSTOM_TYPE) {
        applyDelta(state, (entry as CustomEntry<unknown>).data);
      }
    }
    for (const id of state.retiredRuns.keys()) retiredRuns.add(id);
    const seq = state.lastSeq.get("");
    lastSeq = typeof seq === "number" ? seq : null;
    // This runtime saw none of these runs start, so it cannot see them end: liveness is unknown.
    for (const tree of trees.values()) for (const id of tree.runs) unknown.add(id);
    // Upgrade reconciliation includes allocations persisted before durable patch capture existed.
    for (const owner of [...trees.values(), ...nativeNames.values()]) {
      for (const id of owner.runs) {
        const root = defaultAsyncRoot();
        const explicit = "asyncDirs" in owner ? owner.asyncDirs?.[id] : undefined;
        if (!patchRuns.has(id) && (explicit || root)) patchRuns.set(id, {
          runId: id, lane: owner.lane, task: owner.task, asyncDir: explicit ?? join(root!, id),
        });
      }
    }
    for (const run of patchRuns.values()) capturePatches(run);
    if (patchRuns.size) persistPatches();
    const dir = runDir();
    if (dir && sessionId) {
      const claimed = claimRunOwner(dir, sessionId);
      if (claimed) {
        const extraCandidates = [...trees.values()].flatMap((t) =>
          t.identity ? [{ runRoot: t.identity.runRoot, rootId: t.identity.rootId }] : [],
        );
        const priorRunDirs = verifiedPriorRunDirs({ branch, currentRunDir: dir, sessionId, isFork, extraCandidates });
        const seenPrior = new Set<string>([claimed.runRoot, ...priorRunDirs]);
        for (const tree of trees.values()) {
          if (!tree.identity || seenPrior.has(tree.identity.runRoot)) continue;
          if (verifyLegacyOwnedTree(tree, claimed.runRoot)) {
            seenPrior.add(tree.identity.runRoot);
            priorRunDirs.push(tree.identity.runRoot);
          }
        }
        if (priorRunDirs.length) syncAuditContinuity(claimed.runRoot, priorRunDirs);
      }
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    lastCtx = ctx;
    if (event.toolName === "bash") {
      const command = (event.input as { command?: unknown }).command;
      if (typeof command === "string" && command.includes("loop-state")) bashCalls.add(event.toolCallId);
      return;
    }
    // All loop launches have a run directory. Only historical launches write loop-pi-proto.
    const dir = runDir();
    if ((event.toolName !== "subagent" && event.toolName !== "subagent_resume") || !dir) return;
    const input = event.input as Record<string, unknown>;
    // pi-subagents 0.77.0 flattens `options` only inside execute: read every field through the same
    // merged view the guard uses. A malformed `options` is left to the package, which refuses it.
    const merged = subagentCallView(input);
    if (!merged.ok) return;
    const fields = merged.view;
    if (event.toolName === "subagent_resume" || fields.action === "resume") {
      const target = typeof fields.id === "string" ? fields.id.trim() : typeof fields.runId === "string" ? fields.runId.trim() : typeof fields.dir === "string" ? basename(resolve(fields.dir)) : undefined;
      const retained = target ? [...patchRuns.values()].filter((r) => r.runId === target || r.runId.startsWith(target)) : [];
      if (retained.length === 1) patchCalls.set(event.toolCallId, { lane: retained[0].lane, task: retained[0].task });
      if (target && [...retiredRuns].some((id) => id === target || id.startsWith(target))) return { block: true, reason: "lane-worktrees: this run's allocation was explicitly released; same-protocol resume is refused." };
      const matches = target ? [...trees.values()].flatMap((tree) => tree.runs.filter((id) => id === target || id.startsWith(target)).map((id) => ({ tree, id }))) : [];
      if (matches.length > 1) return { block: true, reason: "lane-worktrees: ambiguous resume target; use an exact run id." };
      if (matches.length === 1) {
        const { tree, id } = matches[0];
        if (isLive(tree) || releasing.has(tree.lane) || tree.release) return { block: true, reason: "lane-worktrees: the lane is live or awaiting root release; it cannot resume concurrently." };
        if (tree.rebuiltAs) return { block: true, reason: `lane-worktrees: this run's worktree could not be verified and was replaced by one rebuilt at ${tree.rebuiltAs}; launch the lane again with its brief and cwd ${tree.rebuiltAs}.` };
        if (!await verifyRetainedAllocation(tree, id)) {
          // Another resume may have rebuilt the lane, or a launch claimed it, while this one verified.
          const current = trees.get(tree.lane);
          if (current !== tree) {
            return {
              block: true,
              reason: current && current.task === tree.task && current.path !== tree.path
                ? `lane-worktrees: this run's worktree could not be verified and was replaced by one rebuilt at ${current.path}; launch the lane again with its brief and cwd ${current.path}.`
                : "lane-worktrees: allocation became live or was released during resume verification.",
            };
          }
          if (isLive(tree) || releasing.has(tree.lane) || tree.release) return { block: true, reason: "lane-worktrees: allocation became live or was released during resume verification." };
          const rebuilt = await rebuildFromPatch(tree);
          if ("why" in rebuilt) return { block: true, reason: `lane-worktrees: resume refused because retained allocation ownership or confinement is unknown, and no worktree was rebuilt: ${rebuilt.why}.` };
          return {
            block: true,
            reason: `lane-worktrees: retained allocation ownership or confinement is unknown, so it was kept untouched and lane ${tree.lane} was rebuilt at ${rebuilt.tree.path} from base ${rebuilt.tree.base} and ${rebuilt.patch}. ` +
              `A resumed session cannot move to it: launch the lane again with its brief and cwd ${rebuilt.tree.path}.`,
          };
        }
        if (isLive(tree) || releasing.has(tree.lane) || !trees.has(tree.lane)) return { block: true, reason: "lane-worktrees: allocation became live or was released during resume verification." };
        const cwd = tree.runCwds?.[id];
        if (!verifyRunCwd(tree.path, cwd)) return { block: true, reason: "lane-worktrees: resume refused because recorded cwd is missing, linked, invalid or outside the retained worktree." };
        if (sessionId && !tree.ownerSessionId) tree.ownerSessionId = sessionId;
        pending.set(event.toolCallId, { lane: tree.lane, created: false, branchCreated: false, cwd: cwd! });
      } else if (target) {
        // Native allocations keep package-owned revival/cleanup. Record a successful revival's
        // new run id against its original safe naming identity; never relabel an existing ref.
        const names = [...nativeNames.values()].filter((name) => name.runs.some((id) => id === target || id.startsWith(target)));
        if (names.length > 1) return { block: true, reason: "lane-worktrees: ambiguous native resume target; use an exact run id." };
        if (names.length === 1) pendingNames.set(event.toolCallId, names[0].key);
      }
      return;
    }
    if (fields.action !== undefined || typeof input.agent !== "string") return;
    // Only the named single-agent surface is ours. Leave workflows and malformed/conflicting
    // public inputs to their existing validator; never turn a refused shape into a valid launch.
    if (fields.workflow !== undefined || fields.workflowScript !== undefined || fields.tasks !== undefined || fields.chain !== undefined) return;
    const conflicting = (fields.isolation === "worktree" && fields.worktree === false) || (fields.isolation !== undefined && fields.isolation !== "worktree");
    const governed = parseBrief(input.task);
    if (!governed) {
      // Without a header nothing below can retain the tree: the package makes its own and deletes it on return.
      if (IMPLEMENTATION_AGENTS.has(input.agent) && (fields.isolation === "worktree" || fields.worktree === true)) {
        return { block: true, reason: unreadableHeaderReason(input.agent, input.task) };
      }
      return;
    }
    // A governed implementation lane that this hook will not retain runs in the shared checkout or in a
    // package worktree removed at completion. Fail closed, conflicting shapes included: only a launch
    // rewritten into a retained tree, or one that names a cwd inside this lane's retained tree, proceeds.
    if (IMPLEMENTATION_AGENTS.has(input.agent)) {
      const tree = conflicting ? undefined : retainedTreeContaining(fields.cwd, ctx.cwd, governed.lane, governed.task);
      if (tree) {
        patchCalls.set(event.toolCallId, { lane: governed.lane, task: governed.task });
        return await bindRetainedCwd(event.toolCallId, input, tree, resolve(ctx.cwd, fields.cwd as string), fields.baseRef);
      }
      const retained = !conflicting && parseLaneBrief(input.task) !== null && (fields.isolation === "worktree" || fields.worktree === true);
      if (!retained) return { block: true, reason: unretainedLaneReason(input.agent, governed.lane, input.task) };
    }
    if (conflicting) return;
    patchCalls.set(event.toolCallId, { lane: governed.lane, task: governed.task });
    const brief = parseLaneBrief(input.task);
    if (!brief || (fields.isolation !== "worktree" && fields.worktree !== true)) {
      // Defaults are resolved inside pi-subagents after this hook; bind naming even when worktree
      // is omitted. Explicit shared-cwd requests do not allocate and need no naming override.
      if (fields.worktree === false) return;
      const declared = fields.lane as Record<string, unknown> | undefined;
      // Never turn a malformed caller lane into a valid launch. Other fields remain untouched for
      // the package's full validator (including unknown fields, mode, claims and outputPaths).
      if (declared !== undefined && (!declared || typeof declared !== "object" || Array.isArray(declared) || declared.version !== 1 || typeof declared.key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(declared.key.trim()))) {
        return { block: true, reason: briefRefusal("lane-worktrees: invalid governed native lane metadata; omit lane or supply a version-1 lane with a valid key.") };
      }
      // pi-subagents refuses a lane given at the top level and in `options` with different values;
      // refuse it here too rather than collapse the two into one valid launch.
      const nested = (input.options as Record<string, unknown> | undefined)?.lane;
      if (input.lane !== undefined && nested !== undefined && !isDeepStrictEqual(input.lane, nested)) {
        return { block: true, reason: briefRefusal("lane-worktrees: `lane` is given at the top level and in options with different values; give it once.") };
      }
      const key = nativeLaneKey(real(dir), governed.lane, governed.task);
      // One lane, at the top level: a caller's `options.lane` would conflict with the bound key.
      deleteSubagentField(input, "lane");
      input.lane = { ...declared, version: 1, key };
      labelLane(input, governed.lane);
      if (!nativeNames.has(key)) nativeNames.set(key, { key, lane: governed.lane, task: governed.task, runs: [] });
      pendingNames.set(event.toolCallId, key);
      persist();
      return;
    }
    if (!safeLaneId(brief.lane)) {
      return { block: true, reason: briefRefusal(`lane-worktrees: lane id '${brief.lane}' cannot name a worktree directory or branch; use letters, digits, '.', '_' and '-'.`) };
    }
    const previous = trees.get(brief.lane);
    if (allocating.has(brief.lane) || releasing.has(brief.lane) || (previous && (isLive(previous) || previous.release))) {
      return { block: true, reason: "lane-worktrees: a lane allocation or run is already live; use disjoint lane ownership." };
    }
    if (previous && previous.task !== brief.task) return { block: true, reason: briefRefusal("lane-worktrees: this lane id already belongs to another task; use the task it was launched with or a new lane id.") };
    allocating.add(brief.lane);
    let created = false;
    let branchCreated = false;
    const allocation = previous?.allocation ?? randomUUID();
    let path = previous?.path ?? "";
    let branch = previous?.branch ?? "";
    let allocationTree = previous;
    let repo: string | null = null;
    try {
      const requested = typeof fields.cwd === "string" && fields.cwd ? resolve(ctx.cwd, fields.cwd) : ctx.cwd;
      repo = await toplevel(requested);
      if (!repo) return { block: true, reason: briefRefusal(`lane-worktrees: ${requested} is not inside a git repository, so the lane worktree cannot be made; launch from, or give a cwd inside, the repository.`) };
      if (previous && real(previous.repo) !== real(repo)) return { block: true, reason: briefRefusal("lane-worktrees: this lane belongs to another repository; launch it from that repository or use a new lane id.") };
      let base: { commit: string; pinned: boolean } | undefined;
      if (!previous) {
        const status = await git(repo, ["status", "--porcelain", "--untracked-files=all"]);
        if (status.code !== 0 || status.stdout.trim()) return { block: true, reason: briefRefusal("lane-worktrees: worktree isolation requires a clean git working tree; commit or stash the changes in the checkout, then relaunch.") };
        const resolved = await allocationBase(repo, fields.baseRef ?? "HEAD", ctx.signal);
        if ("reason" in resolved) return { block: true, reason: briefRefusal(`lane-worktrees: ${resolved.reason}`) };
        if (ctx.signal?.aborted) return { block: true, reason: "lane-worktrees: launch aborted during base preflight." };
        base = resolved;
      }
      let root: string;
      if (previous) {
        if (!await verifyRetainedAllocation(previous)) return { block: true, reason: `lane-worktrees: ${previous.path} is not this lane's recorded allocation; refusing reuse.` };
        root = previous.identity!.runRoot;
        path = previous.path;
        branch = previous.branch;
      } else if (base) {
        root = prepareParent(dir);
        path = lanePath(root, brief.lane, allocation);
        branch = laneBranch(root, brief.lane, allocation);
        confinedPath(root, path, true);
        if (existsSync(path) || (await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0) return { block: true, reason: "lane-worktrees: new allocation identity already exists; refusing adoption." };
        const add = await git(repo, ["worktree", "add", "-b", branch, path, base.commit]);
        if (add.code !== 0) return { block: true, reason: `lane-worktrees: git worktree add failed: ${add.stderr.trim()}` };
        created = true;
        branchCreated = true;
        allocationTree = { lane: brief.lane, task: brief.task, path, branch, repo, runs: [], allocation, ownerSessionId: sessionId || undefined, base: base.commit };
        // Journal even a verification failure: an unknown allocation must be kept, not guessed away.
        trees.set(brief.lane, allocationTree);
        persist();
        registerAllocation(root, path, allocation);
        allocationTree.identity = await allocationIdentity(root, path, repo, branch, allocation, git);
      } else {
        return { block: true, reason: "lane-worktrees: allocation base unavailable." };
      }
      const preimage = previous?.gitdirPreimage ?? await relativeGitdir(path, async () => {
        const head = await git(path, ["rev-parse", "--verify", "HEAD"]);
        return head.code === 0 ? head.stdout.trim() : "";
      });
      allocationTree!.identity = await allocationIdentity(root, path, repo, branch, allocation, git);
      if (sessionId && !allocationTree!.ownerSessionId) allocationTree!.ownerSessionId = sessionId;
      const sub = relative(real(repo), real(requested));
      const cwd = sub && !sub.startsWith("..") && !isAbsolute(sub) ? join(path, sub) : path;
      const nested = relative(path, cwd);
      if (!await verifyRetainedAllocation(allocationTree!)) throw new Error("allocation changed before launch binding");
      if (!verifyRunCwd(path, nested)) throw new Error("candidate cwd is missing, linked or invalid");
      if (previous) {
        const pinRefusal = consumeRetainedPin(input, fields.baseRef, previous);
        if (pinRefusal) return { block: true, reason: briefRefusal(`lane-worktrees: ${pinRefusal}`) };
      }
      if (lastSeq === null) lastSeq = landParkEvents(readLog(), 0).maxSeq;
      deleteSubagentField(input, "isolation");
      deleteSubagentField(input, "worktree");
      deleteSubagentField(input, "cwd");
      input.cwd = cwd;
      input.worktree = false; // Omission would re-enable the package's configured worktree default.
      if (base?.pinned) deleteSubagentField(input, "baseRef");
      labelLane(input, brief.lane);
      trees.set(brief.lane, { ...allocationTree!, gitdirPreimage: preimage });
      pending.set(event.toolCallId, { lane: brief.lane, created, branchCreated, cwd: nested });
      persist();
      return undefined;
    } catch (error) {
      if (created && repo && allocationTree && (await removeWorktree(allocationTree)) === "removed") {
        if (branchCreated) await deleteUnusedBranch(allocationTree);
        retire(allocationTree);
      } else if (created && allocationTree) {
        allocationTree.keptUnknown = true;
        persist();
        warn(`kept unknown: ${brief.lane} allocation verification failed; manual recovery required`);
      }
      return { block: true, reason: `lane-worktrees: allocation verification failed: ${String(error)}` };
    } finally {
      allocating.delete(brief.lane);
    }
  });

  pi.on("tool_execution_end", async (event) => {
    const patchCall = patchCalls.get(event.toolCallId);
    patchCalls.delete(event.toolCallId);
    if (patchCall) recordPatchRun(patchCall, event.result);
    const key = pendingNames.get(event.toolCallId);
    if (key) {
      pendingNames.delete(event.toolCallId);
      const name = nativeNames.get(key);
      const run = launchedRunId(event.result);
      if (name && run && !name.runs.includes(run)) name.runs.push(run);
      persist();
    }
    if (bashCalls.delete(event.toolCallId)) {
      await scanLog();
      return;
    }
    const p = pending.get(event.toolCallId);
    if (!p) return;
    pending.delete(event.toolCallId);
    const tree = trees.get(p.lane);
    if (!tree) return;
    const runId = launchedRunId(event.result);
    if (event.isError && !runId) {
      // Blocked or failed before a run started: undo only what this call made.
      if (p.created && (await removeWorktree(tree)) === "removed") {
        if (p.branchCreated) await deleteUnusedBranch(tree);
        retire(tree);
      }
      return;
    }
    if (runId && !tree.runs.includes(runId)) tree.runs.push(runId);
    if (runId) tree.runCwds = { ...tree.runCwds, [runId]: p.cwd };
    const asyncDir = (event.result as { details?: { asyncDir?: unknown } } | undefined)?.details?.asyncDir;
    if (runId && typeof asyncDir === "string" && isAbsolute(asyncDir)) tree.asyncDirs = { ...tree.asyncDirs, [runId]: asyncDir };
    persist();
    // A terminal notification may precede the tool result; drain a root release that waited on it.
    if (tree.release && !isLive(tree)) await release(tree, tree.release);
  });

  pi.events.on("subagent:async-started", (data) => {
    const d = data as { id?: unknown; sessionId?: unknown } | null;
    if (typeof d?.id === "string" && d.sessionId === sessionKey) {
      live.add(d.id);
      unknown.delete(d.id);
    }
  });

  pi.events.on("subagent:async-complete", (data) => {
    const d = data as { runId?: unknown; id?: unknown } | null;
    const id = typeof d?.runId === "string" ? d.runId : typeof d?.id === "string" ? d.id : undefined;
    if (!id) return;
    const patchRun = patchRuns.get(id);
    if (patchRun) capturePatches(patchRun);
    live.delete(id);
    unknown.delete(id);
    for (const tree of [...trees.values()]) {
      if (tree.release && tree.runs.includes(id) && !isLive(tree)) void release(tree, tree.release);
    }
  });

  // Root integration may publish an exact run decision. No inference from a lane-return claim.
  pi.events.on(PATCH_DECISION_EVENT, (data) => {
    const d = data as { runId?: unknown; decision?: unknown } | null;
    const run = typeof d?.runId === "string" ? patchRuns.get(d.runId) : undefined;
    const dir = runDir();
    if (!dir || !run || (d?.decision !== "landed" && d?.decision !== "rejected")) return;
    // An explicit root decision also works after package pruning made source liveness unknown.
    // This grants future cleanup permission only; no original or durable patch is removed here.
    try {
      captureLanePatches(dir, run);
      decideLanePatches(dir, run.runId, d.decision);
    } catch (error) {
      warn(`patch decision failed for ${run.runId}: ${String(error)}`);
    }
  });

  pi.events.on(LOOP_CLOSEOUT_EVENT, (data) => {
    if (!runDir()) return;
    const d = data as { lines?: unknown; pending?: unknown } | null;
    const work = sweep()
      .then(async ({ line, recorded }) => {
        const suffix = await scratchTeardown(recorded);
        return suffix ? `${line}; ${suffix}` : line;
      })
      .then((line) => {
        if (line && Array.isArray(d?.lines)) (d.lines as string[]).push(line);
        try {
          if (line) lastCtx?.ui.notify(line, "info");
        } catch {
          // A notification must never trap the session.
        }
      });
    if (Array.isArray(d?.pending)) (d.pending as Promise<unknown>[]).push(work);
  });

  pi.on("session_shutdown", () => {
    clearPatchRpcReplies();
    // Quit/reload is not root release authority. Keep candidates and original run context resumable.
    for (const run of patchRuns.values()) capturePatches(run);
    if (patchRuns.size) persistPatches();
    persist();
  });
}
