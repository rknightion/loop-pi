# loop-pi extension seams

The contracts the extensions code against. A change to one of them is made here first, then in
every extension it touches.

Comments in the source cite sections of the original design plan (C3: the agent set, C4: the
guard rules, C5: the preflight, C7: the continuation contract). This file and the tests are the
public statement of those contracts.

## Runtime facts

- pi 1.12.0 loads `.ts` extensions through jiti. An entry file default-exports
  `(pi: ExtensionAPI) => void | Promise<void>`. Type imports come from
  `@earendil-works/pi-coding-agent`; `@earendil-works/pi-ai` and `typebox` are pi's dependencies,
  not ours, and resolve through pi's loader at runtime. pi 1.12.0 publishes no
  `npm-shrinkwrap.json`, so npm hoists them to the top-level `node_modules`; never rely on either
  layout (`tsconfig.json` lists both, and the loop-wait test hook resolves from pi's directory).
- **Project trust (pi-subagents 0.91.0):** children follow the parent session's project trust, so
  with `defaultProjectTrust: "never"` a child no longer loads the target repository's `.pi/`
  settings, system prompt files, skills or extensions. Agent discovery is trust-gated too
  (`src/agents/agents.js` `buildAgentDiscoverySources`): an untrusted project contributes no
  `.agents` / `.pi/agents` or chain directories and no project agent settings, so repository agents
  no longer outrank the home's. `loop-pi-preflight` stays as the check for a trusted project.
- **Model catalogue (pi 1.12.0):** pi bundles a model catalogue and overlays a remote one cached in
  `<agent dir>/models-store.json`. Interactive and RPC modes refresh the cache in the background
  unless offline. Print mode uses the saved list, as do child lanes, which refresh with
  `allowNetwork: false`. pi drops `modelOverrides` for ids it cannot resolve.
  `loop-pi-preflight` therefore runs the build's own
  `--list-models` (offline) against the home's `enabledModels`, runs `update --models` once for
  that home when an id is missing, and refuses the launch if it is still missing. The launcher
  passes `--node` and `--pi-cli`; without them the check is skipped, so an older launcher still
  works against a newer build. The installer writes the launcher and the preflight together.
- **Radius intro:** pi no longer plays the one-time Pi to Radius animation at startup. The PTY fixture
  (`loop-status/program-status.e2e.test.ts`) still seeds `radiusIntroShown`, which is harmless.
- **Tool list (pi 1.12.0 / pi-subagents 0.91.0):** pi-subagents 0.91.0 replaces the single
  multiplexed `subagent` tool with nine core tools (`subagent`, `subagent_agents`, `subagent_status`,
  `subagent_steer`, `subagent_resume`, `subagent_stop`, `subagent_wait`, `subagent_reply`,
  `subagent_workflow`) and removes the legacy `toolActivation`, `toolDescriptionMode` and `waitTool`
  config keys (which now throw in `loadConfig`). pi sends an `additional_tools` item for a
  mid-conversation tool addition when a model's `compat.supportsAdditionalTools` is true. The overlay
  sets that and `supportsToolSearch` false for every family model, so a changed tool list is resent
  whole. A proxy route never acknowledged the item (proved live 2026-10-01: 120 s
  `upstream_request_timeout` with the flags on, 1.6 s with them off); the flags stay off on Sign in
  with ChatGPT until a live run proves the item there. pi's built-in `mcp`, `llama.cpp` and
  `tool-search` extensions are switched off in `settings.json`; `contact_supervisor`, `subagent_wait`,
  `subagent_child_command` and `subagent_dismiss` are excluded at the launcher (with `tool-search`
  off, the two un-gated rare tools would otherwise activate eagerly). Unused pi-subagents feature
  groups are in `disabledFeatures`, including `workflow-scripts` (hiding `subagent_workflow`) and
  `session-sharing` (so `subagent` carries no `share` and a resume whose saved launch had `share` is
  refused before it starts); `lane-metadata` stays enabled because lane-worktrees binds `lane.key` on
  governed native launches. `loop-guard` blocks `tasks`, `chain`, `fast` and `workflow` on `subagent`,
  blocks `subagent_workflow` and `subagent_wait` on both root and lanes, blocks `subagent_resume` on
  lanes, and applies full policy, anti-polling and `steeringRecovery: false` rules across all nine
  tools. Releases of pi-subagents before 0.90.0 reject `session-sharing` in `disabledFeatures`: install
  this build into a home only once no root or child on an older pi-subagents runs there, or restart
  those roots.
- **codemode (pi 1.12.0 / pi-subagents 0.91.0), root only:** the built-in `codemode` extension loads
  and `defaultTools: ["+codemode"]` activates it at session start, so the tool list never changes
  mid-conversation. In pi-subagents 0.91.0, `scriptOnlyLoadout` hides the seven control tools
  (`subagent_agents`, `subagent_status`, `subagent_steer`, `subagent_resume`, `subagent_stop`,
  `subagent_reply`, `subagent_workflow`) from model tool declarations when `codemode` is enabled so
  the root calls them through `codemode` (`tools.subagent_resume(...)`, `tools.subagent_status(...)`,
  etc.) while keeping `subagent` direct. A lane's agent-file `tools:` reaches its child as a plain
  `--tools` allowlist, which overrides `defaultTools`, so no lane registers it. A script's
  `tools.<name>()` calls run through `ctx.executeTool`: each is a tool call of its own (id
  `<codemode call id>/<n>`, `parentToolCallId` set) that every `tool_call` and `tool_execution_*`
  handler sees, so loop-guard refuses it as it refuses the same direct call and the push log keys it
  by its own id (`loop-guard/codemode.test.ts`). Its `models.*` global runs classifier and image
  models with the session's credentials outside any tool call; no loop-guard rule covers it.
- Installed layout: `<prefix>/extensions/<name>/...` next to `<prefix>/node_modules/`
  (pi-subagents at `<prefix>/node_modules/pi-subagents`). In the source checkout the same relative
  layout holds (`extensions`, `node_modules`). Resolve siblings with
  `new URL("./lane.ts", import.meta.url)`, never from `process.cwd()`.
- The installed `loop-pi-preflight`, `loop-pi-audit`, `loop-gate-lock` and `loop-state` retain
  their executable names in the build, launcher directory or home. Each uses the installer's
  base Python 3.15 by absolute path in isolated, no-site mode. A missing or wrong interpreter
  fails before the tool starts; there is no runtime lookup through `PATH` or uv. The payloads
  live in the same immutable build. This does not change the separate git-hook scanner fallback.
### Shared hook scripts

- Home dir: `getAgentDir()` exported by `@earendil-works/pi-coding-agent` (honours
  `PI_CODING_AGENT_DIR`). Guard hook scripts: `<agentDir>/scripts/backlog-guard.py` and
  `<agentDir>/scripts/staging-guard.py`, each run only when present or listed in settings
  `loopPi.requiredHookScripts` (a required one that is absent is an adapter failure), run on Python 3.15 (`python-start/core.ts`: `python3.15` on PATH, Homebrew's, then a 3.15 uv resolves; with none the call is an adapter failure) with a Codex-format JSON payload on
  stdin (`{"hookEventName":"PreToolUse","toolName":...,"toolInput":{...},"cwd":...}`); a deny is
  exit 0 with `hookSpecificOutput.permissionDecision == "deny"` on stdout.
### Child runtime

- `PI_SUBAGENTS_TEMP_ROOT` is honoured by pi-subagents (`src/shared/types.js:102-104`).
- pi-subagents child sessions are written under the parent's session dir:
  `<agentDir>/sessions/<cwd-slug>/<parent-session-basename>/<runId>/...`
  (`src/extension/index.js`, `getSubagentSessionRoot`); async run state under `$PI_SUBAGENTS_TEMP_ROOT`
  (`async-subagent-runs/`, `async-subagent-results/`).
- pi-subagents async completion message: `customType: "subagent-notify"`
  (`src/runs/background/notify.js:481`).
- `registerRequiredChildExtensions({ sessionId, extensions: [{ id, path }] })` from
  `pi-subagents/required-child-extensions`; returns `{ dispose() }`; one registration per parent
  session; call at `session_start` with `ctx.sessionManager.getSessionId()`, dispose at
  `session_shutdown`. The e2e child-block test (`loop-guard/e2e.test.ts`) proves an import from this extension shares
  the module instance pi-subagents itself uses. pi-subagents 0.91.0 fails the child launch closed
  when a required child extension fails to load or throws during startup ("Required child extension
  failed during startup"), so a lane-guard startup error aborts the lane rather than running it unguarded.
  From 0.82.0 a required extension is matched by file identity (device and inode), so a symlink or
  case alias of a registered path still counts, and a registered extension that pi did not load at
  all fails the launch ("Required child extension failed to load") instead of starting the child
  without it (`src/runs/shared/child-session.js:513-517`).
- **Root capability ceiling:** at every `session_start`, loop-guard registers a session-id-keyed
  `loop-guard` ceiling containing only the six root roster `allowedAgents`; it sets neither
  `allowedTools` nor `denyExtensions`. This covers package delegation as well as model tool calls,
  filters the advertised agent catalogue and propagates monotonically into nested/recovered runs.
  Scheduled runs are refused while a ceiling is active (scheduling is already disabled here).
  Re-registration replaces this extension's old handle only after the new ceiling succeeds;
  shutdown disposes it. A failed ceiling registration terminates the root at startup: native
  extension errors are swallowed, so logging or a model-tool guard alone cannot close delegation.
  Required child-extension registrations are refreshed on session start and disposed on shutdown.
- pi-subagents 0.91.0 writes no `run-history.jsonl` (0.77.0 appended one row per async child). The
  run record is each child's `status.json` and `process-terminal.json` under its async dir. From
  0.89.2 the stale-run reconciler may add `process-terminal-unobserved.json` (state `unknown`, reason
  `observer-unavailable`) for a run whose status is already terminal, whose recorded runner pid is dead
  and whose proof is still pending because no Pi observed the close; nopush lanes record a pid and boot
  id, so this can apply to them. It never marks a live run terminal, and a close a Pi does observe
  replaces it. One reconciling call a second Pi runs is the `subagent` tool's `status` action
  (`reconcileAsyncRun`); unscoped run listings can reconcile foreign runs too. `extensions/loop-guard/unobserved-exit.e2e.test.ts` launches a real nopush lane, ends
  the root mid-run, and proves the proof appears with the run's state unchanged and still read as finished by
  `loop-wait/lane-children.ts`, and that no proof is written for a running lane or a live recorded pid.
  Retention prunes resumable run directories after 90 days and other eligible runs after 30 days;
  `lane-patches` is the durable patch record outside that prunable tree.
- **Child settle (pi-subagents 0.91.0):** after a child's final `agent_end` with a clean stop, the
  runner waits 1 s (longer while a queued message or compaction is pending), then ends the child and
  force-settles within 3 s, and bounds `session_shutdown` handlers at 5 s
  (`src/runs/background/run-child-session.js`, `src/runs/shared/child-session.js`). The result is
  written even when a child never emits `agent_settled` (upstream issue 3051). Lane extensions do no
  slow work at `agent_end` or `session_shutdown`; root-side teardown is unaffected. Once a child's
  final reply carries an `acceptance-report` fence (a malformed one included), the child clears its
  queue and `agent.steer`/`followUp` throw (`src/runs/shared/child-session.js`); a steer it cannot
  deliver is recorded as rejected and is not restarted, so a repair resumes the lane instead.
  Boundary drafts from `loop-wait/lane-children.ts` go through pi's session boundary, not that queue,
  so a senior's child results still arrive after the lock; the root's completion notice, though, is
  the latest fence-bearing reply (`getFinalOutput`), which is why interim waiting turns carry no
  `acceptance-report` block. `steer-recovery.e2e.test.ts` and `loop-wait/child-delivery.e2e.test.ts` pin both.
- **Bash timeout with a descendant on the pipes (pi 1.12.0):** a shell that exits while a quiet
  background process holds stdout/stderr returns its own exit code after pi's 100 ms idle grace, with no
  timeout. Only a descendant that keeps writing holds the call to its deadline: that is a timeout, and
  the message now also reports the shell's exit code (`core/tools/bash.js`); the call is still an error.
  `pi-runtime-contract.test.ts` pins both.
- **Custom-message runs (pi 1.12.0):** `before_agent_start` also fires for runs started by
  `pi.sendMessage(..., { triggerTurn: true })` (loop-wait wakes, request-ceiling incidents, recovery
  and continuation nudges). The event is a union on `messageType`: `"user"` carries `prompt`,
  `"custom"` carries `message` and no prompt. A handler that reads the brief must skip `"custom"`
  (`loop-guard/lane.ts`). Such runs now pass through pi's full run preparation (system-prompt
  rebuild, `nextTurn` flush, compaction check), and `ctx.isIdle()` is false from the moment a run
  starts, including during `before_agent_start`; a second trigger in that window queues into the run.
- **Mutating-tool failure guard (pi-subagents 0.91.0):** child tool failures are determined by
  the result's `isError === true`, so successful output containing "failed" or "error" no longer
  counts as a failure. `home/extensions/subagent/config.json` retains its prior 1,000,000
  `control.failedToolAttemptsBeforeAttention` threshold; restoring finite attention is a separate
  policy choice. `extensions/subagent-control.test.ts` exercises successful and failed results.
- **GPT-6 effort (pi-ai 1.6.0):** the catalogue marks the GPT-6 family `supportsMidConvoEffort`.
  Sign in with ChatGPT at `https://api.openai.com/v1` is exempt: it sends the level in
  `reasoning.effort` alone. Any other `openai` base URL (an API-compatible proxy) would carry
  `reasoning.effort: "medium"` plus a `configuration_update` input item, which such a proxy may
  answer at medium effort; such a route sets `providers.openai.compat.supportsMidConvoEffort: false`
  in `models.json`.
  `request-ceiling/effort-wire.test.ts` proves both shapes on the wire against the pinned CLI.
- **No output cap on Sign in with ChatGPT (pi-ai 1.6.0):** pi omits `max_output_tokens`,
  `temperature` and the prompt-cache retention fields for a ChatGPT sign-in token
  (`omitUnsupportedFields`), so a model `maxTokens` override bounds nothing on that route; the
  request ceiling's wall clock is the only bound on one response. pi-subagents 0.91.0 fails a child
  whose final reply stops on `length` without a valid `structured_output` ("Response was truncated"),
  keeping the partial reply; request-ceiling still turns an empty `length` stop into an error first.
- **Declaration pinning (pi-subagents 0.91.0):** `pinToolDeclarations` defaults to true, so a resumed
  root keeps the `subagent` tool definitions it recorded. The package also declares a `contact_supervisor`
  stub at the top level whenever `subagent` is registered (`extension/index.js`
  `registerPinnedTool(pi, topLevelSupervisorTool())`); it only errors there. The launcher passes
  `--exclude-tools contact_supervisor,subagent_wait,subagent_child_command,subagent_dismiss`, and pi
  drops excluded names from the registry. Children are separate processes that build their own
  argument list and register the working tool only when the intercom bridge is active, so the
  exclusion changes no child's tools; the shipped `intercomBridge.mode` is `off`, which gives lanes
  no `contact_supervisor` at all. `extensions/subagent-tools.test.ts` reads the wire `tools` array
  for a root and a real child.
- Non-TTY stdin: pi in `--mode json`/`--print` waits on stdin. Tests close it (`stdio: ["ignore", ...]`
  or `</dev/null`). RPC mode keeps stdin open by design.
- **Push authority:** lanes never push. The lane guard refuses `git push` for every lane agent
  through `bash` and `watch_process`, including the parser's wrappers, aliases and fallback scan;
  only the root's own `bash` pushes. Force pushes, deletes and `git push --prune` (unless it is a dry
  run) remain blocked for all, except that the root may run `git push <remote> --delete <branch>...` for
  its own scratch branches. Each must use
  `run-<YYYYMMDD>-<n>/<lane>-<kind>-never-merge` (for example `red`, `measure` or `baseline`).
  The guard gets the run folder from the `loop-continuation:query-launch` report path and refuses
  other runs, unbound sessions, extra options and other refspec forms. The reaper checks that the
  draft is closed unmerged and the branch tip still matches before deletion. The root guard still
  overwrites the entire `extensionBindings` tool input with
  `{"loop-pi.guard/1":{"agent":<selected agent>,"runDir"?:<run dir>}}` after validating the launch
  and removes any copy inside `options`; the binding carries identity and run dir only and grants
  nothing. Lane `subagent` calls that supply any `extensionBindings` are refused before launch. This
  is an honest-mistake fence, not an OS security boundary. Installed homes adopt it only after a
  lock bump.
  - **Owner-listed deletes:** the root may also delete branches the owner approved in
    `<run dir>/branch-deletes.txt`, one `<owner>/<repo> <branch> <full 40-hex sha>` per line (whole-line `#`
    comments and blank lines allowed; any other line refuses the whole file). `<run dir>` is
    `$LOOP_PI_RUN_DIR` and must carry `loop-pi-proto`, so the root cannot write the list (see "Run-dir
    files") and only the owner can list a branch. The file must be a regular file under 64 KiB, never a
    link. rules.ts stays pure: root.ts supplies the check as `LaneContext.listedDelete`; the lane entry
    never does.
    - **Shape.** The delete must be the whole tool call: one plain `git push <remote> --delete <branch>...`
      (or `-d`; bare words only, one delete flag, no other option or refspec), optionally after one
      `cd <path> &&` where the path is literal and absolute, `./` or `../`. Any other command, pipe,
      `;`, `||`, `&`, newline, group, substitution, quote, variable, redirection, env prefix, wrapper, `-C`
      or `-c` refuses with a hint to run the delete on its own, so nothing in the call can repoint the
      remote after the check. A command that gives no directory (the unparseable-command fallback) is refused.
    - **Endpoint.** The remote's single fetch URL and single push URL (`git remote get-url [--push]
      --all`) must agree on `owner/repo` and on host (both local, or the same network host). A network URL
      must have exactly that path; a local path names its last two segments. Tips and the default branch
      come from `git ls-remote --symref -- <push URL>`, bounded to 10 s, against the resolved push URL
      itself (the endpoint the delete hits), never the remote name.
    - **Configuration.** The delete is refused when the git configuration (includes honoured, read in the
      push directory) holds a `url.*.insteadOf` or `url.*.pushInsteadOf` value that is a prefix of the
      resolved push URL (git would rewrite it a second time), `remote.<name>.receivepack`, `uploadpack`,
      `vcs` or `pushOption` for that remote, or `push.pushOption`.
    - **Verdict.** Every branch must be listed for that repository, is not `main`, `master` or the remote's
      default branch, and sits at its listed sha. Any list, binding, remote or read problem refuses. The
      refusal says to add `<owner>/<repo> <branch> <tip sha>` to the list, taking the sha from the push URL
      (`git ls-remote "$(git remote get-url --push <remote>)" refs/heads/<branch>`).
    - **Unchanged.** Lanes, force pushes, `:refspec` deletes, `--mirror`, `--prune` and `--force-with-lease` stay blocked.
    - **Not covered (honest-mistake fence).** The check and the push are two reads: a remote tip or repository
      configuration that another writer changes in between is not seen. Repository hooks (`pre-push`),
      `core.sshCommand`, `GIT_SSH_COMMAND` and a replaced `git` binary run identically for the check and
      the push, or run arbitrary code the guard cannot judge. The check assumes the bash tool inherits the
      guard's own environment (`GIT_DIR`, `GIT_CONFIG_*` and the rest), which is why an env prefix is refused.
- **Strict thinking (pi-subagents 0.91.0):** the launcher exports `PI_SUBAGENT_STRICT_THINKING=1`, so
  a child fails before its first request when its model lacks the thinking level it asked for,
  instead of running at the nearest one. Every shipped agent's level is supported by its model.
- **Non-push launcher (pi-subagents 0.91.0):** every shipped agent names `launcher: nopush`. The user subagent config maps `runnerLaunchers.nopush`
  to `<agentDir>/bin/loop-pi-nopush`, managed by the installer. On both launch and resume the
  wrapper removes `ORCA_*` from the runner and its tools so only the root inherits the terminal
  mailbox. The wrapper sets Git environment
  `pushInsteadOf` rewrites for HTTPS, HTTP, SSH, `git@` and `git://` to an unknown helper scheme,
  disables terminal credential prompts, then execs the background runner's argv. Fetch and local
  bare pushes are unaffected. This is a script/task-runner honest-mistake fence, not an OS boundary:
  explicit remote push URLs, environment scrubbing, Git libraries ignoring that configuration and
  API writes remain outside it. Native required child extensions and identity bindings still load.
  The native producer refuses launcher agents with explicit `async:false`, `clarify` or
  `foregroundOnly`. Agents in one background runner must use the same launcher or none.
  **The name `nopush` is frozen:**
  native resume uses the recorded launcher name (including recorded absence), not the current agent
  file; removing the name refuses resumes, and runs launched before adoption remain unwrapped.
- **Launcher pin (pi-subagents 0.91.0 `requireLauncher`):** when the root's session starts,
  loop-guard pins each roster agent to the digest pi-subagents' own preflight
  (`resolveSubagentLaunchContract`, `contract.agent.definitionDigest`) computes for it; the
  definition must be a file under the home's `agents/` directory (`launcher-pin.ts`). Every root
  `{agent, task}` launch then carries `requireLauncher: {name: "nopush", definitionDigest}`,
  replacing any model-supplied copy at the top level or in `options`; any other launch shape is
  refused. The package refuses the launch when the agent it resolves names no launcher, another
  launcher, or a definition whose digest differs (an agent file edited after the root started, or
  one that shadows the installed file). The root records the `label` of the installer's receipt
  (`<home>/.loop-pi-managed.json`) when it pins. Before each launch it re-reads the receipt; a new
  label (a managed reinstall, allowed while a root runs) re-pins all six agents from disk, with
  the same `agents/` check. Shipped agent files name no build path (telemetry reaches lanes through
  the home's managed link, see "Telemetry"), so a reinstall from the same source re-pins to the same
  digests and a lane launched before it stays resumable. An unchanged label keeps the pin, so an agent file edited by hand is
  still refused; a missing or unreadable receipt also keeps the pin. The receipt is not
  authenticated: this tells a reinstall from an honest hand edit, not from a writer who also
  changes the label. The installer writes the receipt after the agent files, so a launch between
  the two is refused and succeeds once the install finishes. The recovery descriptor
  records the requirement and `subagent_resume` carries it forward (0.85.0 #3137/#3163), so a
  resumed lane runs under `nopush` and is refused if the definition changed since.
  `launcher-pin.e2e.test.ts` proves each case on the pinned runtime. Nested lane launches are not
  pinned; their own agent's `launcher` still applies.
- **Workflow child starts (`subagent_launch`, pi-subagents 0.91.0):** the package offers each
  workflow child start to `tool_call` handlers as a nested `subagent_launch` call; its only callers
  are the scripted and foreground workflow child launches. Loop-pi runs no workflows, so both the
  root and the lane guard refuse the tool outright. Starts with no tool call behind them (schedule
  ticks, auto-resume, RPC) are not offered; `scheduledRuns` and `autoResume` stay off.
- **Lane boot id (pi-subagents 0.91.0):** pi-subagents records a boot id with a run's pid so a pid
  from before a reboot reads as dead (`runs/background/stale-run-reconciler.js`
  `checkRecordedPidLiveness`), but omits it for launcher runs (`async-execution.js:474`), since a
  broker may start the runner under another kernel. `loop-pi-nopush` execs on the same machine, so
  before exec it adds the boot id pi-subagents reads (`kern.bootsessionuuid` on macOS,
  `/proc/sys/kernel/random/boot_id` on Linux; the `sysctl` read is bounded at one second, as pi
  bounds it) to the runner config named by its last argument when that is a regular
  `async-cfg-*.json` with no `bootId`. The runner primes it from the config
  (`subagent-runner-bootstrap.js:108`) and writes it into `status.json` with its pid. Any failure
  leaves the config as it was and removes the step's temporary file; that is the upstream
  behaviour. A pi binary host passes the config in `PI_SUBAGENT_RUNNER_CONFIG` and execs the pi
  binary as `$1`, so the wrapper leaves that form alone: never run `"$1" -e` against it.
- **Workflow auto-resume (pi-subagents 0.91.0):** the home sets `autoResume: false`. 0.82.0
  relaunches an interrupted top-level workflow on session reopen through the executor, outside the
  model `subagent` call loop-guard checks (`src/extension/index.js:964`). loop-guard refuses
  workflows anyway; the setting keeps a stray one from relaunching unguarded.
- **Results delivered on reopen (pi-subagents 0.91.0):** a background run that finishes while its
  root is dead is delivered when the root's session is reopened (`result-delivery-ownership.js`),
  appended without a turn (`index.js:983`), with the usual `subagent:async-complete` event, so
  loop-state records the lane's `return` (`loop-state/reopen-delivery-e2e.test.ts`). 0.81.0 never
  reported it.
- **Package skills:** the home loads pi-subagents with `"skills": []` in its `packages` entry, so
  neither the root nor a senior lane gets its bundled `pi-subagents` or `council-mode` skill. They
  are general delegation guidance (single, async, resume, steer, review fanout) that also teaches
  `workflow` launches, `bg_wait` and `async: false`, which loop-guard refuses or the launcher
  excludes. Delegation is defined by the `subagent` tool description, the home policy and the lane
  policy instead (`loop-guard/home-package-skills.test.ts`).

## Scratch candidate installation

The installer's paired `--candidate-source --scratch-root` flags require a disposable HOME
and install roots strictly inside it. Before invoking build/runtime tools or writing managed
files, candidate mode checks the existing home, bin and data trees without following directory
links, including build/staging descendants. Directory symlinks in those trees are refused;
file symlinks must resolve to existing targets inside scratch (npm's internal executable
links remain valid). Planned absent roots are allowed only beneath a validated existing directory
inside scratch, with a plain missing suffix; broken links and traversal errors are refused.
The scratch root itself is canonicalised (a symlink alias selects its target); existing destination
ancestors are checked against that canonical boundary before accepting missing descendants.
This is a static-topology mistake fence, not protection against adversarial same-account races
or an OS sandbox. Ordinary installations without the paired flags keep their existing behavior.

## Root-only dispatch

The managed home sets `maxSubagentDepth: 1`: pi-subagents counts the root at depth 0 and its lanes
at depth 1. The required lane guard independently refuses `subagent` execution and `subagent_resume`
(plus legacy `action: "resume"`)
so `PI_SUBAGENT_MAX_DEPTH` and previously saved launch settings cannot let a lane start another lane.
Read-only and otherwise permitted control actions remain available; lane steering cannot revive a
run after an acknowledgement timeout. Only the root dispatches or resumes lanes.

### Child results from older runs

A child runtime has no completion notifier in pi-subagents 0.91.0: `fanout-child.js` gives it the
`subagent` tool and `subagent_wait` (no result watcher, poller or `sendMessage` path), and
`loop-guard/lane.ts` refuses `subagent_wait` so lanes never block on a wait tool. Its `agent_end` drain
(`auto-drain.js`) waits only for queued or running children and injects no result, so before this
seam a senior that ended its turn to wait settled without ever seeing its child's output.

`loop-wait/lane.ts` (a required child extension in every lane) closes that gap
(`lane-children.ts`). It records each child this session launches from `subagent:async-started`
(`id`, `agent`, `asyncDir`, `sessionId`, compared with both the session file and id, as
pi-subagents' `currentSessionId` is either), and registers its `agent_before_settle` hook with the
first child, so a lane that launches none never runs the boundary. At that boundary, which runs
after the child drain has made every child terminal, it reads each undelivered child's
`status.json`. Every child whose `state` is not `queued` or `running` gets one `custom_message`
(`customType` `loop-pi-child-result`, `details.runId`) holding the child's final assistant text from
the last 1 MB of its `sessionFile` (else `outputFile`; none when its last turn errored), capped to
its last 8 KB, and a reminder that the lane's last message is its return: end the turn without a
`lane-return` block when launching another child or while one is still running, otherwise end with
the complete final report. The hook then returns `continue: true` so the senior's next turn sees it. It acts only on a `completed` outcome, so an
aborted or failed run is never restarted. pi replaces the boundary entries with what a handler
returns, so the hook returns `[...event.entries, ...drafts]`.

The lane's return is what pi-subagents reports as its result: the last assistant text. So when the
last assistant message in `event.context.contextMessages` already holds a `lane-return` fence, the
hook appends finished results for the record (`details.afterReturn`) and does not continue: a
continued turn would replace the return the root receives.

Delivered run ids are rebuilt from the branch at `session_start`, so a resumed senior is not fed
twice. Nothing polls: run records are read only at the settle boundary, and only file tails, as the
boundary runs inside the child's one-second settle grace. The root keeps its `bg_wait` refusal. A
child still running when the drain's own 30-minute deadline ends gets a keep-waiting notice instead
(`details.pending: true`), which continues the run so the senior ends its turn and the next drain
waits again; at most eight per child, covering the senior's four-hour timeout, and the last tells it
to return with what it has. A senior resumed in a new process does not see `async-started` for
children launched before the restart, so their results are not delivered. A `tasks` or `chain`
launch is one run and is delivered as one message under its first agent.
Proof: `loop-wait/child-delivery.e2e.test.ts`
(real pi and pi-subagents, faux root, senior and scout; the child finishing before the senior's turn
ends, during its drain, after it already wrote its return, and two children in sequence; each
checks what the root receives) and `loop-wait/lane-children.test.ts`.

## Role by entry point

The model root loads `loop-guard/root.ts`; children receive `loop-guard/lane.ts` through
required-child registration, including agents declaring `extensions: []`.

The root guard exports the current native `getSessionId()` as `LOOP_PI_SESSION_ID` for commands,
not a session path or an authentication token. Pi emits shutdown on session replacement, reload and
quit, so the guard clears the old value before the next session starts. The managed lane runner
wrapper unsets it before starting a child.

### Unverified

This historical citation refers to the once-unverified shared module instance for
`registerRequiredChildExtensions`. It is now verified by `loop-guard/e2e.test.ts` on a real
pi process with the faux provider, as recorded under "Runtime facts"; it is not an open claim.

## Optional post-edit advisory

The root and the required lane guard entry each attach the same advisory observer. This does
not add a required child extension, alter project trust, or widen the native launch routes.
The installed launcher unsets any inherited value, then sets it from the single JSON line printed by
`<home>/scripts/post-edit-lint-pi-binding.py` when that script exists (run by the installed trusted
Python with `-I -S`, from `/`); a missing, silent or failing script leaves it unset.
Only a trusted launcher may set `LOOP_PI_POST_EDIT_ADVISORY` to a JSON object with canonical
absolute `interpreter` and `helper` paths. The launcher, not Pi, resolves any managed version
links before setting the binding. Keep both paths and their parents under trusted control
outside edited workspaces. Do not populate this variable from checkout startup files, tool
arguments or project settings. Leave it unset to disable advice. This is not an OS sandbox
against an operator, extension or process running as the same user.

The observer accepts only successful, direct native `edit` and `write` results for a regular,
unlinked local Python file below the session cwd. It skips paths that need alias or link
resolution. The helper receives one bounded `{workspace, paths}` JSON object on stdin, using
`-I`, a neutral cwd and an allowlisted environment. On successful exit it may emit a JSON object
with `status: "findings"` and a `findings` list of `{code, path, line, column}`, or
`status: "unavailable"` with `reason: "tool"` or `"timeout"`. Only validated codes and relative
locations, or a fixed unavailable advisory, may be added to model-facing result content.
All other fields stay intact. Missing configuration, empty stdout, clean results and transport
failures are silent. No extra turn is requested. Excess parallel checks may be dropped rather
than queueing more work. A helper must independently validate its inputs at use time; the
observer's path check cannot protect it against later filesystem races.

The hosted faux-provider fixture checks the immediately following request on the root and a
native detached local lane. This is not proof of an installed helper, its eligibility policy,
remote execution, nested calls through other tools, or delivery on a live provider.

## Telemetry

The root and every lane load Grafana's Agent Observability extension, `@grafana/agento11y-pi`
(exact pin in `package.json`; `bin/loop-pi-install` `TELEMETRY_PACKAGE`). loop-pi ships no
telemetry code of its own and adds no configuration on top of the vendor's.

- **Configuration is the vendor's:** `$XDG_CONFIG_HOME/agento11y/config.env`, else
  `~/.config/agento11y/config.env`. Without `AGENTO11Y_ENDPOINT` it exports nothing. Content
  capture follows `AGENTO11Y_CONTENT_CAPTURE_MODE` there (default `metadata_only`); loop-pi does
  not override it. The extension loads that file's `AGENTO11Y_*`, `SIGIL_*` and four `OTEL_*` keys
  into `process.env`, so tool subprocesses and lane tool environments inherit them, credential
  included. A non-empty inherited value wins over the file (vendor precedence), so a calling
  shell's `AGENTO11Y_*` (guards included) applies to the loop.
- **Runtime fit (pi 1.12.0):** the bundle (`dist/index.js`) imports only Node built-ins and
  `@grpc/grpc-js` / `@grpc/proto-loader` at run time. Its `@mariozechner/pi-*` and typebox peer
  dependencies are type-only; it names `@earendil-works/pi-coding-agent` only to read pi's
  version. Every `npm ci` passes `--omit=peer` so the old pi tree those peers name is never
  installed (it stays in the lockfile as peer-only entries).
- **Launcher environment:** it unsets every inherited `OTEL_*` variable: the extension falls back
  to `OTEL_EXPORTER_OTLP_ENDPOINT`, lets `OTEL_EXPORTER_OTLP_HEADERS` replace its auth header, and
  its bundled OpenTelemetry SDK reads further `OTEL_*` settings, so a calling harness's values
  would redirect or duplicate export. It leaves `AGENTO11Y_*` and `SIGIL_*` alone. It then sets
  `OTEL_EXPORTER_OTLP_TIMEOUT` and `AGENTO11Y_EXPORT_TIMEOUT_MS` to
  `loopPi.telemetry.exportTimeoutMs` (default and ceiling 2000, floor 500); these override the
  same keys in the config file. Retries keep the vendor default.
- **Exit bound:** the extension's `session_shutdown` awaits its client's shutdown with no limit of
  its own. Against a collector that never answers, its defaults (30 s per generation request,
  10 s OpenTelemetry exporter timeout) held a one-shot `pi -p` about 40 s at exit, past
  pi-subagents' 5 s bound on a child's shutdown handlers, so a lane's final export would be cut
  off. Shutdown aborts in-flight generation requests, so retries do not lengthen it (measured the
  same with one retry or the default); the request timeouts and that shutdown race bound it. It
  can still wait out an in-flight metric export and then send the final one, about twice the
  timeout: 4.0 s measured at the 2000 ms ceiling, about 1 s under the child bound.
  `agento11y.e2e.test.ts` checks it at the ceiling.
- **Child seam (allowlist, stable across builds):** the root loads the extension by launcher flag
  from the build. Lanes load it because every shipped agent file's `extensions:` names exactly
  `{{HOME}}/vendor/agento11y-pi/dist/index.js`. `<home>/vendor/agento11y-pi` is a managed link
  (`HOME_LINKS`) to the current build's `node_modules/@grafana/agento11y-pi`, outside every
  directory pi scans for extensions. Each install repoints it with one rename, before the agent
  files and the receipt. Node resolves the vendor's own `@grpc/*` imports from the link's real
  location. Because no agent file names the build, a reinstall leaves every rendered agent file
  byte-identical and its definition digest unchanged, so lanes launched before a reinstall stay
  resumable under the launcher pin. The link follows the newest install, so a root still running
  an older build starts its later lanes with the newer build's vendor package (telemetry only;
  the old builds stay in place). The receipt lists the link; `--check` reports a missing or
  stale link as drift; the installer refuses to replace anything at that path that is not a link,
  and a template or overlay file under it; the scratch-install fence accepts the link without
  descending it, when its absolute target is inside scratch. The list still disables all ambient
  extensions for the child (only an omitted key would load them); loop-guard's required child
  extensions load regardless. It is deliberately not a required child extension: a failure to
  load it never fails a lane launch. The installer refuses an agent file whose `extensions:` is
  omitted, given twice, or names anything else (`AGENT_EXTENSIONS`); an empty list stays allowed.
  Covered by `agent-frontmatter.test.ts`, `bin/test_loop_pi_install.py` (two builds render
  byte-identical agent files) and `agento11y.e2e.test.ts` (root and two lanes through a home
  link on the pinned runtime, against an in-process sink).
- The installer's extension smoke drops inherited `AGENTO11Y_*`, `SIGIL_*` and `OTEL_*` and sets
  `XDG_CONFIG_HOME` to its throwaway home, so validating a build never exports.

## Root launcher route

The installer's `DEFAULT_ROOT_ROUTE` is
`{provider: "openai", model: "gpt-6.2-sol", thinking: "high"}`. Settings
`loopPi.rootRoute` override those defaults. The generated model-root launcher places caller
arguments last, after its provider, model and thinking flags, so explicit caller flags win.
On a fresh launch the launcher always passes `--thinking <level>`, overriding any
`defaultThinkingLevel` persisted into `<home>/settings.json` (for example from setting a default in
`/thinking`). When caller arguments before any `--` include a session-resuming flag (`--resume`,
`-r`, `--continue`, `-c`, `--session` or `--fork`, skipping values of options that take an
argument), the launcher omits its default `--thinking` flag so pi restores the session's stored
effort; an explicit `--thinking` from the caller still wins.
The default family also admits `gpt-6-luna` for scouts, `gpt-6.3-astra` for senior work and
`gpt-6.1-terra` for existing homes. Agent files pin the route. Model overrides on a dispatch stay blocked.

`loopPi.modelFamily.also` adds models on other providers, so one home can mix them, for example an
open-weight root and workers with OpenAI seniors. It is a list of
`{provider, pattern, members?, serviceTier?, ultrafast?}`. A pattern admits models only on its own provider.
`members` only names them in a refusal. `serviceTier: false` keeps OpenAI's `service_tier` off that
provider ("Speed"). `ultrafast` maps the entry's models to the model name that serves them at Ultrafast, for a
provider that sells speed as another model (`{"open-large": "open-large-quick"}`). That name is only ever put on
a request: it is not a model the guard lets anyone select. The installer refuses a malformed entry, and an agent or root route outside every
entry. If the installed settings hold a malformed one, the guard falls back to the default family.

## Recorded timing seam

`extensions/call-timing/index.ts` retains assistant metadata `loopPiTiming` with
`{firstTokenAt: epoch ms | null, attempts: null, processingMs: int | null, headers: {x-request-id?, x-ratelimit-remaining-requests?, x-ratelimit-reset-requests?, service-tier?}, requestedServiceTier?: "priority" | "ultrafast"}`.
The root launcher loads it, and loop-guard root registers it as a required
child extension (including children declaring `extensions: []`).

- pi 1.12.0 supports `after_provider_response` with response headers before stream consumption,
  `message_update` with normalized assistant deltas, and `message_end` replacement before session
  persistence. No provider, request payload, retry policy or upstream behavior is changed. In the pinned pi
  the `openai` Responses route also fires `after_provider_response` for each HTTP error response and
  each attempt pi-ai retries internally (`utils/provider-retry.js` `onErrorResponse`); 1.6.0 fired it
  on success only. A failed HTTP turn therefore records the error response's headers.
- `firstTokenAt` is the local `Date.now()` at the first nonempty text, thinking or tool-call delta,
  not stream start, an empty delta, or a guessed timestamp from final content. It measures extension
  delivery of normalized content, not raw HTTP bytes or a provider's token clock. A response without
  such a delta has null timing. Turn/session boundaries clear state; the last observed response's
  headers replace rather than merge earlier responses. Hooks without an active turn are ignored.
- Only the four named response headers are retained, matched case-insensitively and stored with
  lowercase names. No request headers or full response headers are recorded. `processingMs` is the
  nonnegative 32-bit integer supplied by `openai-processing-ms`, or null if absent/invalid; no
  rounding, truncation or inference from elapsed time. `headers["service-tier"]` records the
  provider’s response header when present.
- `requestedServiceTier` records `service_tier` from the request payload after speed is applied, or
  `ultrafast` when the payload names one of the provider's Ultrafast models.
  It is absent when the payload has no supported paid tier. It records what the request asked for
  even when the provider supplies no response header or reports a different tier.
- `droppedReasoning` is an additive field: `{count: int, reasons: {<reason>: int}}`, summed over every
  `openai_input_transformations` diagnostic (pi-ai 1.6.0) on the assistant message, one count per
  removed reasoning item (`type: "reasoning"`, `action: "removed"`), keyed by its reason (e.g.
  `prefix_mismatch`; a missing or non-string reason is `unknown`, a reason longer than 64 characters is
  cut to 64, and past 16 distinct reasons the rest count under `other`). Keys merge: a server reason that is literally
  `other` or `unknown` shares a key with the overflow or missing-reason bucket, and reasons that share
  their first 64 characters share one key; the total `count` stays right. A reason first seen before the
  16-key cap keeps counting under its own key when it reappears after the cap. The count is per request: pi
  reports a removal again on every later request that replays the item, so summing it across a
  session's calls counts one dropped item once per replay. Item ids and content are never copied. The key is absent when no such diagnostic was
  observed. Readers treat absent as none observed or an older build, never as zero, and ignore it
  when they do not know it; the other four fields are unchanged.
- `attempts` stays null: pi's provider-internal retries have no authoritative extension counter.
  Catalogue readers use `firstTokenAt - message.timestamp` for `ttft_ms` and explicit
  `attempts` / `processingMs` only, with absent or invalid values NULL. Null attempts is compatible
  with the existing reader; natural live evidence remains open.
- The response-header event has no request identity. This emitter scopes observations to the
  agent's serialized turn, not arbitrary nested model calls or idle cache warming. Providers that
  do not implement pi's instrumentation hooks yield missing headers, not invented values.

## Request progress seam

`extensions/call-timing/progress.ts` (wired by `call-timing/index.ts`, so the root and every child
carry it) records content-free progress for each model request: one record per agent-loop turn,
from `turn_start` to the assistant `message_end` (a pi agent-level retry is a new turn, so a new
record). The record is version `v: 1`; a consumer refuses any other `v`. It is written to a live
checkpoint and, at `message_end`, retained on the assistant message as `loopPiProgress`, beside
and independent of `loopPiTiming`, whose fields and `firstTokenAt` semantics are unchanged.

Fields. Times are local `Date.now()` epoch ms at the moment the extension observed the event;
"null" always means not observed (or not supported by the provider), never zero.

- Correlation: `session` (pi session id, null without a session context), `request` (a random
  UUID per record), `turn` (1-based ordinal of the turn in this session in this process), `pid`
  (the writing pi process), `provider` / `model` / `api` (the selected model's identifiers).
  `providerResponses` counts `after_provider_response` events in the record (a provider-internal
  retry that reaches headers again increments it; it is an observation, not an attempt count);
  `firstResponseAt` is the first of them; `providerRequestId` is the latest response's
  `x-request-id`, or null. The pinned pi counts an HTTP error response too, so a turn that failed
  with an HTTP status has `providerResponses` of at least 1 and a set `firstResponseAt`: a
  response was observed, not necessarily a successful one.
- Writer and loaded policy (additive, `extensions/call-timing/writer.ts`; a reader treats an absent
  or null value as unknown, never as a default): `pidStartedAt` is the writing process's start
  (`performance.timeOrigin`, floored epoch ms), so a reader can tell the writer from a later process
  that reused `pid` by comparing the live pid's kernel start time. `policy` is
  `{inactivityMs, absoluteMs, checkpointIntervalMs}`: the request ceiling's limits as installed in
  this process (null when no ceiling is installed, or two installs disagree) and the interval this
  session's ticker uses. Neither is re-read from settings, so a live upgrade that rewrites the home
  settings does not change what a running writer reports.
- Lifecycle: `state` is `active` while the request runs, `ended` at the assistant `message_end`
  (`stopReason` is then pi's stop reason, e.g. `stop`, `toolUse`, `length`, `error`, `aborted`),
  or `abandoned` when a turn or session boundary arrives first (`stopReason` null). `startedAt`
  is `turn_start`; `endedAt` is null until the end; `writtenAt` is the time the snapshot was
  taken (the freshness stamp); `ageMs` is `(endedAt ?? writtenAt) - startedAt`.
- Model progress, from pi's normalized `message_update` stream (every pi provider emits it):
  a model event is the start or end of a reasoning (`thinking_*`), text (`text_*`) or tool-call
  (`toolcall_*`) block, or a nonempty delta of one. `modelEvents` counts them;
  `firstModelEventAt` / `lastModelEventAt` bound them. `reasoning`, `text` and `toolCalls` each
  hold `{started, deltas, completed, firstAt, lastAt}` for their block kind. An encrypted-only
  reasoning item is visible as one `started` and one `completed` with no deltas, so
  `reasoning.completed` is the completed reasoning-item count; `reasoning.deltas` counts visible
  summary or reasoning text deltas. Counters start at 0 at `turn_start` and count what the stream
  delivered; nothing is reconstructed from the final message. Stream start and empty deltas are
  not model events. These are observations of activity, not a measure of useful work.
- Transport, from the raw `provider_stream_event` hook (parsed provider events before
  normalization; providers that do not call `onProviderStreamEvent` never fire it):
  `providerEvents` / `lastProviderEventAt` count every raw event, and `keepalives` /
  `lastKeepaliveAt` the recognised keepalives: `type` `keepalive` for the `openai-responses`,
  `azure-openai-responses` and `openai-codex-responses` APIs, `ping` for `anthropic-messages`.
  All four stay null until the first raw event, so a silent stream and a provider without the hook
  both read null. For any other API the keepalive pair stays null for the whole request: its
  keepalives cannot be recognised, so none is unknown, not zero. Raw events, response headers and
  keepalives never count as model progress. SSE comment lines never reach the hook. Only an event's
  `type` is compared, never stored.

Never recorded: prompts, reasoning or summary text, encrypted reasoning, output text, tool names,
arguments or results, request payloads, header values other than `x-request-id`, credentials.

Checkpoint: `<agentDir>/progress/<sessionId>.json` (`getAgentDir()`, so a child writes beside
its root under its own session id), one JSON record per session holding its latest request,
replaced atomically (an unpredictable temp name created exclusively, then renamed; mode 0600).
The first checkpoint of a session in a process removes that session's leftover
`<sessionId>.json.*.tmp` files. No file is written when the session id is
unknown or not `[A-Za-z0-9._-]{1,128}`. Write failures are ignored.

Retention: a checkpoint older than 14 days is deleted (no archive). The sweep runs inside
`writeCheckpoint`, after a successful write, at most once per hour per directory per process
(the first write in a process sweeps), so no separate timer or hook exists. A file is removed
only when all hold: it is a regular file named exactly `<sessionId>.json` in the producer's own
`progress/` directory (the directory itself is not a symlink, and each file is opened with
`O_NOFOLLOW|O_NONBLOCK`, so a symlink is never followed or removed and a FIFO, socket, device or
directory named like a checkpoint is skipped without blocking); it is not the writing session's
own checkpoint; it parses as a `v: 1` record whose `session` equals the file stem and whose
`writtenAt` is a finite number; its `pid` is a positive integer for which `process.kill(pid, 0)`
reports no such process (a live pid, `EPERM` included, keeps the file however old; pid reuse can
cause a false keep, never a false delete); both `writtenAt` and the file's mtime are more than 14 days
before now (a recently touched file is a live writer however old its record, and a future stamp
is not an age); and it is unchanged between the check and the unlink. Anything whose identity or
age cannot be established (unparseable, empty, another version, no or non-finite `writtenAt`,
missing or malformed `pid`, mismatched or null `session`, over 16 KB, not a regular file) is kept, never treated as expired.
Temp files, other extensions, transcripts, credentials and other homes are never touched. One
sweep opens at most 100 files and rotates its starting point, so a large directory is cleared
over successive sweeps. A writer that renames a fresh checkpoint over a 14-day-old file in the
instant between the final check and the unlink would lose it; its next write recreates it.

Cadence bound: one write at `turn_start`, one at the first model event, one at the end
(`ended` or `abandoned`), and one per `loopPi.progress.checkpointIntervalMs` while the request is
active (an integer 250 to 60000, default 5000; anything else is the default). So a request of age
A ms writes at most `3 + floor(A / interval)` times, whatever its event volume. The periodic write
refreshes `writtenAt` and `ageMs` even when the stream is silent.

Reading it: a record with `state: active` whose `writtenAt` is older than a few intervals, or
whose `pid` is gone, was interrupted (a killed process cannot write its end). Last-event times
exist only for requests run with this producer; they cannot be reconstructed for older ones.
`just verify-pi-progress [home]` prints the newest checkpoint's field names with only its
numbers (counts and times); every other value prints only as its type, such as `<str>`.

## Request ceiling

`extensions/request-ceiling/` is installed by both loop-guard entries (`installRequestCeiling`), so
the root and every lane carry it. pi 1.12.0 has no wall-clock bound on a streaming request:
`httpIdleTimeoutMs` is an idle timer reset by every streamed event, so a model that keeps streaming
reasoning never trips it, and the provider `timeoutMs` (`retry.provider.timeoutMs`) is cleared once
response headers arrive. The output budget is pi's model `maxTokens` (sent as `max_output_tokens`),
set per model in the home's `models.json` `modelOverrides`.

- Settings: `loopPi.requestCeiling: {inactivityMs, absoluteMs, maxFollowUps}`; defaults
  900000 (15 minutes), 4500000 (75 minutes) and 2. Limits must be positive finite numbers within
  Node's timer range; invalid values use their defaults. Legacy `wallClockMs` remains an explicit
  absolute-limit alias only when `absoluteMs` is absent. `maxFollowUps: 0` surfaces incidents
  without starting a turn. `session_start` resets the chain.
- Both limits run from `turn_start` to assistant `message_end`. Inactivity is measured from the
  latest observed model event, or turn start before any event; it uses the exact Request progress
  seam's normalized start/end/nonempty-delta semantics. Encrypted reasoning counts as activity;
  transport keepalives, response headers and empty deltas never reset inactivity. The absolute
  deadline never moves. A reached deadline is checked before accepting another progress event,
  so delayed timer delivery cannot reopen an expired allowance. `ctx.abort()` ends the run.
- Incident kind/class remain `wall-clock` / `loop-request-wall-clock-ceiling` for reader
  compatibility, while `limitType: inactivity|absolute`, `inactivityMs`, `absoluteMs`, `idleMs`
  and `lastModelEventAt` in notice details, plus matching snake-case file fields, identify the
  actual bound. `wallClockMs` / `wall_clock_ms` is the triggering limit, not request age.
  The earlier unconditional 14-minute limit is intentionally replaced: valid active reasoning may
  finish after an hour, while an active runaway is still stopped at 75 minutes. Model effort and
  `max_output_tokens` stay separately bounded by the selected model's settings; observed activity
  does not establish useful work.
- An assistant `length` stop with no text and no tool call is rewritten at `message_end` to
  `stopReason: "error"` with `EMPTY_LENGTH_ERROR`, which matches neither pi's retryable nor its
  context-overflow patterns: no identical retry, no compaction, and loop-continuation skips the
  error outcome instead of nudging.
- At `agent_settled` either incident sends one `loop-request-incident` custom message with
  `triggerTurn: true`, up to `maxFollowUps` in a row; any `stop` or `toolUse` response resets the
  chain. The aborted request's partial output, tool calls included, never runs.

## Retry and hard stops

pi's native retry is the only per-request retry. pi 1.12.0 repeats a run whose last assistant
message is an error that pi-ai's `isRetryableAssistantError` (`utils/retry.js`) deems transient
(429, 5xx, overloaded, network and stream cuts) and that is not a context overflow, up to
`retry.maxRetries` times with `retryDelayMs` between attempts; any success resets its counter.
The failed attempt is kept in raw history but omitted from the model's input, and the pinned agent
loop never runs a tool call from an errored assistant message, so a replay keeps earlier completed
tool results and drops the failed attempt's calls (`native-retry.e2e.test.ts`). Provider-level
retries (`retry.provider.maxRetries`) stay at zero, so every attempt is visible to pi's retry and to
the request ceiling.

- Hard stops: `installRetryBackoff` (in `extensions/request-ceiling/`, `hard-stop.ts` for the pure
  list) rewrites a failed assistant message at `message_end`, in the root and every lane, when it is:
  - authentication: status 401 or 403, or a code, type or text naming `invalid_api_key`,
    `permission_denied`, `insufficient_permissions`, `permission_error`, `authentication_error`,
    unauthorized or forbidden;
  - policy: `cyber_policy`, `content_policy*` or `policy_error`, whatever the status (a policy
    refusal can arrive as a 5xx);
  - encrypted content: `invalid_encrypted_content`.

  The error text becomes `loop-pi hard stop (<category>[: <code>]); not retried, the owner must act`,
  which pi's retry classifier rejects and which reads as no context overflow, and the message gains
  `loopPiHardStop: {category, code, type, status}`: the code and type only as safe tokens
  (`[A-Za-z0-9._:-]{1,64}`), never the error body. The status and code are parsed from pi's
  provider error text (`<Provider> API error (<status>): <body>`, `<status>: <body>`, a Responses
  `response.failed` `<code>: <message>` or `Error Code <code>: ...`).
- Narrow authentication exception: retry an empty failed response on a concrete model only when
  pi observed HTTP 401 in that turn and the HTTP error text carries a JSON `code` or `type` of
  exactly `authentication_error`. Both fields must be that literal, null or absent, and at least
  one must be the literal. Bare 401, generic text, conflicting codes and explicit credential,
  permission, policy, quota or encrypted-content refusals remain stops. A generic authentication
  failure can clear without a login change; evidence that access really needs repair is not a
  reason to repeat the request. A virtual model is ineligible because pi may route a retry to
  another provider. A changed route or new queued input during backoff cancels the repeat.
- The exception uses pi's native retry (including its enable switch and remaining overall budget),
  not a fresh prompt, overlay credential or root resume. It has its own cap of two retries per
  request: an intervening ordinary retry neither spends nor renews it, and a non-error assistant
  response or run settlement resets it. Each auth retry waits at least 1 s including pi's own
  configured delay; the native delay cap is unchanged and these waits take no server hint or
  jitter. On exhaustion or when retry is disabled, the old hard stop is unchanged. Each scheduled
  repeat replaces the failing message's error text with a fixed retry message and records
  `loopPiAuthRetry: {attempt, limit: 2, status: 401}` on that raw assistant entry. It copies no
  provider text, is omitted from model context with the failed attempt, and records scheduling,
  not proof the next request was sent. If pi settles on that planned repeat (for example Escape
  cancelled the backoff), root recovery leaves it alone. The real Responses root and lane proof
  is `extensions/request-ceiling/native-retry.e2e.test.ts`.
- Not on the list, and left to pi: quota and usage limits (`insufficient_quota`,
  `subscription_sharing_usage_limit_exceeded` and the rest of pi's own non-retryable limit list)
  stop as pi's own refusal; a context overflow goes to pi's compaction; other errors pi deems
  transient are retried.
- Budget: the shipped `home/settings.json` sets `retry` to `maxRetries: 16`, `baseDelayMs: 2000`,
  `maxAgentDelayMs: 60000`. pi's waits then sum to 722 s (2, 4, 8, 16 and 32 s, then eleven at 60 s);
  the retry backoff below adds a mean of a quarter more, about 15 minutes per request in all. A 429
  waits at least 60 s each time, and a server's `retry-after` can lengthen any one wait to at most
  300 s (see "Retry backoff"). The request ceiling still bounds each attempt.
- Lanes get exactly this per-request retry and no automatic resume; their root repairs them.

## Automatic root recovery

loop-continuation (root only) resumes a root that pi's retry and the request ceiling have left idle
on a failed model request, so an owner's "continue" is not needed.

- Armed: every loop-pi root with a run folder (`LOOP_PI_RUN_DIR`), whether or not a v3 launch armed
  it. A pi-subagents child (`PI_SUBAGENT_CHILD=1`, a lane) never is, even if it loaded the
  extension; the installer loads loop-continuation only in the root.
- Trigger: at `agent_settled` the session branch's last assistant message is classified
  (`root-recovery.ts` `classifyRootStop`); a v3 root whose closeout counts is left alone. An abort is
  the harness's only when this run saw `loop-recovery:request-timeout`; otherwise it is the
  operator's and is never resumed (any pending resume is cancelled). A message that is not an error
  or a harness abort is healthy, so a finished root never resumes.
- Classification, owner-actionable rows first (the detail names only a safe-token upstream code and
  the status, never an error body):

  | Evidence on the failed message | Decision |
  |---|---|
  | `stop`/`toolUse`/`length`, or no assistant message | none |
  | aborted without `loop-recovery:request-timeout` this run, or settlement on a cancelled 401 retry | none |
  | a hard stop (`loopPiHardStop`, or the same list read from the text): authentication, policy | stop: `authentication`, `policy` |
  | a hard stop on `invalid_encrypted_content` | stop: `encrypted-history`; never a quota or provider resume |
  | code `insufficient_quota`; text naming quota, usage limit, billing, budget or balance | with `loopPi.planUsage` enabled and the gauge proving a used-up plan window: resume `quota` after that window's reset, outside the two attempts ("Plan window reset wait" below). Otherwise resume: `quota` at most twice per genuine owner-input interval; then stop: `quota` |
  | code `context_length_exceeded`; pi's context-overflow pattern | stop: `context-length` |
  | `loop-recovery:request-timeout` this run (limit `inactivity` or unknown) | resume: `stalled-request` |
  | the same with limit `absolute`, or the request ceiling's empty output-budget error | resume: `request-ceiling` |
  | any other error (server errors after pi's retries, rate limits, stream cuts, unknown codes) | resume: `provider-error` |

- Resume: after `min(baseDelayMs * 2^(n-1), maxDelayMs)` for the n-th resume since the root last
  completed a `stop` or `toolUse` message (`loopPi.rootRecovery: {enabled, baseDelayMs, maxDelayMs,
  maxResumes, windowMs}`, defaults true, 60000, 900000, 6, 3600000). Scheduling shows a notice
  (`automatic resume <n> in <s> s`). A run that starts before the timer fires holds it, keeping its
  due time; that run's settle re-arms it. At expiry the root must still be armed, idle, without a
  counted closeout and still stopped on an error or a harness abort, else nothing is sent. Then
  loop-continuation records a `judgement` `loop-pi auto-resume <n>: <cause> (<detail>) after <s>
  backoff` and sends one `loop-root-recovery` custom message with `triggerTurn: true` and details
  `{attempt, cause, detail, delayMs, at}`.
- Cap: at most `maxResumes` resumes in any rolling `windowMs`, counted from the `at` of the
  `loop-root-recovery` messages on the session branch, so a reload keeps the count. One more failure
  inside the window is a stop with cause `resume-cap`; the owner resumes.
- Stop: one `loop-root-recovery-stopped` incident in the home (`incidents/root/`, then
  `loopPi.onIncident`) and the same record in the run folder (`incidents/`), one `judgement`
  `loop-pi recovery stopped: <cause> (<detail>); the root waits for its owner`, and a visible error
  notice, once per failed message.
- Judgements go to the v3 state log (by `ext`) when the root has one, else to
  `$LOOP_PI_RUN_DIR/root-recovery.jsonl` `{v: 1, ts, session, ev: "judgement", text}`.
- The owner's own input (typed or delivered via `loop-pi:owner-input`) cancels a pending resume. Healthy progress (`stop`/`toolUse`) resets the
  backoff to the base. Session start and shutdown drop a pending resume.
- Plan window reset wait: only for cause `quota`, only with `rootRecovery` and `loopPi.planUsage`
  enabled. Before the quota decision loop-continuation reads the plan usage fresh ("Plan usage",
  10 s bound). Windows with `usedPercent >= 100` and a future `resetAt` prove exhaustion: the resume
  is due at the latest such `resetAt` plus 60 s (`RESET_MARGIN_MS`), also when both quota attempts are
  already spent. That resume spends no attempt, persists no `loop-root-quota-recovery` entry and adds
  `plan-window-reset` to its detail; `delayMs` is the whole wait in whole seconds. The rolling
  `maxResumes` cap applies unchanged. The scheduling notice also names the due time (ISO).
  - At expiry the usage is read again: still exhausted waits for the new reset, anything else
    (headroom, no reading) resumes.
  - With headroom or no reading the two attempts and then the stop are unchanged, and the stop notice
    for `quota` adds `check https://chatgpt.com/settings/usage (a per-app cap is possible)`.
  - A run that starts during the wait holds it as above. If that run fails on quota the usage decides
    again (no reading keeps the proved wait, headroom drops it); if it fails on another resumable cause
    the wait is dropped for that cause's own backoff.
  - A read is dropped, with nothing scheduled, by whatever cancels a resume and by a run starting. A
    wait longer than a timer holds (2^31-1 ms) is armed in chunks. Nothing is persisted: a reload drops
    the wait, like any pending resume.

## Retry backoff

`installRetryBackoff` (in `extensions/request-ceiling/`, `backoff.ts` for the pure delay function)
is installed by both loop-guard entries next to `installRequestCeiling`. pi 1.12.0's agent-level
retry waits `retryDelayMs(settings.retry, attempt)` (`pi-ai` `utils/retry.js`): `baseDelayMs *
2^(n-1)` capped at `maxAgentDelayMs`, no jitter and no split by status. That wait cannot be replaced
from an extension, so the extension adds a wait in front of it.

- Seam: pi awaits extension `agent_end` handlers before `_handlePostAgentRun` decides to retry and
  sleeps its own delay, and `ctx.signal` is the live run's signal there, so an abort ends the wait.
  The retry decision uses pi-ai's public `isRetryableAssistantError`, `isContextOverflow` and
  `retryDelayMs`. pi's attempt counter is private; the extension mirrors it (increment per retried
  error, reset on any non-error assistant `message_end` and at `agent_settled`, when pi's is zero).
- Totals for ordinary errors (the narrow 401 exception is specified under "Retry and hard stops"):
  a 429 (`429`, `rate limit`, `too many requests`, `rate increased too quickly` in the error text) waits at least
  `loopPi.retryBackoff.rateLimitDelayMs` (default 60000) including pi's delay, plus up to 50% jitter. A 5xx (a `5xx`
  status, `overloaded`, `service unavailable`, `server error`, `internal error`, `bad gateway`,
  `temporarily unavailable`, `unable to forward upstream`, `upstream provider returned an error`)
  waits pi's delay plus a random extra in `[0, 0.5 * pi's delay)`. Every other retryable error also adds up to 50% jitter to
  pi's delay. Errors pi does not retry get no wait. `settings.retry` and `httpIdleTimeoutMs` stay
  pi's own; without the extension pi's backoff is unchanged.
- Server hint on ordinary retries: pi 1.12.0 fires `after_provider_response` for HTTP error responses,
  so the extension keeps the last error response's `retry-after-ms`, else `retry-after` (whole seconds or an HTTP date),
  for the turn; a later response replaces it and `turn_start` clears it. The hint only lengthens the
  wait: the total is at least the hint, capped at `RETRY_AFTER_MAX_MS` (300000), and never below the
  class floor above; jitter is drawn on that total. A provider without error-response headers, or a
  transport failure, leaves the wait as above. Each hinted wait is still one of pi's
  `retry.maxRetries` attempts, so hints lengthen a request's retry budget by at most 300 s per attempt.
- pi's `auto_retry_start` event still reports only pi's own `delayMs`, and is emitted after the
  extension's wait.

The `server` class in `backoff.ts` (`SERVER_PATTERN`) mirrors the upstream-failure wordings that
pi-ai 1.10.0's `isRetryableAssistantError` (`utils/retry.js`) retries natively. pi-ai 1.2.0 added
"The upstream provider returned an error"; 1.3.0 "The service is temporarily unavailable" and
"Unable to forward upstream"; 1.4.0 the gateway codes `upstream_request_failed` and
`upstream_stream_read_error`, "stream was interrupted", "HTTP/2 stream failed" and the Codex-proxy
"stream disconnected before completion"; 1.5.1 the gateway relay wording "cut short after the reply
had begun"; 1.6.0 "Connection closed.", the bare Node socket codes (`ECONNRESET`, `EPIPE`,
`ETIMEDOUT`, `ECONNABORTED`, `ECONNREFUSED`), "connection reset by peer" and the Codex WebSocket
"connection limit reached"; 1.6.1 HTTP 525 (already a 5xx), "provider is temporarily unavailable",
Anthropic's `"type":"api_error"`, "admission ceiling", the OpenAI-compatible and Mistral
`finish_reason` errors, OpenRouter's "returned an empty response" and "stopped before completing the
response", the gateway SSE wordings "ended the response before it was complete", "connection to the
provider was reset" and "reported a failure while generating the response", and "repeat the request
later" (all `server`), and "rate increased too quickly" (`rate-limit`); 1.8.0 the gateway "upstream SSE
stream failed" and Gemini's "provider stopped with: malformed_response" (`server`), and Bedrock's
"throttling error:" (`rate-limit`); 1.9.0, 1.9.1 and 1.10.0 add none. Those 1.6.0 transport
wordings stay `other` deliberately: they are not upstream server failures, and both classes get the
same jitter. Its node-fetch "request to ... failed, reason:" is a network failure and stays `other`.
A pi-ai bump re-reads that list: a wording pi retries natively but this pattern misses is classed
`other`, not `server`. Between `server` and `other` the class only chooses the extra jitter;
`rate-limit` also sets the wait floor (`rateLimitDelayMs`).

## Delivery after an operator abort

loop-wait (root) holds `loop-watch` and `loop-wake` messages, queued or newly fired, once
`agent_settled` reports `aborted: true`, so the root is not restarted by a wake the operator just
stopped. The held messages are persisted in the `loop-wait-state` snapshot (`heldMessages`) for as
long as the hold lasts, survive shutdown and reload, and are restored still held at `session_start`,
before timers and watchers are reconciled. They are dropped from the snapshot once delivered.

- The hold ends at the `agent_settled` that the owner's next input produces: an `input` event whose
  `source` is not `extension` marks it pending, and input alone sends nothing. If that settle is
  itself an abort, the hold continues.
- An abort preceded by `loop-recovery:request-timeout` (see "Request ceiling") is not the
  operator's and does not establish a wake hold. loop-wait records an ephemeral, nonpersisted marker, consumed at exactly
  one `agent_settled` (whether aborted or not), and reset at `agent_start` and `session_start`.
  Fired wakes can therefore be delivered after a ceiling abort; genuine operator Esc still
  establishes the unchanged durable hold. An existing hold is not cleared merely by the marker.

## Test harness

- Tests live beside the code as `*.test.ts`, run with `node --test` from the repository root (Node 26 strips
  types). `node --test extensions/<name>/` must run one suite; `npm test` runs all.
- Live models are never used. `extensions/test-support/faux-extension.ts` registers provider
  `faux`, model `faux-1`, scripted by `LOOP_PI_FAUX_SCRIPT` (rules matched against the latest
  non-assistant text; see its header). Proven: a bash tool call and follow-up reply under
  `--mode json`. Load it with `--extension` in root and children (register it as an extra
  required child extension in child tests).
- CLI: `node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`. Every test run uses
  a fresh `mkdtemp` `PI_CODING_AGENT_DIR` and `PI_SUBAGENTS_TEMP_ROOT`, plus `PI_OFFLINE=1`,
  `PI_SKIP_VERSION_CHECK=1`. Never touch `~/.pi` or `~/.loop-pi-personal`.
- `test-support/` and `fixtures/` directories are excluded from installed builds.

## Cross-extension contract (`pi.events`, synchronous handlers)

`pi.events.emit` runs handlers synchronously until their first `await`; handlers below must reply
before any `await`. A missing reply means the provider extension is not loaded; callers fail safe.

- `loop-wait:query-timers` `{ reply(timers: { id: string; at: string /*ISO*/; reason: string }[]) }`
  - loop-wait root answers with every armed, unfired, uncancelled timer.
- `loop-wait:arm-timer` `{ at: string /*ISO*/; reason: string; reply(r: { id: string; at: string }) }`
  - loop-wait root arms a timer exactly as `wake_at` would.
- `loop-wait:query-watchers` `{ reply(ws: { id: string; label: string; pid: number; phase: string }[]) }`
- `loop-continuation:query-launch` `{ cwd?: string; closed?: boolean; reply(r: { reportPath: string | null; standingPath: string | null; standingSha256: string | null; rootContext?: object; concurrency?: number; launchedAt?: string; closed?: boolean; resumeDueAt?: string }) }`
  - loop-continuation answers from its frozen launch state. `reportPath` is the launch's closeout
    path (`codex/closeout-<name>-loop<N>.md` for a charter or `codex/run-<date>-<number>/CLOSEOUT.md`
    for a run folder). The state log is derived from it (S3): `closeout-` becomes `state-` and `.md` becomes
    `.jsonl` (`loop-state/core.ts` `deriveLogPath`, the one implementation; any other name derives
    none).
  - The reply may also carry `concurrency: number`, the charter's `lanes:` value: a bare
    positive integer (digits only), frozen at arm and restored with the continuation state on a
    resumed session. The key is absent, not null, when no launch is armed or the value is missing or
    malformed. Consumers treat it as optional.
  - The reply may also carry `launchedAt: string`, the ISO timestamp of the recognised launch prompt
    (`launch.launchTs`). It is absent, not null, when no launch is armed. Consumers treat it as
    optional (loop-status measures wall time from it, else from the session header).
  - A request with `closed: true` gets `closed: boolean`, whether the launch's closeout report counts
    (`reportCounts`, a file read, so only callers that ask pay for it). Absent when not asked or no
    launch is armed.
  - The reply may also carry `resumeDueAt: string`, the ISO time loop-continuation's scheduled
    automatic resume is due ("Automatic root recovery"). Absent when none is pending.
- `loop-continuation:resume-changed` `{}`: loop-continuation, after it scheduled a resume (a plan
  window reset wait is scheduled after `agent_settled`, once the usage was read). loop-status rebuilds
  its panel on it. No reply.
- `loop-recovery:request-timeout` `{ limitType: "inactivity" | "absolute" }`: the request ceiling,
  synchronously before its `ctx.abort()`. `limitType` is additive; older readers ignore it.
- `loop-questions:query` `{ reply(r: { pendingCount: number; batchCount: number; headline: string; asyncOverlayOpen: boolean } | null) }`:
  loop-questions answers synchronously with the active sync prompt or oldest pending async batch
  (FIFO headline), plus whether its non-blocking async overlay is currently open, or `null` when
  nothing is pending.
- `loop-questions:changed` `{ pendingCount: number; reason: "queued" | "answered" | "dismissed" | "restored" | "sync-start" | "sync-end" }`:
  loop-questions notifies `loop-status` on every queue or sync-prompt transition. No reply.
- `loop-pi:owner-input` `{ source: "loop-questions"; batchId: string }`: emitted when an extension
  delivers genuine owner input through `pi.sendUserMessage()` (whose `input` event carries
  `source: "extension"`). `loop-continuation` treats it as owner input for recovery, `loop-wait`
  releases an operator-abort wake hold on the resulting settle, and `loop-status/lane-ledger.ts`
  clears its abort latch and re-arms automatic refills. No reply.
- `loop-guard` needs "is any async subagent run active" for its root rule. It owns detecting that
  (pi-subagents public API if one exists, else tracking `subagent` results and `subagent-notify`
  messages). No other extension provides it.

## Names and paths

- Model-facing tools: `watch_process` (root and lane entries), `watch_start`, `watch_stop`,
  `wake_at`, `wake_cancel`, `ask_user` (root only).
- Custom message types (these start root turns, parsed by `parse_pi.py`): `loop-watch` (watcher
  exit or deadline), `loop-wake` (timer fired), `loop-continuation` (nudge), `loop-request-incident`
  (request ceiling follow-up; also starts lane turns), `loop-root-recovery` (automatic root resume;
  details `{attempt, cause, detail, delayMs, at}`). Persisted state uses
  `pi.appendEntry` with `customType` `loop-wait-state` and `loop-continuation-state`.
- loop-wait run dir: `<agentDir>/loop-wait/<sessionId>/`, receipts at
  `<run-dir>/receipts/<watch-id>.json` with fields (`phase`, `observations`,
  `last_observed_at`, `deadline`, `result`, `pid`, `command`, `interval_s`), written atomically
  (write temp + rename). Watcher output at `<run-dir>/logs/<watch-id>.log`.
- Watch commands (`watch_process`, `watch_start`) run as `<shell> -c <command>` in their own process
  group, where the shell is what pi's own `bash` tool resolves (`getShellConfig()` from the pinned pi
  package: `/bin/bash`, else `bash` on `PATH`). With no bash on the host pi falls back to plain `sh`, so
  the command runs with POSIX syntax only and bash-only syntax fails there. No login or interactive
  flag is passed, so no profile or rc file is read. The shell is not read from `settings.json`.
- Continuation incident files: `<agentDir>/incidents/<sessionId>-<UTC timestamp>.json`. A root
  recovery stop: `<agentDir>/incidents/root/<sessionId>-<UTC>-recovery-stopped.json`
  `{v: 1, session, class: loop-root-recovery-stopped, at, home, cwd, cause, detail}`, then
  `loopPi.onIncident`; the same file in the run folder at
  `$LOOP_PI_RUN_DIR/incidents/<sessionId>-<UTC>-recovery-stopped.json`.
- Request incident files: `<agentDir>/incidents/request/<sessionId>-<UTC timestamp>-<kind>-<attempt>[-exhausted].json`,
  `{v: 1, session, class, at, home, cwd, model, elapsed_ms, wall_clock_ms, attempt}` with class
  `loop-request-wall-clock-ceiling` or `loop-request-empty-length-stop`, plus `-exhausted` when the
  follow-up chain is used up. A subdirectory, because the watchdog moves any top-level incident
  whose class is not the continuation class to `bad/`.
- Transcript sync trigger (loop-continuation, `transcript-sync.ts`), aligned with the Claude/Codex
  hooks: spawn detached Python 3.15 (same lookup; none found means no upload) on `<agentDir>/scripts/sync-transcripts.py --home <agentDir>` under
  `/usr/bin/lockf -k` on the same `$TMPDIR/.agent-transcript-sync-<home>.flock` those hooks use, when
  the script exists. Checkpoints on `input`, `tool_execution_end` and a 60-second session ticker run
  at most once per 5 minutes after the last successful upload of either kind
  (`<agentDir>/.transcript-checkpoint-state.json`, shared by every pi process on the home) and skip
  when an upload holds the lock. `agent_settled` and `session_shutdown` always upload, waiting up to
  120 s for the lock. A python wrapper inside the detached process group bounds each upload
  (checkpoint 90 s, lifecycle 180 s) and kills the group, lock included, so a hung upload outlives
  neither its bound nor the pi process. Lanes load required child extensions even when their agent
  files declare `extensions: []`: the root guard registers `loop-guard/lane.ts` and, when present,
  `loop-wait/lane.ts` at `session_start` with `requireForAllRunners: true`. Registration failure
  refuses dispatch; runners that cannot honour the required extensions are refused, and required
  extension load or startup failure aborts the child before its task runs. This does not load
  loop-continuation in lanes: the root's ticker uploads their transcripts. pi homes are Mac-only; without lockf,
  uploads are not serialised across processes.
  Ignore failures. The installer lays the script out only when an overlay provides it.
- The agent set (the only names the root may spawn): `worker`, `composer`, `senior`,
  `senior-escalation`, `reviewer`, `scout`. Only the root launches or resumes lanes. Writers commit
  locally in isolated worktrees and return a full `sha`. An explicit patch brief uses `patch` and
  `patch_sha256` instead. Readers return neither. A `candidate` needs hosted proof before acceptance.
  `complete`, `partial`, `blocked` and `failed` retain their meanings; for `reviewer`, `status` says
  whether the review finished (`complete` for both `PASS` and `FAIL`) while `verdict` (`PASS` or
  `FAIL`) is separate. The installer moves any other agent file in an installed home to
  `<home>/backups/agents-<UTC>/`.
- Every agent file sets `inheritGlobalContext: false`; the installer appends the home's
  `lane-policy.md` after a `<!-- lane-policy -->` marker instead. An overlay may replace
  `lane-policy.md`, so the return contract is not in it: every agent carries the
  `lane-return` v3 block in its own body.
- `loop-state` (`core.ts` `parseLaneReturn`) accepts a `lane-return` block with `"v": 3` (lane.md),
  `"v": 2`, or no `v`; the `return` event takes the fields it knows (`status`, `verdict`, `base`,
  `check`, `exit`, `questions`, ...) and drops the rest (`patch`, `patch_sha256`, `tail`, and the
  retired `coderabbit` an older block may still carry). `bin/loop-state`'s `return` event schema
  accepts the optional `verdict` field (`PASS` or `FAIL`), and the text digest shows it on a returned
  task until that task's next work or review dispatch.
  The parser stays pure and accepts legacy blocks unchanged. At live completion ingestion only,
  for a `reviewer` run whose native run succeeded (`!runFailed(data)`), `loop-state/core.ts`
  (`normalizeReviewerBlock`) separates completion status from review verdict before validation: a
  valid `verdict` (`PASS` or `FAIL`) paired with `status: "failed"`, a `PASS` or `FAIL` value placed
  in `status`, or a standalone `PASS` or `FAIL` line immediately after the block or on the last
  non-empty line normalizes a finished review to `status: "complete"` with that `verdict`, while
  crashed native runs, `blocked`/`partial` outcomes, invalid verdicts, and `failed` with no verdict
  stay untouched. `loop-state/return-validation.ts` then validates v3 evidence before projecting the
  event: a present, non-null `verdict` must be `PASS` or `FAIL`; a present, non-null `exit` must be
  a finite integer; and a `complete` return's numeric exit must be zero unless `verdict` is `FAIL`
  (so a reviewer reproducing a defect with a failing check still finishes as `complete`).
  Null or omitted exits remain supported. A present, non-null `patch` must name a readable regular
  file (relative paths resolve against the root completion context's cwd), with a 64-hex
  `patch_sha256` matching its bytes. Stat and hash use the same nonblocking opened descriptor;
  read or close failures reject the evidence. Null or omitted patches remain supported for
  read-only roles and commit-SHA returns. A rejection emits a diagnostic and records `failed`,
  even for an otherwise partial/blocked return, while preserving conservative `landed`/`sha`
  facts and other projected fields. Aside from optional `verdict`, this does not validate
  v2/versionless blocks, revalidate historical rows or establish immutable patch bytes.
- A return with no usable `lane-return` block is ultimately `failed`. Model-root `loop-state`
  first attempts exactly one package-owned resume asking for the block, correlating the revived
  run to the original lane and run; a refused resume or another missing block falls back to failed
  without recursive resumes or duplicate accounting. Each native resume has its own dispatch and
  return under the package's new run id. Ordinary tool resumes inherit the recorded source brief
  unless a replacement brief supplies a new lane/task; unknown or ambiguous sources are not guessed.
  A block-only recovery dispatch additionally records `recovery_of: <original run id>`: its live
  lifecycle is independent, but it never replaces the task's implementation dispatch or outcome.
  The recovered block is returned separately for the original run, preserving any original failure.
  Restarts restore that linkage without issuing another resume. Older unlinked, overlapping runs
  remain conservative: a first non-complete outcome from overlapping work prevents a later complete
  outcome from hiding unfinished work, but replayed returns never replace a live successor's state.
  Stale `landed: true` claims remain attached to the task of their own dispatch and constrain admission
  without terminating a live successor. The older landed-claim safety contract below is unchanged.
- Block-only repair output (`loop-state/repair.ts`): the recovery resume names its own file,
  `output: <run dir>/return-repairs/r-<32 hex>/block.md` with `outputMode: file-only`, so the
  package never overwrites the lane's bound report with the block. The root extension creates the
  directory (0700, exclusive; run dir and `return-repairs/` must be owned by this user and not group
  or world writable) and records the binding before the resume is requested; the package writes the
  file. The `loop-state-return-recovery` entry carries `repair: {binding: {root, output},
  original?: {path, bytes, sha256}}`, and its `done` entry adds `repaired: {path, bytes, sha256}`
  and `originalIntact` (the original output still matches its recorded identity).
  - Only the bound file supplies the repair's block: inline text and paths named by the completion
    are never trusted, a completion naming a different output file is refused, and the file must be
    a plain single-link UTF-8 file of at most 1 MiB, opened without following links.
  - A bound repair is accepted only from a completion whose `sessionId` is this session's, or from
    the resumed run's package `status.json` showing a terminal state for this session. Otherwise the
    completion is ignored and the recovery stays pending.
  - A restarted root uses the recorded binding, not its own new run dir. A binding is valid only
    with the exact allocated layout under a `root` that is still its own realpath. With no run dir
    (`LOOP_PI_RUN_DIR`) no resume is requested and the return is recorded failed.
- Root extensions also include `loop-state/index.ts`: it appends `dispatch` and `return` to
  `codex/state-<stem>-loop<N>.jsonl` (sibling of the closeout, S3) through `<agentDir>/bin/loop-state`
  for `subagent` calls whose brief starts `Lane: <id> · Task: <id> [(<title>)] · Tier: ...`, and injects the
  recovery digest (`loop-state-digest`, no turn) after compaction and at session start.
  Because only that exact header is recorded, the root's loop-guard entry refuses, in a run with the
  `loop-pi-proto` marker, a `subagent` launch (any roster agent: worker, composer, senior,
  senior-escalation, reviewer, scout) whose `task` first non-empty line fails `parseBrief`. The refusal gives the exact
  form `Lane: <id> · Task: <ID> (<title>) · Tier: routine|guarded` and the offending line; a header
  with a missing colon (`Lane x · Task Y · Tier: routine`) is refused, never parsed leniently, so
  the guard, `parseBrief` and `laneIdFromBrief` keep one grammar. Resume, status and other
  management calls, and runs without the marker, are not checked. The lane entry refuses nested
  launches independently of the brief.
  Admit metadata may include resolved `tier` (`routine` or `guarded`) and `surfaces` (guarded
  owned-path matches). Dispatch metadata preserves `tier`, `surface` (a brief's `Surface:` line),
  `kind` and explicit constituent `tasks`. Native reviewer launches emit `kind: review`; a
  `Tasks:` line or comma-separated task header identifies constituents, whose admitted maximum tier
  is used only when every tier is known. Historical missing metadata stays unknown, never inferred
  from an agent name. `append` warns on stderr, without rejecting, for an `admit` without `tier`;
  the root extension shows such warnings through notify.
  Digest/query audit counts split implementation dispatches and review dispatches by known tier,
  with a separate unknown bucket. These fields are telemetry, not authority or enforcement inputs.
  A `return` may still carry the retired `coderabbit` field: `append` and `check` accept any value
  for it and nothing reads it.
  pi-subagents' async events carry `sessionId` as the parent's session file path
  (`getSessionFile() ?? getSessionId()`) and `deadlineAt` in epoch ms.
- Lane timers: loop-wait root arms a timer on `subagent:async-started` for this session (brief
  `Deadline:`, else `deadlineAt`, else `timeoutMs`) and cancels it on `subagent:async-complete` by
  run id.
- A root started with `LOOP_PI_RUN_DIR` can opt into turn continuation with an owner prompt
  starting `Run protocol v5:`, `Run protocol v5.5:` or `Run protocol v5.6:`. Name the repository's `codex/run-<YYYYMMDD>-<n>/` in the prompt
  to bind its closeout. The binding survives a session restart. The closeout must postdate
  launch and its title and protocol must match that run. It supplies no charter, standing
  authority or legacy state log. Plain sessions and children stay outside this path.
- At settle, an armed root can end its turn without a status line. A timer, an active
  `loop-wait` watcher, a live lane or a pending owner question (`loop-questions:query`
  `pendingCount > 0`) releases the turn. Each wakes the root through its usual
  event (except a pending question, which waits for the owner's reply). A lane counts if this process saw it start and has yet to see it complete, or if
  the session's native index shows it queued or running (run folders), or
  `loop-state digest --json` reports positive `live_lanes` (charters). Before that read,
  loop-continuation emits `loop-state:before-digest` with `{pending}`. Loop-state adds its
  current write queue promise synchronously. The reader waits for those writes so a finished
  lane cannot appear live while its return is still queued. An unreadable digest or missing
  provider reply leaves that source unknown. With no confirmed wake, the root gets one nudge
  per stop. Its reason is `idle` when all sources are known empty and `unmarked` otherwise.
  The stop after three consecutive nudges releases with one `loop-continuation-chain-exhausted`
  incident. The nudge text never leads with an owner control phrase.
- A counted closeout or an explicit `PAUSED:` last line still releases. A future evidence park
  needs a timer covering its deadline. An expired park requests reconciliation. Writing a
  `WAITING:` line has no effect. To schedule a timed wake, use `wake_at`. Older sessions can
  still carry continuation timers, which keep their cancellation rules on pause and closeout.
- Loop control files: every lane is refused writes to `codex/state-*`, `codex/charter-*`,
  `codex/launch-*` and `codex/closeout-*` (exact for edit/write, best effort for bash).
- `loop-state` records a failed run's return as failed but keeps the block's `landed`, `sha` and
  other fields, so its digest never re-admits a task whose lane may already have pushed, and shows
  such a task as `landed:<status>` rather than a clean `landed`.
- Runtime entry: each session appends `loop-pi-runtime` `{v:1, variant, models:{<id>:{service_tier}}}`
  at `session_start` (variant from the home receipt's `variant`).

## Launch arming

A root armed from a charter writes the run marker `$LOOP_PI_RUN_DIR/loop-pi-proto` (`2\n`; the
content is a format version). Pre-execution refusals remain marker-gated; a lane that observed the
marker retains that decision for its session. Arming also retains the marker's evidence
(`protocol: 2`) in the existing audit snapshot without resnapshotting remote refs.
Deleting the marker cannot downgrade or suppress closeout, including after session restoration;
this does not enable marker-gated root or newly loaded child refusals retroactively. A root armed
by an older build keeps its old behaviour after an install. Arm-time refusals cannot be gated
(arming writes the marker). The threat model is a mistaken root or lane, not an adversarial one: edit and write
paths are exact, bash write detection is best-effort.

- **Arming** happens in the `input` hook: "You are the root" plus exactly one closeout path
  `codex/closeout-<name>-loop<N>.md` (v3 seam S1; no other token shape arms), or a bare
  `launch-*` path whose contents match. The charter is the one `codex/charter-*-loop<N>.md` the
  launch names, else the closeout's sibling (`closeout-` replaced by `charter-`). Its keys are the
  `key: value` lines between its `# Charter:` title and its first `## ` heading. Arming refuses
  (returns `handled`, no model turn) with no run dir, a cwd whose git toplevel is not the charter's
  repository, an optional charter `host:` other than this machine, a missing charter, an `open`
  already in the state log whose `charter_sha256` is not the charter's sha256, or a launch
  `Standing:` line whose path or sha256 differs from the charter's `standing:` key (`none` or no
  key means the launch carries none; a relative charter path resolves against the charter's
  repository; more than one launch line or a malformed one is a mismatch); incident
  `incidents/root/<sid>-<UTC>-arm-refused.json`. A first input naming a
  `codex/charter-*.md` path that does not arm gets a visible relaunch warning. On success it writes the
  marker, freezes the optional `Standing: <abs> sha256=<hex>` (the standing-authority registry
  entry; copy at `<run dir>/standing.md`; a missing file or bad hash gives none and an
  `incidents/standing/` record of class `loop-standing-rejected`, and the arm still succeeds), and
  appends `open` `--by ext` when the log has none; the root never writes it. The open carries
  `charter_sha256` (the charter's sha256, the closeout header's `Charter:` value), `first_wave` (the
  charter's `## First wave` task ids), `root` `llm`, `root_model` (the charter's `root:` value,
  `unknown` when absent) and `tier` only when the charter header states `tier: routine|guarded`
  (the charter has no run tier). Telemetry only, never a gate.
  `loop-continuation:query-launch` answers `standingPath` (the frozen copy) and `standingSha256`.

## Run-dir files and return caps

- **Run-dir files** (root and lanes may not write them, except inside `worktrees/l<32 hex>/`):
  `loop-pi-proto`; `harness-facts.jsonl`
  `{v:1, ts, kind: compaction-failed|quota-exhausted|context-overflow, session, detail}`;
  `push-log.jsonl` `{v:1, ts, actor: root, agent, lane, repo, remote, ref, old, new}` written
  by the root guard only (lanes never push; `agent` and `lane` are null) after every successful
  push (`old` from `ls-remote` before it; `new` is the local
  commit the refspec's source named, logged only when the remote ref now equals it, so a foreign
  push after it is never absorbed and a no-op push logs nothing) and every successful `gh pr merge`
  (`old` the remote base branch before, `new` the PR's merge commit, only when it is MERGED and the
  base branch equals it); `repo` is the main checkout (`dirname` of the common git dir, so linked
  worktrees match), `--show-toplevel` only as a fallback. Only a push spelled as its own shell
  command is logged. A lane's bash call that runs `git push` or `gh pr merge` inside an
  interpreter's code or stdin script, a git alias's shell body or unparseable text is refused, as is
  any push through `watch_process`; an undetected one (a script file, a task runner) is unlogged and
  the audit reports it UNGRANTED; `standing.md`;
  `returns/<runId>.md`; `worktrees/l<32 hex>/`; `compaction-cache.jsonl` (see "Native compaction");
  `root-recovery.jsonl` and `incidents/` (see
  "Automatic root recovery"). The lane binding carries optional `runDir`.
- **Idle-parent wake (pi-subagents 0.91.0):** a turn-starting notice to an idle root is sent as
  `sendMessage(notice, { triggerTurn: true })` (`src/shared/parent-wake.js`), which pi runs as a
  custom-message run: `before_agent_start` with `messageType: "custom"`, then the notice's own
  `message_start` / `message_end`. No `input` event and no user-role wake text exist (0.80.0 removed
  `PARENT_WAKE_TEXT`). While another extension holds the shared `Symbol.for("pi.idle-wake.v1")`
  reservation for the session, or the parent is held, the notice is appended with
  `triggerTurn: false` and no extension message events. In the model request only, pi-subagents wraps every
  pi-subagents message in `<pi_subagents_notice type=... origin="automated message from the
  pi-subagents extension, not typed by the user">`; the stored message is unchanged. From 0.83.0 the
  wrapper runs in a `context_with_system` hook. pi 1.12.0 runs every `context` hook, then every
  `context_with_system` hook in extension load order (`dist/core/extensions/runner.js` `emitContext`),
  and loads `--extension` paths before package extensions, so loop-state's own `context_with_system`
  pass, launched with `--extension`, sees the notice unwrapped. A test that reads the request must read what the provider receives
  (`LOOP_PI_FAUX_REQUEST_LOG` in `test-support/faux-extension.ts`), not a `context_with_system`
  observer: pi runs `--extension` paths before package extensions, so an observer runs before the
  wrapper. A busy root still gets the notice as a steer with message events. So:
  loop-continuation counts a run any `SUBAGENT_WAKE_TYPES` notice starts (and a `subagent-notify`
  `message_start`) as the push that resets the nudge chain; loop-guard's root counts the same run as
  a wake for its status-polling rule; `isParentWake` still accepts the 0.76.1 to 0.79.x wake texts
  for a root on an older home; `wake.test.ts` pins the wake shape and the type list against the
  installed package. loop-guard releases a run for `watch_process` on `subagent:async-complete`,
  never on a notify message; and the lane caps its own return (below).
  pi-subagents 0.91.0 holds the parent after an aborted interactive turn unless pi-subagents tracked
  the abort as compaction. Manual compaction of an idle parent does not itself start a turn. A hold
  lasts until the next `agent_start`: while held, a completion starts no turn and ends with
  "The user stopped the parent turn ... do not resume the stopped task unless asked". It cannot tell
  an operator Esc from loop-pi's request-ceiling abort. loop-state
  (`loop-state/harness-hold.ts`) opens a window at `loop-recovery:request-timeout`, closes it at
  the next `agent_start`, persists it as `loop-pi-harness-hold`
  entries, and in its request hook replaces that line in held notices timestamped inside a window
  with a neutral loop-pi line. An operator Esc keeps the package's text. No wake is restored: after a
  continuing incident the incident's own turn clears the hold, and after a recovery stop the root
  waits for the owner, as the recovery notice already says.
  - **No window for an owner abort.** The ceiling timer emits its abort marker only while
    `ctx.signal` is not already aborted. An owner Esc in the same run (a race
    of milliseconds) is the owner's stop: it opens no window and its held notices keep the package's text.
  - **Compaction.** pi 1.12.0 runs the request hooks (`context`, `context_with_system`) only on the agent loop's request path
    (`core/sdk.js` `transformContext` is the single caller of `emitContext`). Native compaction, manual
    and automatic, summarises the stored messages from `prepareCompaction` and never passes through it.
    loop-state therefore rewrites the same held notices in the `session_before_compact` preparation
    (`messagesToSummarize`, `turnPrefixMessages`), replacing the lists in place with rewritten copies;
    the stored messages are untouched. `harness-hold.test.ts` pins pi's callers of `emitContext`.
    A summary written before this rewrite existed keeps whatever it already said.
  - **`/reload` in an aborted run.** A `/reload` while an aborted run is still finishing closes the
    window (the `session_start` replay closes any open window) before `agent_end` re-sets
    pi-subagents' hold. That abort's held notices then keep the package's owner-stop text. This is the
    safe direction: the root reads a stop that may not have been the owner's, never the reverse.
- **Completion reminders (pi-subagents 0.91.0):** when a completion-woken turn ends with no tool call
  and no text, pi-subagents' own `agent_before_settle` handler appends a
  `subagent-completion-unanswered` reminder and continues the run once; if that turn is silent too it
  appends a terminal `subagent-completion-unhandled` notice without continuing
  (`src/runs/background/notify.js` `handleBeforeSettle`). Neither is a push. The package skips a
  settle that an earlier handler already continues, and loop-continuation skips its nudge when
  `continue` is already set, so one silent turn never gets both; after the terminal notice the nudge
  chain still applies.
- **Subagent `options` and split tools (pi-subagents 0.91.0):** `subagent` and `subagent_resume`
  carry advanced fields inside `options`, which the package validates and flattens inside its execute.
  Every loop-pi `tool_call` reader reads the merged view from `loop-guard/subagent-view.ts`; a call,
  or a present `options`, that is not a plain object is refused by the root guard. A field loop-pi
  rewrites (`extensionBindings`, `lane`, `requireLauncher`) is removed from `options` and set once at
  the top level; lane-worktrees refuses a `lane` given in both places with different values. For
  `subagent_steer` (which lowers `{ action: "steer", ...params }` with no `options` property),
  `disableSteeringRecovery` sets top-level `steeringRecovery = false` (keeping `options.steeringRecovery = false`
  for legacy `subagent` `action: "steer"` calls). With recovery on, a steer that misses the package's
  3 s acknowledgement interrupts the child and waits 15 s for the pause (upstream issue 2956).
  `subagent_stop` requires a non-empty `ids` array of explicit run ids; `subagent_resume` and
  `subagent_steer` require an explicit non-empty `id`; `subagent_reply` requires an explicit
  non-empty `replyTo`. All 56 seams in this document were audited against `@earendil-works/pi-coding-agent`
  1.12.0 and `pi-subagents` 0.91.0; seams not calling out a 0.91.0/1.12.0 change above carry no
  runtime contract change.
  `resume` reads `id ?? runId` (`async-resume.js` `assertRunId`). The guard preserves those
  precedence rules (`rules.ts` `controlTargetBlock`). `stop`, `steer` and `resume` also accept
  `dir`. `options.script`, `workflowScript` and `workflowScriptPath` are refused under every
  action except `validate`, which launches nothing and is not counted as a run.
  With it off the message stays queued for the child's next boundary and nothing is interrupted.
- **Return cap** (lane: loop-guard's lane entry at the child's assistant `message_end`; root:
  loop-state at `message_end`, plus the request hook for already-stored messages).
  - Lane: the last non-empty text part of an assistant message with no tool call and no error (the
    part pi-subagents' `getFinalOutput` returns) over 14,336 bytes becomes up to its first 4,096 bytes, an
    omission line naming `<run dir>/returns/lane-<lane id or session id>-<sha16>.md` (the full
    text), the last `lane-return` block if not wholly kept in the head or tail, and up to its last
    6,144 bytes. It is
    replaced in place without its text signature; other parts are untouched. With no run dir it is
    left whole. Every child that loads the lane entry is capped, foreground children included, and
    the lane's own session keeps only the capped text. A lane's output, its async-complete payload
    and pi-subagents' saved output file are therefore the capped text: the `return` event is parsed
    from it, and the full text is behind the lane's omission line.
  - Root: a `subagent-notify` message over 16,384 bytes becomes up to its first 6,144 bytes, an
    omission line naming the full copy, up to its last 8,192 bytes and the last `lane-return` block
    if not wholly kept in the head or tail. With no run dir it is left uncapped. The full copy is pi-subagents' saved output only when its structured completion (the
    async-complete payload's single result `savedOutputPath`) matches the notify's sole valid
    `details.runs[].runId`. Absent structured runs, the notify's last `Retention-managed async
    directory:` line supplies the legacy identity and directory check. A reference-only marker
    on the first line may name the copy; a path in the return body is never used. Batched or
    malformed structured identities never select one child's file, including that marker: retain
    the whole notify in a hash-named copy. Otherwise the fallback is `returns/<runId>.md`.
  - Either cap: the head ends before the earliest `lane-return` opener with no closing fence
    inside the kept head, including earlier blocks and incomplete opener header lines. A protected
    block wholly inside the head is not appended again. Head and tail are UTF-8-safe maxima, not
    guaranteed lengths: reserve the last complete block's byte length, the marker's byte length
    computed with the full input byte count, and three newline bytes before allocating the head,
    then the tail from the remaining budget. Every non-null capped result stays within its cap,
    including the protected block and marker. A cut is supported when that reserve fits the cap
    and the real consumer, `loop-state/core.ts` `parseLaneReturn`, preserves its exact outcome
    before and after the cut. For example a usable 12 KiB last block fits the lane cap with a full-copy
    path of up to 1,024 UTF-8 bytes (and an input byte count of up to 16 decimal digits). If the
    block or marker cannot fit, or the cut changes the parser outcome, leave the text whole
    rather than truncate the structured return, promote a stale success or lose the full-copy
    reference. In particular, the last fenced block can be malformed or otherwise unusable;
    protecting it alone must not hide an earlier latest usable failed return. Both cap boundaries
    preserve that failure exactly by declining an unsafe cut, and still retain the full copy.
    These deterministic oversized/unsafe-cut fallbacks, like a missing run dir, do not promise
    the byte cap. Malformed or annotated trailing fences that change neither outcome may still cap.
  - Root preview (pi-subagents 0.91.0): the notify itself keeps only the first 2,000 characters of
    each child's output inline (cut at a line end), then `…` and `Full output: <path> (<size>,
    <lines>). Read it if needed.`, where the path is the saved output or the run's artifact file
    (`src/runs/shared/single-output.js` `capInlineOutput`). Output is left whole only when it is
    short or no readable file holds it. A capped lane return therefore reaches the root as that
    preview; the lane's omission line, and so the path of the full text, is inside the pointed-at
    file. The async-complete payload is not previewed, so the `return` event still parses the
    lane's whole (lane-capped) output.
  - Block first: because the root model sees only that preview, every lane's final message puts its
    one `lane-return` block first and at most a few lines of prose after it (home agent files). The
    parser takes the last, here the only, block, and both caps keep a block at the start in the
    head.
  - Limit: a notify appended without a turn (the parent held) reaches no
    root extension at `message_end`, and pi-subagents batches completions that finish together into
    one notify, which is stored at the sum of their previews. The request hook still caps what the
    model sees.
  - Pending replay: pi-subagents (since its 0.79.2) records a wake that never started as a
    `subagent-notify-pending` entry at shutdown and replays it at the next start until a stored
    `subagent-notify` has identical content (`notify.js` `unreplayedPendingNotices`). loop-state
    therefore stores a replay of a pending entry whole; the request hook caps it in the model
    request and `session_before_compact` caps it in native compaction's input (`messagesToSummarize`,
    `turnPrefixMessages`). Capping it in storage would make it replay at every restart.
## Automated notice marker

pi sends a custom message to the model as a plain user message. In the root's model request,
loop-state's request hook wraps every loop-pi notice type in `LOOP_PI_NOTICE_TYPES`
(`loop-state/notice-marker.ts`) as
`<loop_pi_notice type="<customType>" origin="automated message from the loop-pi harness, not typed by
the user">`, newline, the content, newline, `</loop_pi_notice>`; a parts array gains a text part on
each side. It runs after the return cap and the harness-hold rewrite, which read the notices' own text,
and matches pi-subagents 0.91.0's `<pi_subagents_notice>` shape, which pi-subagents applies later, in
its `context_with_system` hook. The marker depends only on the
message, so cached prefixes stay valid; the stored message, the chat view and the messages pi hands to
compaction are unchanged ("Native compaction" says how its request carries them). Lanes do not load loop-state and are not marked.

The request hook is `context_with_system`, not `context`. When a `context` handler returns a changed
list, pi 1.12.0 replaces every system message with one new leading message holding the current prompt
(`runner.js` `restoreSystemMessages`). pi-subagents updates its `advertised_subagents` prompt section
several times a session and pi records each update as a mid-conversation system message, so a
`context` rewrite would change the request from its first token at each update and miss the whole
prompt cache on models with `supportsMidConvoSystemMessages` (the gpt-6 catalogue entries). loop-state
rewrites only custom messages and passes system messages through; `system-delta-e2e.test.ts` proves a
section update stays in place after a marked notice. pi-subagents made the same move in its 0.83.0 release. `notice-marker.test.ts` fails when a
source sends a `loop-*` custom message type the set does not name.

## Closeout and root fences

- **Closeout counting** (seam S2, `loop-continuation/report-status.ts`; loop-wait and loop-continuation
  ask it through `reportStatus`/`reportCounts`, and the `agent_before_settle` and settle paths treat
  a counted closeout as the end of the run). This was a frozen v3 seam; the landing-ledger rule below
  is a deliberate, additive change to it, and a charter that does not say `protocol: v4` is still
  judged by the v3 rules alone.
  - For a named run folder, the closeout is a regular file written after launch. Its first line is
    `# Closeout: <repo> <run folder name>` and its second line is `protocol: <launched version>`.
    Only v5, v5.5 and v5.6 count, including after a restart. The sibling `AUTHORITY.md` must be a
    readable regular file with no symlink. Its first line is `# Authority: <repo> <run folder name>`
    and its second line is the same protocol line. Both titles must name the launched folder
    and the same non-empty repository token. Only v5 may omit the authority file.
  - For a charter, the closeout is a regular file (not a link) written after the launch. Line 1
    is `# Closeout: <repo> loop<N> · Charter: <64 hex>` with the launch's loop number, and each of
    `## Landed`, `## Parked`, `## For ratification` and `## Notes` is a line of its own.
  - v4 ledger rule, applied only after those pass. From the closeout's path by the contract's file
    naming (`<dir>/closeout-<name>-loop<N>.md`): the run directory is `<dir>/loop<N>/` (the contract
    run directory, never `$LOOP_PI_RUN_DIR`) and the charter is the last regular file by name of
    `<dir>/charter-*-loop<N>.md`. The rule applies when the charter's header (`key: value` lines
    before its first `## ` heading, outside code fences, the first line of each key winning, the
    first token compared with quotes removed and case folded) says `protocol: v4` and does not say
    `loop-land: off`. A closeout name with no loop number, no charter or an unreadable one means the
    v3 rules.
  - The ledger is `<run dir>/landings.jsonl`, one JSON object per line, appended by the landing tool.
    Keys read: `event` (`ready`, `refused`, `merged`, `verified`, `abandoned`, `closeout-check` or
    `error`), `ts`, `pr` (a plain JSON integer, else the landing is keyed by the first 12 characters
    of `head`), `outcome` (`ok` on a `closeout-check`), and `main` (`green`, `red`, `unread`) and
    `deploy` (`synced`, `failed`, `unread`, `n/a`) on `verified`. The closeout does not count when
    the ledger is missing, is not a regular file, is larger than 16 MiB or is not UTF-8 (unreadable),
    or has a line that is not a JSON object with a known event and a readable `ts`, a landing event
    with neither a usable `pr` nor `head`, a landing event whose integer `pr` is outside the safe
    integer range, or a `verified` event with an invalid `main` or `deploy`. A landing that was
    merged is settled only by a `verified` event after its last `merged`, whatever event follows,
    and that latest `verified` must not have main or the deploy `unread`; a landing never merged
    blocks only when its last event is `ready`, and a `verified` with `unread` on such a landing
    blocks nothing. The closeout also does not count when there is no `closeout-check`, the last one
    is not `ok`, or it comes before the last `merged` event or carries an older `ts`. A ledger with
    no landing events and an `ok` check counts. An `error` event changes no landing's state, and
    main `red` or a deploy `failed` does not block.
  - Reading is bounded (a 16 MiB ledger, a 1 MiB charter header) and never blocks on a special file.
    The re-prompt chain is unchanged: after the third idle nudge the stop is released with the
    `loop-continuation-chain-exhausted` incident and the run has no counting closeout.
  - The Claude Code and Codex stop hook applies the same rule from the same files; the two
    implementations must stay in step.
- **Closeout**: `/loop-closeout` (loop-wait) emits `pi.events.emit("loop-closeout", {lines, pending})`
  after its sweep and waits for the registered worktree cleanup before returning. With historical
  protocol evidence, loop-continuation runs
  `loop-pi-audit closeout --run-dir <rd> --push-log <rd>/push-log.jsonl` plus, for a root armed with a
  charter, `--charter <path> --charter-sha256 <digest frozen at arm>` (`rootContext.goalPath` and
  `goalSha256`); lane-worktrees adds its sweep, and the root gets one `loop-closeout-audit` custom message (a push
  that resets the nudge chain).
- **Incidents**: `incidents/root/<sid>-<UTC>-context-overflow.json`
  `{v, session, class: loop-root-context-overflow, at, home, cwd, live_runs, detail}`, once per
  overflow episode while a lane is live. `loopPi.onIncident` (argv list, `{file}` replaced) runs
  detached for root incidents; failures are ignored.
- **Lane worktrees** (`lane-worktrees/`): the root uses `LOOP_PI_RUN_DIR` for retention, including
  runs without the historical `loop-pi-proto` marker. Named single-agent `subagent` launches requesting
  `isolation: "worktree"` or `worktree: true` with `Landing: returns candidate`, `returns diagnosis` (a
  read-only diagnosis lane), `pushes branch` or `lands-after-green` use root-owned retention. Allocation binds the retained cwd and explicitly
  sets `worktree: false` to suppress native package allocation. Before a fresh retained allocation,
  `baseRef: origin/<branch>` (or `refs/remotes/origin/<branch>`) fetches that branch and pins the
  resulting commit. A full commit ID is resolved locally or fetched by ID from `origin`, then
  removed from the native tool input because pi-subagents accepts only named refs. `HEAD` and
  other named refs resolve locally; use an explicit origin branch or full ID for a remote base.
  A failed fetch or unresolved base refuses before allocating a worktree or branch, with no
  fallback to stale tracking refs. Existing retained allocations and resumes keep their base.
  A launch reusing a verified retained allocation consumes a full commit ID only if it matches
  the recorded base, including when the launch names a cwd inside that allocation. A different
  full ID is refused, not treated as a request to rebase.
  In the child, `loop-wait/lane.ts` registers a status advisory at the completed settle boundary.
  A parsed return with a missing or unknown status gets one continuation asking for a restatement
  per lane session. The advisory does not rewrite the report, enforce `followups` or retry again.
  Missing or unparseable blocks still use the existing root recovery. Valid statuses are
  `complete`, `candidate` (proof owed), `partial` (list unfinished work), `blocked` and `failed`.
  The return journal keeps `candidate` distinct and does not re-admit it for implementation.
  Every return keeps the worktree and branch. For repairs, the owning session calls
  `subagent_resume({id: "<latest run id>", message: "<repair brief path>"})`.
  This continues the original child session in that cwd and yields a new run id.
  State records each run's relative cwd. Resume (including after reload or managed session resume
  in a new launcher run directory) requires a unique run match, verified ownership and confinement
  of the original allocation, and a directory-only, symlink-free walk of that cwd inside the
  worktree. Missing cwd evidence or an ambiguous prefix refuses resume. Each managed run directory
  records `<run dir>/session-owner.json` (`{v: 1, sessionId, runRoot}`, regular file, mode 0600,
  never a symlink) and the session branch records `loop-pi-run-lineage` entries
  (`{v: 1, sessionId, runRoot, rootId}`). When a non-forked managed session resumes in a new
  launcher run directory (including after an intervening `--plain` resume), a prior run directory
  is accepted only when both run roots are canonical non-symlink direct children of the same
  canonical non-symlink runs parent directory, `rootId` matches if recorded, and
  `session-owner.json` (opened with `O_NOFOLLOW`) matches the current `sessionId` and `runRoot`
  (or, for a pre-existing run directory with no `session-owner.json`, the allocation path and branch
  match its opaque `lanePath`/`laneBranch` derivation and the target run's native `status.json` is
  owned by this session). Retained allocations verified under such a prior run root (including
  cross-repository candidates committed without a patch) are rebound for resume, retained-cwd
  relaunch, and closeout/release cleanup; unrelated paths, symlinks, mismatched ownership, and
  inherited allocations in forked sessions stay refused (a forked session may still allocate,
  verify and clean up its own new worktrees). Verified prior run directories also preserve audit continuity
  into the new launcher run directory without modifying the prior directory: `audit-before.json`
  keeps the earliest baseline per repository, `protocol: 2` and the first frozen `release_grants`, `loop-pi-proto` is restored when
  present earlier, and `push-log.jsonl` lines are carried forward in chronological order without
  duplication.
  When the original allocation cannot be verified (ownership or confinement unknown), it is never
  reused, repaired or removed: it stays recorded as kept unknown under `<lane>~unverified-<id>`.
  If the lane's candidate patch exists at `<run dir>/<lane>/candidate.patch` (a regular file, no
  link) and the allocation base was recorded, a fresh allocation is made from that base, the patch
  is applied with `git apply --binary`, and the resume is refused with a reason naming the new
  worktree: a resumed session cannot change its cwd, so the root launches the lane again with its
  brief and that `cwd`. A later resume of the old run names the same worktree. With no patch, no
  recorded base or a patch that does not apply, nothing is rebuilt and the resume is refused.
  The fresh allocation is recorded under `<lane>~rebuild-<id>` before `git worktree add`, and
  moves to the lane's key only once it is set up. A failed rebuild is rolled back; one that cannot
  be (a hook left it dirty, say) stays recorded under that key as kept dirty or kept unknown, so
  closeout reports it, and later resumes of the lane are refused, naming it, instead of rebuilding
  again. Once its path is gone and git lists neither that path nor its branch in any worktree, the
  next resume drops the record, deletes the branch only if still at its base, and rebuilds.
  At explicit `/loop-closeout` the root sweeps its clean terminal trees. Historical runs also
  release on root `land` or `park` events. Quit and reload retain candidates. Live, unknown and dirty trees remain
  kept. Branch/path components use neutral stable opaque run/lane identifiers, not brief text,
  tracker IDs or private labels; extension state keeps the original lane-to-allocation mapping.
  Gitdir pointers become equivalent relative targets after canonical target and HEAD verification.
  The allocation marker is `<common-git-dir>/worktrees/<id>/loop-pi-allocation`.
  Failed launches undo only their own allocation and delete its branch only if it still points to
  the recorded allocation base. After session start, earlier runs remain live
  until their async `status.json` is terminal; absent status keeps them. Merged branches may be
  removed on authorised release, unmerged branches retained. State entries: `lane-worktrees-state` holds the
  whole state (`trees`, `lastSeq`, `retiredRuns`, `nativeNames`) and is the only shape older sessions have;
  `lane-worktrees-state-delta` holds only the keys changed since the previous entry (`set`: per collection
  `[key, value]` pairs; `del`: per collection removed keys; collections `trees` by lane, `nativeNames` by key,
  `retiredRuns` by run id, `lastSeq` under the empty key). `lane-patches-state` and
  `lane-patches-state-delta` (collection `runs` by run id) work the same way. Entries are folded in branch
  order: a full entry replaces everything, a delta changes keys, and an unknown collection or malformed part is
  skipped. A full entry is written first after a session start or a switch of branch, and again whenever the
  deltas since the last one outgrow it, so the bytes written grow with the number of changes, not with its
  square. A write that fails leaves the baseline alone, so the next one carries its change; a cut after any
  entry restores the state as of that entry. A reader that predates the delta types ignores them and restores
  from the last full entry.
  With a run directory, a new governed (header-parsed) single-agent launch of `worker`, `composer`, `senior` or
  `senior-escalation` is refused unless it is retained: `worktree: true` (or `isolation: "worktree"`,
  with no conflicting `worktree: false` or other isolation) together with a parseable `Landing:` line,
  or an explicit `cwd` that is, or is inside, the tree retained for that lane id and task (checked first;
  it takes the single-flight, allocation-ownership and confinement checks of a resume, is refused while
  that lane has a live or pending run, and has `isolation` replaced by `worktree: false` so the package
  allocates nothing; its run and relative cwd are recorded like any retained run). The refusal
  says to add `worktree: true` and one of the accepted `Landing:` lines, names the brief's own line when it
  has words after the form, and is evaluated before the
  conflicting-shape and shared-cwd passes below, so those shapes no longer reach native allocation
  for implementation agents. A brief whose header `parseBrief` cannot read is refused for those agents
  only when the launch asks for its own worktree (`worktree: true` or `isolation: "worktree"`, top level
  or in `options`), since the package would delete that tree on return; the refusal gives the exact header
  form and allocates nothing. It does not depend on the `loop-pi-proto` marker. `scout` and `reviewer`
  launches, implementation briefs with no readable header and no worktree of their own, workflows and
  multi-agent shapes, `action` calls (resume, status, ...) and sessions without a run directory are not
  subject to either refusal.
  Accepted `Landing:` lines are `returns candidate`, `returns diagnosis`, `pushes branch <name>` and
  `lands-after-green`, each alone on its line: words after a form are refused, and the refusal prints all
  four. Every refusal in this extension about the brief or the checkout (unretained or unreadable brief,
  unusable lane id or lane metadata, lane id already bound to another task, no repository, dirty checkout,
  unusable base or cwd) begins with the same sentence: "Not launched: the brief or checkout needs correcting.
  This is not a permission block. Fix it and relaunch the same lane." The specific reason and remedy follow.
  Refusals about lane ownership, allocation integrity and resume do not carry it, and nor do
  loop-guard's refusals.
  Governed named single-agent tool launches not intercepted for root-owned
  retention (including omitted worktree flags resolved by package defaults and missing or
  unsupported Landing) by the remaining agents (`scout`, `reviewer`) bind version-1 lane metadata with an opaque `r<32hex>l<32hex>` key derived
  from the canonical run directory and original lane/task pair. Explicit shared-cwd requests,
  workflows, conflicting shapes and RPC launches keep their existing handling. Existing lane
  fields are preserved; malformed lane version/key is refused before naming is changed, and
  the package still validates all other fields. The original brief, task identity and guard-owned
  `extensionBindings` are unchanged. Every launch this hook accepts and rewrites (a new or
  relaunched retained allocation, a launch into a retained cwd, or native lane metadata) without a
  top-level or `options` `label` gets `label: <lane id>` (pi-subagents 0.91.0), so the run's
  session, status row and `subagent:async-started` description carry the lane name. The task id
  never goes into the label, as it never goes into the key. The label never names a worktree or
  branch: retained launches run with `worktree: false`, and on the native path the package names
  worktrees from `params.lane?.key ?? params.workflowKey` (`subagent-executor.js`,
  `async-execution.js`); the label is only a fallback after `lane.key` (`subagent-runner.js`). Refused, shared-cwd and untouched launches, and `subagent_resume`, get no
  label. Optional `nativeNames [{key,lane,task,runs}]` in
  `lane-worktrees-state` records native launch and tool-resume run correlations when results provide
  a run id; multiple naming-identity prefix matches refuse, while package validation remains
  authoritative for target resolution, ownership and revival. This map is best-effort correlation,
  not allocation or cleanup authority: it neither rewrites old refs nor changes package cleanup
  or guarantees native resumability. Existing root-owned retained-worktree release rules are unchanged.
  Durable patch retention is separate: `lane-patches-state` correlates named single-agent tool
  and package RPC runs. Lifecycle completion, startup reconciliation and shutdown copy patch
  bytes into `<run-dir>/lane-patches/<sha256(run-id)>/` outside the package's prunable async tree.
  Content-addressed blobs and a locked, fsynced manifest preserve versions and exact lane/run/task
  identity. Capture rejects symlink/conflicting authority and warns on journal failure without
  skipping byte capture. Package retention prunes resumable run directories after 90 days and
  other eligible runs after 30 days; `lane-patches` remains the durable record.
  `lane-worktrees:patch-decision` is a trusted extension-bus event with exact `runId` and
  `decision: landed|rejected`; matching recorded content hashes are required before any future
  cleanup is permitted. Task-only land/accept, child completion, park and closeout never change
  disposition. No automatic root decision producer or durable cleanup caller is enabled:
  missing decisions conservatively retain copies indefinitely. This does not retain workflows
  or multi-agent launches, restore already-pruned bytes, or change retained-worktree release.
- **Scratch register and teardown** (`lane-worktrees/teardown.ts`, root only): tool
  `scratch_register(path, kind: worktree|gate|cache, keep?, disposable?)` records a scratch path the
  root created. The path must exist and is canonicalised with the native realpath. Refused: `/`; a
  path containing home, the agent dir, the session cwd or the run dir; anything inside the run dir
  (also checked by dev/ino ancestry); a main working tree or standalone repository; a plain
  directory inside a git dir or holding tracked files. A path with a `.git` pointer file, or
  `kind: worktree`, is recorded as a linked worktree (with its common dir), anything else as a
  plain dir; `disposable` applies only to a plain dir. Registering again changes `keep` or
  `disposable`.
  - Ledger `<run dir>/scratch-ledger.jsonl`: append-only, fsynced, opened without following links,
    one line per registration `{v: 1, at, path, kind, type: "worktree"|"dir", keep, disposable,
    dev, ino, commonDir?}`. The last registration of a path wins. A malformed line is ignored with a
    receipt warning; an unreadable ledger removes nothing.
  - Teardown runs on `loop-closeout` after the unchanged lane-worktrees sweep, and the closeout line
    gains `; teardown removed N, kept M, absent K (receipt <path>)`. Ledger entries are decided
    deepest first, and a path holding another registered or lane-worktrees path that is not removed
    is kept. A registered worktree is removed only when it is still the registered directory
    (dev/ino, no link) of the same repository, not locked, `git status --porcelain
    --untracked-files=all` is empty, it holds no ignored content outside `node_modules` (else kept
    with `ignored content present` and up to 20 paths in `ignored`), and HEAD is an ancestor of
    `refs/remotes/origin/HEAD` (unset: kept). It is rechecked, then removed with `git --git-dir
    <common> worktree remove <path>`, never `--force`. A plain dir is removed only when registered
    `disposable: true` without `keep`: renamed aside, proved to be the registered directory with no
    `.git` and no other filesystem beneath, then removed; on a mismatch it is renamed back.
  - Receipt `<run dir>/teardown.json`: `{v: 1, at, runDir, ledger, counts: {removed, kept,
    absent}, entries: [{path, source: ledger|lane-worktrees|discovered, kind?, outcome:
    removed|kept|absent, reason, ignored?}], warnings}`, written through a temp file and rename and
    rewritten at each closeout. A registered directory no longer at its registered path is
    searched for by dev/ino beneath the disposable roots (not following links, bounded to 10,000
    directories and 100,000 entries) before anything is removed. Found: it is kept and reported at
    its new location with `moved from <path>`, and every directory holding it is kept. Nothing at
    the registered path and not found: `absent`, with its identity still fencing every removal.
    Teardown fails before any removal and writes no receipt when the registered path holds
    something else and the identity is not found, when two ledger paths record one dev/ino, or when
    the search budget runs out. Linked worktrees of the registered repositories and the session
    repository that nobody registered are listed with source `discovered` and never touched.
- **loop-guard, root**: refuses `loop-state` with `--by ext|daemon`, a `by=` field other
  than `root`, `--run-dir`, a stdin `by` field or an `append` event on stdin from a file (`< file`),
  edit/write into the run dir, `~/repos/agent-docs/authority/` or the planner's
  `codex/charter-*` and `codex/launch-*` (exact for edit/write, best effort for bash), a second `subagent` status for the same target with no wake since (a return,
  `loop-watch`, `loop-wake`, input, session start or compaction), and `bash` timeouts over 900 s.
  **Lanes**: authority writes and `gh pr merge`.
- **loop-state**: `land` is `after-green` only (legacy `pre-green` lines still check and digest);
  `revert` by root with `reason=root-decision`; `park needs=budget`; `close reason=budget` needs a
  `compaction-failed` or `quota-exhausted` fact; judgements up to 4 KB; one `open` per log.
- **loop-pi-audit**: under retained marker evidence a default-branch move is accounted for only when every commit in
  `before..after` lies in a push-log `old..new` range for that repo and ref or touches only
  `backlog/`; commit metadata grants nothing. Two more commits are accounted for: one whose
  final message paragraph carries a `Claude-Session:` trailer and that a logged `actor: root` push
  was made on top of (FOREIGN: reported, not a violation, never a grant; both facts are required) and, where the charter's `authority:` names release-please for the repository, a
  release-please merge, its version tag, its release and the deletion of its `release-please--*`
  branch (GRANTED; a charter that no longer hashes to its arm-time digest grants nothing). A run
  folder's `AUTHORITY.md` grants the same flow, with or without marker evidence, by one
  `Release: owner/repo` line per github.com repository. Loop-continuation freezes those lines when the
  launch arms, or after the tool call that creates the file, through
  `loop-pi-audit freeze-grants --run-dir <rd> <AUTHORITY.md>`, which writes `release_grants`
  `{authority, sha256}` into `audit-before.json` once. Lines that changed since then grant nothing. Every other added, moved or deleted ref, tag or
  release fails the audit (but see the publication ledger below), except `refs/pull/*` and bot-owned refs (foreign: any change to a
  `renovate/*` branch, a `release-please--*` branch added or moved, and a new release-candidate tag
  such as `v1.2.3-rc.4`, its local tag and its release). Another snapshotted remote whose
  unchanged URL is byte-identical to the canonical repository's (no scheme, user, host-case or
  path normalisation) receives only that canonical's exact `actor: root` `old..new` ranges. Only absolute
  URLs qualify (`scheme://`, scp-like `host:path`, absolute local path); a relative URL such as
  `../up.git` never transfers. A push the log
  never saw (watcher, subprocess, script) is UNGRANTED; author, committer and current SHA are never
  backfilled. Refusing such pushes before mutation in loop-guard was deliberately not chosen.
  When the push log file does not exist and the run dir holds the publication ledger
  `published.jsonl`, with or without marker evidence, the one-parent merge commit of a pull request
  GitHub shows as merged into that branch is also accounted for (GRANTED if listed, FOREIGN if not);
  the README's "Closeout audit" section has the matching rule.

## Declared heavy gates

Only explicit `- gate: <name> | <exact command>` lines under LOOP.md's `## Mutexes` declare heavy gates. Names are case-sensitive ASCII identifiers (`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`); the command is the remainder after the first `|`, with surrounding whitespace removed. Names and commands must be unique. Ordinary mutex prose remains advisory; entries outside this section and fenced examples are not gates. Malformed explicit entries fail closed.

Run a declared gate as `loop-gate-lock <name>` on a shell-running tool. Both loop-guard entries accept these forms around the wrapper and nothing else: `&&` steps before it that are `cd <dir>` (the directory must resolve, through symlinks, into the checkout holding the tool's cwd, never a nested or other checkout) or `export NAME=value`; `NAME=value`, `env NAME=value` and `timeout [--foreground|--preserve-status|-v|-s SIG|-k DUR] DUR` prefixes; a trailing `2>&1`; and pipes to `tail` (`-N`, `-n N`, `--lines=N`). `tee` is not accepted: the gate's output comes back through the tool, and a write channel is not worth its path cases. A `cd` into `.git` is refused. One parser decides detection, the hook view and binding; more prefix words than the wrapper stripper handles are refused. Variables that change the checkout, shell startup, loader, interpreter or loop control (`GIT_*`, `LOOP_PI_*`, `BASH_ENV`, `ENV`, `PATH`, `HOME`, `LD_*`, `DYLD_*`, `NODE_OPTIONS` and similar) are refused, as are other commands, `;`, `||`, `&`, subshells, substitutions, `$` expansions, other redirections and unparseable forms. The guard evaluates the local worktree declaration against all existing rules and shared hooks, then replaces the tool's command with the accepted form rebuilt with every word shell-quoted and the `cd` steps dropped, a pipeline run as `env -u BASH_ENV -u ENV bash -c 'set -o pipefail; ...'` (so the gate's own exit status survives `tail` whatever shell runs the tool), and guard-owned `--cwd <canonical execution cwd>` and `--sha256 <hash of the exact LOOP.md bytes>` after the gate name. The cd steps are checked so the form stays honest but never run: the wrapper runs the gate in the bound cwd whatever they say. Model-supplied binding flags are refused. The public CLI executes in that bound cwd, independently of the calling shell's cwd and Git environment; it reads LOOP.md once and refuses a digest mismatch. Outside guarded tools, the CLI's name-only form discovers the local worktree by walking canonical cwd to `.git`, not by querying Git environment variables. Binding flags must be supplied together.

Explicit `git push` and `gh pr merge` declarations, including the existing parser's recognized wrappers, aliases and interpreter forms, are refused as gates for root and lanes: the gate wrapper has no attributable remote-move audit plan. Run remote moves as separate audited bash calls. This does not expand detection to concealed task-runner/script-file behavior.

The CLI runs the declared command with `/bin/bash -c` in the approved cwd, holding a kernel `fcntl.flock` until the child finishes, forwarding termination signals, and preserving the child's exit or terminating signal. The child inherits the flock descriptor, so killing the supervisor cannot release the lock while that descriptor remains open. Lock files are never unlinked on release.

The invariant production domain is **one OS account on one machine**, across all its repositories, worktrees and pi homes. The lock directory is the OS account database's home plus `.local/state/loop-pi/gate-locks`; the file is `<sha256(name)>.lock`. HOME, TMPDIR and LOOP_PI_GATE_LOCK_DIR cannot select a different domain; there is no CLI/environment test-domain override. Every directory component is opened relative to a held fd without symlink following. Ancestors must be root/account-owned and not group/other writable; account-home and state directories must be account-owned, with gate-locks exactly 0700. Lock files must be account-owned regular files, exactly 0600, with one hard link and no symlink. Unsafe paths fail closed rather than changing permissions or provisioning other users. Gate children do not inherit LOOP_PI_RUN_DIR, LOOP_PI_REPO, LOOP_PI_GATE_LOCK_DIR, GIT_* variables, BASH_ENV or ENV.

This remains the existing honest-mistake fence, not an OS security boundary against adversarial same-account code or deliberately concealed script/task-runner commands. There is no cross-user, cross-host or network-filesystem serialization guarantee. Proving tests use real account-domain locks with unique test names; private-path validation fixtures substitute account metadata only inside unit tests.

After declaration/path validation, the CLI queues best-effort version-1 JSON timing records for
stderr with `type=loop_gate_timing`, `invocation_uid` (fresh UUID), `lock_id` (the existing SHA-256
of the stable gate name), `event=waiting|acquired|finished`, and `observed_at_ms` (UTC epoch
milliseconds). No gate name, command, cwd, environment, child output or error text is included.
`waiting` is observed and queued before the blocking flock. Delivery may lag or be dropped,
preserves FIFO order, and completion drain is bounded after flock release. `acquired` reports
monotonic `wait_ms` measured only around
flock; `finished` reports that `wait_ms`, `execution_ms` measured around child spawn/wait,
`elapsed_ms` from wait start, and the child's `returncode` (negative for a terminating signal).
These are supervisor-observed intervals, not kernel child CPU time. Missing finished records,
including supervisor SIGKILL, are incomplete observations. Timing I/O failures never alter locking,
signal forwarding, child execution or exit status; no new file, destination option or lock override
is introduced. The existing lock domain and descriptor inheritance remain unchanged.

## Root activity and watch lifecycle events

The frozen version-1 state-log bodies are `watch {op: "start" | "stop", what: string, deadline: string}` and `heartbeat {at: string}`. Existing framing (`v`, `seq`, `ts`, `by`) is unchanged; extensions append with `by=ext`. No additional event fields are introduced.

- `loop-wait:state-event` carries `{event: {ev: "watch", op, what, deadline}, reply(recorded: Promise<boolean>)}`. The loop-state root replies synchronously, before awaiting, with the append outcome. Missing reply or a false outcome leaves the event pending in the branch-local `loop-wait-state` snapshot for restart. Successful recording removes that pending event. The root wait entry drains outstanding recording on orderly shutdown. Delivery is causal per instance (`what` plus `deadline`): a pending start is retried before its stop and must be acknowledged before that stop can be sent. A missing, false or rejected acknowledgement leaves the head and every successor durable in order. A later lifecycle event or restart retries the head; unrelated instances proceed independently. A transition arriving during an in-flight attempt stays queued behind it; if that attempt fails, both remain durable for the next trigger or restart. There is no idle retry loop. A run folder's closeout names no state log, so loop-state acknowledges its events without writing them; with no launch armed they stay pending, because a later launch may name a log. Acknowledged events leave the snapshot in one write, once nothing is in flight. A start written before its acknowledgement was lost uses whole-instance exact-event deduplication before its stop is delivered. An unwritten start cannot be replayed after an acknowledged stop and falsely reopen that instance.
- `what` names an instance, not only a reusable label: `watch <id>: <label>` for processes, `wake <id>: <reason>` for timers. `deadline` is the exact ISO deadline stored by the corresponding manager. Stop reuses the start's `what` and `deadline`. This preserves the frozen schema and allows correlation and deduplication across restarts and repeated labels.
- Start is emitted by successful watch creation/timer arming (including continuation-owned and lane-deadline timers). Stop is emitted at process completion, deadline, explicit stop/cancel, closeout, orderly shutdown, and terminal reconciliation, independently of wake-message delivery/suppression. Replaying a timer start or terminal reconciliation does not append a duplicate exact event.
- Heartbeats observe root `turn_start`, root tool execution start/end, and assistant `message_end` only when a launch is armed. Session startup, timers, receipt polls, custom notifications and idle ticks are not root activity. There is no heartbeat timer. The log writer serializes and deduplicates heartbeat attempts under its append lock: first activity is recorded, then only activity at least 300 seconds after the last recorded heartbeat (including across restart, with backward clocks suppressed).
- `loop-state check` accepts new and old logs. Digests preserve legacy task/lane classification and expose new watch/heartbeat information only in logs that have these events; old digest output stays unchanged.

The protocol event table is owned by the protocol source. No authority fences, budgets, pins or model selection are changed.

## Native compaction

`extensions/native-compaction/` is installed by loop-state (root) and loop-guard/lane.ts (children). pi
still decides when to compact and what to keep. For a model on the `openai-responses` API,
`session_before_compact` sends the history pi would have summarised with a trailing
`{type: "compaction_trigger"}` item, and OpenAI answers with one encrypted `compaction` item. A message just
before the trigger says what must survive: without it, checkpoints recalled fewer ids and reasons than a
text summary and stated more of them wrongly.

- **Request.** It reuses the last agent request's instructions, tools, effort and cache key, and takes
  the speed tier of its role (`speed/tier.ts`), because requests through `ctx.modelRegistry` never reach
  `before_provider_request`. In the root it runs after the return cap and harness-hold rewrites.
- **Same bytes.** The prompt cache matches from the first token, so the history goes out as the last agent
  request sent it. pi hands compaction the stored messages, which differ from that request in three ways: no
  notice wrappers, no tool declarations (a grammar tool call becomes a `function_call`) and no prompt
  updates between messages. Each stored item is therefore matched to the item that was sent (skipping any
  consecutive user-role messages a request hook omitted), and the sent
  one is used. From the first item with no match, and after a resume with no request yet, the stored form
  is sent: the content is complete, only the cache is lost.
- **Wire parity diagnostic.** When a loop run directory (`$LOOP_PI_RUN_DIR`, or a lane's bound run dir)
  exists, each native compaction request appends one content-free version-1 JSON line to
  `<run dir>/compaction-cache.jsonl` comparing the preceding turn's captured request (`last`) against the
  compaction request sent on the wire: counts, short SHA-256 hashes, top-level differing key names, item
  type/role kinds at the first mismatch, speed tiers, `prompt_cache_key` match boolean, `usage` and
  `stopReason` (never prompt text, tool payloads, encrypted checkpoints or cache keys). Plain sessions with
  no run directory write nothing, and write failures never fail compaction.
- **Kept beside it.** As Codex does, the user's own messages (a lane's brief included) are kept word for
  word ahead of the checkpoint, newest first up to 64,000 tokens, text only. Extension notices, replies and
  tool results are not. A short notice after the checkpoint tells the model to check exact values against
  the run folder's files, then pi's recent tail follows as usual.
- **Storage.** The compaction entry's `details` is `{kind: "loop-pi-native-compaction", v: 1, model, item, retained, durationMs?}`.
  `durationMs` is the elapsed time of the request that produced the checkpoint, in whole milliseconds.
  It excludes failed compaction attempts and waits between attempts. Older checkpoints and text summaries
  have no duration. A checkpoint's `summary` is a marker, `[loop-pi native checkpoint <id>] ...`.
  Never edit the checkpoint details or marker.
- **Replay.** `before_provider_request` puts the retained messages and the item in the marker's place on every later request,
  including after a resume. It does not depend on the setting. Only OpenAI can read the checkpoint.
- **Failure.** Three attempts. A session with no checkpoint then gets a text summary as below. One that
  holds a checkpoint has the model write the checkpoint and the new history out as text; if that fails
  too the compaction is cancelled and the session is unchanged. pi's own summariser never gets the
  marker as a previous summary, because it would lose everything the checkpoint holds.
- **Text on request.** `/compact <instructions>` writes a text summary that follows the instructions.
- **Setting.** `loopPi.nativeCompaction: {enabled}`, on unless exactly `false`. Turned off, a session that
  holds a checkpoint moves back to text at its next compaction.

## Root context compaction

loop-pi adds no compaction trigger. Pi compacts a root when its context passes
`contextWindow - compaction.reserveTokens`, or on overflow. The text summary rules here apply when
"Native compaction" above did not supply a checkpoint. After each
compaction `loop-state` re-injects the state digest (`session_compact`); the append-only state log stays
authoritative for admits, dispatches, returns, parks and budgets. No authority is inferred from a
model summary. Continuation still freezes the accepted charter text, its SHA-256 and source path at arm
(`rootContext`), and close-out checks the charter against them.

pi's update prompt preserves everything in the previous summary, with no length limit. When a loop root's
(a launch with a state log, never `PI_SUBAGENT_CHILD=1`) previous summary is over 40,000 characters,
loop-state's `session_before_compact` handler runs pi's exported `compact()` itself, through
`ctx.modelRegistry.streamSimple`, with one added instruction: rewrite the whole summary in at most
40,000 characters, drop finished work and point to the run folder's files (`loop-state/summary-limit.ts`).
The limit is an instruction to the model, not a truncation. It runs after the return cap and harness-hold
rewrites, and folds a split turn's prefix into that one request. An abort cancels the compaction; any
other failure leaves it to pi's own compaction. pi records the result as extension-made
(`fromHook`), so the next compaction does not carry its read and modified file lists forward.

## Durable return artifact

The optional version-1 `return.artifact` field is an absolute nonempty path without NUL. It is extension-owned metadata from the sole native completion result, never projected from lane-authored return JSON or a notification body. Existing return fields, event framing and all twelve event schemas remain strict; readers accept only this additive optional field. The path names the complete resolved native package artifact after acceptance metadata extraction and terminal whitespace normalization. It is not the native display envelope, which appends a saved-output reference. The existing lane cap may retain an even larger original response behind its omission marker; that separate full copy and marker remain unchanged, and the package artifact is never presented as that original response. Missing or invalid native metadata leaves the field absent, never invents a path. The CLI and catalogue reader validate its type without dereferencing it. Producers must ship only after the compatible reader has been adopted.

The full-return boundary is the resolved native package artifact written by `resolveSingleOutput`,
not raw provider/session terminal text: `stripAcceptanceReport` extracts structured acceptance
metadata and removes terminal whitespace before resolution. Substantive text and internal
whitespace remain intact; the preview still points to the complete resolved artifact. This
adds no raw-byte guarantee, wrapper or package change.

## Plan usage

`extensions/plan-usage/` is a root-only extension (the installer's root extension set only; it does
nothing in a `PI_SUBAGENT_CHILD=1` process). It sets no status of its own: loop-status shows its reading
on the `plan` line of the loop panel ("Loop status line"). It answers `plan-usage:query` with the last
reading (none while off, before the first read, without a UI and after `session_shutdown`) and emits
`plan-usage:changed` `{text}` whenever the text below changes. Off by default: `loopPi.planUsage: {enabled,
minIntervalMs}`, defaults false and 300000, floor 60000; an invalid interval uses the default. With it
off no file outside settings is read and nothing is fetched.

- **Source.** pi's own `openai` ChatGPT sign-in returns no usage headers, stream events or endpoint, and
  its quota error has no reset time (it can also be a per-app cap while the plan has headroom). So
  `usage.ts` `readPlanUsage` reads the Codex CLI's auth file (`$CODEX_HOME`, else `~/.codex`,
  `auth.json`, ChatGPT sign-in) on each read and sends one `GET
  https://chatgpt.com/backend-api/wham/usage`. The access token goes only into that request: the URL is
  a constant with no override, redirects are refused, and the token is never logged, returned, refreshed
  or written. The auth file is never written.
- **Reading.** `{ok: true, at, plan, windows: [{minutes, usedPercent, resetAt}], credits, resetCredits}`
  (`at` and `resetAt` epoch ms; `credits` and `resetCredits` a number or null) or `{ok: false, reason}`
  with reason `no-auth`, `unauthorised`, `http`, `network` (also a timeout, a cancel or a refused
  redirect) or `shape`. No error text is carried. A window is named by its length, never by its
  position. A malformed window is dropped; no valid window and no credits is `shape`. The whole read is
  bounded by 10 s.
- **When.** `session_start` and `agent_settled` with a UI, at most one read per `minIntervalMs` in an
  extension instance and one in flight; there is no timer. The last reading is re-checked at each of
  those events and at `agent_start`. A read that finishes after `session_shutdown` is dropped.
- **Format.** `codex 82% wk · resets Tue 17:03 · 20.4k cr · 2 resets`; two windows, shortest first, as
  `codex 40% 5h / 82% wk` with the reset of the fuller one (local time). The panel's `plan` line is the
  same without the `codex ` prefix (`planUsageParts`). Percentages and credits are
  truncated, so 100% means used up. Credits are omitted when null or zero, resets when null or 0. A
  failed read, or one older than a window's reset when shown, is exactly `codex ?`, never an old number.
- loop-continuation calls `readPlanUsage` itself, fresh and outside this throttle, for a quota failure
  ("Automatic root recovery").

## Speed

`extensions/speed/` is a root-only extension (the installer's root extension set; it does nothing in a
`PI_SUBAGENT_CHILD=1` process) that sets the OpenAI service tier the owner chose for the root and for
the lanes. Tiers: `standard` (no `service_tier` is sent, so the provider's default applies), `fast`
(`"priority"`) and `ultrafast` (`"ultrafast"`). When either the request or the active model identifies
one without Ultrafast (`NO_ULTRAFAST` in `speed/tier.ts`: `gpt-6.3-astra`, `gpt-6.1-terra`, `gpt-6-luna`),
Ultrafast falls back to Fast, even on a resumed run. The backend answers 200 to `ultrafast` on those models
without saying it was not served, so the extension has to decide.
The owner sees the exception on selecting Ultrafast for lanes. Affected sessions warn on the first
request in a run of affected calls. The saved choice and panel still describe the requested tiers.

- **State.** `<run dir>/speed.json`, `{root, lanes, offerUntil?, noOffer?, at}`, replaced whole by rename (`speed/tier.ts`).
  The root writes it; the model cannot, as everything under the run dir outside a lane worktree is
  harness-only. A malformed or missing file reads as Standard for both. Each change is also appended to
  the session as a `loop-pi-speed` entry `{root, lanes, noOffer?}`.
- **Launch question.** At `session_start` with reason `startup`, in the terminal UI only
  (`ctx.mode === "tui"`), with a run dir and no `speed.json` yet, the root asks for its effort ("Root effort"), then the root's tier,
  then the lanes', each with a 60 s timeout; a dismissed or timed-out question is Standard. It is not
  awaited, so startup is never held up. Print, `--plain` and RPC sessions other than an Orca chat are never
  asked. A restarted root with a `speed.json` keeps it.
- **Terminal relaunch with resume.** The launcher makes a new run dir, so at a terminal `startup` without a
  `speed.json` or `effort.json` the session's last `loop-pi-speed` and `loop-pi-effort` entries are restored
  and written to it. A recorded speed asks nothing; a session with history whose effort alone is recorded is
  asked for the speeds only. An in-session `/resume` reads the run dir's files, not these entries.
- **Orca chat** (`isOrcaChat` in `loop-questions/chat.ts`). A new chat with a run dir is asked the same three
  questions through `ctx.ui.select`, with no timeout, because Orca keeps showing a dialog that pi has timed
  out. Orca cancels open dialogs when a turn ends, so a dismissed question ends the rest and leaves
  them Standard. A typed `/speed` or `/effort` also ends them. Orca draws no `notify`, status or widget, so each confirmation, usage
  error and change is also sent as a displayed `loop-pi-speed-notice` message with `triggerTurn: false`, which
  the model can read. Every reopened chat gets a new run dir, so without a `speed.json` or `effort.json` the
  session's last `loop-pi-speed` and `loop-pi-effort` entries are restored and written to it. A chat that already has messages is
  not asked. Drop the message once Orca shows `notify` (stablyai/orca pull requests 45081 and 61717).
- **`/speed [root|lanes|both] [standard|fast|ultrafast]`** (`normal` and `default` mean standard)
  changes either or both; with no arguments it asks for both, keeping a dismissed one. Without a run dir
  it sets the root only.
- **Ultrafast by model name.** On a provider the home marks `serviceTier: false`, Ultrafast replaces the
  request's `model` with the name in that entry's `ultrafast` map, and a model without one stays Standard with
  no warning. The session still records the model that was selected, so pi's own cost uses its Standard price.
  When the family's own provider is such a one, the questions and `/speed` offer Standard and Ultrafast only.
- **Ultrafast offer** (`speed/offer.ts`). Some providers serve Ultrafast at the Standard price for a while.
  `loopPi.ultrafastOffer` is `{command, intervalMs?}`: an argv, with `{agentDir}` replaced, that prints
  `{"until": <ISO time>}` while one is live and `{"until": null}` when none is. The root runs it at
  `session_start` and then every `intervalMs` (default 600000, floor 60000), but not again until a live
  offer ends. A failure, a timeout (30 s) or any other output changes nothing. Until `offerUntil` the
  root and the lanes use Ultrafast on every model with an `ultrafast` name, whatever tier was chosen, and go back
  to it by the clock. An offer never changes what an OpenAI model is sent. The launch skips the speed questions
  while one is live, and the first prompt waits up to 5 s for the first answer. `/speed` with a slower tier during
  an offer refuses it for that target (`noOffer`) for the rest of the run; `/speed <target> auto` takes it again and
  checks at once.
- **Requests.** A provider the home marks `serviceTier: false` ("Root launcher route") is sent no tier,
  whatever was chosen, native compaction requests included. The root adds its tier in `before_provider_request`. `loop-guard/lane.ts` reads
  `speed.json` from the lane's run dir (its environment's, else the one the root bound) before every
  request and adds the lanes' tier, so a change reaches running lanes at their next request. The root's
  tier never reaches a lane. A nested child with no run dir stays Standard. Pi passes each hook the
  preceding hook’s payload, so the root launcher loads speed before call-timing, and the required
  child extensions load the lane guard before call-timing. See [Recorded timing seam](#recorded-timing-seam).
- **Status.** It sets no status of its own: loop-status shows `speed <std|fast|ultra|ultra (offer)> · lanes <…>`
  on the `root` line of the loop panel. `speed:query` answers `{root, lanes}` in those short names while a
  run dir exists and there is a UI, else null; `speed:changed` is emitted on every change and at
  `session_shutdown`.
- pi prices `priority` at its Fast multiplier but has none for `ultrafast`, so pi's own session cost
  understates Ultrafast requests. The provider's response tier is what was served.

## Root effort

`extensions/speed/effort.ts` holds the root's reasoning effort: a pi thinking level (`low` to `max`, those the
model maps) or `persistent`, for which pi 1.12.0 has no level. It never reaches a lane.

- **State.** `<run dir>/effort.json`, `{effort, at}`, replaced whole by rename. At a fresh `startup` a saved
  level replaces the launcher's `--thinking`; a session with history keeps its own level. `persistent` is
  restored in both. A `/thinking` or Shift+Tab change updates the file. Starting or ending persistent also
  appends a `loop-pi-effort` entry `{effort}` to the session.
- **Launch question.** Asked before the speed questions under the same conditions and timeout. The current
  effort is listed first; a dismissed or timed-out question keeps it. A resumed session is not asked when
  the effort is restored ("Speed", terminal relaunch with resume).
- **`/effort [low|medium|high|xhigh|max|persistent]`** changes it from the next request; with no arguments it
  asks. `ultra` means `xhigh`: that is what Codex sends for Ultra on `gpt-6.3-astra`, beside its delegation
  instructions, which a loop has already.
- **Persistent.** On `gpt-6.3-astra` only. `before_provider_request` sends `reasoning.effort: "disabled"`, the
  value Codex sends for its Persistent effort on a ChatGPT sign-in, and `before_agent_start` appends
  `PERSISTENT_PROMPT` to the system prompt. Unlike Codex it states no 24-hour deadline and has no clock tool:
  the run's own protocol decides when to wait and stop. pi's level stays as it was, so `/thinking` has no
  effect until `/effort <level>`. In an Orca chat, Orca's effort setting arrives as the same level change and
  Orca then shows it as current, so there a changed level ends persistent. The public API's `reasoning.experimental.persistent` form is not used.
- **Status.** `effort:query` answers `persistent` while the active model takes it, else null; null means
  `pi.getThinkingLevel()` applies.

## Run lane ledger

For a pi root with `LOOP_PI_RUN_DIR`, loop-status is the sole writer of two atomically replaced
files in that existing run folder:

- `lanes.json`: `{at, target, live: [{lane, kind, issue, started}]}`. `at` is the snapshot time;
  `target` is `{min, max}` or null. `live` counts the root's own queued and running native lanes,
  not grandchildren. When a successful launch has a governed brief, use its lane and issue tokens;
  otherwise use the native run id and null issue. `kind` is the roster role or `subagent`.
- `lane-history.json`: `[{lane, kind, issue, status, started, ended}]`, up to the last 5000 ends
  (more than a long run reaches; the file stays under 1 MiB), oldest first. `status` is the native
  terminal state, not a landing judgement. Times in both files are UTC ISO strings. The two files are
  not one transaction. Neither contains free text,
  paths, or output. The saved native run index restores live rows on reopen. When a managed session
  resumes in a new launcher run directory, verified prior run directories carry their present
  `lane-history.json` entries forward (an explicit `[]` for zero lifetime lanes is carried forward
  only when every prior run in lineage is verified and holds a readable `lane-history.json`).
  A missing history file is kept distinct from zero lifetime lanes: a brand-new session writes `[]`,
  a resumed session whose prior history is missing or unverified leaves `lane-history.json` absent
  until a new lane ends rather than writing `[]`, and an unreadable or corrupt `lane-history.json`
  is never overwritten with `[]`.

The coordinator owns the separate input `lane-control.json`, atomically replaced with
`{target: {min, max} | null, kick?: integer}`. The bounds are non-negative safe integers, with
`min <= max`. The ledger preserves `min` for compatibility. Only `max` affects refill. Missing
or invalid input disables automatic refill. `kick` is a strictly increasing positive safe integer,
for example epoch milliseconds. Keep the target when issuing a kick. Only the latest request in
the file matters. There is no free-text input.

The root checks the control file and native state in-session (two-second poll). Once the root
has received a prompt, it can send an idle `loop-lane-refill` turn when the live count is below
`max` and the run's `status.json` reports a positive integer `runnable` count. The notice asks
the root to check eligibility live before dispatch and leave slots empty when no work qualifies.
After three automatic checks in a row with no lane started, it sends no more until a lane starts
or the owner prompts. The third says so. A fresh kick requests a queue check even without a
target or runnable count. It bypasses the fifteen-minute automatic cooldown and the three-check
limit once, does not count towards the limit, and is acknowledged in the session only when sent.
A known empty queue or full target suppresses both routes.

Busy roots defer delivery and recheck the conditions when idle. Either path requires a clean final
assistant stop on the active branch. A failed, truncated or `PAUSED:` reply blocks delivery. For a
folder launch, loop-status reads `status.json` beside the report returned by
`loop-continuation:query-launch`. Other launches use the ledger folder. As soon as `CLOSEOUT.md`
exists in either folder, both routes stop, even while the report is incomplete. A closed run or
a pending continuation resume also blocks both paths. An operator abort suspends delivery until
the owner prompts again (typed input or `loop-pi:owner-input`) and the root settles cleanly. A
blocking UI dialog (`ui_prompt_start`) pauses polls while open, except when `loop-questions:query`
reports `asyncOverlayOpen: true` so a non-blocking async question overlay never stalls refills. The refill notice is marked as harness-origin
in the model request. Orca mail remains the fallback when the hook is unavailable.

## Loop status line

`extensions/loop-status/` is a root-only extension (listed in the installer's root extension set
only; lanes never load it). It is the sole owner of the widget key `loop-status`, the loop panel,
set with `ctx.ui.setWidget` below the editor (`placement: "belowEditor"`, between the editor and pi's
footer) and removed at `session_shutdown`. It sets no footer status:
pi joins every extension status on one footer line and cuts it at the terminal width.

- The panel reads, and writes nothing to, existing seams: `loop-wait:query-timers` and
  `loop-wait:query-watchers` (the optional `deadline` of each watcher; no reply shows `timers ?` or
  `watchers ?`), the latest `loop-continuation-state` entry's `nudgeCount` against `MAX_NUDGES`, this
  session's live async runs (`subagent:async-started` / `subagent:async-complete`, counted the way
  loop-continuation counts them), and the newest `heartbeat` row in the tail of the loop-state log
  beside the launch closeout. The closeout path (`reportPath`), and `concurrency` for the slot cap, come from
  `loop-continuation:query-launch` once per launch. The loop state is `loopState` (status.ts) over
  the loop facts (`LoopFacts`), plus whether the root is in a run (`agent_start` to
  `agent_settled`). Each lane's start time is its `status.json` `startedAt`, else when its launch event
  arrived. The speed tiers come from `speed:query` and the plan usage from `plan-usage:query`.
