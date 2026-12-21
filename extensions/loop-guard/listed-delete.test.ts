// Owner-listed remote branch deletes (SEAMS "Push authority"): the root's `tool_call` hook against real
// git repositories, a bound run folder and its `branch-deletes.txt`. The repository lives at
// `<tmp>/acme/widgets.git`, so its remote resolves to `acme/widgets`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { hermeticFixtureEnv, scrubCallerProcessEnv } from "../test-support/hermetic-env.ts";
import laneExtension from "./lane.ts";
import { slugOfUrl } from "./listed-delete.ts";
import rootExtension from "./root.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

scrubCallerProcessEnv();

type Handler = (event: unknown, ctx: unknown) => unknown;
type Verdict = { block?: boolean; reason?: string } | undefined;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env: hermeticFixtureEnv(), encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const IDENTITY = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.com"];

let scratch: string;
let remote: string;
let work: string;
let otherWork: string;
let runDir: string;
let unmarkedRunDir: string;
let agentDir: string;
const previousHome = process.env.HOME;
const tips = new Map<string, string>();

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "listed-delete-test-"));
  process.env.HOME = scratch;
  process.env.USERPROFILE = scratch;
  agentDir = join(scratch, "agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  remote = join(scratch, "acme", "widgets.git");
  work = join(scratch, "work");
  otherWork = join(scratch, "other");
  runDir = join(scratch, "runs", "bound");
  unmarkedRunDir = join(scratch, "runs", "unmarked");
  await mkdir(remote, { recursive: true });
  await mkdir(work, { recursive: true });
  await mkdir(otherWork, { recursive: true });
  await mkdir(runDir, { recursive: true });
  await mkdir(unmarkedRunDir, { recursive: true });
  await writeFile(join(runDir, "loop-pi-proto"), "2\n");
  git(remote, "init", "--bare", "-b", "main");
  git(work, "init", "-b", "main");
  git(work, ...IDENTITY, "commit", "--allow-empty", "-m", "one");
  git(work, "remote", "add", "origin", remote);
  for (const branch of ["main", "master", "trunk", "old-a", "old-b", "old-c"]) git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  // old-b and old-c get their own commits, so their tips differ from main's.
  for (const branch of ["old-b", "old-c"]) {
    git(work, ...IDENTITY, "commit", "--allow-empty", "-m", branch);
    git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  }
  for (const branch of ["main", "master", "trunk", "old-a", "old-b", "old-c"]) tips.set(branch, git(remote, "rev-parse", `refs/heads/${branch}`));
  // A second checkout whose remote names another repository.
  git(otherWork, "init", "-b", "main");
  git(otherWork, "remote", "add", "origin", join(scratch, "elsewhere", "gadgets.git"));
});

beforeEach(() => {
  process.env.LOOP_PI_RUN_DIR = runDir;
  delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
});

after(async () => {
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.LOOP_PI_RUN_DIR;
  delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  delete process.env.USERPROFILE;
  await rm(scratch, { recursive: true, force: true });
});

function fakeApi() {
  const handlers = new Map<string, Handler[]>();
  const api = {
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    events: { on: () => () => {}, emit: () => {} },
  };
  return { api, handlers };
}

/** A tool call through the real hook, in `cwd`. */
function hook(extension: (api: ExtensionAPI) => void, cwd: string) {
  const { api, handlers } = fakeApi();
  extension(api as unknown as ExtensionAPI);
  let n = 0;
  return async (command: string): Promise<Verdict> => {
    let last: Verdict;
    for (const h of handlers.get("tool_call") ?? []) {
      last = (await h(
        { type: "tool_call", toolCallId: `c${++n}`, toolName: "bash", input: { command } },
        { cwd, ui: { notify: () => {} }, sessionManager: { getSessionId: () => "listed-delete-session" } },
      )) as Verdict;
    }
    return last;
  };
}
const rootBash = (cwd = work) => hook(rootExtension, cwd);

const line = (branch: string, sha = tips.get(branch)!, slug = "acme/widgets") => `${slug} ${branch} ${sha}`;
const list = (...lines: string[]) => writeFile(join(runDir, "branch-deletes.txt"), `${lines.join("\n")}\n`);
const reset = () => rm(join(runDir, "branch-deletes.txt"), { recursive: true, force: true });

