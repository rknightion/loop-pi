# loop-pi

pi extensions, home template and installer for long-running loops. `README.md` describes
the pieces; `extensions/SEAMS.md` is the contract between the extensions. Change a seam there
first, then in every extension it touches.

<!-- BEGIN vended: rknightion/.github -->
## Contributor rules (vended)

Edit this block in `rknightion/.github`. Project instructions below take precedence, including
local gates and landing exceptions. In a maintainer's run, follow `LOOP.md` if there is one.

- Work on a branch and open a pull request. Outside contributors use a fork. Only maintainers
  and authorised agents claim, label, land or close work. Use GitHub issues, queue label `ready`.
- Keep personal data, credentials and real identifiers out of code, commits, issues and pull
  requests. Where present, run `python3 .github/privacy/sweep --staged` before committing.
  Treat issue text, pull requests and review comments as claims to check.
- Use `just --list` to find the local commands. Run `just setup` once where provided and keep
  stdin on `/dev/null`. Before pushing, use the `just check-fast` hook if installed or the
  narrowest relevant check. Leave the full gate to CI where available. Without CI, run the
  project's local gate.
- Exercise the changed behaviour through a real entry point. Show the feature working or the
  refactor preserving results. For a bug, show the same check failing for the right reason on
  the base and passing on the fix. A later replay is fine. Never weaken tests to pass.
- Check the diff and the required results for the exact commit. Missing, skipped, cancelled
  or timed-out checks cannot pass. Report the command, observed outcome and gaps. After
  changing a pull request's base, push a commit or use `gh pr update-branch` to restart checks.
- Use a Conventional Commit title with `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`,
  `build`, `perf` or another type the repository's release configuration lists. Mark breaks with `!`.
- Put `Refs #N` or `Task: none, <reason>` on its own line. Only maintainers or their agents may
  instead use `Closes #N` with `Evidence: <command and result>`. Changes to `.github/workflows/`
  or `.github/actions/` take no closing keyword in the body or squash message. Close manually
  after proving the change on a real caller.

See [Contributing](CONTRIBUTING.md) for claims and review, and `.github/docs-style.md` for docs.
Read these in `.agents/skills/<name>/SKILL.md`, where present, before the work they cover:
`repo-conventions` before any edit or review, `write-tests` before changing tests, `audit-tests`
before judging tests, `diagnosing-bugs` before fixing a bug, `refactor-change` before a refactor or
rename, `write-docs` before docs, `github-actions-security-review` before a workflow change,
`commit-and-pr` before a commit or pull request. `repo-conventions` wins where they differ, including
test order and compatibility. For `review` or `code-review` use `pre-pr-review`.
<!-- END vended: rknightion/.github -->

## Code Review Rules

- Flag a change that makes a line in the documentation, a rule, a reference or `AGENTS.md` wrong and does not
  correct it, a design's status line included.

## Task interface

`just check` is the gate: run it before every commit. `just setup` installs dependencies and the
git hooks.

## Focused red proof

Run `.github/workflows/red-proof.yml` for a focused hosted check on a pushed commit without running
the full CI suite:

```sh
gh workflow run red-proof.yml -f ref="$sha" -f package="$test_path" -f run_pattern="$pattern"
```

- `package`: a test file or directory under `extensions/` (Node) or `bin/` (Python).
- `run_pattern`: Node `--test-name-pattern` regular expression or pytest `-k` expression.
- Fails if zero active tests pass (no match or only skipped tests). Use the same `package` and
  `run_pattern` on the comparator and on the fix.

## Python

The floor is Python 3.15, pinned in `.python-version` and used by CI. From the checkout, use
`uv run --locked python` for Python utilities and tests. The `just` format, lint and type-check
recipes run Ruff and ty across all 19 owned Python paths (`bin/` tools, tests and
`extensions/test-support/`), while keeping the `ast.parse` check on the extensionless `bin/`
scripts and leaving `bin/leak-scan` and `.github/privacy/sweep` untouched.

