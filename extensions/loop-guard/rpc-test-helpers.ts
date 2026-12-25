// RPC test harness for loop-guard/e2e.test.ts. Not itself a test file (no
// .test.ts suffix), so `node --test` does not try to run it directly.
//
// Thin wrapper around ../test-support/rpc-harness.ts with loop-guard defaults.
// New tests should import from ../test-support/rpc-harness.ts.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLI_PATH,
  cleanupAll,
  cleanupAllAfterExit,
  expectDetachedRuns,
  FAUX_EXTENSION,
  type FauxRule,
  freshDir as sharedFreshDir,
  PI_SUBAGENTS_PACKAGE_DIR,
  type PiRpcSession,
  type RpcEvent,
  startPiRpc as sharedStartPiRpc,
  waitForCondition,
  waitForDetachedWriters,
  writeFauxScript as sharedWriteFauxScript,
} from "../test-support/rpc-harness.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT_EXTENSION = join(HERE, "root.ts");
export const LANE_EXTENSION = join(HERE, "lane.ts");

export {
  CLI_PATH,
  cleanupAll,
  cleanupAllAfterExit,
  expectDetachedRuns,
  FAUX_EXTENSION,
  type FauxRule,
  PI_SUBAGENTS_PACKAGE_DIR,
  type PiRpcSession,
  type RpcEvent,
  waitForCondition,
  waitForDetachedWriters,
};

export function freshDir(prefix = "loop-guard-e2e-"): string {
  return sharedFreshDir(prefix);
}

export function writeFauxScript(rules: FauxRule[]): string {
  return sharedWriteFauxScript(rules, "loop-guard-faux-");
}

// Execute the installed bundle's actual module body, not its parallel src/ copy.
// esbuild preserves module boundaries as comments; follow only chunks reachable from pi.extensions.
export function bundledModuleUrl(module: string, names: string[], dependencies: string[] = []): string {
  const pkg = JSON.parse(readFileSync(join(PI_SUBAGENTS_PACKAGE_DIR, "package.json"), "utf8"));
  const pending = [...pkg.pi.extensions] as string[];
  const seen = new Set<string>();
  const modules = [...dependencies, module];
  const sections = new Map<string, string[]>();
  while (pending.length) {
    const relative = pending.pop()!;
    if (seen.has(relative)) continue;
    seen.add(relative);
    const path = join(PI_SUBAGENTS_PACKAGE_DIR, relative);
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(/(?:from\s*|import\s*\()"(\.\/[^"\n]+\.js)"/g)) {
      pending.push(join(dirname(relative), match[1]));
    }
    for (const name of modules) {
      const marker = `// src/${name}.ts\n`;
      let start = text.indexOf(marker);
      while (start >= 0) {
        start += marker.length;
        const end = text.indexOf("\n// src/", start);
        const matches = sections.get(name) ?? [];
        matches.push(text.slice(start, end < 0 ? undefined : end));
        sections.set(name, matches);
        start = text.indexOf(marker, start);
      }
    }
  }
  const body = modules.flatMap((name) => {
    const matches = sections.get(name);
    if (!matches) throw new Error(`installed bundle is missing ${name}`);
    return matches;
  });
  return `data:text/javascript;base64,${Buffer.from(body.join("\n") + `\nexport { ${names.join(", ")} };`).toString("base64")}`;
}

export interface StartPiOptions {
  extensions: string[];
  fauxScriptPath: string;
  agentDir: string;
  subagentTempRoot: string;
  cwd: string;
  /** Extra CLI args appended after the standard set (e.g. `--exclude-tools subagents_enable`). */
  extraArgs?: string[];
  /** Default: --no-session. Pass [] to let pi create a real session file (needed for children). */
  sessionArgs?: string[];
  /** Extra environment. Caller run/agent/session/child state is scrubbed by `hermeticPiEnv`;
   *  only values supplied here (or explicit overrides) are passed through. */
  env?: Record<string, string | undefined>;
}

export function startPiRpc(opts: StartPiOptions): PiRpcSession {
  return sharedStartPiRpc({
    ...opts,
    defaultWaitTimeoutMs: 20_000,
    label: "loop-guard e2e",
  });
}

export function readTextFile(path: string): string {
  return readFileSync(path, "utf8");
}
