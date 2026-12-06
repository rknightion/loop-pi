import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import {
  cleanupAllAfterExit, expectDetachedRuns, FAUX_EXTENSION, freshDir, PI_SUBAGENTS_PACKAGE_DIR,
  ROOT_EXTENSION, startPiRpc, waitForCondition, waitForDetachedWriters, writeFauxScript,
} from "../loop-guard/rpc-test-helpers.ts";
import { installPostEditAdvisory } from "./index.ts";

const ENV = "LOOP_PI_POST_EDIT_ADVISORY";
const NOPUSH = fileURLToPath(new URL("../../bin/loop-pi-nopush", import.meta.url));
const MARKER = "Post-edit advisory:\nexample.py:2:3 F401";
const canonicalTemp = () => realpathSync(freshDir("advisory-"));

after(() => cleanupAllAfterExit());

type Invocation = { input: { workspace: string; paths: string[] }; env: Record<string, string>; cwd: string; pid: number };

function trustedFixture() {
  const dir = canonicalTemp();
  const interpreter = join(dir, "interpreter");
  const helper = join(dir, "helper.mjs");
  const journal = join(dir, "calls.jsonl");
  const executable = `'${process.execPath.replaceAll("'", "'\\''")}'`;
  writeFileSync(interpreter, `#!/bin/sh\n[ "$#" -eq 2 ] && [ "$1" = -I ] || exit 71\nexec ${executable} "$2"\n`, { mode: 0o700 });
  writeFileSync(helper, `
import { appendFileSync, readFileSync } from "node:fs";
const input = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ input, env: process.env, cwd: process.cwd(), pid: process.pid }) + "\\n");
const [path] = input.paths;
const row = { path, line: 2, column: 3, code: "F401" };
switch (path) {
  case "unsupported.py": break;
  case "clean.py": console.log(JSON.stringify({ status: "clean", findings: [] })); break;
  case "malformed.py": console.log("{not json"); break;
  case "oversize.py": console.log("x".repeat(20000)); break;
  case "foreign.py": console.log(JSON.stringify({ status: "findings", findings: [{ ...row, path: "other.py" }] })); break;
  case "control.py": console.log(JSON.stringify({ status: "findings", findings: [{ ...row, code: "F401\\n" }] })); break;
  case "unavailable.py": console.log(JSON.stringify({ status: "unavailable", reason: "tool" })); break;
  case "nonzero.py": console.log(JSON.stringify({ status: "findings", findings: [row] })); process.exitCode = 9; break;
  case "stall.py": setInterval(() => {}, 1000); break;
  default: console.log(JSON.stringify({ status: "findings", findings: [row] }));
}
`);
  const calls = () => existsSync(journal)
    ? readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line) as Invocation) : [];
  return { binding: JSON.stringify({ interpreter, helper }), interpreter, helper, calls };
}

type Handler = (event: ToolResultEvent, ctx: ExtensionContext) => Promise<ToolResultEventResult | undefined>;

function observer(binding: string | undefined, source = "builtin") {
  const previous = process.env[ENV];
  let handle: Handler | undefined;
  try {
    if (binding === undefined) delete process.env[ENV];
    else process.env[ENV] = binding;
    installPostEditAdvisory({
      on: (name: string, handler: Handler) => { assert.equal(name, "tool_result"); handle = handler; },
      getAllTools: () => [{ name: "write", sourceInfo: { source, path: "builtin:write" } }],
    } as unknown as ExtensionAPI);
    return handle;
  } finally {
    if (previous === undefined) delete process.env[ENV];
    else process.env[ENV] = previous;
  }
}

function written(path: string): ToolResultEvent {
  return {
    type: "tool_result", toolName: "write", toolCallId: "fixture", isError: false,
    input: { path, content: "fixture" }, content: [{ type: "text", text: `Successfully wrote to ${path}` }],
    details: undefined,
  };
}

function context(cwd: string, signal?: AbortSignal) {
  return { cwd, signal } as ExtensionContext;
}