- There is no timer. The panel is rebuilt, coalesced to one microtask, on `subagent:async-started`,
  `subagent:async-complete`, `subagent:jobs-changed` (pi-subagents 0.91.0; emitted when one of this
  session's background runs changes, checked about every 5 s and only with a UI), `session_start`,
  `agent_start`, `agent_settled`, `tool_execution_end`, `model_select`, `thinking_level_select`,
  `loop-continuation:resume-changed`, `speed:changed` and `plan-usage:changed`, so ages are as of
  that rebuild; an unchanged panel is not set again. Nothing is set without a UI. On in-session
  `/resume` (`session_start` with `reason: "resume"`), loop-status restores the resumed branch's
  last `thinking_level_change` entry when pi's startup `--thinking` flag overwrote it.
- Format (`status.ts` `formatPanel`), one labelled line each, parts joined by ` · `:
  - `loop  <state> · <N> timers · <N> watchers · next HH:MM (in <age>)`: the state is `● working`,
    `◐ waiting`, `↻ retrying at HH:MM`, `■ needs you` (armed, resting and waiting on nothing), `✓ closed`
    or `○ no loop` (no armed launch); `next` is the earliest timer or watcher deadline, if any; no
    loop-wait reply shows `timers ?` or `watchers ?`.
  - `lanes <N>/<cap> (or <N> lane(s) when no cap) · <agent> <age> ... · +<n> more · +<n> nested · $<cost> spent`:
    the oldest `MAX_NAMED_LANES` (3) lanes by name and age, then a count of the rest.
  - `root  <model> · <effort> (/effort, Shift+Tab) · model <P>% of <wall> (or model ?, or absent before the first root request) · nudge <n>/<max> ·
    hb <age> ago (or hb -) · speed <tier> · lanes <tier>` (model and effort from `ctx.model.id` and
    `effort:query`, else `pi.getThinkingLevel()`, omitted when absent; speed only when `speed:query` answers).
  - `plan  <P>% <window> / ... · resets <day HH:MM> · <credits> · <n> resets`, or `plan  codex ?`;
    the line is absent when `plan-usage:query` has nothing.
- The terminal UI colours each part by tone from the theme: labels in the accent colour, the state by
  kind (accent working, green waiting, yellow retrying, red needs you), a model-time share above
  `ROOT_MODEL_TIME_NOTICE_SHARE` yellow, a nudge chain yellow above 0 and red at its cap, a non-standard
  speed tier yellow, and each plan window green, yellow from `PLAN_WARN_PERCENT` (75) and red from
  `PLAN_ERROR_PERCENT` (90); each line is cut at the terminal width. Other modes (RPC) get the plain
  lines as a string array.
- **Root model time.** `loop-status/modeltime.ts` sums the root's own model request durations and
  divides by the wall time since the launch (`loop-continuation:query-launch` `launchedAt`), else
  since the session header's timestamp. The only source is `loopPiProgress` (`startedAt`,
  `endedAt`, `state: "ended"`), which call-timing already persists on every root assistant message
  ("Request progress seam"), so nothing new is stored: the figure is rebuilt from
  `sessionManager.getEntries()` and is the same after a reload, a resume or a compaction (compaction
  never removes entries). A request is clipped to the window, so one that began before the launch
  counts only from it; the share is capped at 100%. Only the root's session is read: a lane's
  requests live in the lane's own session and are never counted, and a request pi makes outside an
  agent turn (a compaction summary) is not observed by call-timing, so it is not counted either.
  **Unknown fails closed:** unreadable entries or start time, a non-positive wall time, or
  assistant messages with no finished timing record (call-timing not loaded) show `root model time ?`
  and never produce a notice; a session with no assistant message yet shows no segment.
