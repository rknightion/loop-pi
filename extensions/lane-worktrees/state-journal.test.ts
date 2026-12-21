// The incremental state journal: what a reader folds from its entries is always the state at the
// time of the entry, bytes grow with the number of changes rather than with its square, and a failed
// or interrupted write never loses a key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDelta, type Collections, type Delta, StateJournal } from "./state-journal.ts";

type Entry = { full: Record<string, [string, unknown][]> } | { delta: Delta };

const copy = (now: Collections) => Object.fromEntries(Object.entries(now).map(([name, items]) => [name, [...items].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))] as [string, unknown]).sort()]));

/** What a reader rebuilds from the entries, in order: a full copy replaces, a delta changes keys. */
function fold(entries: Entry[], names: string[]): Record<string, [string, unknown][]> {
  const state: Collections = Object.fromEntries(names.map((n) => [n, new Map()]));
  for (const entry of entries) {
    if ("full" in entry) for (const n of names) state[n] = new Map(entry.full[n]);
    else applyDelta(state, JSON.parse(JSON.stringify(entry.delta)));
  }
  return copy(state);
}

function harness() {
  const journal = new StateJournal();
  const entries: Entry[] = [];
  const bytes = () => entries.reduce((sum, e) => sum + JSON.stringify(e).length, 0);
  return {
    journal,
    entries,
    bytes,
    write(now: Collections, fail = false) {
      journal.write(now, (delta) => {
        if (fail) throw new Error("disk full");
        entries.push(delta ? { delta } : { full: Object.fromEntries(Object.entries(now).map(([n, items]) => [n, JSON.parse(JSON.stringify([...items]))])) });
      });
    },
  };
}

const tree = (lane: string, runs = 0) => ({ lane, task: `task of ${lane}`, path: `/runs/worktrees/${lane}`, branch: `loop/${lane}`, runs: Array.from({ length: runs }, (_, i) => `run-${lane}-${i}`), identity: "x".repeat(300) });

test("the state a reader folds equals the state written, after every write and at every cut", () => {
  const h = harness();
  const now: Collections = { trees: new Map(), retired: new Map(), seq: new Map([["", null]]) };
  const names = Object.keys(now);
  const at: Record<string, [string, unknown][]>[] = [];
  const mark = () => {
    const before = h.entries.length;
    h.write(now);
    if (h.entries.length > before) at[h.entries.length - 1] = copy(now);
  };
  for (let i = 0; i < 60; i++) {
    now.trees.set(`L${i}`, tree(`L${i}`));
    mark();
    if (i % 3 === 0) {
      (now.trees.get(`L${i}`) as { runs: string[] }).runs.push(`run-${i}`);
      mark();
    }
    if (i % 5 === 4) {
      now.trees.delete(`L${i - 3}`);
      now.retired.set(`run-${i}`, true);
      now.seq.set("", i);
      mark();
    }
    mark(); // no change: nothing is appended
  }
  assert.ok(h.entries.some((e) => "delta" in e), "deltas are used");
  assert.ok(h.entries.some((e) => "full" in e), "and so are full copies");
  for (let cut = 1; cut <= h.entries.length; cut++) {
    assert.deepEqual(fold(h.entries.slice(0, cut), names), at[cut - 1], `a session cut after entry ${cut} must restore the state at that entry`);
  }
});

test("bytes written grow with the number of changes, not with its square", () => {
  const sizeAfter = (lanes: number) => {
    const h = harness();
    const now: Collections = { trees: new Map(), retired: new Map() };
    for (let i = 0; i < lanes; i++) {
      now.trees.set(`L${i}`, tree(`L${i}`, 2));
      h.write(now);
      (now.trees.get(`L${i}`) as { runs: string[] }).runs.push("another");
      h.write(now);
    }
    return h.bytes();
  };
  const small = sizeAfter(150);
  const large = sizeAfter(300);
  assert.ok(large / small < 2.6, `doubling the lanes grew the bytes by ${(large / small).toFixed(2)}x; a full copy per change grows them about 4x`);
});

test("a failed write leaves the baseline alone, so the next write carries both changes", () => {
  const h = harness();
  const now: Collections = { trees: new Map([["A", tree("A")]]) };
  h.write(now);
  now.trees.set("B", tree("B"));
  h.write(now);
  now.trees.set("C", tree("C"));
  assert.throws(() => h.write(now, true), /disk full/);
  now.trees.delete("A");
  h.write(now);
  assert.deepEqual(fold(h.entries, ["trees"]), copy(now));
});

test("invalidate makes the next write a full copy, and a full copy replaces what a reader had", () => {
  const h = harness();
  const now: Collections = { trees: new Map([["A", tree("A")], ["B", tree("B")]]) };
  h.write(now);
  now.trees.set("C", tree("C"));
  h.write(now);
  assert.ok("delta" in h.entries.at(-1)!);
  h.journal.invalidate();
  now.trees.delete("B");
  h.write(now);
  assert.ok("full" in h.entries.at(-1)!, "after a tree switch or a session start the session holds nothing known");
  assert.deepEqual(fold(h.entries, ["trees"]), copy(now));
});

test("a delta naming an unknown collection, or a key that is not there, is skipped", () => {
  const state: Collections = { trees: new Map([["A", 1]]) };
  applyDelta(state, { set: { nowhere: [["x", 1]], trees: [["B", 2], "junk", [7, 7]] }, del: { trees: ["missing"], nowhere: ["y"] } });
  applyDelta(state, null);
  applyDelta(state, { set: "broken", del: 3 });
  assert.deepEqual([...state.trees], [["A", 1], ["B", 2]]);
});
