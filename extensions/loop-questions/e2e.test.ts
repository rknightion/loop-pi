// Real-CLI PTY tests for extensions/loop-questions:
// 1. Async non-blocking question during an active loop: returns immediately, pins root OSC 7501 to
//    blocked:question with zero duplicate/flicker reports across a second turn while a child lane
//    stays working, minimises cleanly on Esc, reopens on Ctrl+Q, delivers <loop_pi_question_reply>
//    on submit, and returns to working -> idle cleanly.
// 2. /q dismiss clears OSC 7501 immediately back to idle.
// 3. Sync blocking: true awaits answer in-place and returns it in the tool result, while the
//    startup speed selector stays quiet (never emits OSC 7501 blocked).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  cleanupAll,
  CLI_PATH,
  FAUX_EXTENSION,
  freshDir,
  ROOT_EXTENSION,
  writeFauxScript,
} from "../loop-wait/test-helpers.ts";
import { hermeticPiEnv } from "../test-support/hermetic-env.ts";

const DRIVER = join(import.meta.dirname, "..", "test-support", "pty-session.py");
const CONTINUATION_EXTENSION = join(import.meta.dirname, "..", "loop-continuation", "index.ts");
const STATUS_EXTENSION = join(import.meta.dirname, "..", "loop-status", "index.ts");
const COMPANION = join(import.meta.dirname, "..", "loop-status", "test-support-lanes.ts");
const QUESTIONS_EXTENSION = join(import.meta.dirname, "index.ts");
const SPEED_EXTENSION = join(import.meta.dirname, "..", "speed", "index.ts");
const BLOCKED_Q_RE = "\x1b\\]7501;state=blocked:app=pi:kind=question";

after(cleanupAll);

type Report = Record<string, string>;

function reports(stream: string): Report[] {
  const out: Report[] = [];
  for (const match of stream.matchAll(/\x1b\]7501;([^\x1b\x07]*)/g)) {
    const report: Report = {};
    for (const pair of match[1].split(":")) {
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const [key, value] = [pair.slice(0, eq), pair.slice(eq + 1)];
      report[key] = key === "msg" || key === "title" ? Buffer.from(value, "base64").toString("utf8") : value;
    }
    out.push(report);
  }
  return out;
}

function runPtySession(opts: {
  extensions: string[];
  steps: Array<Record<string, unknown>>;
  fauxScriptPath: string;
  runDir?: string;
}) {
  const agentDir = freshDir("loop-questions-pty-");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ radiusIntroShown: true }));
  const out = join(agentDir, "terminal.out");
  const requestLog = join(agentDir, "requests.jsonl");
  const env = hermeticPiEnv({
    TERM: "xterm-256color",
    PI_CODING_AGENT_DIR: agentDir,
    PI_SUBAGENTS_TEMP_ROOT: freshDir("loop-questions-pty-subagents-"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_PROGRAM_STATUS: "1",
    LOOP_PI_FAUX_SCRIPT: opts.fauxScriptPath,
    LOOP_PI_FAUX_REQUEST_LOG: requestLog,
    ...(opts.runDir ? { LOOP_PI_RUN_DIR: opts.runDir } : {}),
  });
  const result = spawnSync(
    "python3",
    [
      DRIVER,
      JSON.stringify({
        argv: [
          process.execPath,
          CLI_PATH,
          "--no-session",
          "--provider",
          "faux",
          "--model",
          "faux-1",
          ...opts.extensions.flatMap((path) => ["--extension", path]),
        ],
        steps: opts.steps,
        out,
      }),
    ],
    { cwd: agentDir, timeout: 120_000, env },
  );
  const stream = readFileSync(out, "utf8");
  const loggedRequests = existsSync(requestLog) ? readFileSync(requestLog, "utf8") : "";
  return { result, stream, seen: reports(stream), loggedRequests };
}