async function refused(command: string, expected: RegExp, cwd = work) {
  const verdict = await rootBash(cwd)(command);
  assert.equal(verdict?.block, true, command);
  assert.match(String(verdict?.reason), expected, command);
}

test("a root may delete branches listed for this repository, at their listed tips", async () => {
  await list("# approved on the owner's say-so", "", line("old-a"), line("old-b"), `acme/widgets old-c ${tips.get("old-c")!.toUpperCase()}`);
  const bash = rootBash();
  for (const command of ["git push origin --delete old-a", "git push -d origin old-a old-b", "git push --delete origin old-c"]) {
    const verdict = await bash(command);
    assert.notEqual(verdict?.block, true, `${command}: ${verdict?.reason}`);
  }
  // The allowed command really deletes the remote branch.
  git(work, "push", "origin", "--delete", "old-a");
  assert.throws(() => git(remote, "rev-parse", "--verify", "refs/heads/old-a"));
  git(work, "push", "-q", "origin", "HEAD:refs/heads/old-a");
  tips.set("old-a", git(remote, "rev-parse", "refs/heads/old-a"));
});

test("without a usable list nothing is deletable, and the refusal says how to list a branch", async () => {
  await reset();
  await refused("git push origin --delete old-a", /missing or unreadable.*"<owner>\/<repo> old-a <tip sha>" to .*branch-deletes\.txt/s);
  await mkdir(join(runDir, "branch-deletes.txt"));
  await refused("git push origin --delete old-a", /regular file/);
  await reset();
  const real = join(scratch, "real-list.txt");
  await writeFile(real, `${line("old-a")}\n`);
  await symlink(real, join(runDir, "branch-deletes.txt"));
  await refused("git push origin --delete old-a", /regular file/);
  await reset();
  for (const bad of [
    "acme/widgets old-a",
    `acme/widgets old-a ${tips.get("old-a")} extra`,
    `acme/widgets old-a ${tips.get("old-a")!.slice(0, 12)}`,
    `widgets old-a ${tips.get("old-a")}`,
    `acme/widgets --force ${tips.get("old-a")}`,
    `acme/widgets refs/../x ${tips.get("old-a")}`,
    `acme/widgets old-a ${"g".repeat(40)}`,
  ]) {
    await list(line("old-b"), bad);
    await refused("git push origin --delete old-b", /line 2 is malformed/);
  }
  await list(line("old-a"), line("old-a", tips.get("old-b")));
  await refused("git push origin --delete old-a", /twice with different shas/);
});

test("every branch must be listed for this repository", async () => {
  await list(line("old-a"), line("old-b", tips.get("old-b"), "acme/gadgets"));
  await refused("git push origin --delete old-a old-b", /'old-b' is not listed for acme\/widgets.*"acme\/widgets old-b <tip sha>" to .*branch-deletes\.txt/s);
  await refused("git push origin --delete old-c", /'old-c' is not listed/);
  await refused("git push origin --delete old-a refs/heads/old-a", /not listed/);
  // A glob is neither a listed branch nor a bare word, so the shape check refuses it before any list is read.
  await refused("git push origin --delete old-*", /whole bash call/);
  // Another repository's list does not apply to this remote, and this remote is not that repository.
  await list(line("old-a", tips.get("old-a"), "elsewhere/gadgets"));
  await refused("git push origin --delete old-a", /not listed for acme\/widgets/);
});

test("the remote must resolve to one repository, and the listed tip must still be the remote's", async () => {
  await list(line("old-a"), line("old-b", tips.get("old-c")));
  await refused("git push origin --delete old-b", /moved since it was listed/);
  await refused("git push origin --delete old-a old-b", /moved since it was listed/);
  await refused("git push nowhere --delete old-a", /does not resolve to a single owner\/repo/);
  // A checkout of another repository: its list entry must be for it, and its remote must be readable.
  await list(line("old-a"));
  await refused("git push origin --delete old-a", /not listed for elsewhere\/gadgets/, otherWork);
  await list(line("old-a", tips.get("old-a"), "elsewhere/gadgets"));
  await refused("git push origin --delete old-a", /could not read remote/, otherWork);
  git(work, "remote", "add", "double", remote);
  git(work, "remote", "set-url", "--add", "double", remote);
  await refused("git push double --delete old-a", /does not resolve to a single owner\/repo/);
  git(work, "remote", "remove", "double");
  await list(line("old-a", "a".repeat(40)));
  await refused("git push origin --delete old-a", /moved since it was listed/);
});

