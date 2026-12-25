// Shared RPC test harness for extensions. Not itself a test file (no .test.ts suffix),
// so `node --test` does not try to run it directly.
//
// Drives the pinned pi CLI in `--mode rpc` over stdin/stdout JSONL (docs/rpc.md), with the
// scripted `faux` provider (extensions/test-support/faux-extension.ts) standing in for a live
// model, per SEAMS.md's test harness contract. Every session uses fresh mkdtemp directories,
// offline mode, version-check and telemetry off, and `hermeticPiEnv` so ~/.pi is never touched.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticPiEnv } from "./hermetic-env.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CLI_PATH = join(HERE, "..", "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
export const FAUX_EXTENSION = join(HERE, "faux-extension.ts");
export const PI_SUBAGENTS_PACKAGE_DIR = join(HERE, "..", "..", "node_modules", "pi-subagents");

export interface FauxRule {
  match: string;
  once?: boolean;
  text?: string;
  thinking?: string;
  toolCalls?: { name: string; args: Record<string, unknown> }[];
  stopReason?: "stop" | "toolUse" | "error" | "length";
  errorMessage?: string;
  delayMs?: number;
  /** Never answer: the request stays open until it is aborted. */
  hang?: boolean;
}

export interface RpcEvent {
  type: string;
  [key: string]: unknown;
}

const cleanupDirs: string[] = [];
const liveChildren: Set<ChildProcessWithoutNullStreams> = new Set();

export function freshDir(prefix = "pi-rpc-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

export function writeFauxScript(rules: FauxRule[], prefix = "pi-faux-"): string {
  const dir = freshDir(prefix);
  const path = join(dir, "script.json");
  writeFileSync(path, JSON.stringify({ rules }));
  return path;
}

const detachedFixtures = new Map<string, number>();

// Register before sending a launch: missing startup metadata is uncertainty, not an empty run set.
export function expectDetachedRuns(root: string, count: number): void {
  detachedFixtures.set(root, count);
}

export async function waitForDetachedWriters(root: string, count: number, timeoutMs = 30_000): Promise<void> {
  const { readProcessTerminalCandidate, readProcessTerminal } = await import(
    new URL("../../node_modules/pi-subagents/src/runs/background/process-terminal.js", import.meta.url).href
  );
  const { inspectSessionLease } = await import(
    new URL("../../node_modules/pi-subagents/src/runs/shared/session-lease.js", import.meta.url).href
  );
  let diagnostic = "startup metadata missing";
  try {
    await waitForCondition(() => {
      try {
        const runsDir = join(root, "async-subagent-runs");
        const runs = readdirSync(runsDir, { withFileTypes: true }).filter(
          (entry) => entry.isDirectory() && ![".active-runs", ".terminal-runs"].includes(entry.name),
        );
        if (runs.length !== count) {
          diagnostic = `expected ${count} runs, found ${runs.length}`;
          return;
        }
        for (const run of runs) {
          const dir = join(runsDir, run.name);
          const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
          const receipt = readProcessTerminalCandidate(dir);
          const proof = readProcessTerminal(dir, {
            runId: run.name,
            runnerProcessInstanceId: receipt?.runnerProcessInstanceId,
          });
          const expected = receipt?.expectedWriters;
          const entries = Object.entries(expected ?? {}) as [string, number][];
          const writers = Object.values(receipt?.writers ?? {}).flat() as Array<{ processTree: { state: string } }>;
          if (
            status.runId !== run.name ||
            !receipt ||
            receipt.runId !== run.name ||
            receipt.runnerProcessInstanceId !== status.processTerminal?.runnerProcessInstanceId ||
            !["complete", "completed", "failed", "stopped", "paused"].includes(status.state) ||
            !proof ||
            !(
              ["pending", "observed"].includes(proof.state) ||
              (proof.state === "unknown" && proof.reason === "observer-unavailable")
            ) ||
            !entries.length ||
            entries.some(([index, n]) => receipt.writers[index]?.length !== n) ||
            Object.keys(receipt.writers).some((index) => !(index in expected)) ||
            writers.some((writer) => writer.processTree.state !== "observed") ||
            (receipt.revivalLeaseToken && receipt.revivalLeaseReleaseAcknowledged !== true) ||
            (receipt.sessionFile && inspectSessionLease(receipt.sessionFile, join(root, "session-leases")).state !== "free")
          ) {
            diagnostic = `${run.name}: terminal writer receipt incomplete`;
            return;
          }
          // In-process native sessions have expectedWriters=0: their only OS writer is the runner.
          // With a dead root the overall proof may stay pending, or read unknown/observer-unavailable once
          // another Pi reconciles the run (pi-subagents 0.89.2), so require its validated candidate,
          // terminal status, all external writer closures, free session lease AND runner absence.
          // Numeric PID absence is exit evidence only. Never use status metadata to signal a process.
          if (!Number.isInteger(status.pid) || status.pid <= 1) {
            diagnostic = `${run.name}: runner identity missing`;
            return;
          }
          try {
            process.kill(status.pid, 0);
            diagnostic = `${run.name}: runner has not exited`;
            return;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        return true;
      } catch (error) {
        diagnostic = String(error);
        return;
      }
    }, timeoutMs, 50);
  } catch {
    throw new Error(`retaining fixture directories: detached writer quiescence unknown (${diagnostic})`);
  }
}

export async function cleanupAllAfterExit(timeoutMs = 30_000): Promise<void> {
  await Promise.all(
    [...liveChildren].map(
      (child) =>
        new Promise<void>((resolve, reject) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            child.off("exit", exited);
            reject(new Error("fixture child did not exit before cleanup"));
          }, 10_000);
          const exited = () => {
            clearTimeout(timer);
            resolve();
          };
          child.once("exit", exited);
          child.kill("SIGKILL");
        }),
    ),
  );
  await Promise.all([...detachedFixtures].map(([root, count]) => waitForDetachedWriters(root, count, timeoutMs)));
  detachedFixtures.clear();
  cleanupAll();
}

