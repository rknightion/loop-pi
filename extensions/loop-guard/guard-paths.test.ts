// The guard must check the file pi's edit/write tools will touch. pi's own resolution is observed
// through its public tool definitions, with file operations that record the paths and touch no disk.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import * as guard from "./guard-paths.ts";

const PATHS = [
  "@types/x.ts",
  "types/a\u{3000}b.ts",
  "a\u{A0}b/c.ts",
  "~/notes.md",
  "~",
  "@~/notes.md",
  "file:///tmp/a%20b.ts",
  "file:///tmp/it%27s%20at%209%20PM.png",
  "docs/it's at 9 PM.png",
  "docs/caf\u{E9}\u{202F}1.md",
];

let scratch: string;
let cwd: string;
let runDir: string;

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "loop-guard-paths-"));
  cwd = join(scratch, "repo");
  runDir = join(scratch, "run");
  await mkdir(cwd);
  await mkdir(runDir);
  // Names pi keeps as given: a leading "@" and a no-break space, plus two it may fall back to on edit.
  for (const name of ["@run", "a\u{A0}run", "plain run", "rob\u{2019}s"]) await symlink(runDir, join(cwd, name));
});

after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function piWritePath(path: string): Promise<string> {
  let written = "";
  const tool = createWriteToolDefinition(cwd, {
    operations: { mkdir: async () => {}, writeFile: async (p) => void (written = p) },
  });
  await tool.execute("id", { path, content: "x" }, undefined, undefined, { cwd } as never);
  return written;
}

/** Every place pi's edit tool looks for `path`, when none of them exists. */
async function piEditPaths(path: string): Promise<string[]> {
  const probed: string[] = [];
  const tool = createEditToolDefinition(cwd, {
    operations: {
      access: async (p) => {
        probed.push(p);
        throw Object.assign(new Error("absent"), { code: "ENOENT" });
      },
      readFile: async () => Buffer.from(""),
      writeFile: async () => {},
    },
  });
  await assert.rejects(tool.execute("id", { path, edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, { cwd } as never));
  return probed;
}

test("toolPath resolves a path as pi's write tool does", async () => {
  for (const path of PATHS) assert.equal(guard.toolPath(path, cwd), await piWritePath(path), JSON.stringify(path));
});

test("the guard checks every place pi's edit tool may look", async () => {
  for (const path of PATHS) {
    assert.deepEqual(new Set(guard.toolPaths("edit", path, cwd)), new Set(await piEditPaths(path)), JSON.stringify(path));
    assert.deepEqual(guard.toolPaths("write", path, cwd), [await piWritePath(path)], JSON.stringify(path));
  }
});

test("refusals follow the name pi uses: as given for write, with pi's fallbacks for edit", () => {
  const refused = (tool: "edit" | "write", path: string) => guard.toolWriteRefusal(path, cwd, "lane", runDir, tool) !== undefined;
  for (const tool of ["edit", "write"] as const) {
    assert.equal(refused(tool, "@run/standing.md"), true, tool);
    assert.equal(refused(tool, "a run/standing.md"), true, tool);
  }
  // pi writes these names as given, so only edit can reach the plain-space and curly-apostrophe links.
  for (const path of ["plain　run/standing.md", "rob's/standing.md"]) {
    assert.equal(refused("edit", path), true, path);
    assert.equal(refused("write", path), false, path);
  }
});
