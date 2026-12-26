// The tier module the root and every lane share: what each tier sends, how the run file is read and written.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { formatSpeed, parseTier, readSpeed, SPEED_FILE, withTier, writeSpeed } from "./tier.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "speed-tier-")); dirs.push(d); return d; };

test("fast asks for priority, ultrafast for ultrafast, standard leaves the payload alone", () => {
  const payload = { model: "gpt-6.2-sol", input: [], service_tier: "default" };
  assert.deepEqual(withTier(payload, "fast"), { ...payload, service_tier: "priority" });
  assert.deepEqual(withTier(payload, "ultrafast"), { ...payload, service_tier: "ultrafast" });
  assert.equal(withTier(payload, "standard"), undefined);
  assert.equal(withTier(undefined, "fast"), undefined);
  assert.equal(withTier([1], "fast"), undefined);
  assert.deepEqual(payload, { model: "gpt-6.2-sol", input: [], service_tier: "default" }, "the original is not mutated");
});

test("normal and default mean standard; anything else is not a tier", () => {
  assert.equal(parseTier("Normal"), "standard");
  assert.equal(parseTier("default"), "standard");
  assert.equal(parseTier(" ULTRAFAST "), "ultrafast");
  assert.equal(parseTier("priority"), undefined);
  assert.equal(parseTier(undefined), undefined);
});

test("models without Ultrafast use Fast instead, including over stale wire values", () => {
  for (const model of ["gpt-6.1-terra", "gpt-6-luna", "openai/gpt-6.3-astra"]) {
    assert.deepEqual(withTier({ model }, "ultrafast"), { model, service_tier: "priority" });
  }
  const payload = { model: "gpt-6.3-astra", input: [], service_tier: "ultrafast" };
  assert.deepEqual(withTier(payload, "ultrafast"), { ...payload, service_tier: "priority" });
  assert.deepEqual(withTier(payload, "fast"), { ...payload, service_tier: "priority" });
  assert.equal(withTier(payload, "standard"), undefined);
  assert.equal(payload.service_tier, "ultrafast");
});

test("the run file round-trips, is replaced whole and reads as nothing when absent or malformed", () => {
  const dir = fresh();
  assert.equal(readSpeed(dir), undefined);
  assert.equal(readSpeed(undefined), undefined);
  writeSpeed(dir, { root: "fast", lanes: "ultrafast" });
  assert.deepEqual(readSpeed(dir), { root: "fast", lanes: "ultrafast" });
  writeSpeed(dir, { root: "standard", lanes: "fast" });
  assert.deepEqual(readSpeed(dir), { root: "standard", lanes: "fast" });
  assert.deepEqual(readdirSync(dir), [SPEED_FILE], "no temporary file is left behind");
  writeFileSync(join(dir, SPEED_FILE), '{"root":"warp","lanes":"fast"}');
  assert.equal(readSpeed(dir), undefined);
  writeFileSync(join(dir, SPEED_FILE), "{");
  assert.equal(readSpeed(dir), undefined);
});

test("the status text names both", () => {
  assert.equal(formatSpeed({ root: "fast", lanes: "ultrafast" }), "speed root fast · lanes ultra");
});