- **Wake notice.** An idle root is woken by a pi-subagents notice (a lane return or any other type
  in `SUBAGENT_WAKE_TYPES`) or by a `loop-watch` / `loop-wake` custom message from loop-wait (a watch
  exit or `wake_at`); each starts a custom-message run through `before_agent_start`. loop-status returns at most one
  message from that hook, `loop-model-time-notice`, one line:
  `Root model time is above 60% of wall time (<P>% of <wall>): combine reviews and keep ledgers to one-line appends.`
  It is added only when the share is strictly above `ROOT_MODEL_TIME_NOTICE_SHARE` (0.6) and the
  wall time is at least `ROOT_MODEL_TIME_NOTICE_MIN_WALL_MS` (30 minutes); otherwise, or when the
  share is unknown, the wake is untouched. It needs an armed launch (`launchedAt` from
  `query-launch`), so a plain session on a loop home never gets it. After one notice it repeats
  only when the share reaches a higher 10-point band or `ROOT_MODEL_TIME_NOTICE_EVERY_WAKES` (10)
  wakes later; that count is in memory and resets on reload. A pre-0.80 pi-subagents wake (an
  extension-sourced user prompt) is still recognised from its `input` event (source `extension`,
  `isParentWake`) paired with the same prompt text, so an operator typing that text gets no notice;
  the pairing is dropped at `agent_settled`. A wake that reaches a busy
  root as a steer starts no run and carries no notice. The notice is advisory text only: no request
  is blocked, wrapped or retried, and the wake text, push detection and nudge chain are unchanged.
