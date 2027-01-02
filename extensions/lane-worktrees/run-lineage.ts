// Verified session run-directory ownership, lineage and audit continuity across managed resumes.
// Fail closed on unrelated paths, symlinks, forked sessions and mismatched session ownership.
// These are fresh honest-mistake checks, not an OS sandbox against concurrent same-account races.

import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confinedRoot, type ObjectId } from "./identity.ts";

export const RUN_LINEAGE_CUSTOM_TYPE = "loop-pi-run-lineage";
export const SESSION_OWNER_FILE = "session-owner.json";

const OWNER_MAX_BYTES = 4096;
const AUDIT_MAX_BYTES = 16 * 1024 * 1024;
const PROTO_FILE = "loop-pi-proto";
const AUDIT_BEFORE_FILE = "audit-before.json";
const PUSH_LOG_FILE = "push-log.jsonl";

export interface RunOwnerRecord {
  v: 1;
  sessionId: string;
  runRoot: string;
}

export interface RunLineageEntry {
  v: 1;
  sessionId: string;
  runRoot: string;
  rootId: ObjectId;
}

export interface ClaimedRunRoot {
  sessionId: string;
  runRoot: string;
  rootId: ObjectId;
}

export interface PriorRunCandidate {
  runRoot: string;
  rootId?: ObjectId;
}

const recordedLineage = new WeakMap<object, Set<string>>();

function dirId(path: string): ObjectId {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`not a non-symlink directory: ${path}`);
  return { dev: st.dev, ino: st.ino };
}

function sameId(a: ObjectId, b: ObjectId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function isObjectId(value: unknown): value is ObjectId {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { dev, ino } = value as { dev?: unknown; ino?: unknown };
  return typeof dev === "number" && Number.isFinite(dev) && typeof ino === "number" && Number.isFinite(ino);
}

/** Read a bounded regular file without following symlinks; distinguishes ENOENT from invalid/unreadable. */
export function readTextNoFollow(
  path: string,
  maxBytes: number,
): { status: "present"; text: string } | { status: "missing" } | { status: "unreadable" } {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { status: "unreadable" };
    const buf = Buffer.alloc(st.size + 1);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    if (bytes !== st.size) return { status: "unreadable" };
    return { status: "present", text: buf.toString("utf8", 0, bytes) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "missing" };
    return { status: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isRegularFileNoFollow(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function writeAtomic(path: string, content: string): boolean {
  const temp = `${path}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    return true;
  } catch {
    return false;
  } finally {
    if (created) {
      try {
        unlinkSync(temp);
      } catch {
        // Already renamed.
      }
    }
  }
}

/** True when a session context was created by `--fork` (has a `parentSession` in its header). */
export function isForkedSession(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
  try {
    const header = ctx.sessionManager.getHeader?.();
    return typeof header?.parentSession === "string" && header.parentSession.length > 0;
  } catch {
    return false;
  }
}

/** Read and validate `<runRoot>/session-owner.json` without following symlinks. */
export function readRunOwner(
  runRoot: string,
): { status: "present"; owner: RunOwnerRecord } | { status: "missing" } | { status: "invalid" } {
  const read = readTextNoFollow(join(runRoot, SESSION_OWNER_FILE), OWNER_MAX_BYTES);
  if (read.status === "missing") return { status: "missing" };
  if (read.status === "unreadable") return { status: "invalid" };
  try {
    const parsed = JSON.parse(read.text) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.v !== 1 ||
      typeof parsed.sessionId !== "string" ||
      !parsed.sessionId ||
      parsed.runRoot !== runRoot
    ) {
      return { status: "invalid" };
    }
    return { status: "present", owner: { v: 1, sessionId: parsed.sessionId, runRoot } };
  } catch {
    return { status: "invalid" };
  }
}

/** Claim ownership of `runDir` for `sessionId` (or verify an existing matching claim). */
export function claimRunOwner(runDir: string | undefined, sessionId: string): ClaimedRunRoot | null {
  if (!runDir || !sessionId) return null;
  try {
    const runRoot = confinedRoot(runDir);
    const parent = dirname(runRoot);
    if (parent === runRoot) return null;
    dirId(parent);
    if (realpathSync(parent) !== parent) return null;
    const rootId = dirId(runRoot);
    const existing = readRunOwner(runRoot);
    if (existing.status === "present") {
      return existing.owner.sessionId === sessionId ? { sessionId, runRoot, rootId } : null;
    }
    if (existing.status === "invalid") return null;
    const record: RunOwnerRecord = { v: 1, sessionId, runRoot };
    const ownerPath = join(runRoot, SESSION_OWNER_FILE);
    try {
      const fd = openSync(ownerPath, "wx", 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify(record)}\n`);
      } finally {
        closeSync(fd);
      }
      return { sessionId, runRoot, rootId };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        const raced = readRunOwner(runRoot);
        return raced.status === "present" && raced.owner.sessionId === sessionId ? { sessionId, runRoot, rootId } : null;
      }
      return null;
    }
  } catch {
    return null;
  }
}

