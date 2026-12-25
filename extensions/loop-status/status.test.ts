import assert from "node:assert/strict";
import { test } from "node:test";

import { formatAge, formatPanel, loopState, nextDeadline, plainPanel, RESUME_RECHECK_GRACE_MS, styledPanel, waitingNote, type LoopFacts, type PanelInput } from "./status.ts";

const NOW = Date.parse("2026-10-08T12:00:00Z");
const BASE: PanelInput = { state: { kind: "waiting" }, lanes: [], timers: [], watchers: [], nudges: 0, maxNudges: 3, heartbeatAt: null, now: NOW };
const plain = (input: Partial<PanelInput>): string[] => plainPanel(formatPanel({ ...BASE, ...input }));
const line = (input: Partial<PanelInput>, label: string): string => plain(input).find((l) => l.startsWith(label + " "))!;

test("formatAge is seconds, minutes, then hours and minutes", () => {
  assert.equal(formatAge(45_000), "45s");
  assert.equal(formatAge(7 * 60_000 + 59_000), "7m");
  assert.equal(formatAge(2 * 3_600_000 + 5 * 60_000), "2h05m");
  assert.equal(formatAge(-5_000), "0s");
});

test("nextDeadline is the earliest valid time across timers and watchers", () => {
  const timers = [{ at: "2026-10-08T14:00:00Z" }, { at: "garbage" }];
  const watchers = [{ deadline: "2026-10-08T13:00:00Z" }, {}];
  assert.equal(nextDeadline(timers, watchers), Date.parse("2026-10-08T13:00:00Z"));
  assert.equal(nextDeadline([], []), null);
  assert.equal(nextDeadline(null, null), null);
});

test("an idle root has three labelled lines, and no loop-wait reply shows as unknown rather than zero", () => {
  assert.deepEqual(plain({ state: { kind: "none" }, timers: null, watchers: null, nudges: null }), [
    "loop  ○ no loop · timers ? · watchers ?",
    "lanes 0 lanes",
    "root  nudge 0/3 · hb -",
  ]);
});

test("each loop state has its own word", () => {
  const state = (s: PanelInput["state"]) => line({ state: s }, "loop").split(" · ")[0];
  assert.equal(state({ kind: "working" }), "loop  ● working");
  assert.equal(state({ kind: "waiting" }), "loop  ◐ waiting");
  assert.match(state({ kind: "retrying", at: NOW + 60_000 }), /^loop  ↻ retrying at \d\d:\d\d$/);
  assert.equal(state({ kind: "owner" }), "loop  ■ needs you");
  assert.equal(state({ kind: "closed" }), "loop  ✓ closed");
});

test("the next deadline shows its clock time and how far off it is", () => {
  const timers = [{ at: new Date(NOW + 37 * 60_000).toISOString() }];
  assert.match(line({ timers }, "loop"), /^loop  ◐ waiting · 1 timer · 0 watchers · next \d\d:\d\d \(in 37m\)$/);
});

test("the lanes line names the oldest lanes with their age, counts the rest, then nested runs and spend", () => {
  const lanes = [
    { agent: "worker", startedAt: NOW - 12 * 60_000 },
    { agent: "scout", startedAt: NOW - 3 * 60_000 },
    { agent: null, startedAt: null },
    { agent: "senior", startedAt: NOW },
  ];
  assert.equal(line({ lanes, laneCap: 4, nested: 1, laneCost: 0.423 }, "lanes"), "lanes 4/4 · worker 12m · scout 3m · subagent · +1 more · +1 nested · $0.42 spent");
  assert.equal(line({ lanes: lanes.slice(0, 1), laneCost: 0.004 }, "lanes"), "lanes 1 lane · worker 12m · <$0.01 spent");
});

test("a known slot cap shows as lanes over cap; an unknown or invalid cap keeps the bare count", () => {
  assert.equal(line({ laneCap: 1 }, "lanes"), "lanes 0/1");
  assert.equal(line({ laneCap: null }, "lanes"), "lanes 0 lanes");
  assert.equal(line({ laneCap: 0 }, "lanes"), "lanes 0 lanes");
});

test("the root line holds model, effort, model time, the nudge chain, the heartbeat and the speed tiers", () => {
  const modelTime = { state: "known" as const, modelMs: 45 * 60_000, wallMs: 190 * 60_000, share: 0.62, requests: 9 };
  assert.equal(
    line({ model: "gpt-6.3-astra", effort: "high", modelTime, nudges: 2, heartbeatAt: NOW - 185_000, speed: { root: "std", lanes: "fast" } }, "root"),
    "root  gpt-6.3-astra · high (/thinking, Shift+Tab) · model 62% of 3h10m · nudge 2/3 · hb 3m ago · speed std · lanes fast",
  );
  assert.equal(line({ model: "gpt-6.2-sol", effort: null }, "root"), "root  gpt-6.2-sol · nudge 0/3 · hb -");
  assert.equal(line({ model: null, effort: "medium" }, "root"), "root  medium (/thinking, Shift+Tab) · nudge 0/3 · hb -");
  assert.equal(line({ modelTime: { state: "unknown" } }, "root"), "root  model ? · nudge 0/3 · hb -");
  assert.equal(line({ modelTime: { state: "none" } }, "root"), "root  nudge 0/3 · hb -");
});