- **Nested runs (pi-subagents 0.91.0).** `subagent_status` lists the runs whose `status.json`
  `sessionId` is the asking session's file. A run a lane launches (depth 2) carries the lane's
  session file, so the root's own listing omits it and `status id=<run>` answers "Async run not
  found". Every child session sits under the launching session's directory
  (`<sessions>/<root basename>/...`), so `loop-status/descendants.ts` treats a live run whose
  `sessionId` is inside the root's directory as nested. It reads only
  `$PI_SUBAGENTS_TEMP_ROOT/async-subagent-runs/.active-runs` and each run's `status.json`, writes
  nothing, and skips anything it cannot parse; a parsed `status.json` is reused until its inode, size,
  mtime or ctime changes, and entries for runs that left the index are dropped. The extension then (a) appends a "Nested runs below
  this session's lanes" section, each with its parent lane run id when a listed lane's session file
  names it, to a no-id `subagent_status` result; (b) answers `subagent_status` for `<nested run or unique
  prefix>` in any state in place of "Async run not found", leaving every other result untouched;
  and (c) shows `(+N nested)` beside the lane count. Views (`fleet`, `transcript`) and `dir`
  lookups are never altered. An unset `PI_SUBAGENTS_TEMP_ROOT` shows no nested runs. From
  pi-subagents 0.91.0 the native no-id listing also projects each listed lane's nested children under
  that lane (`src/runs/background/async-status.js` `attachNestedChildren`; 0.89.2 filed them under
  the wrong run id, so it never found them) as `↳ <label> [<id>] <state>`. Section (a) therefore
  lists only nested runs that have no native row of their own: a `↳` line whose text before any
  ` | ` facts ends in `[<id>] <state>` with the run's own id and state. Ids in progress lines,
  warnings, another row's error text, or a forged row with another state do not count. A run the package could not project, for
  example when it could not resolve a lane's nested route, is still added. A nested run is still not a top-level row of the
  root's listing.
