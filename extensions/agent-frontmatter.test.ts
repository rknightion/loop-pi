import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bundledModuleUrl } from "./loop-guard/rpc-test-helpers.ts";

// Execute the module from the package entry's reachable bundle, exactly as the runtime does.
const { parseFrontmatter, parseFrontmatterList } = await import(bundledModuleUrl("agents/frontmatter", ["parseFrontmatter", "parseFrontmatterList"]));
const writerTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "watch_process"];
const expectations: Record<string, { tools: string[]; allowedAgents?: string[] }> = {
  worker: { tools: writerTools },
  composer: { tools: writerTools },
  senior: { tools: [...writerTools, "subagent"] },
  "senior-escalation": { tools: writerTools },
  reviewer: { tools: ["read", "grep", "find", "ls", "bash"] },
  scout: { tools: ["read", "grep", "find", "ls", "bash"] },
};
for (const [agent, expected] of Object.entries(expectations)) {
  test(`runtime frontmatter fence: ${agent}`, () => {
    let text = readFileSync(new URL(`../home/agents/${agent}.md`, import.meta.url), "utf8");
    if (process.env.LOOP_PI_FRONTMATTER_NEGATIVE === "1" && agent === "reviewer") {
      text = text.replace(/^tools:.*$/m, "tools:\n  - read\n  - grep\n  - find\n  - ls\n  - bash\n\n  - edit");
    }
    const { frontmatter: f } = parseFrontmatter(text);
    assert.deepEqual(parseFrontmatterList(f.tools), expected.tools);
    assert.deepEqual(parseFrontmatterList(f.allowedAgents), expected.allowedAgents);
    assert.equal(f.launcher, "nopush");
    assert.equal(f.async, "true");
    // The child extension allowlist: ambient extensions stay off, the telemetry extension loads.
    assert.deepEqual(parseFrontmatterList(f.extensions), ["{{HOME}}/vendor/agento11y-pi/dist/index.js"]);
  });
}

const TEST_RULE = "Run the narrowest test for the change, never a full suite, unless `LOOP.md` says hosted only.";
const fold = (text: string) => text.replace(/\s+/g, " ");

test("writer briefs and lane policy hold the shared narrowest-test rule", () => {
  for (const rel of [
    "../home/agents/worker.md",
    "../home/agents/composer.md",
    "../home/agents/senior.md",
    "../home/agents/senior-escalation.md",
    "../home/lane-policy.md",
  ]) {
    const text = fold(readFileSync(new URL(rel, import.meta.url), "utf8"));
    assert.ok(text.includes(TEST_RULE), `${rel} missing shared test rule`);
    assert.ok(!text.includes("Run no test suites"), `${rel} still forbids running tests`);
  }
});

test("reviewer brief separates completion status from PASS/FAIL verdict", () => {
  const text = readFileSync(new URL("../home/agents/reviewer.md", import.meta.url), "utf8");
  const flat = fold(text);
  assert.ok(flat.includes("`status` says whether the review finished"), "reviewer.md missing status meaning");
  assert.ok(flat.includes("`verdict`"), "reviewer.md missing verdict field guidance");
  assert.match(text, /"verdict":\s*"PASS\|FAIL"/);
});