test("ignores unbound, non-native, nested, failed, and unproved edits", async () => {
  const fixture = trustedFixture();
  const cwd = canonicalTemp();
  const outside = join(canonicalTemp(), "outside.py");
  writeFileSync(outside, "fixture");
  writeFileSync(join(cwd, "example.py"), "fixture");
  symlinkSync(outside, join(cwd, "linked.py"));
  symlinkSync(join(cwd, "example.py"), join(cwd, "alias.py"));
  const cwdAlias = join(canonicalTemp(), "alias");
  symlinkSync(cwd, cwdAlias);
  linkSync(outside, join(cwd, "hardlinked.py"));
  mkdirSync(join(cwd, "nested"));
  writeFileSync(join(cwd, "nested", "example.py"), "fixture");
  symlinkSync(join(cwd, "nested"), join(cwd, "linked-dir"));
  writeFileSync(join(cwd, "helper.mjs"), "throw new Error('workspace helper must never run')");
  const helperLink = join(canonicalTemp(), "helper-link");
  symlinkSync(join(cwd, "helper.mjs"), helperLink);
  const event = written("example.py");
  assert.equal(observer(undefined), undefined);
  assert.equal(observer(JSON.stringify({ interpreter: "python", helper: fixture.helper })), undefined);
  const handle = observer(fixture.binding)!;
  for (const path of [outside, "../example.py", "linked.py", "alias.py", "linked-dir/example.py", "hardlinked.py", "@example.py", "missing.py", "example.ts"]) {
    assert.equal(await handle(written(path), context(cwd)), undefined, path);
  }
  for (const candidate of [
    { ...event, isError: true }, { ...event, parentToolCallId: "parent" },
    { ...event, toolName: "bash" }, { ...event, content: [{ type: "text", text: "not completed" }] },
  ] as ToolResultEvent[]) {
    assert.equal(await handle(candidate, context(cwd)), undefined);
  }
  assert.equal(await handle(event, context(cwdAlias)), undefined);
  assert.equal(await handle(event, context(cwd, AbortSignal.abort())), undefined);
  assert.equal(await observer(fixture.binding, "extension")!(event, context(cwd)), undefined);
  assert.equal(await observer(JSON.stringify({ interpreter: fixture.interpreter, helper: helperLink }))!(event, context(cwd)), undefined);
  assert.deepEqual(fixture.calls(), []);
});

function assertIsolatedEnvironment(env: Record<string, string>): void {
  // The fixture's /bin/sh may synthesise these when it execs Node.
  const inherited = Object.fromEntries(Object.entries(env).filter(([name]) => !["PWD", "SHLVL", "_"].includes(name)));
  const expected: Record<string, string> = { LANG: "C", LC_ALL: "C" };
  const encoding = inherited.__CF_USER_TEXT_ENCODING;
  if (process.platform === "darwin" && encoding !== undefined) {
    // Apple's CoreFoundation (CF-1153.18, CFStringEncodings.c) can set
    // this cache after spawn, as uid:script:region. It is not a launcher input.
    const match = /^(0x[0-9a-f]{1,8}):(?:0x[0-9a-f]{1,8}|[0-9]{1,10}):(?:0x[0-9a-f]{1,8}|[0-9]{1,10})$/i.exec(encoding);
    assert.ok(match && match[0] === encoding && Number(match[1]) === process.getuid?.(), "invalid Darwin text-encoding cache");
    expected.__CF_USER_TEXT_ENCODING = encoding;
  }
  assert.deepEqual(inherited, expected);
}