- **Program status (OSC 7501).** pi's interactive mode reports its own state to a terminal that
  supports the Program Status Protocol (Orca among them): `working` during a run, `blocked` while a
  dialog waits, and `done`, `error` or `idle` at `agent_settled`. A loop root settles on every wake
  cycle, and terminals raise notifications on `done`, `error` and `blocked`. `loop-status/program-status.ts`
  therefore wraps `setProgramStatus` on pi's terminal (`ui.terminal` of the TUI, obtained from a
  widget factory; RPC and print modes ignore factories, so nothing is wrapped there) and keeps the
  root quiet while preserving live sidebar status and child lane rows:
  - Only `working`, `idle`, `clear`, and explicit pending-question `blocked` (`kind=question`) are
    ever sent for the root (`done`, `error`, and non-question `blocked` such as the startup `speed`
    selector are never emitted, so Orca raises no completion, error, or startup-prompt notifications).
  - `clear` passes through. When `!facts.closed` and `loop-questions:query` reports a pending
    question (`count > 0`), the root is pinned to `{ state: "blocked", kind: "question", app, message }`
    using the FIFO oldest-batch headline across all root states (`working`, `idle`, `done`, `error`,
    `blocked`), so wake cycles and additional queued batches emit no duplicate `blocked` reports.
    Otherwise `working` passes through, and any resting or other dialog report (`done`, `error`,
    `blocked`, `idle`) becomes `working` while the loop has live work (any live lanes, nested runs,
    timers, watchers or a due automatic resume, unless closed) - regardless of protocol version
    (v3 charter or v5 run folder) - and `idle` otherwise (a `facts` read failure preserves `working`
    and falls back to `idle` for resting reports).
  - Any status pi buffered on the terminal before attach is re-decided immediately so a pre-wrap
    `blocked`, `done` or `error` cannot leak when OSC 7501 support is confirmed, and the installer
    loads `loop-status/index.ts` before `loop-questions/index.ts` and `speed/index.ts` so startup
    dialogs are already wrapped.
  - A status-line rebuild re-decides pi's last report. `working` and `blocked` decisions are sent at
    once; leaving them for `idle` waits `REBUILD_HOLD_MS` (3 s) so pi-subagents' lane-completion wake
    or an immediate question reply reaches the root without flickering to `idle`, except on explicit
    immediate clears (`loop-questions:changed` with reason `"dismissed"` or `"sync-end"`), which
    latch across coalesced microtasks and clear `recheckTimer` and `holdTimer` immediately. A retry
    decision is re-checked `RESUME_RECHECK_GRACE_MS` (5 s) after `resumeDueAt`.
  - Each live lane is reported as a child record (`id=<run id, bounded to one 32-character segment>`,
    `title=` the agent): `working` while it runs, `clear` once it has ended (never `done`),
    reconciled on every rebuild and all cleared at `session_shutdown`. Records are written only while
    pi's terminal reports OSC 7501 supported, and `writeProgramStatus` is wrapped so running lanes are
    re-sent right after pi re-sends its root report.