/** True when `candidateRoot` and `currentRunRoot` are non-symlink direct children of the exact same canonical non-symlink runs parent. */
export function isSameRunsParent(candidateRoot: string, currentRunRoot: string): boolean {
  try {
    if (!isAbsolute(candidateRoot) || !isAbsolute(currentRunRoot)) return false;
    if (confinedRoot(candidateRoot) !== candidateRoot) return false;
    if (confinedRoot(currentRunRoot) !== currentRunRoot) return false;
    const parentA = dirname(candidateRoot);
    const parentB = dirname(currentRunRoot);
    if (parentA !== parentB || parentA === candidateRoot) return false;
    dirId(parentA);
    return realpathSync(parentA) === parentA;
  } catch {
    return false;
  }
}

/** Verify that `candidateRoot` is an owned, confined prior (or current) run root for `sessionId`. */
export function verifyOwnedPriorRunRoot(opts: {
  candidateRoot: string;
  currentRunDir: string | undefined;
  sessionId: string;
  isFork: boolean;
  expectedRootId?: ObjectId;
}): boolean {
  if (opts.isFork || !opts.sessionId || !opts.currentRunDir || !isAbsolute(opts.candidateRoot)) return false;
  try {
    const currentRunRoot = confinedRoot(opts.currentRunDir);
    if (confinedRoot(opts.candidateRoot) !== opts.candidateRoot) return false;
    if (opts.expectedRootId && !sameId(dirId(opts.candidateRoot), opts.expectedRootId)) return false;
    if (opts.candidateRoot === currentRunRoot) {
      const owner = readRunOwner(opts.candidateRoot);
      return owner.status === "missing" || (owner.status === "present" && owner.owner.sessionId === opts.sessionId);
    }
    if (!isSameRunsParent(opts.candidateRoot, currentRunRoot)) return false;
    const owner = readRunOwner(opts.candidateRoot);
    return owner.status === "present" && owner.owner.sessionId === opts.sessionId;
  } catch {
    return false;
  }
}

/** Valid `loop-pi-run-lineage` entries from a session branch in chronological order. */
export function lineageEntries(branch: readonly unknown[]): RunLineageEntry[] {
  const out: RunLineageEntry[] = [];
  for (const raw of branch) {
    const entry = raw as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (!entry || entry.type !== "custom" || entry.customType !== RUN_LINEAGE_CUSTOM_TYPE) continue;
    const data = entry.data as Record<string, unknown> | null;
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      data.v !== 1 ||
      typeof data.sessionId !== "string" ||
      !data.sessionId ||
      typeof data.runRoot !== "string" ||
      !isAbsolute(data.runRoot) ||
      !isObjectId(data.rootId)
    ) {
      continue;
    }
    out.push({ v: 1, sessionId: data.sessionId, runRoot: data.runRoot, rootId: data.rootId });
  }
  return out;
}

