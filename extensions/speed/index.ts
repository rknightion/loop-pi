// speed (root only): the owner's choice of OpenAI service tier for the root and for the lanes
// (SEAMS.md "Speed"). In the terminal UI a loop launch asks for both (Standard unless chosen, and
// Standard when the question times out); `/speed` changes either at any time, from the next request on.
// The choice lives in `<run dir>/speed.json`, which the lanes read (loop-guard/lane.ts); without a run
// dir only the root's own tier applies.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatSpeed, parseTier, readSpeed, shortSpeed, STANDARD, TIERS, tierHook, writeSpeed, type Speed, type Tier } from "./tier.ts";

/** loop-status asks for the tiers to show; the reply is `{root, lanes}` short names, or null without a run dir. */
export const QUERY_CHANNEL = "speed:query";
/** Emitted whenever the shown tiers may have changed, so loop-status rebuilds its panel. */
export const CHANGED_CHANNEL = "speed:changed";
export const ENTRY_TYPE = "loop-pi-speed";
/** How long the launch question waits before it settles on Standard. */
export const ASK_TIMEOUT_MS = 60_000;

const LABELS: Record<Tier, string> = {
  standard: "Standard (normal)",
  fast: "Fast (about 1.5x speed, 2x usage)",
  ultrafast: "Ultrafast (up to 4.5x speed, 6x usage)",
};
const USAGE = "usage: /speed [root|lanes|both] [standard|fast|ultrafast]";

type Ctx = Pick<ExtensionContext, "ui" | "hasUI"> & { mode?: string };

export default function (pi: ExtensionAPI, deps: { runDir?: () => string | undefined } = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const runDir = deps.runDir ?? (() => process.env.LOOP_PI_RUN_DIR || undefined);
  let speed: Speed = { ...STANDARD };
  let ui: Ctx | null = null;
  const noteLanes = () => {
    if (runDir() && speed.lanes === "ultrafast") ui?.ui.notify("Astra lanes will use Standard instead of Ultrafast.", "warning");
  };

  const show = () => {
    try {
      pi.events.emit(CHANGED_CHANNEL, {});
    } catch {
      // A listener failure must never trap the session.
    }
  };

  pi.events.on(QUERY_CHANNEL, (data) => {
    try {
      (data as { reply?: (r: { root: string; lanes: string } | null) => void } | null)?.reply?.(ui?.hasUI && runDir() ? shortSpeed(speed) : null);
    } catch {
      // A bad query is ignored.
    }
  });

  function set(next: Speed): void {
    speed = next;
    const dir = runDir();
    if (dir) writeSpeed(dir, speed);
    noteLanes();
    try {
      pi.appendEntry(ENTRY_TYPE, { root: speed.root, lanes: speed.lanes });
    } catch {
      // The session record is a convenience; the file is what the lanes read.
    }
    show();
  }

  async function choose(ctx: Ctx, who: "root" | "lanes", current: Tier, timeout?: number): Promise<Tier | undefined> {
    const options = TIERS.map((t) => LABELS[t]);
    const picked = await ctx.ui.select(`Speed for the ${who} (now ${current})`, options, timeout ? { timeout } : undefined);
    return TIERS.find((t) => LABELS[t] === picked);
  }

  async function askAtLaunch(ctx: Ctx): Promise<void> {
    const root = (await choose(ctx, "root", "standard", ASK_TIMEOUT_MS)) ?? "standard";
    const lanes = (await choose(ctx, "lanes", "standard", ASK_TIMEOUT_MS)) ?? "standard";
    set({ root, lanes });
    ctx.ui.notify(formatSpeed(speed), "info");
  }

  pi.on("session_start", (event, ctx) => {
    ui = ctx;
    const saved = readSpeed(runDir());
    if (saved) {
      speed = saved;
      noteLanes();
      show();
      return;
    }
    speed = { ...STANDARD };
    show();
    // Ask only a person at a terminal, once per run, and never hold up startup.
    if (ctx.hasUI && (ctx as Ctx).mode === "tui" && runDir() && (event as { reason?: string }).reason === "startup") {
      void askAtLaunch(ctx).catch(() => {});
    }
  });

  pi.on("before_provider_request", tierHook("root", () => speed.root));

  pi.registerCommand("speed", {
    description: "Set the OpenAI speed tier for the root or the lanes: /speed [root|lanes|both] [standard|fast|ultrafast]",
    getArgumentCompletions: (prefix: string) => {
      const words = prefix.split(/\s+/);
      const pool = words.length <= 1 ? ["root", "lanes", "both"] : [...TIERS];
      const last = words.at(-1) ?? "";
      const head = words.slice(0, -1).join(" ");
      const items = pool.filter((w) => w.startsWith(last)).map((w) => ({ value: head ? `${head} ${w}` : w, label: w }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      ui = ctx;
      const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) {
        if (!ctx.hasUI) return;
        const root = (await choose(ctx, "root", speed.root)) ?? speed.root;
        const lanes = (await choose(ctx, "lanes", speed.lanes)) ?? speed.lanes;
        set({ root, lanes });
        ctx.ui.notify(formatSpeed(speed), "info");
        return;
      }
      const target = words[0].toLowerCase();
      const tier = parseTier(words[1]);
      if (!["root", "lanes", "lane", "both"].includes(target) || !tier || words.length > 2) {
        ctx.ui.notify(`${USAGE}; now ${formatSpeed(speed)}`, "warning");
        return;
      }
      set({
        root: target === "root" || target === "both" ? tier : speed.root,
        lanes: target === "lanes" || target === "lane" || target === "both" ? tier : speed.lanes,
      });
      const lanesNote = runDir() ? "" : " (no loop run dir, so the lanes stay standard)";
      ctx.ui.notify(`${formatSpeed(speed)}, from the next request${lanesNote}`, "info");
    },
  });

  pi.on("session_shutdown", () => {
    ui = null;
    show();
  });
}