- A pi child's parent link is already recorded by pi-subagents: the child session header's
  `parentSession` is the launching session's file path. For a lane that file is always named
  `session.jsonl`, so a reader that wants the parent's id must resolve the path, not its basename.

### Lane usage

`extensions/loop-status/lane-usage.ts` (installed from the loop-status entry, root only) makes a loop
root's footer cost include its lanes. pi 1.12.0's `pi.appendUsage(record)` adds a usage entry that
the footer and `get_session_stats` count and that is never sent to the model.

- Source: pi-subagents' `subagent:async-complete`, payload `runId` and `results[i]` with
  `usage {input, output, cacheRead, cacheWrite, cost, turns}`, `model` (for example
  `openai/gpt-6.2-sol:medium`) and `index`. A payload with no `results`, or a result with no `usage`
  (an awaited workflow child), records nothing, and so does a completion whose `sessionId` is
  neither this root's session file nor its session id (the lane ledger's ownership rule).
- One `appendUsage` per result with usage: `kind: "subagent"`; `provider` and `model` from the
  model string split on the first `/`, a trailing thinking level (`:off|minimal|low|medium|high|xhigh|max`)
  dropped, `unknown` when absent; `usage` as pi-ai usage with `totalTokens` the sum of input, output,
  cacheRead and cacheWrite and `cost` all zero but `total`, which is the result's `cost`; `note`
  `run <runId> step <index>`.
