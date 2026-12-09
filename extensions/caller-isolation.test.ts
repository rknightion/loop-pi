// Proves that test entrypoints and hermetic environment builders scrub the caller's live
// run/agent/session/child state unless a fixture explicitly supplies its own scratch values.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface CallerSentinel {
  root: string;
  runDir: string;
  agentDir: string;
  subagentTempRoot: string;
  historyPath: string;
  lanesPath: string;
  historyText: string;
  lanesText: string;
  env: NodeJS.ProcessEnv;
}

function makeCallerSentinel(): CallerSentinel {
  const root = mkdtempSync(join(tmpdir(), "loop-pi-caller-sentinel-"));
  dirs.push(root);
  const runDir = join(root, "run");
  const agentDir = join(root, "agent");
  const subagentTempRoot = join(root, "subagent-tmp");
  spawnSync("mkdir", ["-p", runDir, agentDir, subagentTempRoot]);

  const historyPath = join(runDir, "lane-history.json");
  const lanesPath = join(runDir, "lanes.json");
  const historyText = `${JSON.stringify([
    {
      lane: "sentinel-real-lane",
      kind: "worker",
      issue: "T-999",
      started: "2026-01-01T00:00:00.000Z",
      ended: "2026-01-01T00:01:00.000Z",
      status: "complete",
    },
  ])}\n`;
  const lanesText = `${JSON.stringify({
    at: "2026-01-01T00:00:00.000Z",
    target: null,
    live: [
      {
        lane: "sentinel-real-lane",
        kind: "worker",
        issue: "T-999",
        started: "2026-01-01T00:00:00.000Z",
      },
    ],
  })}\n`;
  writeFileSync(historyPath, historyText);
  writeFileSync(lanesPath, lanesText);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LOOP_PI_RUN_DIR: runDir,
    LOOP_PI_SESSION_ID: "caller-session-sentinel",
    LOOP_PI_REPO: root,
    LOOP_PI_GATE_LOCK_DIR: join(root, "locks"),
    LOOP_PI_POST_EDIT_ADVISORY: JSON.stringify({ interpreter: "/nonexistent/python", helper: "/nonexistent/helper" }),
    LOOP_PI_COMPACT_AFTER_PUSH_PERCENT: "42",
    LOOP_PI_NOTICE_TYPES: "caller-notice",
    PI_CODING_AGENT_DIR: agentDir,
    PI_SUBAGENT_CHILD: "1",
    PI_SUBAGENT_PARENT_SESSION: join(agentDir, "sessions", "caller.jsonl"),
    PI_SUBAGENT_RUNNER_CONFIG: join(root, "async-cfg-caller.json"),
    PI_SUBAGENT_DEPTH: "1",
    PI_SUBAGENT_MAX_DEPTH: "1",
    PI_SUBAGENT_EXTENSION_BINDINGS: JSON.stringify({ "loop-pi.guard/1": { agent: "worker", runDir } }),
    PI_SUBAGENTS_TEMP_ROOT: subagentTempRoot,
    PI_INTERCOM_SESSION_ID: "caller-intercom-sentinel",
    PI_SESSION_ID: "caller-pi-session",
    PI_SESSION_FILE: join(agentDir, "sessions", "caller.jsonl"),
  };
  delete env.NODE_TEST_CONTEXT;

  return { root, runDir, agentDir, subagentTempRoot, historyPath, lanesPath, historyText, lanesText, env };
}

function assertSentinelUntouched(s: CallerSentinel, label: string): void {
  assert.equal(readFileSync(s.historyPath, "utf8"), s.historyText, `${label}: caller lane-history.json must be untouched`);
  assert.equal(readFileSync(s.lanesPath, "utf8"), s.lanesText, `${label}: caller lanes.json must be untouched`);
  assert.deepEqual(readdirSync(s.agentDir), [], `${label}: caller PI_CODING_AGENT_DIR must be untouched`);
  assert.deepEqual(readdirSync(s.subagentTempRoot), [], `${label}: caller PI_SUBAGENTS_TEMP_ROOT must be untouched`);
}

test("CLI/RPC fixture (loop-status/e2e.test.ts) does not write synthetic runs into an inherited caller run dir", { timeout: 120_000 }, () => {
  const s = makeCallerSentinel();
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "extensions/loop-status/e2e.test.ts"], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 90_000,
  });
  assert.equal(result.status, 0, `loop-status/e2e.test.ts failed:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /ℹ tests 6\b/, `nested runner must execute tests:\n${result.stdout}`);
  assertSentinelUntouched(s, "loop-status/e2e.test.ts");
});

test("TUI/PTY fixture (loop-status/program-status.e2e.test.ts) does not write synthetic runs into an inherited caller run dir", { timeout: 120_000 }, () => {
  const s = makeCallerSentinel();
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "extensions/loop-status/program-status.e2e.test.ts"], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 90_000,
  });
  assert.equal(result.status, 0, `loop-status/program-status.e2e.test.ts failed:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /ℹ tests 1\b/, `nested runner must execute tests:\n${result.stdout}`);
  assertSentinelUntouched(s, "loop-status/program-status.e2e.test.ts");
});