export function cleanupAll(): void {
  if (detachedFixtures.size || [...liveChildren].some((child) => child.exitCode === null && child.signalCode === null)) {
    throw new Error("retaining fixture directories: writers require asynchronous cleanup");
  }
  for (const child of liveChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  liveChildren.clear();
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export interface PiRpcSession {
  child: ChildProcessWithoutNullStreams;
  events: RpcEvent[];
  send(command: Record<string, unknown>): void;
  waitFor(predicate: (event: RpcEvent) => boolean, timeoutMs?: number): Promise<RpcEvent>;
  waitForResponse(id: string, timeoutMs?: number): Promise<RpcEvent>;
  close(): Promise<void>;
  stderr: string[];
}

export interface StartPiRpcOptions {
  extensions: string[];
  fauxScriptPath: string;
  agentDir: string;
  subagentTempRoot: string;
  cwd: string;
  /** Extra CLI args appended after the standard set (e.g. `--exclude-tools subagents_enable`). */
  extraArgs?: string[];
  /** Default: --no-session. Pass [] to let pi create a real session file (needed for children). */
  sessionArgs?: string[];
  /** Extra environment. Caller run/agent/session/child state is scrubbed by `hermeticPiEnv`;
   *  only values supplied here (or explicit overrides) are passed through. */
  env?: Record<string, string | undefined>;
  defaultWaitTimeoutMs?: number;
  label?: string;
  cliPath?: string;
}

export function startPiRpc(opts: StartPiRpcOptions): PiRpcSession {
  const defaultWaitTimeoutMs = opts.defaultWaitTimeoutMs ?? 20_000;
  const label = opts.label ?? "pi-rpc";
  const cliPath = opts.cliPath ?? CLI_PATH;
  const extensionArgs = opts.extensions.flatMap((path) => ["--extension", path]);
  const args = [
    "--mode",
    "rpc",
    ...(opts.sessionArgs ?? ["--no-session"]),
    "--provider",
    "faux",
    "--model",
    "faux-1",
    ...extensionArgs,
    ...(opts.extraArgs ?? []),
  ];
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: opts.cwd,
    env: hermeticPiEnv({
      PI_CODING_AGENT_DIR: opts.agentDir,
      PI_SUBAGENTS_TEMP_ROOT: opts.subagentTempRoot,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      LOOP_PI_FAUX_SCRIPT: opts.fauxScriptPath,
      ...opts.env,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  liveChildren.add(child);

  const events: RpcEvent[] = [];
  const waiters: { predicate: (e: RpcEvent) => boolean; resolve: (e: RpcEvent) => void }[] = [];
  const stderrLines: string[] = [];

  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let record: RpcEvent;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      events.push(record);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(record)) {
          const [waiter] = waiters.splice(i, 1);
          waiter.resolve(record);
        }
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrLines.push(chunk.toString("utf8"));
  });

  function waitFor(predicate: (event: RpcEvent) => boolean, timeoutMs = defaultWaitTimeoutMs): Promise<RpcEvent> {
    const already = events.find(predicate);
    if (already) return Promise.resolve(already);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolveWrapped);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`${label}: timed out after ${timeoutMs}ms waiting for an event; stderr:\n${stderrLines.join("")}`));
      }, timeoutMs);
      const resolveWrapped = (e: RpcEvent) => {
        clearTimeout(timer);
        resolve(e);
      };
      waiters.push({ predicate, resolve: resolveWrapped });
    });
  }

  function send(command: Record<string, unknown>): void {
    child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  function waitForResponse(id: string, timeoutMs = defaultWaitTimeoutMs): Promise<RpcEvent> {
    return waitFor((e) => e.type === "response" && e.id === id, timeoutMs);
  }

  function close(): Promise<void> {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        liveChildren.delete(child);
        resolve();
        return;
      }
      child.once("exit", () => {
        liveChildren.delete(child);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 5_000).unref();
    });
  }

  return { child, events, send, waitFor, waitForResponse, close, stderr: stderrLines };
}

/** Poll the filesystem until `poll` returns a defined value, or time out. */
export async function waitForCondition<T>(
  poll: () => T | undefined,
  timeoutMs = 20_000,
  intervalMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = poll();
    if (result !== undefined) return result;
    if (Date.now() > deadline) throw new Error(`pi-rpc: timed out after ${timeoutMs}ms polling for a condition`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
