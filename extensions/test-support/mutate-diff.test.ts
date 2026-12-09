import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  collectTestInputPaths,
  computeInputsDigest,
  filterIncrementalReport,
  mergeIncrementalReports,
  parseDiffLineRanges,
  runMutateDiff,
  spawnWorkerWithTimeout,
  toMutatePatterns,
} from "./mutate-diff.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

test("parseDiffLineRanges parses added/modified hunks, skips pure deletions and merges adjacent ranges", () => {
  const diff = [
    "diff --git a/extensions/loop-guard/rules.ts b/extensions/loop-guard/rules.ts",
    "index 1111111..2222222 100644",
    "--- a/extensions/loop-guard/rules.ts",
    "+++ b/extensions/loop-guard/rules.ts",
    "@@ -10,3 +10,0 @@",
    "@@ -20 +20 @@",
    "@@ -21,2 +21,3 @@",
    "@@ -100,2 +101,4 @@",
  ].join("\n");

  const ranges = parseDiffLineRanges(diff);
  assert.deepEqual(ranges, [
    { start: 20, end: 23 },
    { start: 101, end: 104 },
  ]);
  assert.deepEqual(toMutatePatterns("extensions/loop-guard/rules.ts", ranges), [
    "extensions/loop-guard/rules.ts:20-23",
    "extensions/loop-guard/rules.ts:101-104",
  ]);
  assert.deepEqual(parseDiffLineRanges(""), []);
});

test("filterIncrementalReport drops out-of-range mutants so unrelated diffs never pollute diff-scoped scores", () => {
  const report = {
    files: {
      "/abs/repo/extensions/loop-guard/rules.ts": {
        source: "abc",
        mutants: [
          { id: "1", mutatorName: "A", replacement: "x", location: { start: { line: 10, column: 1 }, end: { line: 10, column: 5 } } },
          { id: "2", mutatorName: "B", replacement: "y", location: { start: { line: 48, column: 1 }, end: { line: 50, column: 5 } } },
          { id: "3", mutatorName: "C", replacement: "z", location: { start: { line: 80, column: 1 }, end: { line: 85, column: 5 } } },
        ],
      },
    },
  };

  const filtered = filterIncrementalReport(report, "extensions/loop-guard/rules.ts", [{ start: 49, end: 52 }]);
  const entry = filtered.files?.["/abs/repo/extensions/loop-guard/rules.ts"];
  assert.deepEqual(
    entry?.mutants?.map((m) => m.id),
    ["2"],
  );
});

test("mergeIncrementalReports retains untouched mutants only when source matches", () => {
  const cache = {
    files: {
      "extensions/loop-guard/rules.ts": {
        source: "same",
        mutants: [
          { id: "1", mutatorName: "M1", replacement: "a", status: "Killed", location: { start: { line: 5, column: 1 }, end: { line: 5, column: 2 } } },
          { id: "2", mutatorName: "M2", replacement: "b", status: "Survived", location: { start: { line: 20, column: 1 }, end: { line: 20, column: 2 } } },
        ],
      },
    },
  };
  const latestSame = {
    files: {
      "extensions/loop-guard/rules.ts": {
        source: "same",
        mutants: [
          { id: "9", mutatorName: "M2", replacement: "b", status: "Killed", location: { start: { line: 20, column: 1 }, end: { line: 20, column: 2 } } },
        ],
      },
    },
  };

  const mergedSame = mergeIncrementalReports(cache, latestSame, "extensions/loop-guard/rules.ts");
  assert.deepEqual(
    mergedSame.files?.["extensions/loop-guard/rules.ts"]?.mutants?.map((m) => ({ mutatorName: m.mutatorName, status: m.status })),
    [
      { mutatorName: "M1", status: "Killed" },
      { mutatorName: "M2", status: "Killed" },
    ],
  );

  const latestChanged = {
    files: {
      "extensions/loop-guard/rules.ts": {
        source: "edited",
        mutants: [
          { id: "9", mutatorName: "M2", replacement: "b", status: "Killed", location: { start: { line: 20, column: 1 }, end: { line: 20, column: 2 } } },
        ],
      },
    },
  };
  const mergedChanged = mergeIncrementalReports(cache, latestChanged, "extensions/loop-guard/rules.ts");
  assert.equal(mergedChanged.files?.["extensions/loop-guard/rules.ts"]?.mutants?.length, 1);
});