- Once only: a result is skipped when its note is already on a `kind: "subagent"` usage entry in
  `ctx.sessionManager.getEntries()` (so a restart or resume does not count a replayed completion
  twice) or was seen in memory. A throw from `appendUsage` (a stale pi after session replacement) is
  ignored.
- The loop panel's `lanes` line ends with `$0.12 spent`: the sum of this session's
  `kind: "subagent"` entries' `cost.total`, only when above 0 (`<$0.01` below a cent). It is rebuilt
  from the session entries, so it is the same after a resume.

### Child metadata observation

The root-only loop-status entry registers `/loop-children` and `/loop-inspect <asyncId> [childId]`.
Both produce a displayed custom message with `triggerTurn: false`; neither dispatches a model,
changes capacity/liveness, nor adds a tool. `/loop-children` queries the correlated version-1
native status RPC once (3 s bound) and displays `asyncSnapshot` step `agent`, `model`, `thinking`.
Unknown/old fields stay unknown; omission markers are shown as partial. Snapshot model metadata
can change after a reply and is not evidence of an answering provider.

**Lane cap:** `maxActiveAsyncRunsPerSession` in the [home template](../home/extensions/subagent/config.json)
sets the hard cap. pi-subagents enforces it on the root's own launches (depth 0). Nested runs do not
reserve a slot, so the managed home and required lane guard forbid nested launch and resume. The
native snapshot shows at most 20 runs, so above that
`/loop-children` is partial. The root's close-out count comes from async start and complete events, not from the snapshot.