/** A remote that fetches from `remote` and pushes to a second bare repository with the same owner/repo suffix. */
async function splitRemote() {
  const pushSide = join(scratch, "pushside", "acme", "widgets.git");
  await mkdir(pushSide, { recursive: true });
  git(pushSide, "init", "--bare", "-b", "main");
  for (const branch of ["main", "old-a", "old-b"]) git(work, "push", "-q", pushSide, `${tips.get(branch)}:refs/heads/${branch}`);
  git(work, "remote", "add", "split", remote);
  git(work, "remote", "set-url", "--push", "split", pushSide);
  return pushSide;
}

test("the tips and default branch are read from the push endpoint, not the fetch endpoint", async () => {
  const pushSide = await splitRemote();
  try {
    await list(line("old-a"), line("old-b"));
    // Both sides agree: allowed.
    const same = await rootBash()("git push split --delete old-a old-b");
    assert.notEqual(same?.block, true, same?.reason);
    // The push side's old-b moved on although the fetch side still shows the listed tip.
    git(work, ...IDENTITY, "commit", "--allow-empty", "-m", "moved");
    git(work, "push", "-q", pushSide, "HEAD:refs/heads/old-b");
    assert.equal(git(remote, "rev-parse", "refs/heads/old-b"), tips.get("old-b"));
    await refused("git push split --delete old-b", /'old-b' is at [0-9a-f]{40} on the remote.*moved since it was listed.*get-url --push/s);
    // The push side's default branch is old-a: refused even though it is listed and the fetch side's default is main.
    git(pushSide, "symbolic-ref", "HEAD", "refs/heads/old-a");
    await refused("git push split --delete old-a", /default branch of acme\/widgets/);
  } finally {
    git(work, "remote", "remove", "split");
    await rm(join(scratch, "pushside"), { recursive: true, force: true });
  }
});

test("a fetch and push URL on different hosts, or one local and one not, are refused", async () => {
  await list(line("old-a"));
  try {
    git(work, "remote", "add", "hosts", "https://one.example/acme/widgets.git");
    git(work, "remote", "set-url", "--push", "hosts", "https://two.example/acme/widgets.git");
    await refused("git push hosts --delete old-a", /does not resolve to a single owner\/repo/);
    git(work, "remote", "set-url", "--push", "hosts", remote);
    await refused("git push hosts --delete old-a", /does not resolve to a single owner\/repo/);
    git(work, "remote", "set-url", "--push", "hosts", "git@two.example:acme/widgets.git");
    await refused("git push hosts --delete old-a", /does not resolve to a single owner\/repo/);
    git(work, "remote", "set-url", "hosts", remote);
    git(work, "remote", "set-url", "--push", "hosts", "https://two.example/acme/widgets.git");
    await refused("git push hosts --delete old-a", /does not resolve to a single owner\/repo/);
  } finally {
    git(work, "remote", "remove", "hosts");
  }
});

test("main, master and the remote's default branch are never deleted, even when listed", async () => {
  await list(line("main"), line("master"), line("trunk"), line("old-a"));
  await refused("git push origin --delete main", /never deleted/);
  await refused("git push origin --delete old-a master", /never deleted/);
  assert.equal(git(remote, "symbolic-ref", "HEAD"), "refs/heads/main");
  git(remote, "symbolic-ref", "HEAD", "refs/heads/trunk");
  try {
    await refused("git push origin --delete trunk", /default branch of acme\/widgets/);
    const verdict = await rootBash()("git push origin --delete old-a");
    assert.notEqual(verdict?.block, true, verdict?.reason);
  } finally {
    git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
  }
});

test("a session not bound to a run folder, or to one without the protocol marker, may not delete", async () => {
  await list(line("old-a"));
  await writeFile(join(unmarkedRunDir, "branch-deletes.txt"), `${line("old-a")}\n`);
  process.env.LOOP_PI_RUN_DIR = unmarkedRunDir;
  await refused("git push origin --delete old-a", /not bound to a loop run folder/);
  delete process.env.LOOP_PI_RUN_DIR;
  await refused("git push origin --delete old-a", /not bound to a loop run folder/);
});