test(
  "PTY: async ask_user returns immediately, pins OSC 7501 across turns without flicker, minimises on Esc, reopens on Ctrl+Q, and delivers reply",
  { timeout: 120_000 },
  () => {
    const runDir = freshDir("loop-questions-run-async-");
    const script = writeFauxScript([
      {
        match: "ASK_ASYNC",
        once: true,
        toolCalls: [
          {
            name: "ask_user",
            args: {
              questions: [
                {
                  id: "deploy",
                  header: "Deploy",
                  question: "Ship canary now?",
                  options: [
                    { label: "Ship canary", recommended: true },
                    { label: "Wait" },
                  ],
                },
              ],
            },
          },
        ],
      },
      { match: "Queued question batch", once: true, text: "QUEUED_ACK_TURN1" },
      { match: "SECOND_WORK", once: true, text: "SECOND_WORK_DONE" },
      { match: "<loop_pi_question_reply", once: true, text: "GOT_OWNER_REPLY" },
      { match: ".*", text: "ok" },
    ]);

    const { result, stream, seen, loggedRequests } = runPtySession({
      runDir,
      fauxScriptPath: script,
      extensions: [
        FAUX_EXTENSION,
        ROOT_EXTENSION,
        CONTINUATION_EXTENSION,
        STATUS_EXTENSION,
        QUESTIONS_EXTENSION,
        COMPANION,
      ],
      steps: [
        { wait: "\x1b\\]7501;state=idle", quiet: 3, timeout: 60, send: "lane-start run-q1\r" },
        { wait: "\x1b\\]7501;id=run-q1:state=working", send: "ASK_ASYNC\r" },
        // Async question returns immediately, pins OSC 7501 blocked:question, and auto-opens overlay.
        {
          wait: `${BLOCKED_Q_RE}[\\s\\S]*Ship canary|Ship canary[\\s\\S]*${BLOCKED_Q_RE}`,
          quiet: 1.0,
          timeout: 30,
          send_raw: "\x1b",
        },
        // Esc minimised overlay to banner; run an unblocked second turn while question stays pending.
        { wait: "QUEUED_ACK_TURN1", quiet: 0.6, timeout: 15, send: "SECOND_WORK\r" },
        { wait: "SECOND_WORK_DONE", quiet: 1.0, timeout: 30, send_raw: "\x11" },
        // Ctrl+Q reopened the overlay; press 1 to pick "Ship canary" (direct submit).
        { wait: "SECOND_WORK_DONE[\\s\\S]*Ship canary", quiet: 0.6, timeout: 15, send_raw: "1" },
        { wait: "GOT_OWNER_REPLY", quiet: 1.0, timeout: 30, send: "lane-done run-q1\r" },
        { wait: "\x1b\\]7501;id=run-q1:state=clear", quiet: 0.5, timeout: 20, send: null },
        {
          wait: "\x1b\\]7501;id=run-q1:state=clear[\\s\\S]*\x1b\\]7501;state=idle:app=pi",
          timeout: 15,
          send: null,
        },
      ],
    });

    const root = seen.filter((r) => r.id === undefined);
    assert.equal(
      result.status,
      0,
      `PTY step failed; reports=${JSON.stringify(seen)}\nrequests=${loggedRequests}\nstderr=${result.stderr}`,
    );
    assert.ok(stream.includes("QUEUED_ACK_TURN1"));
    assert.ok(stream.includes("SECOND_WORK_DONE"));
    assert.ok(stream.includes("GOT_OWNER_REPLY"));
    assert.match(loggedRequests, /<loop_pi_question_reply batch=\\"q-[0-9a-f]{8}\\">/);
    assert.ok(loggedRequests.includes("Ship canary (Recommended)"));

    for (const forbidden of ["done", "error"]) {
      assert.equal(
        root.some((r) => r.state === forbidden),
        false,
        `root must never emit ${forbidden}: ${JSON.stringify(root)}`,
      );
    }
    const blocked = root.filter((r) => r.state === "blocked");
    assert.equal(
      blocked.length,
      1,
      `root must emit blocked:question once without wake flicker: ${JSON.stringify(root)}`,
    );
    assert.equal(blocked[0].kind, "question");
    assert.match(blocked[0].msg ?? "", /Ship canary now\?/);
    assert.equal(root.at(-1)?.state, "idle");
    assert.deepEqual(
      seen.filter((r) => r.id === "run-q1").map((r) => [r.state, r.title]),
      [
        ["working", "worker"],
        ["clear", undefined],
      ],
    );
  },
);

