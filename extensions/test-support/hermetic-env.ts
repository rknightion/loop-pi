// Environment isolation for test runners and fixture subprocesses. Not itself a test file.
//
// A test run inside a live root or lane inherits that session's run/agent/session/child state
// (LOOP_PI_RUN_DIR, LOOP_PI_SESSION_ID, LOOP_PI_REPO, LOOP_PI_GATE_LOCK_DIR,
// LOOP_PI_POST_EDIT_ADVISORY, PI_CODING_AGENT_DIR, PI_SUBAGENT_*, PI_SUBAGENTS_*,
// PI_INTERCOM_*, PI_SESSION_*, ORCA_STRUCTURED_SESSION, ...). Passed through, it makes test fixtures write synthetic runs
// into the caller's live run directory, hide real lanes, or behave like a child lane.
//
// Scrub caller state by default unless a fixture explicitly passes its own scratch values in
// `overrides`. Test-runner negative toggles and evidence output directories are preserved.
const INHERITED_GIT_CONFIG = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/;
const PRESERVED_LOOP_PI_ENV = new Set([
  "LOOP_PI_FRONTMATTER_NEGATIVE",
  "LOOP_PI_PROVIDER_ID_NEGATIVE",
]);

export function isCallerStateEnv(key: string): boolean {
  if (key.startsWith("LOOP_PI_")) {
    return !PRESERVED_LOOP_PI_ENV.has(key) && !key.endsWith("_EVIDENCE");
  }
  if (key.startsWith("PI_") || key === "AI_AGENT" || key === "ORCA_STRUCTURED_SESSION") return true;
  return INHERITED_GIT_CONFIG.test(key);
}

/** Remove inherited caller run/agent/session/child/git state from `process.env` in place. */
export function scrubCallerProcessEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (isCallerStateEnv(key)) delete process.env[key];
  }
}

scrubCallerProcessEnv();

// Disposable fixture subprocesses own their configuration and run/agent state.
// Explicit overrides are applied afterwards so tests can deliberately install controls.
export function hermeticFixtureEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!isCallerStateEnv(key)) env[key] = value;
  }
  return { ...env, ...overrides };
}

export function hermeticPiEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return hermeticFixtureEnv(overrides);
}