test("a lane never deletes, listed or not", async () => {
  await list(line("old-a"));
  process.env.PI_SUBAGENT_EXTENSION_BINDINGS = JSON.stringify({ "loop-pi.guard/1": { agent: "worker", runDir } });
  const bash = hook(laneExtension, work);
  const verdict = await bash("git push origin --delete old-a");
  assert.equal(verdict?.block, true);
  assert.match(String(verdict?.reason), /lanes never push|force-push forms/);
});

test("force pushes, refspec deletes, mirrors and unusual forms stay blocked for a listed branch", async () => {
  await list(line("old-a"), line("old-b"));
  for (const command of [
    "git push --force origin --delete old-a",
    "git push -f --delete origin old-a",
    "git push --force-with-lease origin --delete old-a",
    "git push --mirror origin --delete old-a",
    "git push origin :old-a",
    "git push origin --delete :old-a",
    "git push origin --delete +old-a",
    "git push origin --delete old-a HEAD:refs/heads/old-b",
    "git push origin --delete --delete old-a",
    "git push -d -d origin old-a",
    "git push origin --delete -- old-a",
    "git push -df origin old-a",
    "git push --delete old-a",
    "git push https://example.com/acme/widgets.git --delete old-a",
    "git -C . push origin --delete old-a",
    "git -c remote.origin.url=/x push origin --delete old-a",
    "GIT_DIR=. git push origin --delete old-a",
    "env git push origin --delete old-a",
    "git push origin --delete \$BRANCH",
    "git push origin --delete \$(echo old-a)",
  ]) {
    await refused(command, /./);
  }
});

/** A second bare repository at the same owner/repo suffix, holding old-a at the listed tip. */
async function otherRemote() {
  const other = join(scratch, "other-remote", "acme", "widgets.git");
  await mkdir(other, { recursive: true });
  git(other, "init", "--bare", "-b", "main");
  for (const branch of ["main", "old-a"]) git(work, "push", "-q", other, `${tips.get(branch)}:refs/heads/${branch}`);
  return other;
}

test("a listed delete is the whole tool call: a command that changes the remote first is refused", async () => {
  await list(line("old-a"), line("old-b"));
  const other = await otherRemote();
  const original = git(work, "remote", "get-url", "origin");
  try {
    const bash = rootBash();
    for (const command of [
      `git remote set-url origin ${other} && git push origin --delete old-a`,
      `git config remote.origin.pushurl ${other} && git push origin --delete old-a`,
      `git remote add alt ${other}; git push alt --delete old-a`,
      "git push origin --delete old-a && echo done",
      "echo start && git push origin --delete old-a",
      "git push origin --delete old-a; true",
      "git push origin --delete old-a || true",
      "git push origin --delete old-a | cat",
      "git push origin --delete old-a &",
      "git push origin --delete old-a\ngit status",
      "git status\ngit push origin --delete old-a",
      "(git push origin --delete old-a)",
      "{ git push origin --delete old-a; }",
      "git push origin --delete old-a > /dev/null",
      "git push origin --delete old-a 2>&1",
      "git push 'origin' --delete old-a",
      "git push origin --delete \"old-a\"",
      "BRANCH=old-a git push origin --delete old-a",
      "command git push origin --delete old-a",
      "env git push origin --delete old-a",
      `cd ${work} && cd ${scratch} && git push origin --delete old-a`,
      `cd ${work}; git push origin --delete old-a`,
      "cd work && git push origin --delete old-a",
      "cd $HOME && git push origin --delete old-a",
      "if true; then git push origin --delete old-a; fi",
      "f() { git push origin --delete old-a; }; f",
    ]) {
      const verdict = await bash(command);
      assert.equal(verdict?.block, true, command);
    }
    const hint = await bash("git push origin --delete old-a && echo done");
    assert.match(String(hint?.reason), /whole bash call.*on its own/s);
    // Nothing was deleted from either repository, and the remote was not repointed.
    assert.equal(git(remote, "rev-parse", "refs/heads/old-a"), tips.get("old-a"));
    assert.equal(git(other, "rev-parse", "refs/heads/old-a"), tips.get("old-a"));
    assert.equal(git(work, "remote", "get-url", "origin"), original);
    // The bare call, and one cd to a literal path first, are still allowed.
    const bare = await bash("git push origin --delete old-a");
    assert.notEqual(bare?.block, true, bare?.reason);
    for (const command of [`cd ${work} && git push origin --delete old-a`, `cd ${work}/ && git push origin -d old-a`]) {
      const ok = await rootBash(scratch)(command);
      assert.notEqual(ok?.block, true, `${command}: ${ok?.reason}`);
    }
  } finally {
    await rm(join(scratch, "other-remote"), { recursive: true, force: true });
  }
});

