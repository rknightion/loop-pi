// speed (root only): the owner's choice of the root's reasoning effort (SEAMS.md "Root effort") and of the
// OpenAI service tier for the root and for the lanes (SEAMS.md "Speed"). In the terminal UI a loop launch asks
// for the effort (unchanged unless chosen), then both tiers (Standard unless chosen, and Standard when the
// question times out); `/effort` and `/speed` change them at any time, from the next request on.
// A new Orca chat is asked the same (SEAMS.md "Speed", Orca chat).
// On a provider that serves Ultrafast under another model name the choices are Standard and Ultrafast, and a
// live offer (offer.ts) turns Ultrafast on by itself until it ends.
// The choice lives in `<run dir>/speed.json`, which the lanes read (loop-guard/lane.ts); without a run
// dir only the root's own tier applies.
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadModelFamilyConfig, takesServiceTier } from "../loop-guard/model-family.ts";
import { isOrcaChat } from "../loop-questions/chat.ts";
import { EFFORT_LABELS, EFFORTS, effortsFor, parseEffort, PERSISTENT_PROMPT, readEffort, takesPersistent, withPersistent, writeEffort, type Effort } from "./effort.ts";
import { loadOfferCheck, readOffer } from "./offer.ts";
import { asSpeed, formatSpeed, offerLive, parseTier, readSpeed, shortSpeed, STANDARD, TIERS, tierHook, writeSpeed, type Speed, type Tier, type Who } from "./tier.ts";

/** loop-status asks for the tiers to show; the reply is `{root, lanes}` short names, or null without a run dir. */
export const QUERY_CHANNEL = "speed:query";
/** loop-status asks for an effort pi has no level for; the reply is `persistent`, or null when pi's level applies. */
export const EFFORT_QUERY_CHANNEL = "effort:query";
/** Emitted whenever the shown tiers or effort may have changed, so loop-status rebuilds its panel. */
export const CHANGED_CHANNEL = "speed:changed";
export const ENTRY_TYPE = "loop-pi-speed";
/** Session entry `{effort}`, written when persistent reasoning starts or ends. */
export const EFFORT_ENTRY_TYPE = "loop-pi-effort";
/** The message that shows a change in an Orca chat, which draws no `notify`. */
export const NOTICE_TYPE = "loop-pi-speed-notice";
/** How long each launch question waits before it settles on its default. */
export const ASK_TIMEOUT_MS = 60_000;

