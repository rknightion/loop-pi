import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  computeInputsDigest,
  filterIncrementalReport,
  mergeIncrementalReports,
  parseDiffLineRanges,
  runMutateDiff,
  toMutatePatterns,
} from "./mutate-diff.ts";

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