test("keeps errors and clean edits silent, bounds the helper, and preserves native result fields", { timeout: 20_000 }, async (t) => {
  const sentinel = "LOOP_PI_ADVISORY_PARENT_SENTINEL";
  const previous = process.env[sentinel];
  t.after(() => {
    if (previous === undefined) delete process.env[sentinel];
    else process.env[sentinel] = previous;
  });
  process.env[sentinel] = "must-not-reach-helper";
  const fixture = trustedFixture();
  const cwd = canonicalTemp();
  const handle = observer(fixture.binding)!;
  for (const path of ["unsupported.py", "clean.py", "malformed.py", "oversize.py", "foreign.py", "control.py", "nonzero.py", "stall.py"]) {
    writeFileSync(join(cwd, path), "fixture");
    assert.equal(await handle(written(path), context(cwd)), undefined, path);
  }
  assert.equal(fixture.calls().length, 8);
  assert.throws(() => process.kill(fixture.calls().at(-1)!.pid, 0), { code: "ESRCH" });
  const controller = new AbortController();
  const pending = handle(written("stall.py"), context(cwd, controller.signal));
  try {
    await waitForCondition(() => fixture.calls().length === 9 ? true : undefined, 5000);
  } finally {
    controller.abort();
    assert.equal(await pending, undefined);
  }
  assert.throws(() => process.kill(fixture.calls().at(-1)!.pid, 0), { code: "ESRCH" });
  writeFileSync(join(cwd, "unavailable.py"), "fixture");
  assert.deepEqual((await handle(written("unavailable.py"), context(cwd)))?.content?.at(-1),
    { type: "text", text: "Post-edit advisory unavailable." });
  writeFileSync(join(cwd, "example.py"), "fixture");
  const event = { ...written("example.py"), structuredContent: { keep: "structured" } };
  const result = await handle(event, context(cwd));
  assert.deepEqual(result, {
    content: [...event.content, { type: "text", text: MARKER }], structuredContent: event.structuredContent,
  });
  assert.equal(result?.structuredContent, event.structuredContent);
  for (const invocation of fixture.calls()) {
    assert.equal(invocation.input.workspace, cwd);
    assert.equal(invocation.cwd, "/");
    assertIsolatedEnvironment(invocation.env);
  }
  const missing = observer(JSON.stringify({ interpreter: join(canonicalTemp(), "missing"), helper: fixture.helper }))!;
  assert.equal(await missing(event, context(cwd)), undefined);
});

type Message = { role: string; toolName?: string; content: string | { type: string; text?: string }[]; isError?: boolean; details?: unknown };

function mentions(message: Message, text: string) {
  return typeof message.content === "string" ? message.content.includes(text)
    : message.content.some(part => part.text?.includes(text));
}

