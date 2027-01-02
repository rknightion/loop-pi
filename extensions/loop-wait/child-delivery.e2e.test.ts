// End-to-end: a senior lane that launches a child gets the child's result back in the same lane
// run. pi-subagents gives a child runtime no completion notifier, and loop-pi turns its `bg_wait`
// off, so without loop-wait's lane delivery the senior settles still waiting and its work is lost.
// Real pinned pi CLI, real pi-subagents, faux provider. The fixture permits legacy nested work;
// the managed root and lane guards intentionally do not.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { adoptNopushLauncher } from "../test-support/lane-agents.ts";
import {
  FAUX_EXTENSION,
  PI_SUBAGENTS_PACKAGE_DIR,
  cleanupAll,
  freshDir,
  readTextFile,
  startPiRpc,
  waitForCondition,
  writeFauxScript,
} from "../loop-guard/rpc-test-helpers.ts";

after(() => cleanupAll());

const WAIT_LANE = join(import.meta.dirname, "lane.ts");
const SLOW_SESSION_WRITE = join(import.meta.dirname, "test-support-slow-session-write.ts");
const SEED = "CHILD_SEED_4242";
const SEED2 = "CHILD_SEED_9999";

function sessionFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

// pi-subagents also writes a transcript .jsonl under subagent-artifacts/, before pi appends the
// session entry. Times and replies are read from the session files only.
const runSessionFiles = (dir: string) => sessionFiles(dir).filter((p) => !p.includes("/subagent-artifacts/"));

function assistantRows(path: string): { text: string; at: number }[] {
  const rows: { text: string; at: number }[] = [];
  for (const line of readTextFile(path).split("\n")) {
    if (!line.trim()) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const m = row.message;
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    rows.push({ text: m.content.map((b: any) => (b?.type === "text" ? b.text : "")).join(""), at: Date.parse(row.timestamp) });
  }
  return rows;
}

const assistantTexts = (path: string) => assistantRows(path).map((r) => r.text);

function setupHome(scoutExtensions: string[] = []): { agentDir: string; subagentTemp: string; cwd: string } {
  const agentDir = freshDir("loop-wait-child-delivery-agentdir-");
  const subagentTemp = freshDir("loop-wait-child-delivery-subtemp-");
  const cwd = freshDir("loop-wait-child-delivery-cwd-");
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [PI_SUBAGENTS_PACKAGE_DIR], subagents: { agentExcludeDirs: ["~/.agents"] } }),
  );
  // Only this fixture permits depth 2 to watch legacy delivery.
  mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
  writeFileSync(join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({ maxSubagentDepth: 2 }));
  const agent = (name: string, extra: string[], extensions: string[] = []) =>
    writeFileSync(
      join(agentDir, "agents", `${name}.md`),
      ["---", `name: ${name}`, `description: faux ${name}`, ...extra, "extensions: []", `subagentOnlyExtensions: ${[FAUX_EXTENSION, WAIT_LANE, ...extensions].join(", ")}`, "model: faux/faux-1", "---", "", `You are a test ${name}.`].join("\n"),
    );
  agent("senior", ["tools: bash, subagent", "allowedAgents: scout", "maxSubagentDepth: 2"]);
  agent("scout", ["tools: bash"], scoutExtensions);
  adoptNopushLauncher(agentDir);
  return { agentDir, subagentTemp, cwd };
}

// Readiness barrier: the scout's result row is really in its session file. This is production of the
// result, not its delivery: the senior's own session only holds the seed after delivery.
const scoutWrote = (sessions: string, seed = SEED) => ({ dir: sessions, contains: `"text":"${seed}"` });

// The same barrier for a shell command: the bash tool returns only once the scout's result row is
// written, bounded at 60 seconds. The bracket keeps the pattern from matching this command's own row.
const waitForScoutResult = (sessions: string) =>
  `for i in $(seq 600); do grep -rqE --exclude-dir=subagent-artifacts --include=*.jsonl '"text":"CHILD_SEED_424[2]"' '${sessions}' && break; sleep 0.1; done`;

const LAUNCH_SCOUT = { match: "SENIOR_GO", once: true, toolCalls: [{ name: "subagent", args: { agent: "scout", task: "SCOUT_GO report the seed" } }] };
const FINAL_REPORT = 'FINAL_REPORT\n```lane-return\n{"v":3,"lane":"L1","status":"complete","exit":0}\n```';