test(
  "PTY: an async answer steers into a root that keeps calling tools instead of waiting for it to stop",
  { timeout: 120_000 },
  () => {
    const runDir = freshDir("loop-questions-run-steer-");
    const chainLength = 12;
    const bash = (n: number) => ({
      name: "bash",
      args: { command: `sleep 2; echo CHAIN_OUT_${n}` },
    });
    const script = writeFauxScript([
      {
        match: "ASK_CHAIN",
        once: true,
        toolCalls: [
          {
            name: "ask_user",
            args: {
              questions: [
                {
                  id: "deploy",
                  header: "Deploy",
                  question: "Ship canary now?",
                  options: [{ label: "Ship canary", recommended: true }, { label: "Wait" }],
                },
              ],
            },
          },
        ],
      },
      // The reply rule comes before the chain rules: once the reply is in context the root answers it.
      { match: "<loop_pi_question_reply batch=", once: true, text: "CHAIN_SAW_REPLY", toolCalls: [bash(99)] },
      { match: "CHAIN_OUT_99", once: true, text: "CHAIN_END_AFTER_REPLY" },
      { match: "Queued question batch", once: true, text: "CHAIN_MARK_1", toolCalls: [bash(1)] },
      ...Array.from({ length: chainLength - 1 }, (_, i) => ({
        match: `CHAIN_OUT_${i + 1}\\b`,
        once: true,
        text: `CHAIN_MARK_${i + 2}`,
        toolCalls: [bash(i + 2)],
      })),
      { match: `CHAIN_OUT_${chainLength}\\b`, once: true, text: "CHAIN_END" },
      { match: ".*", text: "ok" },
    ]);

    const { result, loggedRequests } = runPtySession({
      runDir,
      fauxScriptPath: script,
      extensions: [FAUX_EXTENSION, ROOT_EXTENSION, CONTINUATION_EXTENSION, STATUS_EXTENSION, QUESTIONS_EXTENSION],
      steps: [
        { wait: "\x1b\\]7501;state=idle", quiet: 3, timeout: 60, send: "ASK_CHAIN\r" },
        // The async question returns immediately, auto-opens its overlay and the root starts its chain.
        { wait: `${BLOCKED_Q_RE}[\\s\\S]*Ship canary|Ship canary[\\s\\S]*${BLOCKED_Q_RE}`, timeout: 30, send: null },
        // Mid-chain (the run never ends here): answer with option 1 while the root keeps calling tools.
        { wait: "CHAIN_MARK_3", timeout: 30, send_raw: "1" },
        // Whichever mode delivered the reply, the root eventually shows it and the run settles.
        { wait: "CHAIN_SAW_REPLY|CHAIN_END", timeout: 60, send: null },
        { wait: "\x1b\\]7501;state=idle:app=pi", quiet: 1.0, timeout: 60, send: null },
      ],
    });

    assert.equal(result.status, 0, `PTY step failed; stderr=${result.stderr}`);
    const requests = loggedRequests.split("\n").filter((line) => line.trim() !== "");
    // The queued tool result also names the tag, so look for the reply envelope itself.
    const firstWithReply = requests.findIndex((line) => line.includes("<loop_pi_question_reply batch="));
    assert.ok(firstWithReply >= 0, "the owner answer never reached a model request");
    assert.equal(
      requests[firstWithReply].includes("CHAIN_END"),
      false,
      "the owner answer reached the model only after the tool-call chain had ended: it was queued behind a busy root",
    );
    // The reply landed while the chain was still running, so the chain's own tail never ran.
    assert.equal(requests.some((line) => line.includes(`CHAIN_OUT_${chainLength}`)), false);
    assert.ok(requests.some((line) => line.includes("CHAIN_OUT_99")));
    // Verify the queued steering reply appears once in the conversation history (never resent while waiting behind sleep 2).
    const firstBatchMatch = requests[firstWithReply].match(/<loop_pi_question_reply batch=\\"(q-[0-9a-f]{8})\\">/);
    assert.ok(firstBatchMatch, "expected batch id in logged steer request");
    const lastRequest = requests.at(-1) ?? "";
    assert.equal(
      lastRequest.split(firstBatchMatch[0]).length - 1,
      1,
      "queued steering reply must appear exactly once in conversation history",
    );
  },
);