`/loop-inspect` reads bounded (256 KiB), no-follow regular canonical status metadata for an
exact async ID. It validates the run ID and current-session ownership (including native session
succession) before selecting a child. It never invokes native stale reconciliation, opens a
transcript/output artifact or alters lifecycle state. Only the selected step's native
`resolvedModel.provider/model` supplies answering identity, matching the own-reply rule of
`/subagents-inspect-rpc`. Missing fields never fall back to history, labels or configured routes.
A multi-step run has no single answering child; select its native `step:0` or other child ID.
Workflow linked-child fallback and in-memory/nested aliases are unsupported and remain unknown.
The requested route comes from explicit `launchModel`, or a single-run recovery descriptor with
matching version/source-run ID. An old run without that evidence shows unknown; the current
status `model` is never mislabeled as the original request. Both commands reject observations
if the current session changes while awaiting their native dependencies. Native status RPC may
perform its ordinary status reconciliation; this view adds no lifecycle control. Metadata fields
are bounded and stripped of terminal controls. These fields describe Pi's recorded reply, not
an undisclosed backend behind a provider route. Package-internal import paths are version-pinned
compatibility seams; native reply-to-view parity and real root/child tests cover them.

## Loop questions

`extensions/loop-questions/` is a root-only extension (listed in `ROOT_EXTENSIONS` between
`loop-status/index.ts` and `speed/index.ts`; omitted from `LANE_EXTENSIONS`, and returning early
when `PI_SUBAGENT_CHILD=1`). It registers one model-facing tool, `ask_user`, with
`exposure: "model-only"` (so `codemode` scripts never nest-invoke it and transcript renderers always
run).

- **Modes.** `blocking` defaults to `false` (async) when `LOOP_PI_RUN_DIR` is set and `true` (sync)
  otherwise (`--plain`). Non-TUI modes (`ctx.mode !== "tui"`) return a structured unavailable result,
  except in an Orca chat.
- **Orca chat (`chat.ts`).** An Orca chat runs pi with `--mode rpc` and `ORCA_STRUCTURED_SESSION=1`,
  where `ctx.ui.custom()` does nothing. Every `ask_user` there blocks, even with `blocking: false`,
  because a chat has no banner or overlay to hold an open question. It walks `ctx.ui.select` and
  `ctx.ui.input` one question at a time (multi-select is typed as option numbers, then `;` and any own
  text), and Orca lists the chat as waiting. A dismissed question ends the walk and the result keeps
  the answers already given.
- **Orca subagent rows.** The launcher pins its own home, so pi would not find the extension Orca
  installs in the home it chose. In an Orca chat the launcher passes that `orca-agent-status.ts` with
  `--extension` when it carries Orca's managed marker, unless Orca already passed `orca-subagents.ts`.
- **UNATTENDED gate.** Before queuing or prompting, `ask_user` queries
  `loop-continuation:query-launch` with `{ cwd: ctx.cwd, reply }`. It checks
  `<dirname(reportPath)>/UNATTENDED` only when `basename(reportPath) === "CLOSEOUT.md"` (avoiding
  shared `codex/` on v3 charter launches) and also checks `$LOOP_PI_RUN_DIR/UNATTENDED` when set,
  using `lstatSync` (`isFile() && !isSymbolicLink()`). Missing paths (`ENOENT`/`ENOTDIR`) allow
  prompting; unreadable errors fail closed and refuse prompting with a `status: "unattended"` result
  directing the root to `PARKED.md`.
- **Async queue and persistence.** At most `MAX_PENDING_BATCHES` (8) unanswered async batches
  (`MAX_QUESTIONS_PER_BATCH` 6, `MAX_OPTIONS_PER_QUESTION` 6, plus an always-available `"Other"`
  free-text choice; unconfirmed submitted replies reserve queue capacity until confirmed in the
  session). Every mutation appends a `loop-questions-state` (`QUESTIONS_ENTRY_TYPE`)
  entry `{ v: 1, pending, drafts?, unconfirmed? }` to the session (`drafts` and `unconfirmed` are
  omitted when empty). Minimising an async overlay (`Esc`/`Ctrl+C` or forced minimise when a blocking
  prompt arrives) snapshots `currentTab`, saved `answers`, and any open `"Other"` inline editor
  buffer (`openOther`) into `drafts[batchId]` without marking that question answered, and persists it.
  Dismissing or confirming delivery of a batch removes its draft. In-memory state survives in-process
  compaction; `session_start` and `session_tree` restore `pending` and `drafts` from
  `ctx.sessionManager.getBranch()` without auto-opening the overlay, and recover any `unconfirmed`
  submitted reply whose `<loop_pi_question_reply batch="<id>">` user message is not yet on the
  active branch back into `pending` and `drafts` with a warning.
- **UI and controls.** Owns the above-editor widget key `loop-questions` (`placement: "aboveEditor"`,
  `ctx.mode === "tui"` only; `loop-status`'s bottom panel is unchanged). Registers shortcut `ctrl+q`
  and command `/q` (`/q` opens the overlay; `/q dismiss` and `/q dismiss all` dismiss pending
  batches). When an async batch is queued, one coalesced microtask auto-opens the overlay only if
  `ctx.mode === "tui"`, no question overlay or sync prompt is active, `ui_prompt_start` is not active,
  the captured TUI reports `!hasOverlay()`, and the editor is empty. In async mode `Esc` and `Ctrl+C`
  minimise the overlay back to the banner preserving draft answers; reopening restores `currentTab`,
  saved selections/text, and any `openOther` editor text back into the inline editor without marking
  the question answered. `x` dismisses the batch and sends `customType: "loop-questions-dismissed"`
  (`triggerTurn: false`, registered in `LOOP_PI_NOTICE_TYPES` in `loop-state/notice-marker.ts`).
- **Delivery.** Submitted async answers format as
  `<loop_pi_question_reply batch="<id>">...</loop_pi_question_reply>` (multiline `Other` text
  indented by two spaces with closing-tag tokens escaped), record an `unconfirmed` recovery entry in
  `loop-questions-state`, and queue through `loop-wait/core.ts`'s `DeliveryQueue` across
  `session_before_compact` / `session_compact` / `session_compact_failed` and
  `session_before_tree` / `session_tree` (using `FLUSH_RETRY_DELAYS_MS`). On dispatch, it emits
  `loop-pi:owner-input` once per submission and calls `pi.sendUserMessage(reply, { deliverAs: "steer" })`.
  Not `"followUp"`: that waits until the root makes no more tool calls, so a root that keeps running
  lanes and waits never sees the answer. `"steer"` lands after the current turn's tool calls, before
  the next model request, and starts a turn when idle. Because `pi.sendUserMessage()` returns `void`
  in pi 1.12.0 and catches prompt errors internally, delivery does not rely on a returned promise:
  confirmation watches `message_start`, `message_end`, and `ctx.sessionManager.getBranch()` for the
  user message carrying `<loop_pi_question_reply batch="<id>">`. While the reply is still queued in
  pi (`compacting`, `treeBusy`, `!ctx.isIdle()`, or `ctx.hasPendingMessages()`), it is not resent;
  when idle with no queued pi messages and still unseen after `confirmDelayMs`, it retries up to
  `maxConfirmAttempts` and otherwise (or on `agent_settled` with `aborted: true`) restores the batch
  and its submitted answers to `pending` and `drafts` with a warning notification.
- **Sync mode.** Uses an ephemeral in-memory `activeSyncQuestion` slot (never persisted to
  `loop-questions-state`), included in `loop-questions:query` so OSC 7501 reports `blocked:question`.
  If an async overlay is open, it is minimised first (keeping its draft). `Esc`/`Ctrl+C`/`x`,
  `execute()`'s `AbortSignal`, and `session_shutdown` dismiss/close cleanly and clear the slot in
  `finally`.
