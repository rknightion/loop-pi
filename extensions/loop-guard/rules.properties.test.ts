import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";

import { evaluateBashCommand, type LaneContext, type Role } from "./rules.ts";

const REPO = "/tmp/prop-repo";

function fakeRepoRoot(dir: string): string | undefined {
  if (dir === REPO || dir.startsWith(`${REPO}/`)) return REPO;
  return undefined;
}

const LANE_CTX: LaneContext = { cwd: REPO, repoRoot: fakeRepoRoot };

function shellSingleQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

type WrapperKind =
  | "env-prefix"
  | "env-cmd"
  | "command"
  | "timeout"
  | "nice"
  | "xargs"
  | "shell-c"
  | "subshell-paren"
  | "subshell-dollar"
  | "subshell-dquoted"
  | "heredoc-unquoted"
  | "chain";

interface WrapperStep {
  kind: WrapperKind;
  variant: number;
}

const WRAPPER_STEP_ARB: fc.Arbitrary<WrapperStep> = fc.record({
  kind: fc.constantFrom<WrapperKind>(
    "env-prefix",
    "env-cmd",
    "command",
    "timeout",
    "nice",
    "xargs",
    "shell-c",
    "subshell-paren",
    "subshell-dollar",
    "subshell-dquoted",
    "heredoc-unquoted",
    "chain",
  ),
  variant: fc.integer({ min: 0, max: 7 }),
});