/** Append a `loop-pi-run-lineage` entry once per `(sessionId, runRoot)` on the active branch. */
export function recordRunLineage(pi: ExtensionAPI, ctx: ExtensionContext, claimed: ClaimedRunRoot): void {
  const branch = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
  const existing = lineageEntries(branch);
  const last = existing.at(-1);
  if (last && last.sessionId === claimed.sessionId && last.runRoot === claimed.runRoot) return;
  const key = `${claimed.sessionId}\0${claimed.runRoot}`;
  let seen = recordedLineage.get(ctx.sessionManager);
  if (seen?.has(key)) return;
  if (!seen) {
    seen = new Set();
    recordedLineage.set(ctx.sessionManager, seen);
  }
  seen.add(key);
  try {
    const data: RunLineageEntry = { v: 1, sessionId: claimed.sessionId, runRoot: claimed.runRoot, rootId: claimed.rootId };
    pi.appendEntry(RUN_LINEAGE_CUSTOM_TYPE, data);
  } catch {
    // Lineage persistence is best effort.
  }
}

/** All verified, owned, confined prior run directories for this session in chronological order (oldest first). */
export function verifiedPriorRunDirs(opts: {
  branch: readonly unknown[];
  currentRunDir: string | undefined;
  sessionId: string;
  isFork: boolean;
  extraCandidates?: readonly PriorRunCandidate[];
}): string[] {
  if (opts.isFork || !opts.sessionId || !opts.currentRunDir) return [];
  let currentRunRoot: string;
  try {
    currentRunRoot = confinedRoot(opts.currentRunDir);
  } catch {
    return [];
  }
  const candidates: PriorRunCandidate[] = [];
  for (const entry of lineageEntries(opts.branch)) {
    if (entry.sessionId === opts.sessionId) candidates.push({ runRoot: entry.runRoot, rootId: entry.rootId });
  }
  for (const extra of opts.extraCandidates ?? []) candidates.push(extra);

  const verified: string[] = [];
  const seen = new Set<string>([currentRunRoot]);
  for (const candidate of candidates) {
    if (seen.has(candidate.runRoot)) continue;
    seen.add(candidate.runRoot);
    if (
      verifyOwnedPriorRunRoot({
        candidateRoot: candidate.runRoot,
        currentRunDir: opts.currentRunDir,
        sessionId: opts.sessionId,
        isFork: opts.isFork,
        expectedRootId: candidate.rootId,
      })
    ) {
      verified.push(candidate.runRoot);
    }
  }
  return verified;
}

interface AuditSnapshot {
  taken_at?: string;
  protocol?: number;
  /** The run authority's release grants as `loop-pi-audit freeze-grants` recorded them; only the audit reads inside. */
  release_grants?: unknown;
  repos: Record<string, unknown>;
}

function readAuditBefore(runRoot: string): AuditSnapshot | null {
  const read = readTextNoFollow(join(runRoot, AUDIT_BEFORE_FILE), AUDIT_MAX_BYTES);
  if (read.status !== "present") return null;
  try {
    const parsed = JSON.parse(read.text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!parsed.repos || typeof parsed.repos !== "object" || Array.isArray(parsed.repos)) return null;
    const out: AuditSnapshot = { repos: { ...(parsed.repos as Record<string, unknown>) } };
    if (typeof parsed.taken_at === "string") out.taken_at = parsed.taken_at;
    if (parsed.protocol === 2) out.protocol = 2;
    if (parsed.release_grants !== undefined) out.release_grants = parsed.release_grants;
    return out;
  } catch {
    return null;
  }
}

/**
 * Preserve audit continuity from verified prior run directories into `currentRunRoot`:
 * - `audit-before.json` keeps the earliest snapshot per repository, earliest `taken_at`,
 *   `protocol: 2` and the first frozen `release_grants`;
 * - `loop-pi-proto` is restored when any verified prior carried it (or `protocol: 2`);
 * - `push-log.jsonl` carries forward prior lines in chronological order without duplicating entries.
 * Never modifies any file in any prior run directory.
 */
