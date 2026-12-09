// Diff-scoped Stryker mutation runner for extensions/loop-guard/rules.ts.
// Parses unified diff hunks against a git base ref (default: origin/main), runs Stryker
// with incremental caching and a <90s wall-clock timeout, and passes cleanly on 0-mutant diffs.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Stryker } from "@stryker-mutator/core";

export const DEFAULT_BASE_REF = "origin/main";
export const DEFAULT_TARGET_FILE = "extensions/loop-guard/rules.ts";
export const DEFAULT_CONFIG_FILE = "stryker.config.json";
export const DEFAULT_TIMEOUT_MS = 85_000;

const CACHE_FILE_RELATIVE = "reports/stryker-incremental-cache.json";
const META_FILE_RELATIVE = "reports/stryker-incremental-meta.json";

export interface LineRange {
  start: number;
  end: number;
}

interface MutantPosition {
  line: number;
  column: number;
}

interface MutantLocation {
  start: MutantPosition;
  end: MutantPosition;
}

export interface StoredMutant {
  id?: string;
  mutatorName?: string;
  replacement?: string;
  location?: MutantLocation;
  status?: string;
  [key: string]: unknown;
}

export interface IncrementalFileEntry {
  source?: string;
  mutants?: StoredMutant[];
  [key: string]: unknown;
}

export interface IncrementalReport {
  files?: Record<string, IncrementalFileEntry>;
  [key: string]: unknown;
}

interface StrykerConfigSubset {
  commandRunner?: { command?: string };
  incrementalFile?: string;
  mutate?: string[];
}

interface IncrementalMeta {
  inputsDigest: string;
}

