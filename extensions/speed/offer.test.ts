// The Ultrafast offer on a home whose provider serves Ultrafast under another model name: the real speed
// extension with a real check command.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupAll, FAUX_EXTENSION, freshDir, startPiRpc, writeFauxScript, type RpcEvent } from "../loop-guard/rpc-test-helpers.ts";
import { scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import speedExtension from "./index.ts";
import { loadOfferCheck, readOffer } from "./offer.ts";
import { readSpeed } from "./tier.ts";

scrubCallerProcessEnv();
after(cleanupAll);

const soon = (ms: number) => new Date(Date.now() + ms).toISOString();

/** A home on one provider with an Ultrafast name for `open-large`, whose check prints `answer.json`. */
function makeHome(answer: unknown): { home: string; answer: (next: unknown) => void } {
  const home = mkdtempSync(join(tmpdir(), "offer-home-"));
  after(() => rmSync(home, { recursive: true, force: true }));
  const put = (next: unknown) => writeFileSync(join(home, "answer.json"), JSON.stringify(next));
  put(answer);
  const pattern = "^open-(large|small)$";
  writeFileSync(join(home, "settings.json"), JSON.stringify({ loopPi: {
    modelFamily: { provider: "gateway", pattern, also: [{ provider: "gateway", pattern, serviceTier: false, ultrafast: { "open-large": "open-large-quick" } }] },
    rootRoute: { provider: "gateway", model: "open-large" },
    ultrafastOffer: { command: [process.execPath, "-e", "process.stdout.write(require('fs').readFileSync(process.argv[1]))", "{agentDir}/answer.json"] },
  } }));
  return { home, answer: put };
}

type Handler = (event: unknown, ctx: unknown) => unknown;

async function launch(home: string, answers: string[] = []) {
  const runDir = mkdtempSync(join(tmpdir(), "offer-run-"));
  const handlers = new Map<string, Handler>();
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  const notes: string[] = [];
  const asked: { title: string; options: string[] }[] = [];
  const ctx = {
    mode: "tui", hasUI: true, model: { provider: "gateway", id: "open-large", thinkingLevelMap: {} },
    sessionManager: { getBranch: () => [] },
    ui: {
      notify: (text: string) => notes.push(text),
      select: async (title: string, options: string[]) => {
        asked.push({ title, options });
        const want = title.startsWith("Speed") ? answers.shift() : undefined;
        return options.find((o) => want !== undefined && o.toLowerCase().startsWith(want));
      },
    },
  };
  const saved = { home: process.env.PI_CODING_AGENT_DIR, child: process.env.PI_SUBAGENT_CHILD };
  process.env.PI_CODING_AGENT_DIR = home;
  delete process.env.PI_SUBAGENT_CHILD;
  try {
    speedExtension({
      getThinkingLevel: () => "high", setThinkingLevel: () => {}, sendMessage: () => {}, appendEntry: () => {},
      on: (name: string, h: Handler) => handlers.set(name, h), events: { on: () => {}, emit: () => {} },
      registerCommand: (name: string, c: typeof command) => { if (name === "speed") command = c; },
    } as never, { runDir: () => runDir });
  } finally {
    if (saved.home === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.home;
    if (saved.child !== undefined) process.env.PI_SUBAGENT_CHILD = saved.child;
  }
  after(() => { handlers.get("session_shutdown")!({}, ctx); rmSync(runDir, { recursive: true, force: true }); });
  handlers.get("session_start")!({ reason: "startup" }, ctx);
  for (let i = 0; i < 400 && readSpeed(runDir) === undefined; i++) await new Promise((r) => setTimeout(r, 25));
  // The launch answers are written a tick after the offer.
  await new Promise((r) => setTimeout(r, 50));
  const model = (id = "open-large") => {
    const payload = { model: id };
    const sent = handlers.get("before_provider_request")!({ payload }, { ...ctx, model: { ...ctx.model, id } }) as typeof payload | undefined;
    return (sent ?? payload).model;
  };
  return { runDir, notes, asked, model, speed: (args: string) => command!.handler(args, ctx) };
}

test("a live offer turns Ultrafast on without a speed question, and a slower choice refuses it until auto", async () => {
  const until = soon(3_600_000);
  const s = await launch(makeHome({ until }).home);
  assert.deepEqual(s.asked.map((a) => a.title.split(" (")[0]), ["Reasoning effort for the root"]);
  assert.deepEqual(readSpeed(s.runDir), { root: "standard", lanes: "standard", offerUntil: until });
  assert.equal(s.model(), "open-large-quick");
  assert.equal(s.model("open-small"), "open-small");
  assert.ok(s.notes.some((n) => n.startsWith("Ultrafast offer until ")), s.notes.join("\n"));
  assert.ok(s.notes.at(-1)!.endsWith("speed root ultra (offer) · lanes ultra (offer)"));
  await s.speed("");
  assert.equal(s.model(), "open-large-quick", "two dismissed questions refuse nothing");
  await s.speed("root standard");
  assert.equal(s.model(), "open-large");
  assert.deepEqual(readSpeed(s.runDir), { root: "standard", lanes: "standard", offerUntil: until, noOffer: ["root"] });
  await s.speed("both auto");
  assert.equal(s.model(), "open-large-quick");
  assert.deepEqual(readSpeed(s.runDir), { root: "standard", lanes: "standard", offerUntil: until });
});

test("with no offer the launch asks Standard or Ultrafast, and /speed auto looks again", async () => {
  const home = makeHome({ until: null });
  const s = await launch(home.home, ["standard", "ultrafast"]);
  const speeds = s.asked.filter((a) => a.title.startsWith("Speed"));
  assert.equal(speeds.length, 2);
  for (const { options } of speeds) assert.deepEqual(options.map((o) => o.split(" ")[0]), ["Standard", "Ultrafast"]);
  assert.deepEqual(readSpeed(s.runDir), { root: "standard", lanes: "ultrafast" });
  assert.equal(s.model(), "open-large");
  await s.speed("both fast");
  assert.match(s.notes.at(-1)!, /^usage: .*\[standard\|ultrafast\|auto\]/, "the provider has no Fast");
  await s.speed("root ultrafast");
  assert.equal(s.model(), "open-large-quick");
  const until = soon(3_600_000);
  home.answer({ until });
  await s.speed("both auto");
  assert.deepEqual(readSpeed(s.runDir), { root: "standard", lanes: "standard", offerUntil: until });
});

test("an offer that ends during the run returns the root to the chosen speed and says so", async () => {
  const home = makeHome({ until: soon(1_500) });
  const s = await launch(home.home);
  assert.equal(s.model(), "open-large-quick");
  home.answer({ until: null });
  for (let i = 0; i < 200 && !s.notes.some((n) => n.startsWith("The Ultrafast offer ended")); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(s.notes.find((n) => n.startsWith("The Ultrafast offer ended")), "The Ultrafast offer ended: speed root std · lanes std");
  assert.equal(s.model(), "open-large");
  assert.deepEqual(readSpeed(s.runDir), { root: "standard", lanes: "standard" });
});

test("the check command's answer is an end time, null or nothing usable", async () => {
  const say = (out: string, code = 0) => readOffer([process.execPath, "-e", `process.stdout.write(${JSON.stringify(out)}); process.exitCode = ${code}`]);
  assert.equal(await say('{"until":"2026-01-01T13:00:00Z"}'), "2026-01-01T13:00:00.000Z");
  assert.equal(await say('{"until":null}'), null);
  for (const out of ["", "{}", "null", '{"until":"later"}', '{"until":5}']) assert.equal(await say(out), undefined, out);
  assert.equal(await say('{"until":null}', 1), undefined, "a failed command gives no answer");
  assert.equal(await readOffer([join(tmpdir(), "no-such-command")]), undefined);
});

test("the setting needs an argv of strings; the interval defaults to ten minutes and has a floor", () => {
  const { home } = makeHome(null);
  const file = join(home, "settings.json");
  const load = (ultrafastOffer: unknown) => { writeFileSync(file, JSON.stringify({ loopPi: { ultrafastOffer } })); return loadOfferCheck(home); };
  assert.deepEqual(load({ command: ["check", "{agentDir}/x"] }), { command: ["check", `${home}/x`], intervalMs: 600_000 });
  assert.equal(load({ command: ["check"], intervalMs: 5 })?.intervalMs, 60_000);
  for (const bad of [undefined, {}, { command: "check" }, { command: [] }, { command: ["a", 1] }]) assert.equal(load(bad), null);
});

test("the pinned pi runs the check at launch, before the first prompt is sent, and shows the offer", { timeout: 60_000 }, async () => {
  const runDir = freshDir("offer-run-");
  const { home } = makeHome({ until: soon(3_600_000) });
  const session = startPiRpc({
    extensions: [FAUX_EXTENSION, join(import.meta.dirname, "index.ts"), join(import.meta.dirname, "..", "loop-status", "index.ts")], agentDir: home, cwd: freshDir("offer-cwd-"),
    subagentTempRoot: freshDir(), fauxScriptPath: writeFauxScript([{ match: ".*", text: "ok" }]), env: { LOOP_PI_RUN_DIR: runDir },
  });
  try {
    session.send({ type: "prompt", id: "a", message: "hello" });
    await session.waitFor((e: RpcEvent) => e.type === "agent_settled", 30_000);
    assert.ok(existsSync(join(runDir, "speed.json")));
    assert.ok(JSON.parse(readFileSync(join(runDir, "speed.json"), "utf8")).offerUntil);
    await session.waitFor((e: RpcEvent) => e.type === "extension_ui_request" && e.method === "setWidget"
      && Array.isArray(e.widgetLines) && (e.widgetLines as string[]).some((line) => line.includes("speed ultra (offer) · lanes ultra (offer)")), 20_000);
  } finally {
    await session.close();
  }
});
