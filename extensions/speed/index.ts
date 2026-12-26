// speed (root only): the owner's choice of the root's reasoning effort (SEAMS.md "Root effort") and of the
// OpenAI service tier for the root and for the lanes (SEAMS.md "Speed"). In the terminal UI a loop launch asks
// for the effort (unchanged unless chosen), then both tiers (Standard unless chosen, and Standard when the
// question times out); `/effort` and `/speed` change them at any time, from the next request on.
// The choice lives in `<run dir>/speed.json`, which the lanes read (loop-guard/lane.ts); without a run
// dir only the root's own tier applies.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { EFFORT_LABELS, EFFORTS, effortsFor, parseEffort, PERSISTENT_PROMPT, readEffort, takesPersistent, withPersistent, writeEffort, type Effort } from "./effort.ts";
import { formatSpeed, parseTier, readSpeed, shortSpeed, STANDARD, TIERS, tierHook, writeSpeed, type Speed, type Tier } from "./tier.ts";

/** loop-status asks for the tiers to show; the reply is `{root, lanes}` short names, or null without a run dir. */
export const QUERY_CHANNEL = "speed:query";
/** loop-status asks for an effort pi has no level for; the reply is `persistent`, or null when pi's level applies. */
export const EFFORT_QUERY_CHANNEL = "effort:query";
/** Emitted whenever the shown tiers or effort may have changed, so loop-status rebuilds its panel. */
export const CHANGED_CHANNEL = "speed:changed";
export const ENTRY_TYPE = "loop-pi-speed";
/** How long each launch question waits before it settles on its default. */
export const ASK_TIMEOUT_MS = 60_000;

const LABELS: Record<Tier, string> = {
  standard: "Standard (normal)",
  fast: "Fast (about 1.5x speed, 2x usage)",
  ultrafast: "Ultrafast (up to 4.5x speed, 6x usage; Fast on models without it, such as Astra)",
};
const EFFORT_USAGE = `usage: /effort [${EFFORTS.join("|")}]`;
const USAGE = "usage: /speed [root|lanes|both] [standard|fast|ultrafast]";

type Ctx = Pick<ExtensionContext, "ui" | "hasUI" | "model"> & { mode?: string };

export default function (pi: ExtensionAPI, deps: { runDir?: () => string | undefined } = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const runDir = deps.runDir ?? (() => process.env.LOOP_PI_RUN_DIR || undefined);
  let speed: Speed = { ...STANDARD };
  let persistent = false;
  let ui: Ctx | null = null;
  const noteLanes = () => {
    if (runDir() && speed.lanes === "ultrafast") ui?.ui.notify("Astra, Terra and Luna lanes have no Ultrafast and will use Fast.", "warning");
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

  // Persistent applies only while the active model takes it; on any other model pi's level is what is sent.
  const persisting = (model: ExtensionContext["model"] | undefined): boolean => persistent && takesPersistent(model?.id);

  pi.events.on(EFFORT_QUERY_CHANNEL, (data) => {
    try {
      (data as { reply?: (r: string | null) => void } | null)?.reply?.(persisting(ui?.model) ? "persistent" : null);
    } catch {
      // A bad query is ignored.
    }
  });

  const currentEffort = (ctx: Ctx): string => (persisting(ctx.model) ? "persistent" : pi.getThinkingLevel());

  function setEffort(next: Effort): void {
    // Persistent leaves pi's level alone; it is what applies if the root moves to a model without it.
    persistent = next === "persistent";
    if (next !== "persistent") pi.setThinkingLevel(next);
    const dir = runDir();
    if (dir) writeEffort(dir, next);
    show();
  }

  async function chooseEffort(ctx: Ctx, timeout?: number): Promise<void> {
    const now = currentEffort(ctx);
    const label = (e: Effort) => (e === now ? `${EFFORT_LABELS[e]} [current]` : EFFORT_LABELS[e]);
    // The current effort comes first, so Enter keeps it.
    const efforts = effortsFor(ctx.model).sort((a, b) => Number(b === now) - Number(a === now));
    const picked = await ctx.ui.select(`Reasoning effort for the root (now ${now})`, [...(efforts.some((e) => e === now) ? [] : [`Keep ${now} [current]`]), ...efforts.map(label)], timeout ? { timeout } : undefined);
    const next = efforts.find((e) => label(e) === picked) ?? (persistent ? "persistent" : parseEffort(now));
    if (next) setEffort(next);
  }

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
    await chooseEffort(ctx, ASK_TIMEOUT_MS);
    const root = (await choose(ctx, "root", "standard", ASK_TIMEOUT_MS)) ?? "standard";
    const lanes = (await choose(ctx, "lanes", "standard", ASK_TIMEOUT_MS)) ?? "standard";
    set({ root, lanes });
    ctx.ui.notify(`effort ${currentEffort(ctx)} · ${formatSpeed(speed)}`, "info");
  }

  pi.on("session_start", (event, ctx) => {
    ui = ctx;
    const effort = readEffort(runDir());
    persistent = effort === "persistent";
    // A session with history already holds its own level; only a fresh one starts at the launcher's.
    const fresh = (event as { reason?: string }).reason === "startup" && !ctx.sessionManager.getBranch().some((e) => e.type === "message");
    if (effort && effort !== "persistent" && fresh) pi.setThinkingLevel(effort);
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

  const rootTier = tierHook("root", () => speed.root);
  pi.on("before_provider_request", ({ payload }, ctx) => {
    const reasoned = persistent ? withPersistent(payload) : undefined;
    return rootTier({ payload: reasoned ?? payload }, ctx) ?? reasoned;
  });

  pi.on("before_agent_start", (event, ctx) =>
    persisting(ctx.model) ? { systemPrompt: `${event.systemPrompt}\n\n${PERSISTENT_PROMPT}` } : undefined);

  // /thinking and Shift+Tab change pi's own level, which persistent reasoning does not use.
  pi.on("thinking_level_select", (event, ctx) => {
    if (persisting(ctx.model)) {
      ctx.ui.notify("The root stays on persistent reasoning; /effort <level> leaves it.", "warning");
      return;
    }
    const level = parseEffort(event.level);
    const dir = runDir();
    // A saved persistent choice outlives a spell on another model.
    if (level && dir && !persistent) writeEffort(dir, level);
  });

  // The shown effort can change with the model; keep the live context the query reads.
  pi.on("model_select", (_event, ctx) => {
    ui = ctx;
    show();
  });

  pi.registerCommand("effort", {
    description: `Set the root's reasoning effort: /effort [${EFFORTS.join("|")}]`,
    getArgumentCompletions: (prefix: string) => {
      const items = EFFORTS.filter((e) => e.startsWith(prefix)).map((e) => ({ value: e, label: e }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      ui = ctx;
      const typed = (args ?? "").trim();
      if (!typed) {
        if (!ctx.hasUI) return;
        await chooseEffort(ctx);
      } else {
        const next = parseEffort(typed);
        if (!next || !effortsFor(ctx.model).includes(next)) {
          ctx.ui.notify(`${next ? `${ctx.model?.id ?? "This model"} has no ${next} effort` : EFFORT_USAGE}; now ${currentEffort(ctx)}`, "warning");
          return;
        }
        setEffort(next);
      }
      ctx.ui.notify(`effort ${currentEffort(ctx)}, from the next request`, "info");
    },
  });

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