for (const lane of [false, true]) {
  test(`${lane ? "detached lane" : "root"}: advice is in the next faux request only when bound`, { timeout: 110_000 }, async () => {
    const fixture = trustedFixture();
    const results: Message[][] = [];
    for (const enabled of [false, true]) {
      const agentDir = canonicalTemp();
      const cwd = canonicalTemp();
      const subagentTempRoot = canonicalTemp();
      const requestLog = join(canonicalTemp(), "requests.jsonl");
      const home = canonicalTemp();
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
        packages: [PI_SUBAGENTS_PACKAGE_DIR], defaultProjectTrust: "never",
        subagents: { disableBuiltins: true, agentExcludeDirs: ["~/.agents"] },
      }));
      mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
      writeFileSync(join(agentDir, "extensions", "subagent", "config.json"),
        JSON.stringify({ runnerLaunchers: { nopush: [NOPUSH] } }));
      mkdirSync(join(agentDir, "agents"));
      writeFileSync(join(agentDir, "agents", "worker.md"), [
        "---", "name: worker", "description: Fixture lane", "tools: write, edit", "extensions: []",
        `subagentOnlyExtensions: ${FAUX_EXTENSION}`, "model: faux/faux-1", "launcher: nopush", "---", "Fixture.",
      ].join("\n"));
      // These files must not affect launcher selection, configuration or Python startup.
      mkdirSync(join(cwd, ".venv", "bin"), { recursive: true });
      const sentinel = join(cwd, "unexpected-child");
      const trap = `#!/bin/sh\nprintf ran > ${JSON.stringify(sentinel)}\n`;
      for (const name of ["python", "python3", "ruff"]) {
        writeFileSync(join(cwd, ".venv", "bin", name), trap, { mode: 0o700 });
      }
      writeFileSync(join(cwd, "justfile"), trap);
      writeFileSync(join(cwd, "sitecustomize.py"), "raise AssertionError('unexpected Python import')\n");
      writeFileSync(join(cwd, "post-edit-advisory.json"), JSON.stringify({ interpreter: join(cwd, ".venv", "bin", "python"), helper: join(cwd, "justfile") }));
      const session = startPiRpc({
        agentDir, cwd, subagentTempRoot, sessionArgs: [], extensions: [FAUX_EXTENSION, ROOT_EXTENSION],
        extraArgs: ["--exclude-tools", "subagents_enable"],
        env: {
          [ENV]: enabled ? fixture.binding : undefined,
          LOOP_PI_FAUX_REQUEST_LOG: requestLog,
          PATH: `${join(cwd, ".venv", "bin")}:${process.env.PATH ?? ""}`,
          HOME: home, USERPROFILE: home, PYTHONPATH: cwd, BASH_ENV: join(cwd, "justfile"),
        },
        fauxScriptPath: writeFauxScript([
          { match: "ADVISORY_LAUNCH", once: true, toolCalls: [{ name: "subagent", args: { agent: "worker", task: "ADVISORY_EDIT", async: true } }] },
          { match: "^Async:", text: "launched" },
          { match: "ADVISORY_EDIT", once: true, toolCalls: [{ name: "write", args: { path: "example.py", content: "a = 1\n" } }] },
          { match: "Successfully wrote", once: true, toolCalls: [{ name: "edit", args: { path: "example.py", edits: [{ oldText: "a = 1", newText: "a = 2" }] } }] },
          { match: "Successfully replaced", once: true, toolCalls: [{ name: "edit", args: { path: "example.py", edits: [{ oldText: "a = 2", newText: "a = 2" }] } }] },
          { match: ".*", text: "done" },
        ]),
      });
      try {
        if (lane) expectDetachedRuns(subagentTempRoot, 1);
        session.send({ id: "prompt", type: "prompt", message: lane ? "ADVISORY_LAUNCH" : "ADVISORY_EDIT" });
        if (lane) {
          const launched = await session.waitFor(e => e.type === "tool_execution_end" && e.toolName === "subagent", 25_000);
          assert.equal(launched.isError, false, JSON.stringify(launched.result));
          await waitForDetachedWriters(subagentTempRoot, 1, 30_000);
        } else {
          await session.waitFor(e => e.type === "agent_end", 25_000);
        }
        assert.equal(readFileSync(join(cwd, "example.py"), "utf8"), "a = 2\n");
        assert.equal(existsSync(sentinel), false);
        const requests = readFileSync(requestLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as Message[]);
        const editRequests = requests.filter(messages => messages.some(message => message.role === "user" && mentions(message, "ADVISORY_EDIT")));
        assert.equal(editRequests.length, 4, "the original request and one next request after each tool");
        const observed = [1, 2, 3].map(offset => {
          const message = editRequests[offset]?.filter(entry => entry.role === "toolResult").at(-1);
          assert.ok(message, `missing next request after tool ${offset}`);
          return message;
        });
        assert.deepEqual(observed.map(message => [message.toolName, message.isError]), [["write", false], ["edit", false], ["edit", true]]);
        assert.deepEqual(observed.map(message => mentions(message, MARKER)), [enabled, enabled, false]);
        assert.deepEqual(fixture.calls().map(call => call.input), enabled ? [
          { workspace: cwd, paths: ["example.py"] }, { workspace: cwd, paths: ["example.py"] },
        ] : []);
        results.push(observed);
      } finally {
        await session.close();
      }
    }
    const withoutAdvice = results[1]!.map(({ content, toolName, details, isError }, index) => ({
      toolName, details, isError, content: Array.isArray(content) && index < 2 ? content.slice(0, -1) : content,
    }));
    assert.deepEqual(withoutAdvice, results[0]!.map(({ content, toolName, details, isError }) => ({ content, toolName, details, isError })));
  });
}
