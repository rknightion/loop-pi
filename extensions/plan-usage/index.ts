// plan-usage (root only): the ChatGPT plan usage, shown on the `plan` line of loop-status's panel
// (SEAMS.md "Plan usage"). It answers `plan-usage:query` and emits `plan-usage:changed`. Off unless `loopPi.planUsage.enabled` is true: then it reads at
// session_start and agent_settled, at most once per `minIntervalMs`, with no timer.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { formatPlanUsage, planUsageConfig, type PlanUsageConfig, type PlanUsageDeps, type PlanUsageReading, readPlanUsage } from "./usage.ts";

/** loop-status asks for the reading to show; the reply is the last reading, or undefined for none. */
export const QUERY_CHANNEL = "plan-usage:query";
/** Emitted with `{text}` whenever what would show changes, so loop-status rebuilds its panel. */
export const CHANGED_CHANNEL = "plan-usage:changed";

type Ctx = Pick<ExtensionContext, "ui" | "hasUI">;

function config(): PlanUsageConfig {
  try {
    return planUsageConfig(JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")));
  } catch {
    return planUsageConfig({});
  }
}

export default function (pi: ExtensionAPI, deps: Partial<Pick<PlanUsageDeps, "fetch" | "readFile">> = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  let ctx: Ctx | null = null;
  let reading: PlanUsageReading | null = null;
  let lastReadAt: number | null = null;
  let inFlight: AbortController | null = null;
  let shown: PlanUsageReading | undefined;
  let lastText: string | undefined;

  /** What loop-status shows: the reading, or nothing. A change in its text is announced. */
  function show(next: PlanUsageReading | undefined): void {
    shown = next;
    const text = next && formatPlanUsage(next, Date.now());
    if (text === lastText) return;
    lastText = text;
    try {
      pi.events.emit(CHANGED_CHANNEL, { text });
    } catch {
      // A listener failure must never trap the session.
    }
  }

  pi.events.on(QUERY_CHANNEL, (data) => {
    try {
      (data as { reply?: (r: PlanUsageReading | undefined) => void } | null)?.reply?.(ctx?.hasUI ? shown : undefined);
    } catch {
      // A bad query is ignored.
    }
  });

  async function read(): Promise<void> {
    const controller = new AbortController();
    inFlight = controller;
    lastReadAt = Date.now();
    const result = await readPlanUsage({
      fetch: deps.fetch ?? ((url, init) => globalThis.fetch(url, init)),
      readFile: deps.readFile ?? ((path) => readFile(path, "utf8")),
      now: Date.now,
      signal: controller.signal,
    });
    if (inFlight !== controller) return; // The session ended while it ran.
    inFlight = null;
    reading = result;
    show(result);
  }

  function refresh(next: Ctx, mayRead: boolean): void {
    try {
      if (!next.hasUI) return;
      ctx = next;
      const { enabled, minIntervalMs } = config();
      if (!enabled) {
        inFlight?.abort();
        inFlight = null;
        reading = null;
        show(undefined);
        return;
      }
      if (reading) show(reading);
      if (mayRead && !inFlight && (lastReadAt === null || Date.now() - lastReadAt >= minIntervalMs)) void read().catch(() => {});
    } catch {
      // A settings or read failure must never trap the session.
    }
  }

  pi.on("session_start", (_event, c) => refresh(c, true));
  pi.on("agent_start", (_event, c) => refresh(c, false));
  pi.on("agent_settled", (_event, c) => refresh(c, true));
  pi.on("session_shutdown", () => {
    inFlight?.abort();
    inFlight = null;
    reading = null;
    show(undefined);
    ctx = null;
  });
}
