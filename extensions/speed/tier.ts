// Speed tiers (SEAMS.md "Speed"): the OpenAI service tier the root and the lanes ask for, chosen by the
// owner at launch or with /speed and kept in `<run dir>/speed.json`. The root sets its own requests' tier;
// each lane reads the file before every request, so a change applies to running lanes from their next one.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadModelFamilyConfig, takesServiceTier } from "../loop-guard/model-family.ts";

export const TIERS = ["standard", "fast", "ultrafast"] as const;
export type Tier = (typeof TIERS)[number];
export interface Speed {
  root: Tier;
  lanes: Tier;
}
export const STANDARD: Speed = { root: "standard", lanes: "standard" };
export const SPEED_FILE = "speed.json";

/** The request `service_tier` for a tier; standard sends none, so the provider's default applies. */
export const WIRE: Record<Tier, string | undefined> = { standard: undefined, fast: "priority", ultrafast: "ultrafast" };

/** A tier from what the owner typed: `normal` and `default` mean standard. */
export function parseTier(raw: string | undefined): Tier | undefined {
  const value = raw?.trim().toLowerCase();
  if (value === "normal" || value === "default") return "standard";
  return (TIERS as readonly string[]).includes(value ?? "") ? (value as Tier) : undefined;
}

/** Models OpenAI serves at Fast but not at Ultrafast. The backend accepts the request anyway and does not
 *  say so, so the fallback has to happen here. Remove a model once it gains Ultrafast. */
const NO_ULTRAFAST = new Set(["gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna"]);
const lacksUltrafast = (id: unknown): boolean => typeof id === "string" && NO_ULTRAFAST.has(id.replace(/^openai\//, ""));

/** The payload with the tier's `service_tier`, or undefined (unchanged) for standard or a payload
 *  that is not a plain object. */
export function withTier(payload: unknown, tier: Tier, model?: string, onFallback?: () => void): unknown {
  const wire = WIRE[tier];
  if (!wire || !payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const body = payload as Record<string, unknown>;
  if (tier === "ultrafast" && [model, body.model].some(lacksUltrafast)) {
    onFallback?.();
    return { ...body, service_tier: WIRE.fast };
  }
  return { ...body, service_tier: wire };
}

/** Resolve per request, including resumed sessions and model switches. Warn once per fallback. A provider the
 *  home marks `serviceTier: false` is sent none, whatever the chosen tier. */
export function tierHook(who: "root" | "lane", selected: () => Tier) {
  let warned = false;
  const family = loadModelFamilyConfig(getAgentDir());
  return ({ payload }: { payload: unknown }, ctx: ExtensionContext) => {
    if (!takesServiceTier(ctx.model?.provider, family)) return undefined;
    let fallback = false;
    const next = withTier(payload, selected(), ctx.model?.id, () => { fallback = true; });
    if (fallback && !warned) ctx.ui.notify(`${ctx.model?.id ?? "This model"} has no Ultrafast, so this ${who} uses Fast.`, "warning");
    warned = fallback;
    return next;
  };
}

/** Both tiers from a saved record, or undefined when either is missing or unknown. */
export function asSpeed(raw: unknown): Speed | undefined {
  const saved = raw as Record<string, unknown> | null | undefined;
  const root = parseTier(String(saved?.root));
  const lanes = parseTier(String(saved?.lanes));
  return root && lanes ? { root, lanes } : undefined;
}

/** The run's speed, or undefined when there is no run dir, no file or it does not parse. */
export function readSpeed(runDir: string | undefined): Speed | undefined {
  if (!runDir) return undefined;
  try {
    return asSpeed(JSON.parse(readFileSync(join(runDir, SPEED_FILE), "utf8")));
  } catch {
    return undefined;
  }
}

/** Replace the run's speed atomically, so a lane never reads half a file. */
export function writeSpeed(runDir: string, speed: Speed, now = Date.now()): void {
  mkdirSync(runDir, { recursive: true });
  const tmp = join(runDir, `.${SPEED_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ root: speed.root, lanes: speed.lanes, at: new Date(now).toISOString() }) + "\n");
  renameSync(tmp, join(runDir, SPEED_FILE));
}

const SHORT: Record<Tier, string> = { standard: "std", fast: "fast", ultrafast: "ultra" };
/** `{root, lanes}` as the short names the status shows: `std`, `fast`, `ultra`. */
export const shortSpeed = (s: Speed): { root: string; lanes: string } => ({ root: SHORT[s.root], lanes: SHORT[s.lanes] });
export const formatSpeed = (s: Speed): string => `speed root ${SHORT[s.root]} · lanes ${SHORT[s.lanes]}`;
