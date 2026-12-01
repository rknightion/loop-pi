// plan-usage (root only): the ChatGPT plan usage in the status bar, under its own key beside
// loop-status (SEAMS.md "Plan usage"). Off unless `loopPi.planUsage.enabled` is true: then it reads at
// session_start and agent_settled, at most once per `minIntervalMs`, with no timer.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { formatPlanUsage, planUsageConfig, type PlanUsageConfig, type PlanUsageDeps, type PlanUsageReading, readPlanUsage } from "./usage.ts";

export const STATUS_KEY = "plan-usage";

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
  let lastText: string | undefined;

  function setText(text: string | undefined): void {
    if (text === lastText) return;
    try {
      ctx?.ui.setStatus(STATUS_KEY, text);
      lastText = text;
    } catch {
      // A status failure must never trap the session.
    }
  }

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
    setText(formatPlanUsage(result, Date.now()));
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
        setText(undefined);
        return;
      }
      if (reading) setText(formatPlanUsage(reading, Date.now()));
      if (mayRead && !inFlight && (lastReadAt === null || Date.now() - lastReadAt >= minIntervalMs)) void read().catch(() => {});
    } catch {
      // A status failure must never trap the session.
    }
  }

  pi.on("session_start", (_event, c) => refresh(c, true));
  pi.on("agent_start", (_event, c) => refresh(c, false));
  pi.on("agent_settled", (_event, c) => refresh(c, true));
  pi.on("session_shutdown", () => {
    inFlight?.abort();
    inFlight = null;
    reading = null;
    setText(undefined);
    ctx = null;
  });
}
