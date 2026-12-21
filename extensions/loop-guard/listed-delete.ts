// Owner-listed remote branch deletions (SEAMS "Push authority"). The root may run
// `git push <remote> --delete <branch>...` when every branch is listed for its repository, with its
// current tip sha, in `<run dir>/branch-deletes.txt`. The run dir is protected from the root's own
// writes while its `loop-pi-proto` marker exists, so only the owner can list a branch.
//
// rules.ts stays pure: root.ts hands it this module's check as `LaneContext.listedDelete`. The reads
// are synchronous and bounded (one small file, three short git calls) because the guard's verdict is.

import { lstatSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { protoActive } from "./guard-paths.ts";

export const BRANCH_DELETES_FILE = "branch-deletes.txt";

const MAX_LIST_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA40 = /^[0-9a-f]{40}$/i;
/** Plain branch names only: no glob, refspec or option characters (ls-remote treats patterns as globs). */
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const ALWAYS_PROTECTED = new Set(["main", "master", "HEAD"]);

/** The listed tip of every approved branch, keyed `<owner>/<repo>` (lower case) then branch. */
type DeleteList = Map<string, Map<string, string>>;

function validBranch(name: string): boolean {
  return BRANCH.test(name) && !name.includes("..") && !name.includes("//") && !name.endsWith("/") && !name.endsWith(".lock");
}

/** The parsed list, or a refusal reason. Any malformed line refuses the whole file. */
function readList(runDir: string): DeleteList | string {
  const path = join(runDir, BRANCH_DELETES_FILE);
  let text: string;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_LIST_BYTES) return `loop-guard: ${path} must be a regular file under ${MAX_LIST_BYTES} bytes.`;
    text = readFileSync(path, "utf8");
  } catch {
    return `loop-guard: ${path} is missing or unreadable, so no branch is listed for deletion.`;
  }
  const list: DeleteList = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "" || line.startsWith("#")) continue;
    const fields = line.split(/\s+/);
    const [slug, branch, sha] = fields;
    if (fields.length !== 3 || !SLUG.test(slug) || !validBranch(branch) || !SHA40.test(sha)) {
      return `loop-guard: ${path} line ${i + 1} is malformed; expected "<owner>/<repo> <branch> <full 40-hex sha>", so no branch is listed for deletion.`;
    }
    const repo = list.get(slug.toLowerCase()) ?? new Map<string, string>();
    if (repo.has(branch) && repo.get(branch) !== sha.toLowerCase()) {
      return `loop-guard: ${path} line ${i + 1} lists ${branch} twice with different shas, so no branch is listed for deletion.`;
    }
    repo.set(branch, sha.toLowerCase());
    list.set(slug.toLowerCase(), repo);
  }
  return list;
}

function git(cwd: string, args: string[]): { out: string; ok: boolean; status: number | null } {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { out: typeof run.stdout === "string" ? run.stdout : "", ok: run.status === 0 && run.error === undefined, status: run.status };
}

const REWRITE_OR_PUSH_SETTING = /^(?:url\..*\.(?:insteadof|pushinsteadof)|remote\..*\.(?:receivepack|uploadpack|vcs|pushoption)|push\.pushoption)$/;

/** Why the configuration lets the real push differ from the read the guard makes, or undefined. The guard reads
 *  the resolved push URL directly, so a rewrite rule that matches that URL again (git rewrites a URL it is
 *  given, as well as the one a remote names), a remote helper, a different receive-pack or upload-pack
 *  program, or a push option would make the push act on something else than what was checked. Settings are
 *  read the way git reads them (includes honoured), in the directory the push runs in. */
function configRefusal(cwd: string, remote: string, pushUrl: string): string | undefined {
  const config = git(cwd, ["config", "--null", "--get-regexp", "^(url\\..*|remote\\..*|push\\..*)$"]);
  if (!config.ok && config.status !== 1) return "could not read the git configuration";
  for (const entry of config.out.split("\0")) {
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const value = newline < 0 ? "" : entry.slice(newline + 1);
    if (!REWRITE_OR_PUSH_SETTING.test(key)) continue;
    if (key.startsWith("url.")) {
      if (pushUrl.startsWith(value)) return `an insteadOf rule (${key}) matches the resolved push URL, so git would rewrite it again`;
    } else if (key.startsWith("push.") || key.startsWith(`remote.${remote}.`)) {
      return `${key} changes how the push runs`;
    }
  }
  return undefined;
}

/** `owner/repo` (lower case) a remote URL names, or undefined. A network URL must have exactly that
 *  path; a local path or file URL names its last two segments. */
export function slugOfUrl(url: string): string | undefined {
  if (url === "" || /[\s\0]/.test(url)) return undefined;
  let path: string;
  let local = false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(\/.*)$/.exec(url);
  if (scheme) {
    path = scheme[3];
    local = scheme[1].toLowerCase() === "file";
  } else if (url.startsWith("/")) {
    path = url;
    local = true;
  } else {
    const scp = /^(?:[^@/:]+@)?[^@/:]+:([^/].*)$/.exec(url);
    if (!scp) return undefined;
    path = scp[1];
  }
  const parts = path.replace(/\/+$/, "").split("/").filter(Boolean);
  const pair = local ? parts.slice(-2) : parts;
  if (pair.length !== 2) return undefined;
  const slug = `${pair[0]}/${pair[1].replace(/\.git$/, "")}`.toLowerCase();
  return SLUG.test(slug) ? slug : undefined;
}