test("PTY: /q dismiss clears OSC 7501 back to idle immediately", { timeout: 120_000 }, () => {
  const runDir = freshDir("loop-questions-run-dismiss-");
  const script = writeFauxScript([
    {
      match: "ASK_DISMISS",
      once: true,
      toolCalls: [
        {
          name: "ask_user",
          args: {
            questions: [
              {
                id: "d1",
                header: "Dismiss",
                question: "Dismiss this prompt?",
                options: [{ label: "Yes" }],
              },
            ],
          },
        },
      ],
    },
    { match: "Queued question batch", once: true, text: "DISMISS_QUEUED_ACK" },
    { match: ".*", text: "ok" },
  ]);

  const { result, seen } = runPtySession({
    runDir,
    fauxScriptPath: script,
    extensions: [
      FAUX_EXTENSION,
      ROOT_EXTENSION,
      CONTINUATION_EXTENSION,
      STATUS_EXTENSION,
      QUESTIONS_EXTENSION,
    ],
    steps: [
      { wait: "\x1b\\]7501;state=idle", quiet: 3, timeout: 60, send: "ASK_DISMISS\r" },
      {
        wait: `${BLOCKED_Q_RE}[\\s\\S]*Dismiss this prompt\\?|Dismiss this prompt\\?[\\s\\S]*${BLOCKED_Q_RE}`,
        quiet: 1.0,
        timeout: 30,
        send_raw: "\x1b",
      },
      // A buffered final letter and Enter can accept a stale argument completion instead of
      // submitting the command. Let the editor render the full argument before pressing Enter.
      { wait: "DISMISS_QUEUED_ACK", quiet: 0.6, timeout: 15, send: "/q dismiss" },
      // Match the editor cursor too. The command hint contains "/q dismiss [all]".
      { wait: "/q dismiss\x1b\\[7m", timeout: 15, send_raw: "\r" },
      {
        wait: `${BLOCKED_Q_RE}[\\s\\S]*\x1b\\]7501;state=idle:app=pi`,
        timeout: 15,
        send: null,
      },
    ],
  });

  const root = seen.filter((r) => r.id === undefined);
  assert.equal(result.status, 0, `PTY step failed; reports=${JSON.stringify(seen)}\nstderr=${result.stderr}`);
  const blocked = root.filter((r) => r.state === "blocked");
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].kind, "question");
  assert.match(blocked[0].msg ?? "", /Dismiss this prompt\?/);
  assert.equal(root.at(-1)?.state, "idle");
});

test(
  "PTY: sync blocking: true returns answer in tool result while startup speed selector never emits blocked",
  { timeout: 120_000 },
  () => {
    const runDir = freshDir("loop-questions-run-sync-");
    const script = writeFauxScript([
      {
        match: "ASK_SYNC",
        once: true,
        toolCalls: [
          {
            name: "ask_user",
            args: {
              blocking: true,
              questions: [
                {
                  id: "gate",
                  header: "Gate",
                  question: "Approve prod push?",
                  options: [
                    { label: "Approve", recommended: true },
                    { label: "Reject" },
                  ],
                },
              ],
            },
          },
        ],
      },
      { match: "Approve", once: true, text: "SYNC_APPROVED_RESULT" },
      { match: ".*", text: "ok" },
    ]);

    const { result, stream, seen, loggedRequests } = runPtySession({
      runDir,
      fauxScriptPath: script,
      extensions: [
        FAUX_EXTENSION,
        ROOT_EXTENSION,
        STATUS_EXTENSION,
        QUESTIONS_EXTENSION,
        SPEED_EXTENSION,
      ],
      steps: [
        // Keep the effort, then accept Standard for root and lanes, in the startup selectors; none may emit blocked.
        { wait: "Reasoning effort for the root", quiet: 0.6, timeout: 60, send_raw: "\r" },
        { wait: "Speed for the root", quiet: 0.6, timeout: 60, send_raw: "\r" },
        { wait: "Speed for the lanes", quiet: 0.6, timeout: 20, send_raw: "\r" },
        { wait: "standard", quiet: 1.5, timeout: 20, send: "ASK_SYNC\r" },
        // Sync ask_user blocks the turn (Pi's Working spinner keeps animating, so no quiet wait)
        // and emits blocked:question; press 1 to approve.
        {
          wait: `${BLOCKED_Q_RE}[\\s\\S]*Approve|Approve[\\s\\S]*${BLOCKED_Q_RE}`,
          timeout: 30,
          send_raw: "1",
        },
        {
          wait: `SYNC_APPROVED_RESULT`,
          timeout: 30,
          send: null,
        },
        {
          wait: `${BLOCKED_Q_RE}[\\s\\S]*\x1b\\]7501;state=idle:app=pi`,
          timeout: 15,
          send: null,
        },
      ],
    });

    const root = seen.filter((r) => r.id === undefined);
    assert.equal(
      result.status,
      0,
      `PTY step failed; reports=${JSON.stringify(seen)}\nrequests=${loggedRequests}\nstderr=${result.stderr}`,
    );
    assert.ok(stream.includes("SYNC_APPROVED_RESULT"));
    assert.ok(loggedRequests.includes("Approve (Recommended)"));
    const blocked = root.filter((r) => r.state === "blocked");
    assert.equal(
      blocked.length,
      1,
      `only sync ask_user may emit blocked (startup speed selector must stay quiet): ${JSON.stringify(root)}`,
    );
    assert.equal(blocked[0].kind, "question");
    assert.match(blocked[0].msg ?? "", /Approve prod push\?/);
    assert.equal(root.at(-1)?.state, "idle");
  },
);