export function syncAuditContinuity(currentRunRoot: string, priorRunDirs: readonly string[]): void {
  if (!priorRunDirs.length) return;
  try {
    if (confinedRoot(currentRunRoot) !== currentRunRoot) return;
  } catch {
    return;
  }

  // 1. Merge audit-before.json (earliest per-repo baseline wins across [...priorRunDirs, currentRunRoot]).
  const currentBefore = readAuditBefore(currentRunRoot);
  const mergedRepos: Record<string, unknown> = {};
  let earliestTakenAt: string | undefined;
  let releaseGrants: unknown;
  let hasProto = isRegularFileNoFollow(join(currentRunRoot, PROTO_FILE)) || currentBefore?.protocol === 2;
  let sawAnyBefore = false;
  let changedBefore = false;

  for (const prior of priorRunDirs) {
    if (isRegularFileNoFollow(join(prior, PROTO_FILE))) hasProto = true;
    const snap = readAuditBefore(prior);
    if (!snap) continue;
    sawAnyBefore = true;
    if (snap.protocol === 2) hasProto = true;
    releaseGrants ??= snap.release_grants;
    if (snap.taken_at && (!earliestTakenAt || snap.taken_at < earliestTakenAt)) earliestTakenAt = snap.taken_at;
    for (const [repo, entry] of Object.entries(snap.repos)) {
      if (!(repo in mergedRepos)) mergedRepos[repo] = entry;
    }
  }

  if (sawAnyBefore) {
    releaseGrants ??= currentBefore?.release_grants;
    if (currentBefore) {
      if (currentBefore.taken_at && (!earliestTakenAt || currentBefore.taken_at < earliestTakenAt)) {
        earliestTakenAt = currentBefore.taken_at;
      }
      for (const [repo, entry] of Object.entries(currentBefore.repos)) {
        if (!(repo in mergedRepos)) mergedRepos[repo] = entry;
      }
    }
    const next: AuditSnapshot = {
      ...(earliestTakenAt ? { taken_at: earliestTakenAt } : {}),
      ...(hasProto ? { protocol: 2 } : {}),
      ...(releaseGrants !== undefined ? { release_grants: releaseGrants } : {}),
      repos: mergedRepos,
    };
    const encoded = `${JSON.stringify(next, null, 2)}\n`;
    const currentEncoded = currentBefore ? `${JSON.stringify(currentBefore, null, 2)}\n` : null;
    if (encoded !== currentEncoded) changedBefore = true;
    if (changedBefore) writeAtomic(join(currentRunRoot, AUDIT_BEFORE_FILE), encoded);
  }

  // 2. Restore loop-pi-proto if any verified prior carried protocol evidence.
  if (hasProto && !isRegularFileNoFollow(join(currentRunRoot, PROTO_FILE))) {
    const protoPath = join(currentRunRoot, PROTO_FILE);
    try {
      const fd = openSync(protoPath, "wx", 0o600);
      try {
        writeFileSync(fd, "2\n");
      } finally {
        closeSync(fd);
      }
    } catch {
      // Already created or unwritable.
    }
  }

  // 3. Carry forward push-log.jsonl lines in chronological order without duplication.
  const orderedLines: string[] = [];
  const seenLines = new Set<string>();
  let sawPriorPush = false;
  const collect = (dir: string, isPrior: boolean) => {
    const read = readTextNoFollow(join(dir, PUSH_LOG_FILE), AUDIT_MAX_BYTES);
    if (read.status !== "present") return;
    for (const raw of read.text.split("\n")) {
      const line = raw.trim();
      if (!line || seenLines.has(line)) continue;
      seenLines.add(line);
      orderedLines.push(line);
      if (isPrior) sawPriorPush = true;
    }
  };
  for (const prior of priorRunDirs) collect(prior, true);
  if (sawPriorPush) {
    const beforeCurrentCount = orderedLines.length;
    const currentRead = readTextNoFollow(join(currentRunRoot, PUSH_LOG_FILE), AUDIT_MAX_BYTES);
    const currentLines = currentRead.status === "present" ? currentRead.text.split("\n").map((l) => l.trim()).filter(Boolean) : [];
    collect(currentRunRoot, false);
    const needsWrite =
      currentRead.status === "missing" ||
      orderedLines.length !== currentLines.length ||
      orderedLines.some((line, index) => currentLines[index] !== line);
    if (beforeCurrentCount > 0 && needsWrite && currentRead.status !== "unreadable") {
      writeAtomic(join(currentRunRoot, PUSH_LOG_FILE), `${orderedLines.join("\n")}\n`);
    }
  }
}