function isSimpleCommand(cmd: string): boolean {
  return !/[\n;&|()<>`"]/.test(cmd) && !cmd.includes("'");
}

function applyWrapper(cmd: string, step: WrapperStep, preserveCwd: boolean): string {
  const simple = isSimpleCommand(cmd);
  switch (step.kind) {
    case "env-prefix": {
      if (!simple) return `bash -c ${shellSingleQuote(cmd)}`;
      const prefixes = ["FOO=1", "BAR=baz", "A=1 B=2"];
      return `${prefixes[step.variant % prefixes.length]} ${cmd}`;
    }
    case "env-cmd": {
      if (!simple) return `env -S ${shellSingleQuote(`sh -c ${shellSingleQuote(cmd)}`)}`;
      const flags = preserveCwd
        ? ["", "-u FOO", "--unset FOO", "-i", "--"]
        : ["", "-u FOO", "--unset FOO", "-C /tmp", "--chdir=/tmp", "-i", "--"];
      const flag = flags[step.variant % flags.length];
      return flag ? `env ${flag} ${cmd}` : `env ${cmd}`;
    }
    case "command": {
      if (!simple) return `command -- bash -c ${shellSingleQuote(cmd)}`;
      const forms = ["command", "command -p", "command --", "command -p --"];
      return `${forms[step.variant % forms.length]} ${cmd}`;
    }
    case "timeout": {
      if (!simple) return `timeout 30 bash -c ${shellSingleQuote(cmd)}`;
      const forms = ["timeout 30", "timeout -k 5 30", "timeout --signal TERM 30"];
      return `${forms[step.variant % forms.length]} ${cmd}`;
    }
    case "nice": {
      if (!simple) return `nice -n 5 bash -c ${shellSingleQuote(cmd)}`;
      const forms = ["nice", "nice -n 5", "nice --adjustment 5"];
      return `${forms[step.variant % forms.length]} ${cmd}`;
    }
    case "xargs": {
      if (!simple) return `echo x | xargs -n 1 bash -c ${shellSingleQuote(cmd)}`;
      const forms = ["echo x | xargs -n 1", "echo x | xargs --max-args 1", "printf '' | xargs -r"];
      return `${forms[step.variant % forms.length]} ${cmd}`;
    }
    case "shell-c": {
      const shells = [
        "sh -c",
        "bash -c",
        "bash -lc",
        "bash -o pipefail -c",
        "bash -euo pipefail -c",
        "bash +e -c",
        "bash -c --",
        "bash --rcfile /dev/null -c",
      ];
      return `${shells[step.variant % shells.length]} ${shellSingleQuote(cmd)}`;
    }
    case "subshell-paren":
      return cmd.includes("\n") ? `(${cmd}\n)` : `(${cmd})`;
    case "subshell-dollar":
      return cmd.includes("\n") ? `echo $(${cmd}\n)` : `echo $(${cmd})`;
    case "subshell-dquoted":
      // Avoid double-wrapping double quotes with nested unescaped double quotes.
      if (cmd.includes('"') || cmd.includes("\n")) return cmd.includes("\n") ? `echo $(${cmd}\n)` : `echo $(${cmd})`;
      return `echo "$(${cmd})"`;
    case "heredoc-unquoted":
      if (cmd.includes("\n") || cmd.includes("EOF")) return cmd.includes("\n") ? `(${cmd}\n)` : `(${cmd})`;
      return `cat <<EOF\n$(${cmd})\nEOF`;
    case "chain": {
      const ops = ["true &&", "false ||", "ls;", "echo ok |"];
      return `${ops[step.variant % ops.length]} ${cmd}`;
    }
  }
}

function composeWrappers(base: string, steps: readonly WrapperStep[], preserveCwd: boolean): string {
  let cmd = base;
  for (const step of steps) {
    cmd = applyWrapper(cmd, step, preserveCwd);
  }
  return cmd;
}

const CWD_INDEPENDENT_DENY_BASES = [
  "gh secret set RELEASE_PLEASE_TOKEN",
  "gh secret set DOCS_SYNC_PAT",
  "gh api -X PUT repos/o/r/actions/secrets/RELEASE_PLEASE_TOKEN -f value=x",
  "gh api repos/o/r/actions/secrets/DOCS_SYNC_PAT -f value=x",
  "CLAUDE_CONFIG_DIR=~/.claude claude",
  "CLAUDE_CONFIG_DIR=/home/alice/.claude claude",
  "git push --force origin main",
  "git add -A",
  "git commit -a -m wip",
] as const;

const CWD_SENSITIVE_DENY_BASES = [
  "git add codex/notes.md",
  "git -C codex add notes.md",
  "git -Ccodex add notes.md",
  "git --git-dir=.git add codex/x.md",
  "git --git-dir .git add codex/x.md",
  "git --config-env FOO=bar add codex/x.md",
  "git commit -m wip -- codex/x.md",
] as const;

const REPL_DENY_BASES = [
  `node -e 'console.log("\\u001b[0m")'`,
  `node -e'console.log("\\u001b[0m")'`,
  `python3 -c 'print("\\u001b[0m")'`,
  `uv run python3 -c 'print("\\u001b[0m")'`,
] as const;

test("property: fail-closed monotonicity under arbitrary wrapper composition (cwd-independent denies)", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...CWD_INDEPENDENT_DENY_BASES),
      fc.array(WRAPPER_STEP_ARB, { minLength: 1, maxLength: 3 }),
      fc.constantFrom<Role>("root", "lane"),
      (base, steps, role) => {
        const baseDecision = evaluateBashCommand(base, role, 0, LANE_CTX);
        assert.equal(baseDecision.block, true, `base must deny: ${base}`);
        const wrapped = composeWrappers(base, steps, false);
        const decision = evaluateBashCommand(wrapped, role, 0, LANE_CTX);
        assert.equal(decision.block, true, `[${role}] fail-open under wrapper composition: ${wrapped}`);
      },
    ),
    { numRuns: 150, seed: 20261208 },
  );
});

test("property: fail-closed monotonicity under cwd-preserving wrapper composition (codex-staging + git flags)", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...CWD_SENSITIVE_DENY_BASES),
      fc.array(WRAPPER_STEP_ARB, { minLength: 1, maxLength: 3 }),
      fc.constantFrom<Role>("root", "lane"),
      (base, steps, role) => {
        const baseDecision = evaluateBashCommand(base, role, 0, LANE_CTX);
        assert.equal(baseDecision.block, true, `base must deny: ${base}`);
        const wrapped = composeWrappers(base, steps, true);
        const decision = evaluateBashCommand(wrapped, role, 0, LANE_CTX);
        assert.equal(decision.block, true, `[${role}] fail-open under wrapper composition: ${wrapped}`);
      },
    ),
    { numRuns: 150, seed: 20261209 },
  );
});

test("property: fail-closed monotonicity for REPL unicode escape under wrapper composition", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...REPL_DENY_BASES),
      fc.array(
        fc.record({
          kind: fc.constantFrom<WrapperKind>("shell-c", "subshell-paren", "subshell-dollar", "chain"),
          variant: fc.integer({ min: 0, max: 7 }),
        }),
        { minLength: 1, maxLength: 2 },
      ),
      fc.constantFrom<Role>("root", "lane"),
      (base, steps, role) => {
        assert.equal(evaluateBashCommand(base, role, 0, LANE_CTX).block, true);
        const wrapped = composeWrappers(base, steps, true);
        const decision = evaluateBashCommand(wrapped, role, 0, LANE_CTX);
        assert.equal(decision.block, true, `[${role}] fail-open on REPL wrapper composition: ${wrapped}`);
      },
    ),
    { numRuns: 80, seed: 20261210 },
  );
});

test("property: git global option prefixes never weaken codex-staging or bulk-add refusal", () => {
  const gitOptArb = fc.constantFrom(
    "-C .",
    "-C.",
    "--no-pager",
    "--git-dir=.git",
    "--git-dir .git",
    `--work-tree=${REPO}`,
    "--config-env FOO=bar",
    "-c core.autocrlf=false",
  );
  const subArb = fc.constantFrom("add codex/x.md", "add -A", "stage codex/notes.md", "commit -a -m wip");
  fc.assert(
    fc.property(
      fc.array(gitOptArb, { minLength: 1, maxLength: 3 }),
      subArb,
      fc.constantFrom<Role>("root", "lane"),
      (opts, sub, role) => {
        const cmd = `git ${opts.join(" ")} ${sub}`;
        const decision = evaluateBashCommand(cmd, role, 0, LANE_CTX);
        assert.equal(decision.block, true, `[${role}] git global options bypassed guard: ${cmd}`);
      },
    ),
    { numRuns: 100, seed: 20261211 },
  );
});

test("property: lane role is monotonically at least as restrictive as root role", () => {
  const tokenArb = fc.constantFrom(
    "git",
    "gh",
    "add",
    "push",
    "status",
    "secret",
    "set",
    "RELEASE_PLEASE_TOKEN",
    "codex/x.md",
    "README.md",
    "env",
    "command",
    "-p",
    "--",
    "bash",
    "-c",
    "echo",
    "&&",
    ";",
    "|",
    "FOO=1",
    "CLAUDE_CONFIG_DIR=~/.claude",
    "'literal'",
  );
  fc.assert(
    fc.property(fc.array(tokenArb, { minLength: 1, maxLength: 8 }), (parts) => {
      const cmd = parts.join(" ");
      const rootDecision = evaluateBashCommand(cmd, "root", 0, LANE_CTX);
      const laneDecision = evaluateBashCommand(cmd, "lane", 0, LANE_CTX);
      if (rootDecision.block) {
        assert.equal(
          laneDecision.block,
          true,
          `lane allowed command that root blocked: ${cmd} (root=${rootDecision.reason})`,
        );
      }
    }),
    { numRuns: 200, seed: 20261212 },
  );
});

test("property: evaluator never throws on arbitrary malformed shell syntax", () => {
  const fragmentArb = fc.constantFrom(
    "git",
    "gh",
    "$(",
    ")",
    "(",
    "`",
    "'",
    '"',
    "<<EOF\n",
    "<<'EOF'\n",
    "EOF\n",
    "\\",
    "&&",
    "||",
    "|",
    ";",
    "&",
    " ",
    "\n",
    "codex/x.md",
    "RELEASE_PLEASE_TOKEN",
    "CLAUDE_CONFIG_DIR=~/.claude",
  );
  fc.assert(
    fc.property(
      fc.array(fragmentArb, { minLength: 0, maxLength: 14 }),
      fc.constantFrom<Role>("root", "lane"),
      (parts, role) => {
        const cmd = parts.join("");
        const decision = evaluateBashCommand(cmd, role, 0, LANE_CTX);
        assert.equal(typeof decision.block, "boolean");
      },
    ),
    { numRuns: 200, seed: 20261213 },
  );
});