const SHAPES = [
  {
    name: "the child finishes before the senior ends its turn",
    order: "child-first",
    senior: (sessions: string) => [
      { match: `loop-pi: child run .*${SEED}`, text: `SENIOR_GOT ${SEED}` },
      { match: "Async: scout", waitForSession: scoutWrote(sessions), text: "WAITING_FOR_SCOUT" },
      LAUNCH_SCOUT,
    ],
    scoutMs: 0,
    marker: "WAITING_FOR_SCOUT",
    last: `SENIOR_GOT ${SEED}`,
  },
  {
    // The scout is slow to start under load: the senior must still wait for its written result.
    name: "the child finishes before the senior ends its turn, however late the scout is",
    order: "child-first",
    senior: (sessions: string) => [
      { match: `loop-pi: child run .*${SEED}`, text: `SENIOR_GOT ${SEED}` },
      { match: "Async: scout", waitForSession: scoutWrote(sessions), text: "WAITING_FOR_SCOUT" },
      LAUNCH_SCOUT,
    ],
    scoutMs: 6000,
    marker: "WAITING_FOR_SCOUT",
    last: `SENIOR_GOT ${SEED}`,
  },
  {
    // The scout's reply reaches its artifact transcript before its session file: the senior must
    // wait for the session file, which is what the timing assertion below reads.
    name: "the child finishes before the senior ends its turn, however late its session is written",
    order: "child-first",
    senior: (sessions: string) => [
      { match: `loop-pi: child run .*${SEED}`, text: `SENIOR_GOT ${SEED}` },
      { match: "Async: scout", waitForSession: scoutWrote(sessions), text: "WAITING_FOR_SCOUT" },
      LAUNCH_SCOUT,
    ],
    scoutExtensions: [SLOW_SESSION_WRITE],
    scoutMs: 0,
    marker: "WAITING_FOR_SCOUT",
    last: `SENIOR_GOT ${SEED}`,
  },
  {
    name: "the child finishes while the senior's end-of-run drain holds it",
    order: "senior-first",
    senior: () => [
      { match: `loop-pi: child run .*${SEED}`, text: `SENIOR_GOT ${SEED}` },
      { match: "Async: scout", text: "WAITING_FOR_SCOUT" },
      LAUNCH_SCOUT,
    ],
    scoutMs: 4000,
    marker: "WAITING_FOR_SCOUT",
    last: `SENIOR_GOT ${SEED}`,
  },
  {
    // pi-subagents 0.88.0 locks a child's queue once its final reply carries an `acceptance-report`
    // fence (malformed included): `agent.steer`/`followUp` throw. The boundary draft is appended to the
    // session and the run continued through pi's boundary, not through that queue, so delivery holds.
    // The root's completion notice is still the fence-bearing reply: pi-subagents' getFinalOutput prefers
    // the latest message that carries a report over later plain text (the senior prompt therefore keeps
    // acceptance-report blocks out of its interim waiting turns).
    name: "the senior's waiting reply carries an acceptance-report fence, which locks its steer queue",
    order: "senior-first",
    senior: () => [
      { match: `loop-pi: child run .*${SEED}`, text: `SENIOR_GOT ${SEED}` },
      { match: "Async: scout", text: "WAITING_FOR_SCOUT\n```acceptance-report\nnot json\n```" },
      LAUNCH_SCOUT,
    ],
    scoutMs: 4000,
    marker: "WAITING_FOR_SCOUT",
    last: `SENIOR_GOT ${SEED}`,
    rootNotice: "WAITING_FOR_SCOUT",
  },
  {
    // The senior works on while the child runs and writes its return before settling: the result is
    // recorded but the run is not continued, so the root still receives that return.
    name: "the senior already wrote its return when the child result arrives",
    order: "child-first",
    senior: (sessions: string) => [
      { match: `loop-pi: child run .*${SEED}`, text: "AFTER_RETURN_REPLY" },
      { match: "Async: scout", toolCalls: [{ name: "bash", args: { command: `echo BASH_DONE; ${waitForScoutResult(sessions)}` } }] },
      { match: "BASH_DONE", text: FINAL_REPORT },
      LAUNCH_SCOUT,
    ],
    scoutMs: 0,
    marker: "FINAL_REPORT",
    last: FINAL_REPORT,
  },
  {
    // Two children in sequence: the first result leads the senior to launch a second, whose result
    // arrives in the same run before the senior returns.
    name: "the senior delegates twice in sequence and returns after the second result",
    order: "child-first",
    senior: (sessions: string) => [
      { match: `loop-pi: child run .*${SEED2}`, text: `SENIOR_GOT_BOTH ${SEED} ${SEED2}` },
      { match: `loop-pi: child run .*${SEED}`, toolCalls: [{ name: "subagent", args: { agent: "scout", task: "SCOUT2_GO report the second seed" } }] },
      { match: "Async: scout", waitForSession: scoutWrote(sessions), text: "WAITING_FOR_SCOUT" },
      LAUNCH_SCOUT,
    ],
    scoutMs: 0,
    marker: "WAITING_FOR_SCOUT",
    last: `SENIOR_GOT_BOTH ${SEED} ${SEED2}`,
    deliveries: 2,
  },
];

