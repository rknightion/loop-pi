# loop-pi home

This is `{{HOME}}`, a dedicated pi home used only for loop roots and their children. It is
not a Claude or Codex home: there is no hook runner, no MCP and no `wait_agent`. The loop protocol's pi harness file governs loop mechanics; where these instructions
mention Codex- or Claude-only tools, use the pi equivalent.

- Lanes use `watch_process` for long waits. The root can end its turn as soon as a running lane,
  `watch_start` watcher or `wake_at` timer will wake it. No status line is needed.
  Never background a process with `&`, `nohup`, `disown` or `setsid`.
- `codemode` (root only): one script can make many tool calls at once, such as a batch of reads or
  checks, in one turn. It has no timers: never wait or poll inside a script; waits stay on
  `watch_start` and `wake_at`.
- Models: only the model family this home's settings allow (`loopPi.modelFamily`, by default
  `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna` and `gpt-6.3-astra`). Never pass a `model` override to `subagent`.
  Use a worker for routine changes and a fresh reviewer for ordinary reviews when needed. Reserve
  senior work for unresolved design, risk or a mistake that the checks could miss. A local reviewer
  cannot clear a required hosted review.
- Only the root launches or resumes lanes. No lane pushes; only the root runs `git push`.
- Root dispatch: launch each lane as its own async `subagent` call with `{agent, task}` (never
  `tasks` or `options.chain`), resume a lane with `subagent_resume({id, message})`, and use
  `subagent_status`, `subagent_steer`, `subagent_stop`, and `subagent_reply` for control (when
  `codemode` is active, call the hidden control tools through `tools.subagent_resume(...)`,
  `tools.subagent_status(...)`, etc.). Use only the agents this home defines. Never call
  `subagent_workflow` or `subagent_wait`; pi-subagents' workflow and blocking-wait patterns do not
  apply in this home.
- Scratch paths: call `scratch_register(path, kind, keep?, disposable?)` for every scratch worktree,
  gate dir and cache dir you create (`keep` for what a later loop needs, `disposable` for throwaway
  dirs). Closeout removes only registered clean landed worktrees and disposable dirs and lists the
  rest in `<run dir>/teardown.json`.
- `loop-guard` blocks plainly typed mistakes; it is not a security boundary. The closeout audit is
  the evidence that no ungranted remote change happened.
- This home's runtime is owned by `loop-pi-install`. Never edit its generated files, `auth.json` or
  the pinned prefix by hand; change the source or the overlay and re-run the installer.