interface CliOptions {
  baseRef: string;
  targetFile: string;
  configFile: string;
  timeoutMs: number;
  force: boolean;
  worker: boolean;
  mutatePatterns: string[];
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;

/** Parse added/modified 1-based inclusive line ranges from `git diff -U0` output. */
export function parseDiffLineRanges(diffText: string): LineRange[] {
  const raw: LineRange[] = [];
  for (const match of diffText.matchAll(HUNK_HEADER_RE)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(count) || count <= 0 || start <= 0) continue;
    raw.push({ start, end: start + count - 1 });
  }
  if (raw.length === 0) return [];
  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineRange[] = [{ ...raw[0] }];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = raw[i];
    if (curr.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

/** Format line ranges as Stryker `--mutate` range patterns (`file:start-end`). */
export function toMutatePatterns(targetFile: string, ranges: readonly LineRange[]): string[] {
  return ranges.map((r) => `${targetFile}:${r.start}-${r.end}`);
}

/** True when a 1-based Stryker mutant location overlaps any diff line range. */
export function mutantOverlapsRanges(location: MutantLocation | undefined, ranges: readonly LineRange[]): boolean {
  if (!location) return false;
  const startLine = location.start.line;
  const endLine = location.end.line;
  return ranges.some((r) => startLine <= r.end && endLine >= r.start);
}

function normalizeKey(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function findFileEntry(
  files: Record<string, IncrementalFileEntry>,
  targetFile: string,
): [string, IncrementalFileEntry] | undefined {
  const normTarget = normalizeKey(targetFile);
  for (const [key, entry] of Object.entries(files)) {
    const normKey = normalizeKey(key);
    if (normKey === normTarget || normKey.endsWith(`/${normTarget}`)) {
      return [key, entry];
    }
  }
  return undefined;
}

/** Return a copy of `report` keeping only cached mutants for `targetFile` within `ranges`. */
export function filterIncrementalReport(
  report: IncrementalReport,
  targetFile: string,
  ranges: readonly LineRange[],
): IncrementalReport {
  const files = report.files ?? {};
  const found = findFileEntry(files, targetFile);
  if (!found) return { ...report, files: {} };
  const [key, entry] = found;
  const filteredMutants = (entry.mutants ?? []).filter((m) => mutantOverlapsRanges(m.location, ranges));
  return {
    ...report,
    files: {
      [key]: {
        ...entry,
        mutants: filteredMutants,
      },
    },
  };
}

function mutantIdentity(mutant: StoredMutant): string {
  const s = mutant.location?.start;
  const e = mutant.location?.end;
  return `${mutant.mutatorName ?? ""}|${mutant.replacement ?? ""}|${s?.line ?? 0}:${s?.column ?? 0}-${e?.line ?? 0}:${e?.column ?? 0}`;
}

/** Merge `latest` into `cache` for `targetFile` when both share the same file source snapshot. */
export function mergeIncrementalReports(
  cache: IncrementalReport | undefined,
  latest: IncrementalReport,
  targetFile: string,
): IncrementalReport {
  if (!cache?.files) return latest;
  const latestFound = findFileEntry(latest.files ?? {}, targetFile);
  const cacheFound = findFileEntry(cache.files, targetFile);
  if (!latestFound || !cacheFound) return latest;
  const [latestKey, latestEntry] = latestFound;
  const [, cacheEntry] = cacheFound;
  if (!latestEntry.source || cacheEntry.source !== latestEntry.source) {
    return latest;
  }
  const byId = new Map<string, StoredMutant>();
  for (const m of cacheEntry.mutants ?? []) byId.set(mutantIdentity(m), m);
  for (const m of latestEntry.mutants ?? []) byId.set(mutantIdentity(m), m);
  return {
    ...latest,
    files: {
      [latestKey]: {
        ...latestEntry,
        mutants: [...byId.values()],
      },
    },
  };
}

/** Compute a sha256 digest over test, fixture and config inputs that invalidate cached results. */
export function computeInputsDigest(cwd: string, relativePaths: readonly string[]): string {
  const hash = createHash("sha256");
  const sorted = [...new Set(relativePaths)].sort();
  for (const rel of sorted) {
    hash.update(rel);
    hash.update("\0");
    const abs = resolve(cwd, rel);
    if (existsSync(abs)) {
      hash.update(readFileSync(abs));
    } else {
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

function walkDirFiles(cwd: string, dirRel: string, out: string[]): void {
  const absDir = resolve(cwd, dirRel);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const childAbs = join(absDir, entry.name);
    const childRel = relative(cwd, childAbs).split("\\").join("/");
    if (entry.isDirectory()) {
      walkDirFiles(cwd, childRel, out);
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
}

export function collectTestInputPaths(
  cwd: string,
  config: StrykerConfigSubset,
  configFile: string,
  targetFile: string = DEFAULT_TARGET_FILE,
): string[] {
  const normalizedTarget = targetFile.replace(/^\.\//, "").split("\\").join("/");
  const paths = [configFile, "package.json", "package-lock.json"];
  walkDirFiles(cwd, "extensions", paths);
  const cmd = config.commandRunner?.command ?? "";
  for (const token of cmd.split(/\s+/)) {
    if (token.endsWith(".ts") || token.endsWith(".mts") || token.endsWith(".js")) {
      paths.push(token.replace(/^\.\//, ""));
    }
  }
  return [...new Set(paths.map((p) => p.replace(/^\.\//, "").split("\\").join("/")))].filter(
    (p) => p !== normalizedTarget,
  );
}

export function resolveDiffBase(cwd: string, baseRef: string): string {
  try {
    return execFileSync("git", ["merge-base", baseRef, "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return execFileSync("git", ["rev-parse", "--verify", baseRef], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
}

export function diffTargetFile(cwd: string, baseCommit: string, targetFile: string): string {
  return execFileSync("git", ["diff", "-U0", "--no-color", baseCommit, "--", targetFile], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function parseArgs(argv: readonly string[]): CliOptions {
  let baseRef = DEFAULT_BASE_REF;
  let targetFile = DEFAULT_TARGET_FILE;
  let configFile = DEFAULT_CONFIG_FILE;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let force = false;
  let worker = false;
  const mutatePatterns: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base" && argv[i + 1]) baseRef = argv[++i];
    else if (arg === "--target" && argv[i + 1]) targetFile = argv[++i];
    else if (arg === "--config" && argv[i + 1]) configFile = argv[++i];
    else if (arg === "--timeout-ms" && argv[i + 1]) timeoutMs = Number(argv[++i]);
    else if (arg === "--force") force = true;
    else if (arg === "--worker") worker = true;
    else if (arg === "--mutate" && argv[i + 1]) mutatePatterns.push(argv[++i]);
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid --timeout-ms value: ${timeoutMs}`);
  }
  return { baseRef, targetFile, configFile, timeoutMs, force, worker, mutatePatterns };
}

async function runStrykerWorker(opts: CliOptions): Promise<number> {
  const stryker = new Stryker({
    configFile: opts.configFile,
    mutate: opts.mutatePatterns,
    incremental: true,
    force: opts.force,
  });
  await stryker.runMutationTest();
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

function readJsonIfPresent<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export interface WorkerResult {
  exitCode: number;
  timedOut: boolean;
  signal?: NodeJS.Signals;
}

export interface SpawnWorkerOptions {
  workerArgs?: readonly string[];
  graceMs?: number;
}

export async function spawnWorkerWithTimeout(
  scriptPath: string,
  cwd: string,
  opts: Pick<CliOptions, "configFile" | "timeoutMs">,
  patterns: readonly string[],
  force: boolean,
  spawnOpts?: SpawnWorkerOptions,
): Promise<WorkerResult> {
  const preloadPath = resolve(cwd, "extensions/test-support/hermetic-preload.ts");
  const defaultArgs = [
    ...(existsSync(preloadPath) ? ["--import", preloadPath] : []),
    scriptPath,
    "--worker",
    "--config",
    opts.configFile,
    ...(force ? ["--force"] : []),
    ...patterns.flatMap((p) => ["--mutate", p]),
  ];
  const workerArgs = spawnOpts?.workerArgs ?? defaultArgs;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [...workerArgs], {
      cwd,
      stdio: "inherit",
      detached: true,
    });
    const graceMs = spawnOpts?.graceMs ?? 1_000;
    let timedOut = false;
    let cancelledBy: NodeJS.Signals | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let terminating = false;

    const signalWorkerGroup = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Process already exited.
        }
      }
    };

    const terminateWorker = (): void => {
      if (terminating) return;
      terminating = true;
      signalWorkerGroup("SIGTERM");
      forceKillTimer = setTimeout(() => {
        signalWorkerGroup("SIGKILL");
      }, graceMs);
    };

    const onSigint = (): void => {
      cancelledBy ??= "SIGINT";
      terminateWorker();
    };
    const onSigterm = (): void => {
      cancelledBy ??= "SIGTERM";
      terminateWorker();
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    const cleanup = (): void => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateWorker();
    }, opts.timeoutMs);

    child.on("error", (err) => {
      cleanup();
      rejectPromise(err);
    });

    child.on("close", (code) => {
      cleanup();
      if (cancelledBy !== undefined) {
        const signalCode = cancelledBy === "SIGINT" ? 130 : 143;
        resolvePromise({ exitCode: signalCode, timedOut: false, signal: cancelledBy });
        return;
      }
      resolvePromise({ exitCode: code ?? 1, timedOut });
    });
  });
}

export async function runMutateDiff(argv: readonly string[], cwd = process.cwd()): Promise<number> {
  const opts = parseArgs(argv);
  if (opts.worker) {
    return runStrykerWorker(opts);
  }

  const baseCommit = resolveDiffBase(cwd, opts.baseRef);
  const diffText = diffTargetFile(cwd, baseCommit, opts.targetFile);
  const ranges = parseDiffLineRanges(diffText);
  if (ranges.length === 0) {
    process.stdout.write(`mutate-diff: no changed lines in ${opts.targetFile} since ${opts.baseRef}; 0 mutants to test.\n`);
    return 0;
  }

  const patterns = toMutatePatterns(opts.targetFile, ranges);
  process.stdout.write(`mutate-diff: ${opts.targetFile} changed ranges vs ${opts.baseRef}: ${patterns.join(", ")}\n`);

  const configAbs = resolve(cwd, opts.configFile);
  const config = JSON.parse(readFileSync(configAbs, "utf8")) as StrykerConfigSubset;
  const incrementalFileAbs = resolve(cwd, config.incrementalFile ?? "reports/stryker-incremental.json");
  const cacheFileAbs = resolve(cwd, CACHE_FILE_RELATIVE);
  const metaFileAbs = resolve(cwd, META_FILE_RELATIVE);

  const inputsDigest = computeInputsDigest(cwd, collectTestInputPaths(cwd, config, opts.configFile, opts.targetFile));
  const prevMeta = readJsonIfPresent<IncrementalMeta>(metaFileAbs);
  const inputsChanged = prevMeta?.inputsDigest !== inputsDigest;
  const force = opts.force || inputsChanged;

  mkdirSync(dirname(incrementalFileAbs), { recursive: true });
  const cacheReport = readJsonIfPresent<IncrementalReport>(cacheFileAbs);
  if (cacheReport && !force) {
    const scoped = filterIncrementalReport(cacheReport, opts.targetFile, ranges);
    writeFileSync(incrementalFileAbs, JSON.stringify(scoped, null, 2), "utf8");
  } else if (existsSync(incrementalFileAbs)) {
    rmSync(incrementalFileAbs, { force: true });
  }

  const selfPath = fileURLToPath(import.meta.url);
  const { exitCode, timedOut, signal } = await spawnWorkerWithTimeout(selfPath, cwd, opts, patterns, force);

  if (signal) {
    rmSync(resolve(cwd, ".stryker-tmp"), { recursive: true, force: true });
    return exitCode;
  }

  if (timedOut) {
    rmSync(resolve(cwd, ".stryker-tmp"), { recursive: true, force: true });
    process.stderr.write(`mutate-diff: timed out after ${opts.timeoutMs}ms\n`);
    return 124;
  }

  const latestReport = readJsonIfPresent<IncrementalReport>(incrementalFileAbs);
  if (latestReport) {
    const merged = mergeIncrementalReports(force ? undefined : cacheReport, latestReport, opts.targetFile);
    mkdirSync(dirname(cacheFileAbs), { recursive: true });
    writeFileSync(cacheFileAbs, JSON.stringify(merged, null, 2), "utf8");
    writeFileSync(metaFileAbs, JSON.stringify({ inputsDigest } satisfies IncrementalMeta, null, 2), "utf8");
  }

  return exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runMutateDiff(process.argv.slice(2));
  process.exit(code);
}