for (const shape of SHAPES) {
  test(`senior lane receives its child's result: ${shape.name}`, { timeout: 120_000 }, async () => {
    const { agentDir, subagentTemp, cwd } = setupHome((shape as { scoutExtensions?: string[] }).scoutExtensions);
    const fauxScript = writeFauxScript([
      // Root: launch the senior once, then acknowledge everything.
      { match: "LAUNCH_SENIOR", once: true, toolCalls: [{ name: "subagent", args: { agent: "senior", task: "SENIOR_GO delegate to a scout" } }] },
      { match: "Async: senior", text: "root ok" },
      ...shape.senior(join(agentDir, "sessions")),
      // Scouts: return the value only each knows.
      { match: "SCOUT2_GO", text: SEED2 },
      { match: "SCOUT_GO", delayMs: shape.scoutMs, text: SEED },
      { match: ".*", text: "ok" },
    ]);
    const session = startPiRpc({
      extensions: [FAUX_EXTENSION],
      fauxScriptPath: fauxScript,
      agentDir,
      subagentTempRoot: subagentTemp,
      cwd,
      sessionArgs: [],
      extraArgs: ["--exclude-tools", "subagents_enable"],
    });
    try {
      session.send({ id: "p1", type: "prompt", message: "LAUNCH_SENIOR please" });
      const sessions = join(agentDir, "sessions");
      // What the root receives as the lane's result: its subagent-notify message, once the senior settles.
      const notices = () => session.events.map((e) => JSON.stringify(e)).filter((e) => e.includes("subagent-notify") && e.includes('"message_end"'));
      const notice = await waitForCondition(() => notices().find((e) => e.includes("senior")), 90_000, 300).catch(() => undefined);
      assert.ok(notice, "the root received the senior's completion");
      const seniorPath = runSessionFiles(sessions).find((p) => assistantTexts(p).some((t) => t.includes(shape.marker)));
      const scoutPath = runSessionFiles(sessions).find((p) => assistantTexts(p).some((t) => t.trim() === SEED));
      assert.ok(seniorPath, "the senior ran and launched its scout");
      assert.ok(scoutPath, "the scout really finished, or this test proves nothing about delivery");
      const texts = assistantTexts(seniorPath!);
      assert.equal(texts.at(-1), shape.last, `the senior's last word: ${JSON.stringify(texts)}`);
      const rootWord = (shape as { rootNotice?: string }).rootNotice ?? shape.last;
      assert.ok(notice!.includes(JSON.stringify(rootWord).slice(1, -1)), `the root received ${rootWord}: ${notice!.slice(0, 800)}`);
      if (rootWord !== shape.last) assert.ok(!notice!.includes(shape.last), "the root's notice is the earlier reply, not the continued one");
      // The timing each shape claims actually happened.
      const scoutDone = assistantRows(scoutPath!).find((r) => r.text.trim() === SEED)!.at;
      const seniorMarker = assistantRows(seniorPath!).find((r) => r.text.includes(shape.marker))!.at;
      if (shape.order === "child-first") assert.ok(scoutDone < seniorMarker, "the scout finished before the senior's turn ended");
      else assert.ok(scoutDone > seniorMarker, "the scout finished after the senior's turn ended");
      const delivered = readTextFile(seniorPath!).split("\n").filter((l) => l.includes('"customType":"loop-pi-child-result"'));
      assert.equal(delivered.length, shape.deliveries ?? 1, "each child's result was delivered exactly once");
      assert.ok(delivered[0].includes(SEED), "the delivered message carries the scout's output");
      if (shape.deliveries === 2) assert.ok(delivered[1].includes(SEED2), "the second child's output arrived second");
      for (const p of sessionFiles(sessions)) {
        const calls = readTextFile(p).split("\n").filter(Boolean).flatMap((line) => {
          try {
            const content = JSON.parse(line).message?.content;
            return Array.isArray(content) ? content.filter((part: any) => part?.type === "toolCall").map((part: any) => part.name) : [];
          } catch {
            return [];
          }
        });
        assert.equal(calls.includes("bg_wait"), false, `no runtime called bg_wait: ${p}`);
      }
    } finally {
      await session.close();
    }
  });
}
