// The Ultrafast offer check (SEAMS.md "Speed", Ultrafast offer): a home whose provider sometimes serves
// Ultrafast at the standard price names a command that says whether that is so now.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_INTERVAL_MS = 600_000;
const MIN_INTERVAL_MS = 60_000;
const COMMAND_TIMEOUT_MS = 30_000;

export interface OfferCheck {
  command: string[];
  intervalMs: number;
}

/** `loopPi.ultrafastOffer` from the home settings, with `{agentDir}` in the command replaced, or null. */
export function loadOfferCheck(agentDir: string): OfferCheck | null {
  let raw: { command?: unknown; intervalMs?: unknown } | undefined;
  try {
    raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))?.loopPi?.ultrafastOffer;
  } catch {
    return null;
  }
  const command = raw?.command;
  if (!Array.isArray(command) || !command[0] || !command.every((part) => typeof part === "string")) return null;
  const interval = typeof raw?.intervalMs === "number" && raw.intervalMs > 0 ? raw.intervalMs : DEFAULT_INTERVAL_MS;
  return { command: command.map((part: string) => part.replaceAll("{agentDir}", agentDir)), intervalMs: Math.max(interval, MIN_INTERVAL_MS) };
}

/** The command's answer, `{"until": <ISO time> | null}`: the end of a live offer, null for none, or
 *  undefined when it failed or said anything else, which leaves the last answer standing. */
export function readOffer(command: string[]): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    const [file, ...args] = command;
    const child = execFile(file, args, { timeout: COMMAND_TIMEOUT_MS }, (error, stdout) => {
      if (error) return resolve(undefined);
      try {
        const until = (JSON.parse(stdout) as { until?: unknown } | null)?.until;
        if (until === null) return resolve(null);
        const end = typeof until === "string" ? Date.parse(until) : Number.NaN;
        resolve(Number.isNaN(end) ? undefined : new Date(end).toISOString());
      } catch {
        resolve(undefined);
      }
    });
    child.stdin?.end();
  });
}
