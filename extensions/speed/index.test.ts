// The speed extension against a fake ExtensionAPI: the launch question, /speed, the root's own
// requests and the run file the lanes read.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import speedExtension, { ASK_TIMEOUT_MS, CHANGED_CHANNEL, EFFORT_ENTRY_TYPE, EFFORT_QUERY_CHANNEL, ENTRY_TYPE, QUERY_CHANNEL } from "./index.ts";
import { PERSISTENT_PROMPT, readEffort, writeEffort } from "./effort.ts";
import { readSpeed, writeSpeed } from "./tier.ts";

scrubCallerProcessEnv();

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function load(opts: { runDir?: string | null; mode?: string; hasUI?: boolean; answers?: (string | undefined)[]; child?: boolean; model?: string; history?: boolean; chat?: boolean; branch?: unknown[] } = {}) {
  const runDir = opts.runDir === null ? undefined : (opts.runDir ?? mkdtempSync(join(tmpdir(), "speed-run-")));
  const saved = process.env.PI_SUBAGENT_CHILD;
  if (opts.child) process.env.PI_SUBAGENT_CHILD = "1"; else delete process.env.PI_SUBAGENT_CHILD;
  cleanups.push(() => {
    if (saved === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = saved;
    if (runDir && opts.runDir === undefined) rmSync(runDir, { recursive: true, force: true });
  });
  if (opts.chat) {
    process.env.ORCA_STRUCTURED_SESSION = "1";
    cleanups.push(() => { delete process.env.ORCA_STRUCTURED_SESSION; });
  }
  const messages: { text: string; options: unknown }[] = [];
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const entries: unknown[] = [];
  const statuses: (string | undefined)[] = [];
  const notes: string[] = [];
  const asked: { title: string; timeout?: number }[] = [];
  const answers = [...(opts.answers ?? [])];
  const listeners = new Map<string, (data: any) => void>();
  // What loop-status would show after each change: the query's reply, as the old status text.
  const shown = (): string | undefined => {
    let text: string | undefined;
    listeners.get(QUERY_CHANNEL)?.({ reply: (r: { root: string; lanes: string } | null) => { text = r ? `speed root ${r.root} · lanes ${r.lanes}` : undefined; } });
    return text;
  };
  const model = { id: opts.model ?? "m", thinkingLevelMap: { xhigh: "xhigh", max: "max" } };
  let level = "high";
  speedExtension({
    getThinkingLevel: () => level,
    setThinkingLevel: (next: string) => {
      const previousLevel = level;
      level = next;
      if (next !== previousLevel) handlers.get("thinking_level_select")?.({ level, previousLevel }, ctx);
    },
    on: (name: string, h: any) => handlers.set(name, h),
    events: {
      on: (name: string, l: (data: any) => void) => listeners.set(name, l),
      emit: (name: string) => { if (name === CHANGED_CHANNEL) statuses.push(shown()); },
    },
    registerCommand: (name: string, c: any) => commands.set(name, c),
    sendMessage: (m: { content: string }, options: unknown) => messages.push({ text: m.content, options }),
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
  } as never, { runDir: () => runDir });
  const ctx = {
    mode: opts.mode ?? (opts.chat ? "rpc" : "tui"),
    hasUI: opts.hasUI ?? true,
    model,
    sessionManager: { getBranch: () => opts.branch ?? (opts.history ? [{ type: "message" }] : []) },
    ui: {
      notify: (text: string) => notes.push(text),
      select: async (title: string, options: string[], o?: { timeout?: number }) => {
        asked.push({ title, timeout: o?.timeout });
        const want = answers.shift();
        return want === undefined ? undefined : options.find((x) => x.toLowerCase().startsWith(want));
      },
    },
  };
  const request = () => handlers.get("before_provider_request")?.({ payload: { model: model.id, input: [], ...(opts.model ? { reasoning: { effort: level, summary: "auto" } } : {}) } }, ctx);
  return { model, shownEffort: () => { let shownNow: string | null | undefined; listeners.get(EFFORT_QUERY_CHANNEL)?.({ reply: (r: string | null) => { shownNow = r; } }); return shownNow; }, level: () => level, setLevel: (next: string) => { const previousLevel = level; level = next; handlers.get("thinking_level_select")?.({ level, previousLevel }, ctx); },
    prompt: () => handlers.get("before_agent_start")?.({ systemPrompt: "base" }, ctx),
    effort: async (args: string) => { await commands.get("effort")!.handler(args, ctx); },
    messages, runDir, handlers, commands, entries, statuses, notes, asked, ctx, request,
    start: async (reason = "startup") => { assert.equal(handlers.get("session_start")?.({ reason }, ctx), undefined, "never holds up startup"); await flush(); },
    run: async (args: string) => { await commands.get("speed")!.handler(args, ctx); } };
}

test("a terminal launch asks for the root's effort, then its speed, then the lanes' speed, and the root's requests and the run file follow", async () => {
  const h = load({ answers: ["max", "fast", "ultrafast"] });
  assert.equal(h.request(), undefined, "standard before anything is chosen");
  await h.start();
  assert.deepEqual(h.asked.map((a) => [a.title.split(" (")[0], a.timeout]), [["Reasoning effort for the root", ASK_TIMEOUT_MS], ["Speed for the root", ASK_TIMEOUT_MS], ["Speed for the lanes", ASK_TIMEOUT_MS]]);
  assert.deepEqual(h.request(), { model: "m", input: [], service_tier: "priority" });
  assert.equal(h.level(), "max");
  assert.equal(readEffort(h.runDir), "max");
  assert.deepEqual(readSpeed(h.runDir), { root: "fast", lanes: "ultrafast" });
  assert.equal(h.statuses.at(-1), "speed root fast · lanes ultra");
  assert.deepEqual(h.entries.at(-1), { type: ENTRY_TYPE, data: { root: "fast", lanes: "ultrafast" } });
});

test("a question left unanswered, or dismissed, is Standard", async () => {
  const h = load({ answers: [undefined, undefined, undefined] });
  await h.start();
  assert.equal(h.level(), "high", "an unanswered effort question keeps the launcher's effort");
  assert.equal(h.request(), undefined);
  assert.deepEqual(readSpeed(h.runDir), { root: "standard", lanes: "standard" });
});

test("no question outside the terminal UI, without a run dir, on a resume, or when the run already chose", async () => {
  for (const opts of [{ mode: "rpc" }, { hasUI: false }, { runDir: null }]) {
    const h = load({ ...opts, answers: ["fast", "fast"] });
    await h.start();
    assert.equal(h.asked.length, 0, JSON.stringify(opts));
    assert.equal(h.request(), undefined);
  }
  const resumed = load({ answers: ["fast", "fast"] });
  await resumed.start("resume");
  assert.equal(resumed.asked.length, 0);
  const dir = mkdtempSync(join(tmpdir(), "speed-run-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeSpeed(dir, { root: "ultrafast", lanes: "standard" });
  const chosen = load({ runDir: dir, answers: ["fast", "fast"] });
  await chosen.start();
  assert.equal(chosen.asked.length, 0);
  assert.deepEqual(chosen.request(), { model: "m", input: [], service_tier: "ultrafast" }, "a restarted root keeps the run's speed");
});

test("/speed changes the root or the lanes from the next request, and both at once", async () => {
  const h = load({ mode: "rpc" });
  await h.start();
  await h.run("lanes fast");
  assert.deepEqual(readSpeed(h.runDir), { root: "standard", lanes: "fast" });
  assert.equal(h.request(), undefined, "the root is unchanged");
  await h.run("root ultrafast");
  assert.deepEqual(h.request(), { model: "m", input: [], service_tier: "ultrafast" });
  assert.deepEqual(readSpeed(h.runDir), { root: "ultrafast", lanes: "fast" });
  await h.run("both normal");
  assert.equal(h.request(), undefined);
  assert.deepEqual(readSpeed(h.runDir), { root: "standard", lanes: "standard" });
  assert.match(h.notes.at(-1)!, /^speed root std · lanes std, from the next request$/);
});

test("/speed with no arguments asks for both and keeps what is dismissed", async () => {
  const h = load({ mode: "rpc" });
  await h.start();
  await h.run("both fast");
  h.asked.length = 0;
  const answers = ["ultrafast", undefined];
  (h.ctx.ui as any).select = async (title: string, options: string[]) => { h.asked.push({ title }); const w = answers.shift(); return w && options.find((x) => x.toLowerCase().startsWith(w)); };
  await h.run("");
  assert.equal(h.asked.length, 2);
  assert.deepEqual(readSpeed(h.runDir), { root: "ultrafast", lanes: "fast" });
});

test("a malformed /speed changes nothing and says how to use it", async () => {
  const h = load({ mode: "rpc" });
  await h.start();
  for (const bad of ["lanes", "lanes warp", "everyone fast", "root fast now"]) await h.run(bad);
  assert.deepEqual(readSpeed(h.runDir), undefined, "nothing was written");
  assert.equal(h.notes.length, 4);
  assert.ok(h.notes.every((n) => n.startsWith("usage: /speed")));
});

test("without a run dir /speed still sets the root and says the lanes stay standard", async () => {
  const h = load({ runDir: null, mode: "rpc" });
  await h.start();
  await h.run("both fast");
  assert.deepEqual(h.request(), { model: "m", input: [], service_tier: "priority" });
  assert.match(h.notes.at(-1)!, /lanes stay standard/);
});

test("a lane process registers nothing", () => {
  const h = load({ child: true });
  assert.equal(h.handlers.size, 0);
  assert.equal(h.commands.size, 0);
});

test("a resumed root warns once for Astra without changing other models or saved choices", async () => {
  const h = load();
  writeSpeed(h.runDir!, { root: "ultrafast", lanes: "ultrafast" });
  await h.start("resume");
  const request = h.handlers.get("before_provider_request")!;
  const send = () => request({ payload: { input: [] } }, { ...h.ctx, model: { id: "gpt-6.3-astra" } });
  assert.deepEqual(send(), { input: [], service_tier: "priority" });
  assert.deepEqual(send(), { input: [], service_tier: "priority" });
  assert.equal(h.notes.filter((n) => /astra has no Ultrafast, so this root uses Fast/.test(n)).length, 1);
  assert.ok(h.notes.some((n) => /Astra.*lanes.*Fast/.test(n)));
  assert.deepEqual(h.request(), { model: "m", input: [], service_tier: "ultrafast" });
  assert.deepEqual(readSpeed(h.runDir), { root: "ultrafast", lanes: "ultrafast" });
});

test("persistent sends its wire effort and instructions on Astra only, and ignores pi's own level until /effort leaves it", async () => {
  const h = load({ model: "gpt-6.3-astra", answers: ["persistent", "standard", "standard"] });
  assert.equal(h.prompt(), undefined);
  await h.start();
  assert.deepEqual(h.request(), { model: "gpt-6.3-astra", input: [], reasoning: { effort: "disabled", summary: "auto" } });
  assert.deepEqual(h.prompt(), { systemPrompt: `base\n\n${PERSISTENT_PROMPT}` });
  assert.equal(readEffort(h.runDir), "persistent");
  await h.run("root ultrafast");
  assert.deepEqual(h.request(), { model: "gpt-6.3-astra", input: [], reasoning: { effort: "disabled", summary: "auto" }, service_tier: "priority" });
  h.setLevel("low");
  assert.equal(readEffort(h.runDir), "persistent");
  assert.match(h.notes.at(-1)!, /\/effort <level> leaves it/);
  await h.effort("ultra");
  assert.equal(h.level(), "xhigh", "Codex's ultra is xhigh plus delegation");
  assert.deepEqual(h.request(), { model: "gpt-6.3-astra", input: [], reasoning: { effort: "xhigh", summary: "auto" }, service_tier: "priority" });
  assert.equal(h.prompt(), undefined);

  const switched = load({ model: "gpt-6.3-astra" });
  await switched.start("resume");
  await switched.effort("persistent");
  assert.equal(switched.shownEffort(), "persistent");
  switched.model.id = "gpt-6.2-sol";
  switched.handlers.get("model_select")!({}, switched.ctx);
  assert.equal(switched.shownEffort(), null, "another model shows pi's own level, which is what is sent");
  assert.equal((switched.request() as { reasoning: { effort: string } } | undefined), undefined);
  switched.model.id = "gpt-6.3-astra";
  assert.equal(switched.shownEffort(), "persistent");

  const sol = load({ model: "gpt-6.2-sol" });
  await sol.effort("persistent");
  assert.match(sol.notes.at(-1)!, /no persistent effort/);
  assert.equal(readEffort(sol.runDir), undefined);
});

test("a restarted root keeps the run's effort; a session with history keeps its own level", async () => {
  const dir = mkdtempSync(join(tmpdir(), "speed-run-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeSpeed(dir, { root: "standard", lanes: "standard" });
  writeEffort(dir, "max");
  const restarted = load({ runDir: dir });
  await restarted.start();
  assert.equal(restarted.asked.length, 0);
  assert.equal(restarted.level(), "max");
  const resumed = load({ runDir: dir, history: true });
  await resumed.start();
  assert.equal(resumed.level(), "high");
  resumed.setLevel("medium");
  assert.equal(readEffort(dir), "medium", "a /thinking change is what the next restart uses");
  writeEffort(dir, "persistent");
  const persistent = load({ runDir: dir, history: true, model: "gpt-6.3-astra" });
  await persistent.start();
  assert.equal((persistent.request() as { reasoning: { effort: string } }).reasoning.effort, "disabled");
});

test("a new Orca chat is asked without a timeout, and a dismissed question ends the rest", async () => {
  const h = load({ chat: true, answers: ["max", "fast", "ultrafast"] });
  await h.start();
  assert.deepEqual(h.asked.map((a) => a.timeout), [undefined, undefined, undefined]);
  assert.equal(h.level(), "max");
  assert.deepEqual(readSpeed(h.runDir), { root: "fast", lanes: "ultrafast" });
  assert.match(h.messages.at(-1)!.text, /effort max · speed root fast · lanes ultra \(Fast on Astra/);
  assert.deepEqual(h.messages.at(-1)!.options, { triggerTurn: false }, "never starts or steers a turn");

  const dismissed = load({ chat: true, answers: [undefined, "fast", "fast"] });
  await dismissed.start();
  assert.equal(dismissed.asked.length, 1);
  assert.equal(dismissed.level(), "high");
  assert.deepEqual(readSpeed(dismissed.runDir), { root: "standard", lanes: "standard" });
  assert.equal(dismissed.messages.length, 0);
});

test("a command typed while an Orca chat's launch question is open wins over it", async () => {
  const h = load({ chat: true });
  let settle: (picked?: string) => void = () => {};
  (h.ctx.ui as any).select = (title: string, options: string[], o?: { signal?: AbortSignal }) => new Promise((resolve) => {
    h.asked.push({ title });
    settle = () => resolve(options.at(-1));
    o?.signal?.addEventListener("abort", () => resolve(undefined));
  });
  await h.start();
  await h.run("both fast");
  settle();
  await flush();
  assert.equal(h.asked.length, 1);
  assert.equal(h.level(), "high");
  assert.deepEqual(readSpeed(h.runDir), { root: "fast", lanes: "fast" });
});

test("a terminal relaunch with resume restores the session's recorded speed and persistent effort without asking", async () => {
  const said = { type: "message" };
  const h = load({ model: "gpt-6.3-astra", answers: ["low", "standard", "standard"], branch: [
    { type: "custom", customType: EFFORT_ENTRY_TYPE, data: { effort: "persistent" } }, said,
    { type: "custom", customType: ENTRY_TYPE, data: { root: "fast", lanes: "ultrafast" } },
  ] });
  await h.start();
  assert.equal(h.asked.length, 0);
  assert.deepEqual(readSpeed(h.runDir), { root: "fast", lanes: "ultrafast" });
  assert.equal(readEffort(h.runDir), "persistent");
  assert.deepEqual(h.request(), { model: "gpt-6.3-astra", input: [], reasoning: { effort: "disabled", summary: "auto" }, service_tier: "priority" });
});

test("a terminal relaunch with resume asks only for what the session has not recorded", async () => {
  const said = { type: "message" };
  const titles = (h: ReturnType<typeof load>) => h.asked.map((a) => a.title.split(" (")[0]);
  const nothing = load({ history: true });
  await nothing.start();
  assert.deepEqual(titles(nothing), ["Reasoning effort for the root", "Speed for the root", "Speed for the lanes"]);
  const effortOnly = load({ model: "gpt-6.3-astra", answers: ["fast", "standard"], branch: [said, { type: "custom", customType: EFFORT_ENTRY_TYPE, data: { effort: "persistent" } }] });
  await effortOnly.start();
  assert.deepEqual(titles(effortOnly), ["Speed for the root", "Speed for the lanes"]);
  assert.deepEqual(readSpeed(effortOnly.runDir), { root: "fast", lanes: "standard" });
  assert.equal(readEffort(effortOnly.runDir), "persistent");
});

test("an in-session /resume in the terminal goes by the run's files, not the session's record", async () => {
  const h = load({ answers: ["low"], branch: [{ type: "message" }, { type: "custom", customType: ENTRY_TYPE, data: { root: "fast", lanes: "fast" } }] });
  await h.start("resume");
  assert.equal(h.asked.length, 0);
  assert.equal(h.request(), undefined);
  assert.equal(readSpeed(h.runDir), undefined);
});

test("a reopened Orca chat keeps the session's choices in its new run dir and is not asked again", async () => {
  const said = { type: "message" };
  const h = load({ chat: true, model: "gpt-6.3-astra", answers: ["low"], branch: [
    { type: "custom", customType: ENTRY_TYPE, data: { root: "standard", lanes: "standard" } }, said,
    { type: "custom", customType: ENTRY_TYPE, data: { root: "fast", lanes: "ultrafast" } },
    { type: "custom", customType: EFFORT_ENTRY_TYPE, data: { effort: "persistent" } },
  ] });
  await h.start();
  assert.equal(h.asked.length, 0);
  assert.deepEqual(readSpeed(h.runDir), { root: "fast", lanes: "ultrafast" });
  assert.equal(readEffort(h.runDir), "persistent");
  assert.equal(h.shownEffort(), "persistent");
  const older = load({ chat: true, answers: ["low"], branch: [said] });
  await older.start();
  assert.equal(older.asked.length, 0, "a chat with messages and no recorded choice is left alone");
});