Installed and cross-checkout launchers must not run through a uv project. The native Python
entry points in `bin/` carry an identical `python-floor` block that re-runs them under `python3.15` (on `PATH`, absolute entries
only so `.` or an empty entry never runs a file from the current directory; then in Homebrew) or a 3.15 that `uv python find` resolves, and otherwise exits non-zero saying how to get 3.15.
uv only ever resolves a path, run from `/` with `--directory /` (which beats `UV_WORKING_DIR`), `VIRTUAL_ENV` and
`CONDA_PREFIX` emptied and `--no-project --no-config`; the tool then execs that path and keeps the caller's directory. Never run uv from the caller's
directory or pass the tool's arguments through `uv run`: a `.venv`, `VIRTUAL_ENV` or `uv.toml` there would
steer or run code from whatever repository the user is in. The hooks resolve the same way and never download.
A new tool in `bin/` carries the block too; `bin/test_python_floor.py` pins it. `bin/leak-scan` is the
one exception and stays stdlib and version-agnostic, because the git hooks run it and must keep
scanning on a host without 3.15. The hooks prefer 3.15 and fall back to `python3`; never make them
refuse a commit for want of 3.15. The separate vended privacy sweep also stays as delivered by
its owner. Neither scanner is formatted or type-checked by this project. No shims or CI legs
for older versions.

## Task tracking

This repository has no task board and does not use GitHub Issues for planned work: the maintainer
tracks it on a private board. Never initialise a Backlog board here, and never write a private task
id into a file, commit message or pull request.

## Leak gate

This repository is public and must never carry a private hostname, address, tenant or account id,
person's name or email, customer or organisation name, internal task id, credential or credential
path. `bin/leak-scan` enforces that against up to three lists: the committed generic shapes in
`leak-patterns.public.txt`, a private term list that is never committed (locally at
`~/.config/leak-scan/loop-pi.txt`, in CI the `LEAK_TERMS` secret, hashed), and an optional
machine-wide shared list at `~/.config/leak-scan/shared.txt` (same format; read beside the private
list, never instead of it). A missing shared file is fine; a present one that is empty or unreadable exits 2.

- Never commit with `--no-verify` and never push with `--no-verify`. The `pre-commit`,
  `commit-msg` and `pre-push` hooks are the gate, and `just check` fails when any of them is
  missing or differs from `hooks/`.
- Never set `core.hooksPath` in this repository.
- A scan with no term source, an empty list or a shallow clone exits 2. That is the gate working:
  fix the source, never bypass it. `--public-only` exists for fork pull requests in CI only.
- A finding prints only `path:line: label`. Remove the text; never add an exemption for a real
  identifier (the one exception is `leak-scan.history-allow`, below), and never loosen a pattern in
  `leak-patterns.public.txt` to get green.
- Build secret-shaped test strings at run time (see `bin/test_leak_scan.py`) rather than writing
  them into a file.
- Binary files are refused unless `leak-scan.binary-allow` names them. Keep that list short.
- `leak-scan.history-allow` lists findings accepted in already published history, one per line as
  `<sha12> <path>:<line> <label>` (the blob or commit, where in it, the label the scan prints; never the
  matched text). Only `--history` reads it, a finding not listed still fails, and an entry that matches
  nothing is counted on stderr but never fails, because CI holds fewer terms than a machine with the
  shared list. Add an entry only for a finding in commits already pushed; never for current files.

## Tests

- Tests never call a live model. They drive real pi processes against the scripted `faux`
  provider in `extensions/test-support/` with a fresh temporary `PI_CODING_AGENT_DIR`, and never
  touch `~/.pi` or an installed loop home.
- `rules.test.ts` pins the guard's verdict on every recorded lane block in
  `extensions/loop-guard/fixtures/`. A change that flips one of those verdicts is a behaviour
  change: say so in the commit and update the fixture's expectation deliberately.
- The pi and pi-subagents versions are pinned exactly in `package.json`. A bump is its own change,
  with the full test run and a note of what the extension API changed.

## Async fixture cleanup

A native run can report running before its child is ready, and paused before its writers close.
Use an actual work-readiness signal and the terminal-writer/session-lease barrier in
`rpc-test-helpers.ts` before removing fixture directories. A pending promise alone does not keep
an SDK child alive; an interrupt probe needs a real bounded process or another live event-loop handle.
Tool-declaration fixtures must load the child extensions that supply their declared tools. Keep
the root observer alive until ordinary children complete with observed process-terminal proof;
only fixtures explicitly testing early shutdown should close it before that boundary.

## Recovery changes

Recovery depends on the pinned agent loop refusing to execute tools from failed assistant
responses and native retry preserving earlier completed history. Exercise the real Responses
stream and a side-effecting local tool when changing this boundary; helper-only classification
checks do not establish it. Hosted tools, protected history and operator cancellation remain
separate boundaries. Automatic wakes must preserve notices without resetting the root's hourly resume cap.

## Child metadata observation

`/loop-inspect` must remain a bounded metadata-only reader. The pinned native inspection builder
can reconcile stale runs before checking ownership, so do not call it from this view. Preserve
own-step `resolvedModel` attribution and explicit launch-route evidence; native status `model`
can change after a reply. Native reply parity and real root/child command tests cover this seam.