test("a rewrite rule that would apply to the resolved push URL again refuses the delete", async () => {
  await list(line("old-a"));
  const pushSide = join(scratch, "rewrite", "acme", "widgets.git");
  await mkdir(pushSide, { recursive: true });
  git(pushSide, "init", "--bare", "-b", "main");
  for (const branch of ["main", "old-a"]) git(work, "push", "-q", pushSide, `${tips.get(branch)}:refs/heads/${branch}`);
  const base = join(scratch, "rewrite") + "/";
  const unrelated = "url./nowhere/.insteadOf";
  try {
    git(work, "remote", "add", "rw", "https://example.test/acme/widgets.git");
    // One rewrite (example.test -> the local bare repository) is what git applies to the push itself.
    git(work, "config", `url.${base}.insteadOf`, "https://example.test/");
    const once = await rootBash()("git push rw --delete old-a");
    assert.notEqual(once?.block, true, once?.reason);
    // A second rule that matches the rewritten URL would send a re-read to another repository.
    git(work, "config", "url./nowhere/.insteadOf", base);
    await refused("git push rw --delete old-a", /insteadOf rule/);
    git(work, "config", "--unset", "url./nowhere/.insteadOf");
    git(work, "config", "url./nowhere/.pushInsteadOf", base);
    await refused("git push rw --delete old-a", /insteadOf rule/);
    // A rule whose prefix does not match the resolved URL is harmless.
    git(work, "config", "--unset", "url./nowhere/.pushInsteadOf");
    git(work, "config", unrelated, "https://unrelated.test/");
    const harmless = await rootBash()("git push rw --delete old-a");
    assert.notEqual(harmless?.block, true, harmless?.reason);
  } finally {
    for (const key of [unrelated, "url./nowhere/.pushInsteadOf", `url.${base}.insteadOf`]) {
      try {
        git(work, "config", "--unset-all", key);
      } catch {
        // already unset
      }
    }
    git(work, "remote", "remove", "rw");
    await rm(join(scratch, "rewrite"), { recursive: true, force: true });
  }
});

test("remote settings that change the program or options of the push refuse the delete", async () => {
  await list(line("old-a"));
  for (const [key, value] of [
    ["remote.origin.receivepack", "git-receive-pack"],
    ["remote.origin.uploadpack", "git-upload-pack"],
    ["remote.origin.vcs", "other"],
    ["remote.origin.pushOption", "ci.skip"],
    ["push.pushOption", "ci.skip"],
  ]) {
    git(work, "config", key, value);
    try {
      await refused("git push origin --delete old-a", /changes how the push runs/);
    } finally {
      git(work, "config", "--unset-all", key);
    }
  }
  const ok = await rootBash()("git push origin --delete old-a");
  assert.notEqual(ok?.block, true, ok?.reason);
});

test("a delete after cd uses the directory it ran in", async () => {
  await list(line("old-a"), line("old-b"));
  const bash = rootBash(scratch);
  const verdict = await bash(`cd ${work} && git push origin --delete old-a`);
  assert.notEqual(verdict?.block, true, verdict?.reason);
  const elsewhere = await bash(`cd ${otherWork} && git push origin --delete old-a`);
  assert.equal(elsewhere?.block, true);
  const none = await bash("git push origin --delete old-a");
  assert.equal(none?.block, true, "a directory with no repository resolves no remote");
});

test("remote URLs resolve to owner/repo only when certain", () => {
  for (const [url, slug] of [
    ["https://example.com/Acme/Widgets.git", "acme/widgets"],
    ["https://example.com/acme/widgets", "acme/widgets"],
    ["ssh://git@example.com/acme/widgets.git", "acme/widgets"],
    ["git@example.com:acme/widgets.git", "acme/widgets"],
    ["/srv/git/acme/widgets.git", "acme/widgets"],
    ["file:///srv/git/acme/widgets.git", "acme/widgets"],
  ] as const) assert.equal(slugOfUrl(url), slug, url);
  for (const url of ["", "widgets", "https://example.com/widgets", "https://example.com/group/sub/widgets.git", "git@example.com:widgets", "relative/acme/widgets", "https://example.com/a b/c"]) {
    assert.equal(slugOfUrl(url), undefined, url);
  }
});