const LABELS: Record<Tier, string> = {
  standard: "Standard (normal)",
  fast: "Fast (about 1.5x speed, 2x usage)",
  ultrafast: "Ultrafast (up to 4.5x speed, 6x usage; Fast on models without it, such as Astra)",
};
const EFFORT_USAGE = `usage: /effort [${EFFORTS.join("|")}]`;
/** The longest a first request waits for the first offer check. */
const FIRST_CHECK_WAIT_MS = 5_000;
/** setTimeout's limit; a longer delay would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type Ctx = Pick<ExtensionContext, "ui" | "hasUI" | "model" | "mode">;
type Wait = { timeout?: number; signal?: AbortSignal };

export default function (pi: ExtensionAPI, deps: { runDir?: () => string | undefined } = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const runDir = deps.runDir ?? (() => process.env.LOOP_PI_RUN_DIR || undefined);
  const family = loadModelFamilyConfig(getAgentDir());
  // A home on a provider with Ultrafast model names and no service tier has no Fast to offer.
  const renames = !takesServiceTier(family.provider, family) && family.also.some((route) => Object.keys(route.ultrafast).length > 0);
  const tiers: readonly Tier[] = renames ? ["standard", "ultrafast"] : TIERS;
  const labels = renames ? { ...LABELS, ultrafast: "Ultrafast (faster at a higher price; models without it stay Standard)" } : LABELS;
  const offer = loadOfferCheck(getAgentDir());
  const choices = offer ? [...tiers, "auto"] : tiers;
  const usage = `usage: /speed [root|lanes|both] [${choices.join("|")}]`;
  let speed: Speed = { ...STANDARD };
  let checking: Promise<void> | null = null;
  /** Counts session starts and ends, so an answer that outlives its session is dropped. */
  let session = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let persistent = false;
  let ui: Ctx | null = null;
  /** The open launch questions of an Orca chat; a typed command ends them, so a late answer cannot undo it. */
  let asking: AbortController | null = null;
  const stopAsking = () => {
    asking?.abort();
    asking = null;
  };
  const tell = (ctx: Ctx, text: string, type: "info" | "warning" = "info") => {
    ctx.ui.notify(text, type);
    // triggerTurn false: neither starts a turn nor steers a running one.
    if (isOrcaChat(ctx)) pi.sendMessage({ customType: NOTICE_TYPE, content: `loop-pi: ${text}`, display: true }, { triggerTurn: false });
  };
  const describe = (ctx: Ctx): string => {
    const falls = !renames && isOrcaChat(ctx) && (speed.root === "ultrafast" || speed.lanes === "ultrafast");
    return `${formatSpeed(speed)}${falls ? " (Fast on Astra, Terra and Luna, which have no Ultrafast)" : ""}`;
  };
  const record = (type: string, data: unknown) => {
    try {
      pi.appendEntry(type, data);
    } catch {
      // The session record is a convenience; the file is what the lanes read.
    }
  };
  const noteLanes = () => {
    if (!renames && runDir() && speed.lanes === "ultrafast") ui?.ui.notify("Astra, Terra and Luna lanes have no Ultrafast and will use Fast.", "warning");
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
    const was = persistent;
    persistent = next === "persistent";
    if (persistent !== was) record(EFFORT_ENTRY_TYPE, { effort: next });
    if (next !== "persistent") pi.setThinkingLevel(next);
    const dir = runDir();
    if (dir) writeEffort(dir, next);
    show();
  }

  /** True when an effort was picked; a dismissed question keeps the current one. */
  async function chooseEffort(ctx: Ctx, wait?: Wait): Promise<boolean> {
    const now = currentEffort(ctx);
    const label = (e: Effort) => (e === now ? `${EFFORT_LABELS[e]} [current]` : EFFORT_LABELS[e]);
    // The current effort comes first, so Enter keeps it.
    const efforts = effortsFor(ctx.model).sort((a, b) => Number(b === now) - Number(a === now));
    const picked = await ctx.ui.select(`Reasoning effort for the root (now ${now})`, efforts.map(label), wait);
    if (wait?.signal?.aborted) return false;
    const chosen = efforts.find((e) => label(e) === picked);
    // Read again: the level may have changed while the question was open.
    const next = chosen ?? parseEffort(persistent ? "persistent" : pi.getThinkingLevel());
    if (next) setEffort(next);
    return chosen !== undefined;
  }

  function set(next: Partial<Speed>): void {
    speed = { ...speed, ...next };
    if (!speed.noOffer?.length) delete speed.noOffer;
    const dir = runDir();
    if (dir) writeSpeed(dir, speed);
    noteLanes();
    record(ENTRY_TYPE, { root: speed.root, lanes: speed.lanes, ...(speed.noOffer?.length ? { noOffer: speed.noOffer } : {}) });
    show();
  }

  const offered = (): boolean => offerLive(speed, "root") || offerLive(speed, "lanes");
  const offerText = (): string => {
    const end = new Date(speed.offerUntil ?? 0).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", weekday: "short" });
    return `Ultrafast offer until ${end}: on for every model that has it, then back to the chosen speed (/speed both standard turns it off)`;
  };

  function setOffer(until: string | undefined): void {
    speed = { ...speed, offerUntil: until };
    if (!until) delete speed.offerUntil;
    const dir = runDir();
    if (dir) writeSpeed(dir, speed);
    show();
  }

  /** Ask the home's command now, then again every interval; a live offer needs no check before it ends. */
  function checkOffer(): Promise<void> {
    if (!offer) return Promise.resolve();
    if (checking) return checking;
    clearTimeout(timer);
    const asked = session;
    checking = readOffer(offer.command).then((until) => {
      if (!ui || session !== asked) return;
      const was = offered();
      if (until !== undefined && (until ?? undefined) !== speed.offerUntil) setOffer(until ?? undefined);
      if (!was && offered()) tell(ui, offerText());
    }).catch(() => {
      // The offer is a convenience; a failed check leaves the chosen speed.
    }).finally(() => {
      if (session !== asked) return;
      checking = null;
      schedule();
    });
    return checking;
  }

  function schedule(): void {
    if (!offer) return;
    clearTimeout(timer);
    const left = Date.parse(speed.offerUntil ?? "") - Date.now();
    const live = left > 0;
    timer = setTimeout(() => {
      if (live && ui && !offerLive({ ...speed, noOffer: [] }, "root")) {
        const used = (["root", "lanes"] as const).some((who) => !speed.noOffer?.includes(who));
        setOffer(undefined);
        if (used) tell(ui, `The Ultrafast offer ended: ${formatSpeed(speed)}`);
      }
      void checkOffer();
    }, live ? Math.min(left + 1_000, MAX_TIMER_MS) : offer.intervalMs);
    timer.unref();
  }

  /** Who stays off the offer after an explicit choice: a slower tier picked while one is live refuses it, for
   *  the rest of the run; `auto` or Ultrafast takes it again. */
  function optedOut(changed: Partial<Record<Who, Tier>>, auto = false): Who[] {
    const live = offerLive({ ...speed, noOffer: [] }, "root");
    return (["root", "lanes"] as const).filter((who) => {
      const tier = changed[who];
      const was = speed.noOffer?.includes(who) ?? false;
      return tier === undefined ? was : !auto && tier !== "ultrafast" && (live || was);
    });
  }

  async function choose(ctx: Ctx, who: "root" | "lanes", current: Tier, wait?: Wait): Promise<Tier | undefined> {
    const options = tiers.map((t) => labels[t]);
    const picked = await ctx.ui.select(`Speed for the ${who} (now ${current})`, options, wait);
    return tiers.find((t) => labels[t] === picked);
  }

  /** Orca keeps showing a dialog that pi has timed out, so these wait. Orca cancels an open one when a turn
   *  ends, so a dismissed question ends the rest. */
  async function askInChat(ctx: Ctx): Promise<void> {
    const launch = new AbortController();
    asking = launch;
    const wait = { signal: launch.signal };
    const effort = await chooseEffort(ctx, wait);
    await checking;
    if (!launch.signal.aborted && offered()) {
      asking = null;
      set({ root: "standard", lanes: "standard" });
      if (effort) tell(ctx, `effort ${currentEffort(ctx)} · ${describe(ctx)}`);
      return;
    }
    const root = effort ? await choose(ctx, "root", "standard", wait) : undefined;
    const lanes = root ? await choose(ctx, "lanes", "standard", wait) : undefined;
    if (launch.signal.aborted) return;
    asking = null;
    set({ root: root ?? "standard", lanes: lanes ?? "standard" });
    if (effort) tell(ctx, `effort ${currentEffort(ctx)} · ${describe(ctx)}`);
  }

  /** `effortKnown`: a resumed session already records its effort, so only the speeds are asked. */
  async function askAtLaunch(ctx: Ctx, effortKnown: boolean): Promise<void> {
    const wait = { timeout: ASK_TIMEOUT_MS };
    if (!effortKnown) await chooseEffort(ctx, wait);
    await checking;
    if (offered()) {
      set({ root: "standard", lanes: "standard" });
      ctx.ui.notify(`effort ${currentEffort(ctx)} · ${formatSpeed(speed)}`, "info");
      return;
    }
    const root = (await choose(ctx, "root", "standard", wait)) ?? "standard";
    const lanes = (await choose(ctx, "lanes", "standard", wait)) ?? "standard";
    set({ root, lanes });
    ctx.ui.notify(`effort ${currentEffort(ctx)} · ${formatSpeed(speed)}`, "info");
  }

  pi.on("session_start", (event, ctx) => {
    ui = ctx;
    session++;
    checking = null;
    clearTimeout(timer);
    stopAsking();
    const chat = isOrcaChat(ctx);
    const branch = ctx.sessionManager.getBranch();
    // The launcher makes a new run dir each time Orca reopens a chat or a terminal relaunches with resume, so
    // there the session's record counts too.
    const startup = (event as { reason?: string }).reason === "startup";
    const recorded = (type: string) => {
      if (!chat && !(startup && ctx.mode === "tui")) return undefined;
      const entry = branch.findLast((e) => e.type === "custom" && e.customType === type);
      return entry?.type === "custom" ? entry.data : undefined;
    };
    const dir = runDir();
    const effort = readEffort(dir) ?? parseEffort((recorded(EFFORT_ENTRY_TYPE) as { effort?: unknown } | undefined)?.effort);
    persistent = effort === "persistent";
    if (persistent && dir) writeEffort(dir, "persistent");
    // A session with history already holds its own level; only a fresh one starts at the launcher's.
    const fresh = startup && !branch.some((e) => e.type === "message");
    if (effort && effort !== "persistent" && fresh) pi.setThinkingLevel(effort);
    const saved = readSpeed(dir);
    const kept = saved ?? asSpeed(recorded(ENTRY_TYPE));
    if (kept) {
      speed = kept;
      if (!saved && dir) writeSpeed(dir, kept);
      noteLanes();
      show();
      void checkOffer();
      return;
    }
    speed = { ...STANDARD };
    show();
    void checkOffer();
    // Ask only a person, once per run at a terminal and once per new Orca chat, and never hold up startup.
    if (!dir) return;
    if (chat && fresh) void askInChat(ctx).catch(() => {});
    else if (startup && ctx.hasUI && ctx.mode === "tui") void askAtLaunch(ctx, !fresh && effort !== undefined).catch(() => {});
  });

  const rootTier = tierHook("root", () => speed);
  pi.on("before_provider_request", ({ payload }, ctx) => {
    const reasoned = persistent ? withPersistent(payload) : undefined;
    return rootTier({ payload: reasoned ?? payload }, ctx) ?? reasoned;
  });

  pi.on("before_agent_start", (event, ctx) => {
    const result = persisting(ctx.model) ? { systemPrompt: `${event.systemPrompt}\n\n${PERSISTENT_PROMPT}` } : undefined;
    if (!checking || offered()) return result;
    // A prompt given at launch would otherwise start before the first answer.
    let limit: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => { limit = setTimeout(resolve, FIRST_CHECK_WAIT_MS); });
    return Promise.race([checking, waited]).then(() => {
      clearTimeout(limit);
      return result;
    });
  });

  // /thinking and Shift+Tab change pi's own level, which persistent reasoning does not use. Orca's effort
  // picker changes it too and then shows that level as current, so in a chat the pick ends persistent.
  pi.on("thinking_level_select", (event, ctx) => {
    if (persisting(ctx.model)) {
      const picked = isOrcaChat(ctx) ? parseEffort(event.level) : undefined;
      if (picked) {
        setEffort(picked);
        tell(ctx, `effort ${picked}, from the next request; Orca's effort setting ended persistent reasoning`);
        return;
      }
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
        stopAsking();
        await chooseEffort(ctx);
      } else {
        const next = parseEffort(typed);
        if (!next || !effortsFor(ctx.model).includes(next)) {
          tell(ctx, `${next ? `${ctx.model?.id ?? "This model"} has no ${next} effort` : EFFORT_USAGE}; now ${currentEffort(ctx)}`, "warning");
          return;
        }
        stopAsking();
        setEffort(next);
      }
      tell(ctx, `effort ${currentEffort(ctx)}, from the next request`);
    },
  });

  pi.registerCommand("speed", {
    description: `Set the speed for the root or the lanes: ${usage.slice("usage: ".length)}`,
    getArgumentCompletions: (prefix: string) => {
      const words = prefix.split(/\s+/);
      const pool = words.length <= 1 ? ["root", "lanes", "both"] : [...choices];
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
        stopAsking();
        // A dismissed question changes nothing for its target, a live offer included.
        const root = await choose(ctx, "root", speed.root);
        const lanes = await choose(ctx, "lanes", speed.lanes);
        const changed = { ...(root ? { root } : {}), ...(lanes ? { lanes } : {}) };
        set({ ...changed, noOffer: optedOut(changed) });
        tell(ctx, describe(ctx));
        return;
      }
      const target = words[0].toLowerCase();
      const auto = offer !== null && words[1]?.toLowerCase() === "auto";
      const tier = auto ? "standard" : parseTier(words[1]);
      if (!["root", "lanes", "lane", "both"].includes(target) || !tier || !tiers.includes(tier) || words.length > 2) {
        tell(ctx, `${usage}; now ${formatSpeed(speed)}`, "warning");
        return;
      }
      stopAsking();
      const changed: Partial<Record<Who, Tier>> = {
        ...(target === "root" || target === "both" ? { root: tier } : {}),
        ...(target === "lanes" || target === "lane" || target === "both" ? { lanes: tier } : {}),
      };
      set({ ...changed, noOffer: optedOut(changed, auto) });
      if (auto && !offered()) await checkOffer();
      const lanesNote = runDir() ? "" : " (no loop run dir, so the lanes stay standard)";
      tell(ctx, `${describe(ctx)}, from the next request${lanesNote}`);
    },
  });

  pi.on("session_shutdown", () => {
    stopAsking();
    clearTimeout(timer);
    session++;
    checking = null;
    ui = null;
    show();
  });
}