/** The host (lower case, with an explicit port, without credentials) a remote URL names; "" for a local
 *  path or file URL. Call only on a URL `slugOfUrl` accepted. */
function hostOfUrl(url: string): string {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)/.exec(url);
  if (scheme) return scheme[1].toLowerCase() === "file" ? "" : scheme[2].replace(/^[^@]*@/, "").toLowerCase();
  if (url.startsWith("/")) return "";
  return /^(?:[^@/:]+@)?([^@/:]+):/.exec(url)?.[1].toLowerCase() ?? "";
}

interface RemoteEndpoint {
  slug: string;
  /** The single push URL: the endpoint the delete runs against, so it is the one read. */
  pushUrl: string;
}

/** The repository `remote` names in `cwd`: its fetch and push URL must each be single and agree on
 *  owner/repo and on host (local or the same network host). */
function remoteEndpoint(cwd: string, remote: string): RemoteEndpoint | undefined {
  const fetchUrl = git(cwd, ["remote", "get-url", "--all", remote]);
  const pushUrl = git(cwd, ["remote", "get-url", "--push", "--all", remote]);
  if (!fetchUrl.ok || !pushUrl.ok) return undefined;
  const fetchLines = fetchUrl.out.split("\n").filter(Boolean);
  const pushLines = pushUrl.out.split("\n").filter(Boolean);
  if (fetchLines.length !== 1 || pushLines.length !== 1) return undefined;
  const slug = slugOfUrl(fetchLines[0]);
  if (slug === undefined || slug !== slugOfUrl(pushLines[0])) return undefined;
  if (hostOfUrl(fetchLines[0]) !== hostOfUrl(pushLines[0])) return undefined;
  return { slug, pushUrl: pushLines[0] };
}

export interface ListedDeleteRequest {
  /** The bound run folder (`$LOOP_PI_RUN_DIR`), if any. */
  runDir: string | undefined;
  /** The directory the push runs in. */
  cwd: string;
  remote: string;
  branches: string[];
}

/** Why the root may not delete these branches, or undefined when every one is owner-listed for this
 *  repository, is not a default branch and still sits at its listed tip. Refuses when unsure. */
export function listedDeleteRefusal(req: ListedDeleteRequest): string | undefined {
  const { runDir, cwd, remote, branches } = req;
  if (runDir === undefined || !protoActive(runDir)) {
    return "loop-guard: remote branch deletion is blocked: this session is not bound to a loop run folder, so no owner-approved list applies.";
  }
  const how = (slug: string, branch: string) =>
    `To delete ${branch}, the owner adds the line "${slug} ${branch} <tip sha>" to ${join(runDir, BRANCH_DELETES_FILE)} ` +
    `(sha from \`git ls-remote "$(git remote get-url --push ${remote})" refs/heads/${branch}\`, the endpoint the delete runs against); the root cannot write that file.`;
  const list = readList(runDir);
  if (typeof list === "string") return `${list} ${how("<owner>/<repo>", branches[0] ?? "<branch>")}`;
  const endpoint = remoteEndpoint(cwd, remote);
  const slug = endpoint?.slug;
  if (endpoint === undefined || slug === undefined) {
    return `loop-guard: remote '${remote}' in ${cwd} does not resolve to a single owner/repo on one host (fetch and push URL must agree), so no listed branch can be matched; deletion refused.`;
  }
  const unsafe = configRefusal(cwd, remote, endpoint.pushUrl);
  if (unsafe !== undefined) return `loop-guard: ${unsafe}; deletion refused.`;
  const listed = list.get(slug);
  const unlisted = branches.find((b) => !validBranch(b) || listed?.has(b) !== true);
  if (unlisted !== undefined) {
    return `loop-guard: branch '${unlisted}' is not listed for ${slug}; deletion refused. ${how(slug, unlisted)}`;
  }
  const named = branches.find((b) => ALWAYS_PROTECTED.has(b));
  if (named !== undefined) return `loop-guard: '${named}' is never deleted, even when listed.`;
  // Read the push endpoint itself, never the remote name, so the tips and default branch are the ones the delete hits.
  const found = git(cwd, ["ls-remote", "--symref", "--", endpoint.pushUrl, "HEAD", ...branches.map((b) => `refs/heads/${b}`)]);
  if (!found.ok) return `loop-guard: could not read remote '${remote}' to check the listed tips; deletion refused.`;
  const tips = new Map<string, string>();
  let defaultBranch: string | undefined;
  for (const line of found.out.split("\n")) {
    const [left, ref] = line.split("\t");
    const symref = /^ref: refs\/heads\/(.+)$/.exec(left ?? "");
    if (symref && ref === "HEAD") defaultBranch = symref[1];
    else if (left && SHA40.test(left) && ref) tips.set(ref, left.toLowerCase());
  }
  if (defaultBranch === undefined) {
    return `loop-guard: could not tell the default branch of remote '${remote}'; deletion refused.`;
  }
  for (const b of branches) {
    if (b === defaultBranch) return `loop-guard: '${b}' is the default branch of ${slug} and is never deleted, even when listed.`;
    const tip = tips.get(`refs/heads/${b}`);
    if (tip === undefined) return `loop-guard: branch '${b}' is not on remote '${remote}'; nothing to delete.`;
    if (tip !== listed?.get(b)) {
      return `loop-guard: branch '${b}' is at ${tip} on the remote, not its listed ${listed?.get(b)}; it moved since it was listed, deletion refused. ${how(slug, b)}`;
    }
  }
  return undefined;
}
