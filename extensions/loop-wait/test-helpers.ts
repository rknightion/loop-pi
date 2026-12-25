// Shared RPC test harness for loop-wait/root.test.ts and loop-wait/lane.test.ts. Not itself a
// test file (no .test.ts suffix), so `node --test` does not try to run it directly.
//
// Thin wrapper around ../test-support/rpc-harness.ts with loop-wait defaults.
// New tests should import from ../test-support/rpc-harness.ts.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLI_PATH,
  cleanupAll,
  FAUX_EXTENSION,
  type FauxRule,
  freshDir as sharedFreshDir,
  type PiRpcSession,
  type RpcEvent,
  startPiRpc as sharedStartPiRpc,
  writeFauxScript as sharedWriteFauxScript,
} from "../test-support/rpc-harness.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT_EXTENSION = join(HERE, "root.ts");
export const LANE_EXTENSION = join(HERE, "lane.ts");

export { CLI_PATH, cleanupAll, FAUX_EXTENSION, type FauxRule, type PiRpcSession, type RpcEvent };

export function freshDir(prefix = "loop-wait-rpc-"): string {
  return sharedFreshDir(prefix);
}

export function writeFauxScript(rules: FauxRule[]): string {
  return sharedWriteFauxScript(rules, "loop-wait-faux-");
}

export interface StartPiOptions {
  extensions: string[];
  fauxScriptPath: string;
  sessionDir?: string;
  sessionArgs?: string[];
  extraEnv?: Record<string, string>;
  /** Reuse an existing agent dir (e.g. to resume a session across two pi processes). */
  agentDir?: string;
  /** Written to <agentDir>/settings.json before startup, when the dir is freshly created. */
  settings?: Record<string, unknown>;
}

export function startPiRpc(opts: StartPiOptions): PiRpcSession & { agentDir: string } {
  const agentDir = opts.agentDir ?? freshDir("loop-wait-agentdir-");
  if (!opts.agentDir && opts.settings) {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(opts.settings));
  }
  const subagentTempRoot = freshDir("loop-wait-subagent-");
  const session = sharedStartPiRpc({
    extensions: opts.extensions,
    fauxScriptPath: opts.fauxScriptPath,
    agentDir,
    subagentTempRoot,
    cwd: opts.sessionDir ?? agentDir,
    sessionArgs: opts.sessionArgs,
    env: opts.extraEnv,
    defaultWaitTimeoutMs: 15_000,
    label: "loop-wait test",
  });
  return { ...session, agentDir };
}

export function assistantMessageCount(events: RpcEvent[], fromIndex: number, toIndex: number): number {
  return events
    .slice(fromIndex, toIndex)
    .filter((e) => e.type === "message_start" && (e.message as { role?: string })?.role === "assistant").length;
}