test("the plan line shows only when plan-usage answers, and an unreadable reading is codex ?", () => {
  assert.equal(plain({}).length, 3);
  assert.equal(line({ plan: null }, "plan"), "plan  codex ?");
  const plan = { windows: [{ percent: 40, label: "5h" }, { percent: 82, label: "wk" }], reset: "Thu 07:37", credits: "20.4k cr", resetCredits: "2 resets" };
  assert.equal(line({ plan }, "plan"), "plan  40% 5h / 82% wk · resets Thu 07:37 · 20.4k cr · 2 resets");
});

test("tones mark what needs attention", () => {
  const tones = (input: Partial<PanelInput>, label: string): Record<string, string> => {
    const l = formatPanel({ ...BASE, ...input }).find((x) => x.label === label)!;
    return Object.fromEntries(l.spans.map((s) => [s.text, s.tone]));
  };
  const plan = { windows: [{ percent: 40, label: "5h" }, { percent: 80, label: "wk" }, { percent: 95, label: "2wk" }], reset: null, credits: null, resetCredits: null };
  const t = tones({ plan }, "plan");
  assert.deepEqual([t["40%"], t["80%"], t["95%"]], ["success", "warning", "error"]);
  assert.equal(tones({ nudges: 1 }, "root")["nudge 1/3"], "warning");
  assert.equal(tones({ nudges: 3 }, "root")["nudge 3/3"], "error");
  assert.equal(tones({ modelTime: { state: "known", modelMs: 1, wallMs: 2, share: 0.7, requests: 1 } }, "root")["70%"], "warning");
  assert.equal(tones({ speed: { root: "std", lanes: "ultra" } }, "root")["ultra"], "warning");
  assert.equal(tones({ state: { kind: "owner" } }, "loop")["■ needs you"], "error");
  assert.equal(tones({ timers: null }, "loop")["timers ?"], "warning");
});

test("the styled panel colours the label and each span by tone", () => {
  const out = styledPanel(formatPanel({ ...BASE, state: { kind: "working" } }), (tone, text) => `<${tone}>${text}`);
  assert.equal(out[0], "<accent>loop  <accent>● working<dim> · <dim>0 timers<dim> · <dim>0 watchers");
});

const idle: LoopFacts = { armed: true, closed: false, lanes: 0, nested: 0, timers: [], watchers: [], resumeDueAt: null };
const inAnHour = new Date(Date.now() + 3_600_000).toISOString();

test("waitingNote names what an armed loop waits on, and is null when it waits on nothing", () => {
  const cases: [string, Partial<LoopFacts>, RegExp][] = [
    ["a lane", { lanes: 1 }, /^Loop waiting on 1 lane$/],
    ["lanes with nested runs", { lanes: 2, nested: 3 }, /^Loop waiting on 2 lanes \(\+3 nested\)$/],
    ["only nested runs", { nested: 1 }, /^Loop waiting on 1 nested run$/],
    ["a timer", { timers: [{ at: inAnHour }] }, /^Loop waiting on 1 timer, next \d\d:\d\d$/],
    ["a watcher with a deadline", { watchers: [{ deadline: inAnHour }] }, /^Loop waiting on 1 watcher, next \d\d:\d\d$/],
    ["a watcher without one", { watchers: [{}] }, /^Loop waiting on 1 watcher$/],
  ];
  for (const [label, facts, message] of cases) assert.match(String(waitingNote({ ...idle, ...facts })), message, label);
  assert.equal(waitingNote(idle), null);
});

test("loopState: closed beats running, running beats resting, and a resting armed loop waits, retries or needs the owner", () => {
  assert.deepEqual(loopState({ ...idle, closed: true, lanes: 2 }, true), { kind: "closed" });
  assert.deepEqual(loopState(idle, true), { kind: "working" });
  assert.deepEqual(loopState({ ...idle, armed: false }, false), { kind: "none" });
  assert.deepEqual(loopState({ ...idle, lanes: 1 }, false), { kind: "waiting" });
  assert.deepEqual(loopState(idle, false), { kind: "owner" });
  const due = Date.now() + 60_000;
  assert.deepEqual(loopState({ ...idle, resumeDueAt: due }, false), { kind: "retrying", at: due });
  const stale = Date.now() - RESUME_RECHECK_GRACE_MS - 1;
  assert.deepEqual(loopState({ ...idle, resumeDueAt: stale }, false), { kind: "owner" }, "a resume due long ago is stale");
});