test("standalone CLI test (loop-continuation/cli.test.ts) scrubs inherited child and run env", { timeout: 120_000 }, () => {
  const s = makeCallerSentinel();
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "extensions/loop-continuation/cli.test.ts"], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 90_000,
  });
  assert.equal(result.status, 0, `loop-continuation/cli.test.ts failed:\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /ℹ tests \d+/, `nested runner must execute tests:\n${result.stdout}`);
  assertSentinelUntouched(s, "loop-continuation/cli.test.ts");
});

test("hermeticFixtureEnv and hermeticPiEnv scrub caller state unless overridden", () => {
  const s = makeCallerSentinel();
  const probe = `
    import assert from "node:assert/strict";
    import { hermeticFixtureEnv, hermeticPiEnv } from "./extensions/test-support/hermetic-env.ts";
    const scrubbedVars = [
      "LOOP_PI_RUN_DIR",
      "LOOP_PI_SESSION_ID",
      "LOOP_PI_REPO",
      "LOOP_PI_GATE_LOCK_DIR",
      "LOOP_PI_POST_EDIT_ADVISORY",
      "LOOP_PI_COMPACT_AFTER_PUSH_PERCENT",
      "LOOP_PI_NOTICE_TYPES",
      "PI_CODING_AGENT_DIR",
      "PI_SUBAGENT_CHILD",
      "PI_SUBAGENT_PARENT_SESSION",
      "PI_SUBAGENT_RUNNER_CONFIG",
      "PI_SUBAGENT_DEPTH",
      "PI_SUBAGENT_MAX_DEPTH",
      "PI_SUBAGENT_EXTENSION_BINDINGS",
      "PI_SUBAGENTS_TEMP_ROOT",
      "PI_INTERCOM_SESSION_ID",
      "PI_SESSION_ID",
      "PI_SESSION_FILE",
    ];
    for (const fn of [() => hermeticFixtureEnv(), () => hermeticPiEnv({})]) {
      const env = fn();
      for (const key of scrubbedVars) assert.equal(env[key], undefined, key + " must be scrubbed");
    }
    const overridden = hermeticPiEnv({
      LOOP_PI_RUN_DIR: "/scratch/run",
      PI_CODING_AGENT_DIR: "/scratch/agent",
      PI_SUBAGENTS_TEMP_ROOT: "/scratch/sub",
    });
    assert.equal(overridden.LOOP_PI_RUN_DIR, "/scratch/run");
    assert.equal(overridden.PI_CODING_AGENT_DIR, "/scratch/agent");
    assert.equal(overridden.PI_SUBAGENTS_TEMP_ROOT, "/scratch/sub");
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(result.status, 0, `hermetic-env probe failed:\n${result.stdout}\n${result.stderr}`);
});

test("hermetic-preload scrubs process.env before running test files that do not import hermetic-env", () => {
  const s = makeCallerSentinel();
  const probe = `
    import assert from "node:assert/strict";
    assert.equal(process.env.LOOP_PI_RUN_DIR, undefined);
    assert.equal(process.env.LOOP_PI_SESSION_ID, undefined);
    assert.equal(process.env.PI_CODING_AGENT_DIR, undefined);
    assert.equal(process.env.PI_SUBAGENT_CHILD, undefined);
    assert.equal(process.env.PI_SUBAGENTS_TEMP_ROOT, undefined);
    assert.equal(process.env.PI_INTERCOM_SESSION_ID, undefined);
  `;
  const result = spawnSync(process.execPath, ["--import", "./extensions/test-support/hermetic-preload.ts", "--input-type=module", "-e", probe], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(result.status, 0, `preload probe failed:\n${result.stdout}\n${result.stderr}`);
});

test("Python test entrypoints (pytest and unittest) scrub caller state unless overridden", { timeout: 60_000 }, () => {
  const s = makeCallerSentinel();
  const probe = [
    "import os",
    "from bin.conftest import hermetic_env",
    "for key in ('LOOP_PI_RUN_DIR', 'LOOP_PI_SESSION_ID', 'LOOP_PI_REPO', 'PI_CODING_AGENT_DIR', 'PI_SUBAGENT_CHILD', 'PI_SUBAGENTS_TEMP_ROOT', 'PI_INTERCOM_SESSION_ID'):",
    "    assert key not in os.environ, key",
    "    assert key not in hermetic_env(), key",
    "assert hermetic_env(LOOP_PI_RUN_DIR='/scratch/run')['LOOP_PI_RUN_DIR'] == '/scratch/run'",
  ].join("\n");
  const pyProbe = spawnSync("uv", ["run", "--locked", "python", "-c", probe], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(pyProbe.status, 0, `python conftest probe failed:\n${pyProbe.stdout}\n${pyProbe.stderr}`);

  const unittestRun = spawnSync("uv", ["run", "--locked", "python", "-m", "unittest", "bin.test_loop_pi_preflight"], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.equal(unittestRun.status, 0, `unittest failed:\n${unittestRun.stdout}\n${unittestRun.stderr}`);

  const pytestRun = spawnSync("uv", ["run", "--locked", "--group", "test", "python", "-m", "pytest", "-q", "bin/test_loop_pi_preflight.py"], {
    cwd: ROOT,
    env: s.env,
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.equal(pytestRun.status, 0, `pytest failed:\n${pytestRun.stdout}\n${pytestRun.stderr}`);
  assertSentinelUntouched(s, "python test entrypoints");
});