test("computeInputsDigest changes when test or fixture input changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "mutate-diff-digest-"));
  try {
    writeFileSync(join(dir, "a.test.ts"), "assert(1);\n");
    const first = computeInputsDigest(dir, ["a.test.ts", "missing.json"]);
    writeFileSync(join(dir, "a.test.ts"), "assert(2);\n");
    const second = computeInputsDigest(dir, ["a.test.ts", "missing.json"]);
    assert.notEqual(first, second);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectTestInputPaths invalidates cache when imported modules or lockfile change, but excludes targetFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "mutate-diff-deps-"));
  try {
    mkdirSync(join(dir, "extensions/loop-guard"), { recursive: true });
    writeFileSync(join(dir, "stryker.config.json"), "{}");
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "package-lock.json"), "{\"lockfileVersion\":3}");
    writeFileSync(join(dir, "extensions/loop-guard/rules.ts"), "export const v = 1;\n");
    writeFileSync(join(dir, "extensions/loop-guard/subagent-view.ts"), "export const s = 1;\n");

    const config = { commandRunner: { command: "node --test extensions/loop-guard/rules.test.ts" } };
    const digest = () =>
      computeInputsDigest(
        dir,
        collectTestInputPaths(dir, config, "stryker.config.json", "extensions/loop-guard/rules.ts"),
      );

    const initial = digest();
    // Changing the mutation target itself is tracked by Stryker incremental source matching, not the non-target digest.
    writeFileSync(join(dir, "extensions/loop-guard/rules.ts"), "export const v = 2;\n");
    assert.equal(digest(), initial);

    // Changing an imported sibling helper invalidates the cache.
    writeFileSync(join(dir, "extensions/loop-guard/subagent-view.ts"), "export const s = 2;\n");
    const afterHelper = digest();
    assert.notEqual(afterHelper, initial);

    // Changing package-lock.json invalidates the cache.
    writeFileSync(join(dir, "package-lock.json"), "{\"lockfileVersion\":3,\"packages\":{}}");
    assert.notEqual(digest(), afterHelper);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runMutateDiff exits 0 cleanly on zero-mutant diff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mutate-diff-zero-"));
  try {
    mkdirSync(join(dir, "extensions", "loop-guard"), { recursive: true });
    writeFileSync(join(dir, "extensions", "loop-guard", "rules.ts"), "export const x = 1;\n");
    const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git(["init"]);
    git(["config", "user.email", "ci-test.invalid"]);
    git(["config", "user.name", "Test"]);
    git(["add", "."]);
    git(["commit", "-m", "init"]);

    const exitCode = await runMutateDiff(["--base", "HEAD", "--target", "extensions/loop-guard/rules.ts"], dir);
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "spawnWorkerWithTimeout forwards SIGINT to the detached worker group and waits for it to exit",
  { timeout: 15_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "mutate-diff-sigint-"));
    let childPid: number | undefined;
    try {
      const childPath = join(dir, "child.mjs");
      const parentPath = join(dir, "parent.mjs");
      const mutateDiffUrl = pathToFileURL(resolve(HERE, "mutate-diff.ts")).href;

      writeFileSync(
        childPath,
        [
          "process.stdout.write(`READY:${process.pid}\\n`);",
          "setInterval(() => {}, 60_000);",
        ].join("\n"),
      );

      writeFileSync(
        parentPath,
        [
          `import { spawnWorkerWithTimeout } from ${JSON.stringify(mutateDiffUrl)};`,
          `const result = await spawnWorkerWithTimeout(${JSON.stringify(childPath)}, ${JSON.stringify(dir)}, { configFile: "stryker.config.json", timeoutMs: 30_000 }, [], false, { workerArgs: [${JSON.stringify(childPath)}], graceMs: 200 });`,
          "process.exit(result.exitCode);",
        ].join("\n"),
      );

      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise, rejectPromise) => {
        const parent = spawn(process.execPath, [parentPath], {
          cwd: dir,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let signalled = false;

        parent.stdout.setEncoding("utf8");
        parent.stderr.setEncoding("utf8");
        parent.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        parent.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          const match = /^READY:(\d+)$/m.exec(stdout);
          if (match && !signalled) {
            signalled = true;
            childPid = Number(match[1]);
            parent.kill("SIGINT");
          }
        });
        parent.on("error", rejectPromise);
        parent.on("exit", (code, signal) => {
          parent.stdout.destroy();
          parent.stderr.destroy();
          if (!signalled) {
            rejectPromise(new Error(`Parent exited before child ready: code=${code} signal=${signal} stderr=${stderr}`));
            return;
          }
          resolvePromise({ code, signal });
        });
      });

      assert.equal(outcome.code, 130);
      assert.equal(outcome.signal, null);
      assert.ok(childPid !== undefined && childPid > 0, "expected child PID");
      const pid = childPid;
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "spawnWorkerWithTimeout removes signal listeners on normal exit and escalates stubborn workers to SIGKILL",
  { timeout: 15_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "mutate-diff-sigterm-"));
    let childPid: number | undefined;
    try {
      const quickChildPath = join(dir, "quick.mjs");
      writeFileSync(quickChildPath, "process.exit(0);\n");

      const sigintBefore = process.listenerCount("SIGINT");
      const sigtermBefore = process.listenerCount("SIGTERM");
      const quickResult = await spawnWorkerWithTimeout(
        quickChildPath,
        dir,
        { configFile: "stryker.config.json", timeoutMs: 10_000 },
        [],
        false,
        { workerArgs: [quickChildPath] },
      );
      assert.equal(quickResult.exitCode, 0);
      assert.equal(quickResult.timedOut, false);
      assert.equal(process.listenerCount("SIGINT"), sigintBefore);
      assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);

      const stubbornChildPath = join(dir, "stubborn.mjs");
      const parentPath = join(dir, "parent-term.mjs");
      const mutateDiffUrl = pathToFileURL(resolve(HERE, "mutate-diff.ts")).href;

      writeFileSync(
        stubbornChildPath,
        [
          "process.on('SIGTERM', () => {});",
          "process.stdout.write(`READY:${process.pid}\\n`);",
          "setInterval(() => {}, 60_000);",
        ].join("\n"),
      );

      writeFileSync(
        parentPath,
        [
          `import { spawnWorkerWithTimeout } from ${JSON.stringify(mutateDiffUrl)};`,
          `const result = await spawnWorkerWithTimeout(${JSON.stringify(stubbornChildPath)}, ${JSON.stringify(dir)}, { configFile: "stryker.config.json", timeoutMs: 30_000 }, [], false, { workerArgs: [${JSON.stringify(stubbornChildPath)}], graceMs: 150 });`,
          "process.exit(result.exitCode);",
        ].join("\n"),
      );

      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise, rejectPromise) => {
        const parent = spawn(process.execPath, [parentPath], {
          cwd: dir,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let signalled = false;

        parent.stdout.setEncoding("utf8");
        parent.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          const match = /^READY:(\d+)$/m.exec(stdout);
          if (match && !signalled) {
            signalled = true;
            childPid = Number(match[1]);
            parent.kill("SIGTERM");
          }
        });
        parent.on("error", rejectPromise);
        parent.on("exit", (code, signal) => {
          parent.stdout.destroy();
          parent.stderr.destroy();
          resolvePromise({ code, signal });
        });
      });

      assert.equal(outcome.code, 143);
      assert.equal(outcome.signal, null);
      assert.ok(childPid !== undefined && childPid > 0, "expected stubborn child PID");
      const pid = childPid;
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
