// Exercise the live completion listener and real state CLI, not just the pure parser.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { laneReturnError } from "./return-validation.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import loopState from "./index.ts";

scrubCallerProcessEnv();
import { parseLaneReturn } from "./core.ts";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

test("live v3 returns validate patch evidence and complete exit without restricting honest return forms", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "return-validation-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const bin = fileURLToPath(new URL("../../bin/loop-state", import.meta.url));
  const log = join(dir, "state-fixture.jsonl");
  const patch = join(dir, "candidate.patch");
  writeFileSync(patch, "fixture patch\n");
  mkdirSync(join(dir, "bin"));
  symlinkSync(bin, join(dir, "bin", "loop-state"));
  process.env.PI_CODING_AGENT_DIR = dir;
  const handlers = new Map<string, any>();
  const bus = new Map<string, any[]>();
  const notes: string[] = [];
  const entries: any[] = [];
  const ctx = { cwd: dir, ui: { notify: (s: string) => notes.push(s) }, sessionManager: {
    getBranch: () => entries, getSessionId: () => "fixture-session", getSessionFile: () => "/fixture/session.jsonl",
  } };
  loopState({
    on: (name: string, fn: any) => handlers.set(name, fn),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendMessage: () => undefined,
    events: {
      on: (name: string, fn: any) => { bus.set(name, [...(bus.get(name) ?? []), fn]); return () => undefined; },
      emit: (name: string, data: unknown) => { for (const fn of bus.get(name) ?? []) fn(data); },
    },
  } as any);
  bus.set("loop-continuation:query-launch", [(d: any) => d.reply({ reportPath: join(dir, "closeout-fixture.md") })]);
  // The state CLI may still be appending, so read only the lines that are complete.
  const rows = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).filter(Boolean).map(s => JSON.parse(s)) : [];
  try {
    handlers.get("session_start")({}, ctx);
    const cases = [
      { name: "missing", extra: { patch: join(dir, "missing.patch") }, status: "failed", diagnostic: /patch.*(read|ENOENT)/i },
      { name: "directory", extra: { patch: dir }, status: "failed", diagnostic: /patch.*regular/i },
      { name: "hash", extra: { patch_sha256: "b".repeat(64) }, status: "failed", diagnostic: /patch_sha256.*mismatch/i },
      { name: "missing-hash", extra: { patch_sha256: null }, status: "failed", diagnostic: /patch_sha256/i },
      { name: "exit", extra: { exit: 7, landed: true, sha: "c".repeat(40) }, status: "failed", diagnostic: /exit.*7/i },
      ...["7", "0", true, false, { code: 7 }, [7], 1.5].map(exit => ({
        name: `malformed-exit-${JSON.stringify(exit)}`, extra: { exit, landed: true, sha: "d".repeat(40) }, status: "failed", diagnostic: /exit.*integer/i,
      })),
      { name: "valid", extra: {}, status: "complete" },
      { name: "omitted-exit", extra: { exit: undefined }, status: "complete" },
      { name: "legacy", extra: { v: undefined, exit: "7", patch: "/missing/legacy.patch" }, status: "complete" },
      { name: "v2", extra: { v: 2, exit: "7", patch: "/missing/v2.patch" }, status: "complete" },
      { name: "partial", extra: { status: "partial", exit: 1 }, status: "partial" },
      { name: "blocked", extra: { status: "blocked", patch: null, patch_sha256: null, exit: null }, status: "blocked" },
      { name: "reviewer", extra: { patch: null, patch_sha256: null, exit: null }, status: "complete" },
      { name: "scout", extra: { patch: null, patch_sha256: null, exit: 0 }, status: "complete" },
      { name: "worker", extra: { patch: undefined, patch_sha256: undefined, sha: "d".repeat(40), status: "candidate", exit: null }, status: "candidate" },
      { name: "senior", extra: { patch: undefined, patch_sha256: undefined, sha: "a".repeat(40) }, status: "complete" },
      { name: "composer", extra: { patch: undefined, patch_sha256: undefined, sha: "b".repeat(40) }, status: "complete" },
      { name: "short-sha", extra: { patch: undefined, patch_sha256: undefined, sha: "b".repeat(12) }, status: "failed", diagnostic: /sha.*full commit/i },
      ...["status line", "", { status: "Done", ticks: [1, 2] }, undefined].map((tracker, i) => ({
        name: `tracker-${i}`, extra: { tracker }, status: "complete", diagnostic: undefined })),
      ...[7, 0, true, false, null, [1], ["done"], []].map(tracker => ({
        name: `malformed-tracker-${JSON.stringify(tracker)}`, extra: { tracker, landed: true, sha: "e".repeat(40) }, status: "failed", diagnostic: /tracker must be a string or an object/i,
      })),
      { name: "tracker-on-sha-return", extra: { patch: undefined, patch_sha256: undefined, sha: "f".repeat(40), tracker: "closed" }, status: "complete" },
      { name: "sha-and-patch", extra: { sha: "b".repeat(40) }, status: "failed", diagnostic: /sha replaces patch/i },
    ];
    for (const [i, c] of cases.entries()) {
      await t.test(c.name, async () => {
      const run = `fixture-${i}`;
      handlers.get("tool_call")({ toolCallId: run, toolName: "subagent", input: { agent: "worker", task: "Lane: L1 · Task: T1 · Tier: routine" } }, ctx);
      handlers.get("tool_result")({ toolCallId: run, toolName: "subagent", input: {}, content: [{ type: "text", text: `Async: worker [${run}]` }], details: { mode: "single", runId: run } }, ctx);
      const block = { v: 3, lane: "L1", status: "complete", check: "fixture", exit: 0,
        patch, patch_sha256: digest("fixture patch\n"), ...c.extra };
      const text = "```lane-return\n" + JSON.stringify(block) + "\n```";
      assert.deepEqual(parseLaneReturn(text), JSON.parse(JSON.stringify(block)), "parser stays pure and compatible");
      const before = notes.length;
      for (const fn of bus.get("subagent:async-complete") ?? []) fn({ runId: run, sessionId: "/fixture/session.jsonl", success: true, results: [{ summary: text }] });
      const deadline = Date.now() + 5000;
      while (!rows().some(r => r.ev === "return" && r.run === run)) {
        assert.ok(Date.now() < deadline, `return recorded: ${c.name}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const row = rows().find(r => r.ev === "return" && r.run === run);
      assert.equal(row.status, c.status, c.name);
      if (c.diagnostic) assert.match(notes.slice(before).join("\n"), c.diagnostic, c.name);
      if (c.name === "senior") assert.equal(row.sha, "a".repeat(40));
      if (c.name === "worker") assert.equal(row.sha, "d".repeat(40));
      if (c.name === "composer") assert.equal(row.sha, "b".repeat(40));
      if ("landed" in c.extra && c.extra.landed) {
        assert.equal(row.landed, true, "rejected evidence must not re-admit potentially landed work");
        assert.equal(row.sha, c.extra.sha);
      }
      });
    }
  } finally {
    handlers.get("session_shutdown")?.({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v3 scalar preflight rejects nonfinite exits before artifact I/O", () => {
  for (const exit of [NaN, Infinity, -Infinity]) {
    assert.match(laneReturnError({ v: 3, status: "partial", exit, patch: "/missing/fixture.patch" }, "/") ?? "", /exit.*finite integer/i);
  }
});

test("patch close failure becomes a rejection diagnostic, not an escaping exception", () => {
  const dir = mkdtempSync(join(tmpdir(), "return-close-"));
  const patch = join(dir, "candidate.patch");
  writeFileSync(patch, "fixture patch\n");
  const originalClose = fs.closeSync;
  let closed = 0;
  try {
    // Fault at the filesystem boundary, after releasing the real descriptor. No production seam
    // is added for this rare cleanup failure; restore builtin bindings before other tests run.
    fs.closeSync = (fd) => { originalClose(fd); closed++; throw new Error("injected close EIO"); };
    syncBuiltinESMExports();
    assert.match(laneReturnError({ v: 3, status: "complete", exit: 0, patch,
      patch_sha256: digest("fixture patch\n") }, dir) ?? "", /patch.*close.*injected close EIO/i);
    assert.equal(closed, 1);
  } finally {
    fs.closeSync = originalClose;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejection diagnostics name the patch path and, for a mismatch, both digests", () => {
  const dir = mkdtempSync(join(tmpdir(), "return-diag-"));
  const patch = join(dir, "candidate.patch");
  writeFileSync(patch, "fixture patch\n");
  const good = digest("fixture patch\n");
  const wrong = "b".repeat(64);
  const base = { v: 3, status: "complete", exit: 0 };
  try {
    // matching digest passes, in either hex case
    assert.equal(laneReturnError({ ...base, patch, patch_sha256: good }, dir), null);
    assert.equal(laneReturnError({ ...base, patch, patch_sha256: good.toUpperCase() }, dir), null);
    // relative patch paths resolve against the completion cwd
    assert.equal(laneReturnError({ ...base, patch: "candidate.patch", patch_sha256: good }, dir), null);
    const mismatch = laneReturnError({ ...base, patch, patch_sha256: wrong }, dir) ?? "";
    assert.match(mismatch, /patch_sha256 mismatch/);
    assert.ok(mismatch.includes(patch), `names the patch: ${mismatch}`);
    assert.ok(mismatch.includes(wrong), `names the claimed digest: ${mismatch}`);
    assert.ok(mismatch.includes(good), `names the actual digest: ${mismatch}`);
    const missing = join(dir, "missing.patch");
    const absent = laneReturnError({ ...base, patch: missing, patch_sha256: good }, dir) ?? "";
    assert.match(absent, /patch.*unreadable/);
    assert.ok(absent.includes(missing), `names the missing patch: ${absent}`);
    const directory = laneReturnError({ ...base, patch: dir, patch_sha256: good }, dir) ?? "";
    assert.match(directory, /patch.*regular/);
    assert.ok(directory.includes(dir), `names the directory: ${directory}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exit and status combinations: complete with nonzero exit fails, honest non-complete passes", () => {
  const sha = "a".repeat(40);
  assert.match(laneReturnError({ v: 3, status: "complete", exit: 1, sha }, "/") ?? "", /exit 1.*complete/);
  for (const status of ["partial", "blocked", "failed"]) {
    assert.equal(laneReturnError({ v: 3, status, exit: 1, sha }, "/"), null, status);
  }
});

test("the optional tracker field is accepted as a string, an object or omitted and rejects the rest, before artifact I/O", () => {
  const base = { v: 3, status: "partial", exit: 1, patch: "/missing/fixture.patch", patch_sha256: "a".repeat(64) };
  for (const tracker of ["status", { status: "x" }, undefined]) {
    assert.match(laneReturnError({ ...base, tracker }, "/") ?? "", /patch.*unreadable/, `${JSON.stringify(tracker)} reaches the patch check`);
  }
  for (const tracker of [0, 1.5, false, true, null, [], ["x"]]) {
    assert.match(laneReturnError({ ...base, tracker }, "/") ?? "", /tracker must be a string or an object/, JSON.stringify(tracker));
  }
  assert.equal(laneReturnError({ v: 2, tracker: 7 }, "/"), null, "only a v3 block is validated");
});

test("compose and board returns carry sha, not a patch, and skip the patch hash check", () => {
  const sha = "a".repeat(40);
  assert.equal(laneReturnError({ v: 3, status: "complete", exit: 0, sha }, "/missing"), null);
  assert.equal(laneReturnError({ v: 3, status: "complete", exit: 0, sha, patch: null, patch_sha256: null }, "/missing"), null);
});

test("reviewer returning FAIL counts as a completed lane with separate verdict", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reviewer-verdict-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const bin = fileURLToPath(new URL("../../bin/loop-state", import.meta.url));
  const log = join(dir, "state-fixture.jsonl");
  mkdirSync(join(dir, "bin"));
  symlinkSync(bin, join(dir, "bin", "loop-state"));
  process.env.PI_CODING_AGENT_DIR = dir;
  const handlers = new Map<string, any>();
  const bus = new Map<string, any[]>();
  const notes: string[] = [];
  const entries: any[] = [];
  const ctx = { cwd: dir, ui: { notify: (s: string) => notes.push(s) }, sessionManager: {
    getBranch: () => entries, getSessionId: () => "fixture-session", getSessionFile: () => "/fixture/session.jsonl",
  } };
  loopState({
    on: (name: string, fn: any) => handlers.set(name, fn),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendMessage: () => undefined,
    events: {
      on: (name: string, fn: any) => { bus.set(name, [...(bus.get(name) ?? []), fn]); return () => undefined; },
      emit: (name: string, data: unknown) => { for (const fn of bus.get(name) ?? []) fn(data); },
    },
  } as any);
  bus.set("loop-continuation:query-launch", [(d: any) => d.reply({ reportPath: join(dir, "closeout-fixture.md") })]);
  const rows = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).filter(Boolean).map(s => JSON.parse(s)) : [];
  try {
    handlers.get("session_start")({}, ctx);
    const cases = [
      {
        name: "complete-with-fail-verdict-and-nonzero-exit",
        block: { v: 3, lane: "R1", status: "complete", verdict: "FAIL", patch: null, patch_sha256: null, check: "repro", exit: 1 },
        prose: "\nFAIL\n",
        success: true,
        expectedStatus: "complete",
        expectedVerdict: "FAIL",
      },
      {
        name: "legacy-failed-status-with-fail-verdict",
        block: { v: 3, lane: "R2", status: "failed", verdict: "FAIL", patch: null, patch_sha256: null, check: "repro", exit: 1 },
        prose: "\nFAIL\n",
        success: true,
        expectedStatus: "complete",
        expectedVerdict: "FAIL",
      },
      {
        name: "fail-in-status-field",
        block: { v: 3, lane: "R3", status: "FAIL", patch: null, patch_sha256: null, exit: null },
        prose: "\nFAIL\n",
        success: true,
        expectedStatus: "complete",
        expectedVerdict: "FAIL",
      },
      {
        name: "prose-fail-verdict-with-nonzero-exit",
        block: { v: 3, lane: "R4", status: "complete", patch: null, patch_sha256: null, check: "repro", exit: 1 },
        prose: "\nDefect found.\nFAIL\n",
        success: true,
        expectedStatus: "complete",
        expectedVerdict: "FAIL",
      },
      {
        name: "failed-without-verdict-stays-failed",
        block: { v: 3, lane: "R5", status: "failed", patch: null, patch_sha256: null, exit: null },
        prose: "\nCould not read repository.\n",
        success: true,
        expectedStatus: "failed",
        expectedVerdict: undefined,
      },
      {
        name: "crashed-native-run-stays-failed",
        block: { v: 3, lane: "R6", status: "complete", verdict: "FAIL", patch: null, patch_sha256: null, exit: 1 },
        prose: "\nFAIL\n",
        success: false,
        expectedStatus: "failed",
        expectedVerdict: "FAIL",
      },
      {
        name: "pass-verdict-with-nonzero-exit-rejected",
        block: { v: 3, lane: "R7", status: "complete", verdict: "PASS", patch: null, patch_sha256: null, check: "check", exit: 1 },
        prose: "\nPASS\n",
        success: true,
        expectedStatus: "failed",
        expectedVerdict: "PASS",
        diagnostic: /exit 1.*complete/i,
      },
      {
        name: "invalid-verdict-rejected",
        block: { v: 3, lane: "R8", status: "complete", verdict: "MAYBE", patch: null, patch_sha256: null, exit: 0 },
        prose: "",
        success: true,
        expectedStatus: "failed",
        expectedVerdict: undefined,
        diagnostic: /verdict must be PASS or FAIL/i,
      },
    ];
    for (const [i, c] of cases.entries()) {
      await t.test(c.name, async () => {
        const run = `rev-${i}`;
        handlers.get("tool_call")({ toolCallId: run, toolName: "subagent", input: { agent: "reviewer", task: `Lane: ${c.block.lane} · Task: T1 · Tier: guarded` } }, ctx);
        handlers.get("tool_result")({ toolCallId: run, toolName: "subagent", input: {}, content: [{ type: "text", text: `Async: reviewer [${run}]` }], details: { mode: "single", runId: run } }, ctx);
        const text = "```lane-return\n" + JSON.stringify(c.block) + "\n```" + c.prose;
        const before = notes.length;
        for (const fn of bus.get("subagent:async-complete") ?? []) fn({ runId: run, sessionId: "/fixture/session.jsonl", success: c.success, results: [{ summary: text }] });
        const deadline = Date.now() + 5000;
        while (!rows().some(r => r.ev === "return" && r.run === run)) {
          assert.ok(Date.now() < deadline, `return recorded: ${c.name}`);
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const row = rows().find(r => r.ev === "return" && r.run === run);
        assert.equal(row.status, c.expectedStatus, c.name);
        assert.equal(row.verdict, c.expectedVerdict, c.name);
        if (c.diagnostic) assert.match(notes.slice(before).join("\n"), c.diagnostic, c.name);
      });
    }
  } finally {
    handlers.get("session_shutdown")?.({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
