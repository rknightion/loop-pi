# loop-pi - Multi-agent coding loop harness for pi

[![CI](https://github.com/rknightion/loop-pi/actions/workflows/ci.yml/badge.svg)](https://github.com/rknightion/loop-pi/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/rknightion/loop-pi/badge)](https://scorecard.dev/viewer/?uri=github.com/rknightion/loop-pi)
[![Docs: pi appendix](https://img.shields.io/badge/docs-pi%20appendix-003f40.svg)](https://rob-knight.com/loop/protocol/pi/)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

loop-pi is a multi-agent coding loop harness (extensions, agent home template and CLI tools) for
the [pi coding agent](https://github.com/earendil-works/pi) with
[pi-subagents](https://github.com/nicobailon/pi-subagents). A loop is one root session that plans
the job and dispatches lanes (child sessions, each with one agent file and one task), waits for
them without spending model calls, recovers automatically from transient provider errors, and
closes out with an audit of what changed on the remote.

Unlike a polling loop or a shared working tree, writer lanes run in retained git worktrees behind a
mistake guard and `nopush` fence, while a pi extension keeps the root idle until a worker returns,
a timer fires or a watcher reports a change. Waiting for one of those events takes no model calls.

Read the [run brief](https://rob-knight.com/loop/protocol/), its
[pi appendix](https://rob-knight.com/loop/protocol/pi/) and the
[extension seams contract](extensions/SEAMS.md).

## How a loop runs

```mermaid
flowchart LR
    Launch["loop-pi launcher (preflight + audit begin)"] --> Root["Root session (pi + loop extensions)"]
    Root -->|"async dispatch"| Writers["Writer lanes (worker, composer, senior in git worktrees)"]
    Root -->|"async dispatch"| Readers["Reader lanes (reviewer, scout - read-only)"]
    Writers -->|"nopush + loop-guard (local commit SHA)"| Wakes["Event wakes (lane returns, timers, watchers)"]
    Readers --> Wakes
    Wakes -->|"zero-token idle wait"| Root
    Root -->|"/loop-closeout"| Audit["loop-pi-audit closeout (remote ref, tag and release diff)"]
```

## Quick start

The commands below use Node 22.19+, npm, [uv](https://docs.astral.sh/uv/) with Python 3.15, and
git on macOS or Linux. The default home uses OpenAI models. See
[Install and configuration](#install-and-configuration) to set up provider credentials, install
with a standalone Python 3.15, or customise the generated home.

```sh
git clone https://github.com/rknightion/loop-pi && cd loop-pi
uv run --locked python bin/loop-pi-install --home ~/.loop-pi --launcher loop-pi
export PATH="$HOME/.local/bin:$PATH"
loop-pi --version
```

Start `loop-pi` inside the target repository. The launcher creates `LOOP_PI_RUN_DIR`, runs
preflight and snapshots remote state. Use `--plain` for an ordinary session without those steps. It
must be the first argument.

The example below reads the protocol files from
[rknightion/agent-workflows](https://github.com/rknightion/agent-workflows), which loop-pi does not
ship. Clone it, here into your home directory, and put its shared run tools (`run-drive`,
`run-status`, `wait-until` and others) on `PATH` before you start `loop-pi`. The protocol files are
in `plugins/agent-workflows/protocol/loop/` and the tools in `plugins/agent-workflows/bin/`.

```sh
git clone https://github.com/rknightion/agent-workflows ~/agent-workflows
export PATH="$HOME/agent-workflows/plugins/agent-workflows/bin:$PATH"
```

pi takes a plain-text prompt. It has no `/loop` command. For a new run, give it one run folder
with today's date and the first unused number. Replace the example paths and goal as needed.

```text
Run protocol v5.6: read ~/agent-workflows/plugins/agent-workflows/protocol/loop/run.md and ~/agent-workflows/plugins/agent-workflows/protocol/loop/run-pi.md, then fix and ship the ready issues in codex/run-20300101-1/.
```

Use that folder for `AUTHORITY.md`, `PLAN.md`, `RESUME.md`, `PARKED.md`, `FOLLOWUPS.md` and
`CLOSEOUT.md`. Keep the version from the authority through closeout, including when resuming a v5 run.
No charter or launch file is needed. To let the run merge release-please pull requests, write one
`Release: owner/repo` line for each repository when you create `AUTHORITY.md`. Lines added later
grant nothing (see [Closeout audit](#closeout-audit)).

## What is in it

| Component | Role |
|---|---|
| `extensions/loop-guard` | Fences plainly typed mistakes in the root and every lane (`git push` from lanes, force pushes, backgrounding, model overrides, heavy gate locks) |
| `extensions/loop-wait` | Event-driven timers (`wake_at`), process watchers (`watch_start`, `watch_process`) and `/loop-closeout` so idle waits spend zero model calls |
| `extensions/loop-continuation` | Turn-ending backstop for named run folders, automatic root error recovery with backoff and optional closeout audit/transcript hooks |
| `extensions/request-ceiling` | Bounds per-request inactivity (15 min) and wall time (75 min), adds retry jitter and stops immediately on policy/auth refusals |
| `extensions/native-compaction` | Has OpenAI compact the root's and the lanes' context into an encrypted checkpoint, with a text summary as the fallback |
| `extensions/loop-status` | Live TUI status panel (state, timers, lanes, root model and effort, model-time share, speed tiers, plan usage) and OSC 7501 terminal status reporting |
| `extensions/loop-questions` | Non-blocking (in loops) or blocking (`--plain`) structured `ask_user` prompts docked above the editor |
| `extensions/lane-worktrees` | Provisions and retains git worktrees for writer lanes, tracks disposable scratch paths and captures lane patches |
| `extensions/loop-state` | Caps oversized lane returns at 16 KB and maintains the charter-era v3 state log and post-compaction digest |
| `extensions/speed` & `extensions/plan-usage` | Root reasoning effort, runtime OpenAI speed tiers (`Standard`, `Fast`, `Ultrafast`) and optional ChatGPT plan-usage gauge |
| `@grafana/agento11y-pi` | Pinned OpenTelemetry Agent Observability extension for root and lane telemetry (off when unconfigured) |
| `home/` & `bin/` | Six role-specific agent definitions, dedicated home template, `loop-pi-install`, `loop-pi-preflight`, `loop-pi-audit`, `loop-gate-lock` and `loop-state` |

Detailed behaviour of each piece:

- `extensions/loop-guard` fences plainly typed mistakes in the root and every lane: force and
  delete pushes (the root may delete its own run's scratch branches, and branches the owner lists in the
  run folder's `branch-deletes.txt`, as the whole bash call), any `git push` from a lane (only the root pushes), lane `gh release` mutations,
  backgrounding with `&`, `nohup`, `disown` or `setsid`, a `subagent` call overriding the pinned
  model or run deadline, models outside the configured family, and declared heavy gates run through
  `loop-gate-lock <name>` (`- gate: <name> | <exact command>` under `LOOP.md` `## Mutexes`). It also
  runs optional guard scripts (see below) and optional post-edit Python linting
  (`extensions/post-edit-advisory`, enabled when a launcher sets `LOOP_PI_POST_EDIT_ADVISORY`; the installed
  launcher does so from the output of a resolver script staged at `<home>/scripts/post-edit-lint-pi-binding.py`, and
  leaves it unset when that script is absent, prints nothing or fails). The
  root entry registers the lane entries as required child extensions, so every child is fenced
  whatever its own agent file says. Additional marker-gated fences (a 900 s root `bash` timeout
  cap, no repeated `subagent` status polling between wakes, `push-log.jsonl` recording, protected
  run-dir/charter writes and lane brief-header enforcement) activate only when the historical launch
  form writes `loop-pi-proto`, as below.
- `extensions/loop-wait` gives lanes `watch_process` and the root `watch_start`, `watch_stop`,
  `wake_at`, `wake_cancel` and `/loop-closeout`, so a wait is a timer or a process watcher rather
  than a polling loop. A fired timer or a finished watcher starts the next root turn.
- The root also gets pi's built-in `codemode` tool: one script can make many tool calls at once
  in a single turn. Each call the script makes passes the same loop-guard checks as a direct one.
  Lanes do not get it, and it has no timers, so waits still go through loop-wait.
- **Turn endings.** With a named run folder, `extensions/loop-continuation` lets the root
  end a turn silently while a timer, watcher or lane will wake it. Use `wake_at` to set a timer.
  A written deadline has no effect. With no wake source the root gets a reminder to dispatch
  ready work or close out. A matching `CLOSEOUT.md` or a deliberate `PAUSED:` reply releases
  the root. A launch without a run folder keeps its earlier behaviour and sends no reminders.
- **Charter launches.** The earlier form ("You are the root" plus one
  `codex/closeout-<name>-loop<N>.md` path, or a bare `launch-*` file path) also gets these
  reminders. Only this form checks the launch against the run's `codex/charter-*` file and
  optional `Standing:` line, writes `$LOOP_PI_RUN_DIR/loop-pi-proto` and appends the state
  log's `open` event. For `protocol: v4` with landing enabled, a closeout counts only once
  `landings.jsonl` is settled and its last `closeout-check` is `ok`.
  `loop-continuation` also triggers an optional transcript sync script and
  runs the closeout audit on `/loop-closeout` when protocol evidence (`loop-pi-proto` or
  `audit-before.json` `protocol: 2`) is present.
- **Automatic root error recovery.** Recovery is automatic for every
  root with a run directory (`LOOP_PI_RUN_DIR`), whether or not the earlier launch form armed
  turn-end nudges. When a provider error,
  a stalled request or a request-ceiling abort leaves it stopped, loop-continuation resumes it after
  a backoff that starts at 1 minute and doubles to a 15-minute cap, at most 6 times in any rolling
  hour (`loopPi.rootRecovery`). Past that it stops and writes an incident in the run folder. Each
  resume or stop is a `judgement` in the v3 state log when armed, or in
  `$LOOP_PI_RUN_DIR/root-recovery.jsonl` otherwise. Authentication, policy, encrypted-content and
  context-length failures stop the root and write an incident; an operator's abort and a finished
  root are never resumed, and the owner's input cancels a pending resume. Quota failures get at
  most two automatic retries, persisted across reloads, then stop until fresh owner input; with
  `loopPi.planUsage` on and the plan gauge showing a used-up window, the resume instead waits for that
  window's reset and spends no retry. Lanes are not auto-resumed.
- `extensions/request-ceiling` bounds each model request in the root and every lane by 15 minutes
  without observed model progress and 75 minutes absolute elapsed time (both configurable), and
  turns an output-budget stop with no output into an incident. Transport keepalives cannot extend
  inactivity; active encrypted reasoning may continue past an hour. Either one sends the
  session a follow-up message that starts its next turn, a bounded number of times in a row.
  Per request, pi's own retry repeats every transient failure (429, 5xx, network and stream
  cuts) for about 15 minutes (`retry.maxRetries` 16); request-ceiling adds jitter to each wait,
  holds a 429 retry to at least 60 s, and stops at once on a permission, policy or
  encrypted-content refusal, even one sent with a 5xx status. Most authentication errors also
  stop immediately. A [structured HTTP 401 authentication error](extensions/SEAMS.md#retry-and-hard-stops)
  can get two delayed retries on the same model before the root or lane stops for the owner.
- Telemetry: the root and every lane load Grafana's Agent Observability pi extension
  (`@grafana/agento11y-pi`, pinned), configured by its own
  `~/.config/agento11y/config.env` and any `AGENTO11Y_*` environment; without an endpoint it exports nothing. The launcher
  clears inherited `OTEL_*` variables and bounds the exit flush (`loopPi.telemetry`).
- `extensions/loop-status` shows live loop state in a coloured panel below the editor: what the loop
  is doing (working, waiting, retrying, needs you, closed), timers and watchers with the next deadline,
  each lane's agent and age (with any slot cap), the root's active model and effort (change root
  effort with `/thinking` or `Shift+Tab`; lanes keep the effort in their agent files), the nudge
  chain, the heartbeat age, the speed tiers,
  the plan usage and the root's model time as a share of wall time (`model 62% of 3h10m`, since the
  launch when armed, else since the session began). Taken from the request timing that `extensions/call-timing` records on each root message;
  `?` when it cannot be read. When a lane return, a finished watcher or a timer wakes an armed root
  and that share is above 60% with at least 30 minutes of wall time elapsed since the launch, the
  wake carries one extra line telling it to combine reviews and keep its ledgers to one-line
  appends. It repeats only when the share reaches a higher 10-point band or ten wakes later. It
  only reads timing; no request is blocked or retried. In a terminal that reads OSC 7501 program
  status (Orca, for one), it keeps the root reported as `working` while the loop waits on lanes,
  nested runs, timers, watchers or a scheduled resume, reports each live lane as a child row
  (`working` while running, `clear` when ended) for the sidebar, pins the root to `blocked`
  (`kind=question`) while `extensions/loop-questions` holds an open owner question, and rewrites
  routine resting `done`, `error` and non-question `blocked` reports to `idle` so Orca raises
  notifications only for real owner questions.
- `extensions/loop-questions` (root only) gives the root the `ask_user` tool (`exposure: "model-only"`)
  for structured single-select, multi-select and free-text (`Other`) prompts. In loop runs
  (`LOOP_PI_RUN_DIR` set) it is non-blocking by default: `ask_user` returns immediately while a
  compact banner docks above the editor, OSC 7501 stays pinned to `blocked:question`, and
  background lanes, automatic lane refills and unblocked turns continue. Open or reopen the
  overlay with `Ctrl+Q` or `/q`, minimise with `Esc` without aborting streaming, or dismiss with
  `x` or `/q dismiss [all]`. Answers arrive as a `<loop_pi_question_reply>` message at the next turn boundary, even while the root keeps calling tools.
  Pass `blocking: true` (the default in `--plain` sessions) to await the answer in-place. An
  `UNATTENDED` file in the active run folder refuses prompting and directs the root to `PARKED.md`.
  In an Orca chat, `ask_user` always waits and opens Orca's own dialogs, one per question.
  The launcher also loads Orca's status extension there, so the chat can list lanes.
- `extensions/lane-worktrees` retains lane worktrees when `LOOP_PI_RUN_DIR` is set, tracks
  `scratch_register(path, kind, keep?, disposable?)` entries for `/loop-closeout` teardown when
  `LOOP_PI_RUN_DIR` is set, and captures durable lane patches under `<run dir>/lane-patches/`.
- `extensions/loop-state` caps oversized lane returns at 16 KB, and when armed also records
  `dispatch` and `return` events into the v3 state log and re-injects its digest after compaction.
- `extensions/speed` sets the root's reasoning effort, and the OpenAI speed (Standard, Fast or Ultrafast)
  for the root and for the lanes. A terminal launch or a new Orca chat asks for the effort first (the launcher's unless chosen).
  `/effort low|medium|high|xhigh|max|persistent` changes it later; `persistent` is for `gpt-6.3-astra` only
  and can use many more tokens. A terminal relaunch with resume restores the session's recorded speed and
  persistent effort and does not ask for them again. Otherwise the launch asks for both speeds (Standard unless chosen); `/speed root fast`, `/speed lanes ultrafast` or
  `/speed both standard` changes them during a run, from the next request on. Lanes read the choice from
  the run dir before every request. Models without Ultrafast (`gpt-6.3-astra`, `gpt-6.1-terra` and
  `gpt-6-luna`) warn and use Fast when Ultrafast is selected. This also applies after resume. Fast still requests `priority`.
  On a provider that sells Ultrafast as another model, the home maps the names (`modelFamily.also`) and the choices are
  Standard and Ultrafast. `ultrafastOffer` can turn it on by itself while the provider has an offer.
  In an Orca chat each change is confirmed by a message in the chat, a reopened chat keeps its choices, and
  picking another level in Orca's effort picker ends `persistent`.
- `extensions/plan-usage` (off by default) shows the ChatGPT plan usage on the loop panel's `plan` line,
  such as `82% wk · resets Tue 17:03 · 20.4k cr · 2 resets`, or `codex ?` when it cannot be read. pi's own
  ChatGPT sign-in exposes no usage, so it reads the Codex CLI's sign-in (`auth.json` in `$CODEX_HOME`,
  else `~/.codex`; never written or refreshed) and asks `chatgpt.com` with it. It shows the account that
  file is signed in to, so sign both in to the same account.
- `home/` holds the six agent files (`worker`, `composer`, `senior`, `senior-escalation`, `reviewer`, `scout`),
  the lane policy, the pi settings and the policy header for the dedicated loop home.
- `bin/loop-pi-install` builds a pinned runtime, validates it, installs one pi home and writes a
  launcher alongside `loop-pi-preflight`, `loop-pi-audit` and `loop-gate-lock` (and installs
  `loop-state` and `loop-pi-nopush` into `<home>/bin/`). `bin/loop-pi-preflight` refuses a target
  repository that is not safe to loop in, and also a home whose `enabledModels` names a model the
  pi build cannot resolve (it runs `pi update --models` for the home once before refusing; the
  launcher passes it the node and pi paths), and `bin/loop-pi-audit` snapshots remote state before a
  run and reports any unaccounted remote changes at closeout.

`extensions/SEAMS.md` is the contract between the extensions: event names, file layout, the hook
script payload and the settings keys.

## Install and configuration

You need Node 22.19 or later, npm, Python 3.15 or later and git, on macOS or Linux. The checkout pins
`.python-version` to 3.15 for [uv](https://docs.astral.sh/uv/). Use uv for commands run from the
checkout. The native entry points in `bin/` re-run
themselves under the first of `python3.15` on `PATH` (absolute entries only), Homebrew's `python3.15` or a 3.15 that uv
resolves (installing a managed one when none exists) when `python3` is older, and otherwise exit with a
message saying how to install 3.15. uv is only asked for a path, from `/` with its environment and
config cleared, so a project in the current directory never picks the interpreter. `bin/leak-scan` is the
exception: it stays version-agnostic so the git
hooks keep scanning on a host without 3.15.

For an install that will run across repositories, use a trusted Python 3.15 such as Homebrew's.
Run `python3.15 -I bin/loop-pi-install` with the same arguments, using the absolute interpreter
path if you are unsure of `PATH`. The installed Python tools use the absolute path to the
installer's base interpreter, in isolated mode with site imports disabled. They do not look
up Python on the target repository's `PATH` or use `uv run` there. The versioned Homebrew link
survives patch upgrades. If the bound interpreter goes away, restore it or re-run the installer
with a trusted replacement. The git-hook scanner still has its separate fallback.

Then give the home provider credentials the way pi documents them for its agent directory, or
supply a `models.json` through an overlay (below).

The installer copies the source into an absent staging directory, runs `npm ci`, checks the pins,
`pi --version`, the agent set and the model family, loads the root and lane entries once over pi's
RPC mode, and only then moves the build to `~/.local/share/loop-pi/<pi version>-<hash>`. Older
builds stay for rollback. It then updates the home file by file and never touches `auth.json` or
sessions. `--check` reports drift and writes nothing.

Add `--overlay DIR` (and `--var KEY=VALUE` for any `{{KEY}}` your overlay files use) to add
anything private without editing this tree:

```
my-overlay/home/models.json      provider config (start from examples/models.example.json)
my-overlay/home/settings.json    deep-merged over home/settings.json
my-overlay/home/**               any other home file to add or replace
my-overlay/policy.md             appended to the home's AGENTS.md
my-overlay/scripts/*.py          guard and hook scripts, installed to <home>/scripts/
```

Settings under `loopPi` in `home/settings.json` (or your overlay):

| Key | Default | Meaning |
|---|---|---|
| `modelFamily` | `{"provider": "openai", "pattern": "^(gpt-6\\.2-sol\|gpt-6\\.1-terra\|gpt-6\\.3-astra\|gpt-6-luna)$", "name": "gpt-6"}` | the only models the root and lanes may run. `also` adds models on other providers: a list of `{"provider", "pattern", "members", "serviceTier", "ultrafast"}`, where `"serviceTier": false` keeps the OpenAI speed tier off that provider and `ultrafast` maps a model to the name that serves it at Ultrafast there |
| `rootRoute` | `{"provider": "openai", "model": "gpt-6.2-sol", "thinking": "high"}` | the root's model and fresh-run effort (omitted when resuming or continuing a session unless `--thinking` is passed), and the fallback when a session selects a model outside the family |
| `requiredHookScripts` | `[]` | guard scripts that must exist; a missing required one blocks every lane tool call |
| `onIncident` | `[]` | argv of a notifier run, detached, whenever the loop writes an incident file; `{file}` in any element is replaced by the incident's absolute path. Failures are ignored. loop-pi ships no notifier: an overlay sets this to its own command |
| `nativeCompaction` | `{"enabled": true}` | have OpenAI compact the context into an encrypted checkpoint that only OpenAI models can read; `false` goes back to text summaries. Sessions that already hold a checkpoint keep working either way; see `extensions/SEAMS.md` "Native compaction" |
| `ultrafastOffer` | none | `{"command": [...], "intervalMs": 600000}`: a command that prints `{"until": "<ISO time>"}` while the provider serves Ultrafast at the standard price, else `{"until": null}`. The root and lanes then use Ultrafast until that time; see `extensions/SEAMS.md` "Speed" |
| `planUsage` | `{"enabled": false, "minIntervalMs": 300000}` | show the ChatGPT plan usage in the root's loop panel and let a quota failure wait for a used-up window's reset; at most one status read per `minIntervalMs` (floor 60000); see `extensions/SEAMS.md` "Plan usage" |
| `telemetry` | `{"exportTimeoutMs": 2000}` | the request timeout (500 to 2000 ms) the launcher gives the telemetry extension, so a session's exit flush (about twice it) stays under pi-subagents' 5 s child shutdown bound; see `extensions/SEAMS.md` "Telemetry" |

The default family retains `openai/gpt-6.1-terra` for existing homes. If an overlay pins the family
or enabled models, include `openai/gpt-6-luna` for the new scout before upgrading.
If you use another family, replace the agent files
through the overlay and set `modelFamily` and `rootRoute` to match; the installer refuses a build
where they disagree. To mix providers in one home, keep the family and list the others under
`modelFamily.also`.

### Agents

| Agent | Model / thinking | Writes | Job |
|---|---|---|---|
| `worker` | `gpt-6.2-sol` / high | yes | routine implementation and repairs with a clear check |
| `composer` | `gpt-6.2-sol` / high | yes | composes reviewed candidates into a landing batch or writes a board batch |
| `senior` | `gpt-6.3-astra` / medium | yes | shared contracts, unexplained failures, security or privacy decisions and mistakes a check might miss |
| `senior-escalation` | `gpt-6.3-astra` / medium | yes | the same work after repair rounds failed, or when the owner names it |
| `reviewer` | `gpt-6.2-sol` / high | no | reads a diff or patch and returns PASS or FAIL with findings by severity |
| `scout` | `gpt-6-luna` / high | no | a bounded lookup, CI or log reduction, or a single timed wait |

Only the root launches or resumes lanes. For writing lanes (`worker`, `composer`, `senior`,
`senior-escalation`), dispatch async `subagent {agent, task, worktree: true}`. Start the task with
`Lane: <id> · Task: <ID> (<title>) · Tier: routine` (or `guarded`), then a separate
`Landing: returns candidate` line and the path to the brief. Use `subagent {agent, task}` for
`scout` and `reviewer`.

With `LOOP_PI_RUN_DIR` set, the root creates the writer's worktree before launch and keeps it
and its branch after every return. This works without the historical `loop-pi-proto` marker.
A writer with a lane header must request this allocation or name a `cwd` inside its retained
tree. A writer asking for its own worktree with a header that cannot be read is refused, and the
refusal shows the exact form. Workflows keep their native handling. For a repair, use
`subagent_resume {id: "<latest run id>", message: "<repair brief path>"}` in the
owning session. Keep the new run id for the next repair. Run `/loop-closeout` when finished.
It removes clean terminal worktrees, keeps unmerged branches and lists dirty or live trees
in `<run dir>/teardown.json`. Historical runs can also release trees on root land or park.

Each body is short and points at the run's `LANE.md`, which the brief's `Rules:` line names, for the
working rules and the `lane-return` block. The installer appends `home/lane-policy.md`, the generic
lane rules, to every agent file that sets `inheritGlobalContext: false`.

No lane pushes: the lane guard refuses `git push` and its wrappers whatever the agent, and every agent
runs behind the `nopush` launcher as a second fence. Writers return a full local commit `sha` from
their own isolated tree. The root verifies the commit against the agreed base and owned paths.
For a patch workflow, explicitly ask for `patch` and `patch_sha256` instead. A `candidate` means
the change still needs hosted proof. When an install ships a different agent set, the
installer moves any `agents/*.md` file in the home that the build no longer ships into
`<home>/backups/agents-<timestamp>/` instead of deleting it, and `--check` reports it as `STALE`.

### Guard scripts

loop-guard runs `<home>/scripts/backlog-guard.py` and `<home>/scripts/staging-guard.py` before
shell, edit and write calls, when they exist. Each gets a JSON payload on stdin
(`{"hookEventName": "PreToolUse", "toolName": ..., "toolInput": {...}, "cwd": ...}`) and denies by
printing `{"hookSpecificOutput": {"permissionDecision": "deny", "permissionDecisionReason": ...}}`.
Samples of both live in `extensions/test-support/hook-scripts/`. List a script in
`requiredHookScripts` when its absence should stop lanes rather than be skipped.

### Closeout audit

The launcher runs `loop-pi-audit begin <repo>` before the root starts (for every loop run in a git
repository), recording every remote's refs, the local tags and the GitHub releases in
`<run dir>/audit-before.json`; `loop-pi-audit add <repo>` adds another repository for a cross-repo
run. At closeout, `loop-pi-audit` snapshots the same repositories again and compares:

```sh
loop-pi-audit closeout --run-dir <run dir>
```

On a historical run with `loop-pi-proto` (or snapshot protocol evidence), `/loop-closeout` runs
`loop-pi-audit closeout --run-dir <run dir> --push-log <run dir>/push-log.jsonl` automatically (plus
`--charter <charter> --charter-sha256 <digest frozen at arm>` when armed with a charter). A run dir
that holds `loop-pi-proto`, a snapshot that retains that evidence, or an explicit `--push-log FILE`
judges a move of a remote's default branch commit by commit:

- `--push-log FILE` is the loop's push log (default `<run-dir>/push-log.jsonl`), one JSON object
  per successfully updated ref with `repo`, `ref`, `old` and `new`, written by loop-guard after the
  root's own pushes.
- The move is accounted for only when every commit in `before..after` lies in some logged
  `old..new` range for that repository and ref, touches only paths under `backlog/`, or is one of
  the two cases below. Anything else is `UNGRANTED` and printed in a `note:` line, including any
  commit after the last logged push. The fast-forward check still applies, and a derived `HEAD`
  move follows the default branch's verdict.
- **Runs with no push log.** When the push log file does not exist and the run dir holds
  `published.jsonl` (the run's publication ledger, one JSON object per line with `repo` as
  `owner/name` and `pr` as the number), `closeout`, and `compare --run-dir`, ask GitHub about each
  default-branch commit (`gh api repos/<owner>/<name>/commits/<sha>/pulls`). The commit is accounted
  for only when it is exactly the merge commit of a pull request merged into that branch of that
  repository: `GRANTED` if the ledger lists the pull request, `FOREIGN` (no failure) if not. It must
  have one parent and not contain the pull request's head, because GitHub also shows a pull request
  as merged when its commits are pushed straight to the branch. So squash merges count; merge commits
  and the earlier commits of a multi-commit rebase merge stay `UNGRANTED`. So do direct pushes,
  non-fast-forwards, commits GitHub cannot be read for and remotes not on `github.com`. This applies
  with or without protocol evidence; without it, only this rule and a run folder's release grants
  account for a default-branch move. Tags and releases are judged as below.
  When the ledger lives elsewhere, use `loop-pi-audit closeout --published FILE`. Snapshots stay in
  the run directory. An existing push log takes precedence, even if empty.
- **Foreign commit.** A commit that is not in a logged push is reported as `FOREIGN`, and does not
  fail the audit, only when two independent facts hold. Its message ends with a `Claude-Session:
  <id>` trailer in the final paragraph (Claude Code writes it on every commit it makes; a loop-pi
  root writes none), and it is the `old`, or an ancestor of the `old`, of a logged `actor: root`
  push, so the root pushed on top of it. The trailer alone is text anyone can write and the receipt
  alone cannot tell a sibling session from an unlogged writer of this run, so neither downgrades
  `UNGRANTED` by itself: an unattributed commit, a trailer with no root push over it (including a
  sibling's push after the last logged push) and a lane receipt all stay `UNGRANTED`. It is never a
  grant, and Git author and committer are still never read. The report names the session.
- **Release authority (run folders).** Each line of the run's `AUTHORITY.md` that is exactly
  `Release: owner/repo` grants the release flow described in the next item on that `github.com`
  repository, with or without protocol evidence, a push log or a ledger. No other remote of the clone
  is covered. A release counts only when its tag was granted on the repository that published it, and
  stays `UNGRANTED` when `gh` cannot tell which that is. The launch freezes the grants in `audit-before.json`, or the tool call that creates
  `AUTHORITY.md` does when the file does not exist yet. Outside pi, run
  `loop-pi-audit freeze-grants --run-dir <run dir> AUTHORITY.md` yourself. Only the first freeze
  counts: adding, changing or removing a `Release:` line afterwards makes every grant void, and the
  audit warns. The rest of the file may change. Releases stay `UNGRANTED` in a run with no grant.
- **Release authority (historical charter runs).** For charter-armed runs (`v3`/`v4`), `closeout`
  takes the charter frozen at arm (`--charter FILE --charter-sha256 HEX`; `compare` takes the same
  flags, and `--state-log FILE` replaces `--charter-sha256` with the digest of the log's first
  `open` event, which must be `by: ext`). A charter that no longer hashes to the digest, or a state
  log in any other state, grants nothing. An entry under the charter's `authority:` key grants
  releases when one of its clauses (split at `.` and `;`) names `release-please` and contains no
  `no`, `not`, `never`, `without`, `except` or similar. The entry covers the repositories it names
  (`owner/name` of a remote URL, or an absolute path); an entry naming none covers the charter's own
  repository, the parent of its `codex/` folder. On a covered repository these are `GRANTED`: a
  default-branch commit whose subject is `chore(...): release ...` and that changes
  `.release-please-manifest.json`; a new version tag (`v1.2.3`, `name-v1.2.3`, `name@1.2.3`) whose
  commit is such a merge in this audit, as a remote ref or a local tag; the GitHub release for a
  granted tag; and the deletion of a `release-please--*` branch once such a merge is accounted for.
  Anything else on the repository, including a release-shaped commit that lacks the manifest change,
  a tag on another commit and a moved or added release branch, stays `UNGRANTED`. A new local tag
  whose name and target a remote already had in the before-snapshot was fetched, not created, and is
  reported `FETCHED` without failing the audit.
- Another snapshotted remote whose unchanged URL is byte-identical to the canonical repository's
  (no scheme, user, host-case or path normalisation) receives only that canonical's exact
  `actor: root` `old..new` ranges. Only absolute URLs qualify (`scheme://`, scp-like `host:path`,
  absolute local path); a relative URL such as `../up.git` never transfers.
- A push the log never saw (watcher, subprocess, script) is `UNGRANTED` unless the foreign rule
  above applies; author, committer and current SHA are never backfilled. Refusing such pushes
  before mutation in loop-guard was deliberately not chosen.
- Any other added, moved or deleted ref, tag or release is reported and fails the audit (exit 1),
  except `refs/pull/*` changes and refs bots own (any change to a `renovate/*` branch, a
  `release-please--*` branch added or moved, and a new release-candidate tag such as `v1.2.3-rc.4`
  with its local tag and release), which are reported as foreign. Deleting a `release-please--*`
  branch still needs the charter's release authority.
- `snapshot --out FILE REPO...` and `compare BEFORE AFTER [--push-log FILE] [--run-dir DIR]` apply
  the same rules; `compare` uses the protocol marker when `--run-dir DIR` names a run dir with
  `loop-pi-proto` or when `--push-log FILE` is given, and never reads `LOOP_PI_RUN_DIR`. Without
  protocol evidence or `--push-log`, `closeout` and `compare` account for no default-branch moves and
  flag any ungranted ref, tag or release change. The exception is the publication ledger above.

### State log (`loop-state`, historical charter runs)

`loop-state` manages the `state-<name>-loop<N>.jsonl` log used by charter-era (`v3`/`v4`) runs
(v5, v5.5 and v5.6 runs use the `codex/run-<YYYYMMDD>-<n>/` markdown files and `root-recovery.jsonl` instead):
`loop-state append <log> <ev> k=v ...` validates every event, and `check` and `digest` read the log.
The extensions write the run's events themselves: `open` at arm (`charter_sha256`, `root`,
`root_model`, `first_wave`, and `tier` only when the charter states one), `dispatch` and `return`
per lane, `watch` and `heartbeat` for root activity, and `judgement` for automatic recovery.
`digest <log> --json` gives `live_lanes` after a compaction.
The state log records a lane only when its brief's first non-empty line is exactly
`Lane: <id> · Task: <ID> (<title>) · Tier: routine|guarded`; in a marked run the root's guard
refuses any `subagent` launch whose first line differs, and says the form to use. The root
compacts when pi's own threshold says so. A log takes one `open`. Only `land mode=after-green` is accepted for new appends (older logs with
`pre-green` still check and digest). `revert` accepts `reason=root-decision`. `park needs=budget`
is valid; `close reason=budget` in a marked run (`--run-dir DIR` or `LOOP_PI_RUN_DIR` holding
`loop-pi-proto`) is refused unless `harness-facts.jsonl` records a `compaction-failed` or `quota-exhausted` fact. When
`LOOP_PI_RUN_DIR` holds `loop-pi-proto`, a different `--run-dir` is ignored with a warning. `by` is
not a `k=v` field; use `--by`. A string-list field accepts a JSON array or a comma-separated string, `judgement` text may be 4,096
bytes, and an unknown field's error lists the event's allowed fields.

## Limits, stated plainly

- **Pinned pi.** The runtime is pinned to `@earendil-works/pi-coding-agent` 1.12.0 and
  pi-subagents 0.91.0. The extensions use pi's extension API, which still changes between minor
  releases; a bump means re-running the tests and a real loop, not just the installer.
- **Not a sandbox.** loop-guard is a fence against honest mistakes, parsed from the command text.
  A determined model can get round it (an interpreter, an encoded string, a file it writes and then
  runs). The closeout audit, not the guard, is the evidence of what changed on a remote. Run loops only where a mistake is recoverable.
- **One model family.** The guard enforces the configured family and the model names in the agent
  files, not whether your provider actually serves them.
- **The tests never call a model.** They drive real pi processes against a scripted `faux`
  provider. That proves the wiring, not how a given model behaves in a loop.

## Development

`just setup` installs dependencies and the git hooks; `just check` is the gate (formatting, type
check, the extension and Python tests, and the leak scan). See `AGENTS.md`.

## Child model observations

Use `/loop-children` in a root to see native background child agent, model and thinking metadata,
and `/loop-inspect <asyncId> [childId]` to compare its recorded launch route with the answering
provider/model on its latest own reply. These commands use no model turn. Missing metadata stays
unknown; multi-step runs require a child ID such as `step:0` for a specific answer. The views
show metadata only, without task text or conversation output. Native status model metadata may
change after a reply; only inspection's answering model is reply evidence, and neither reveals
a backend hidden behind a provider route.

## Licence

MIT. See `LICENSE`.
