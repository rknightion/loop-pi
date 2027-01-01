// loop-pi runs one model family only: by default gpt-6.2-sol, gpt-6.1-terra, gpt-6.3-astra and gpt-6-luna on the
// `openai` provider, or whatever settings.json `loopPi.modelFamily` names, which can add models on other
// providers (`also`). Loaded by both loop-guard entries, so the
// root and every lane refuse a model outside the family three ways: a `subagent` call carrying a
// model (or run-deadline) override is blocked by subagentOverrideBlock in each entry's tool_call
// handler, selecting another model switches straight back, and a request for one is sent under a
// model name the provider rejects, so no call on a wrong model ever completes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { guardBlock } from "./guard-tag.ts";

// Registered only by extensions/test-support (never installed), so tests can run the guard offline.
const TEST_PROVIDER = "faux";

type ModelRef = { provider: string; id: string };

/** Further allowed models on another provider. `serviceTier: false` marks a provider that must not be sent
 *  OpenAI's `service_tier`; `ultrafast` maps its models to the model name that serves them at Ultrafast
 *  (SEAMS.md "Speed"). */
export interface ModelRoute {
  provider: string;
  pattern: RegExp;
  members: string[];
  serviceTier: boolean;
  ultrafast: Readonly<Record<string, string>>;
}

/** The allowed family and the route to fall back to, from the home's settings.json `loopPi` block:
 *  `modelFamily: {provider, pattern, name, members, also}` and `rootRoute: {provider, model, thinking}`.
 *  Defaults include the legacy Terra route for existing homes. */
export interface ModelFamilyConfig {
  provider: string;
  pattern: RegExp;
  name: string;
  members: string[];
  also: ModelRoute[];
  fallback: ModelRef;
}

const DEFAULT_FAMILY = {
  provider: "openai",
  pattern: "^(gpt-6\\.2-sol|gpt-6\\.1-terra|gpt-6\\.3-astra|gpt-6-luna)$",
  name: "gpt-6",
  members: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.3-astra", "gpt-6-luna"],
};
const DEFAULT_ROOT_ROUTE = { provider: "openai", model: "gpt-6.2-sol" };

const text = (value: unknown, fallback: string): string => (typeof value === "string" && value ? value : fallback);

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((m: unknown) => typeof m === "string");

/** A route's Ultrafast model names. Throws on a malformed map or a model the route does not admit. */
function ultrafastModels(raw: unknown, pattern: RegExp): Record<string, string> {
  if (raw === undefined) return {};
  const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
  if (!entries.length || !entries.every(([base, fast]) => pattern.test(base) && typeof fast === "string" && fast)) {
    throw new Error("modelFamily.also ultrafast must map the entry's models to model names");
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** The `also` routes. Throws on a malformed one, so that the caller falls back to the defaults. */
function alsoRoutes(raw: unknown): ModelRoute[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("modelFamily.also must be a list");
  return raw.map((entry: unknown) => {
    const route = (entry ?? {}) as Record<string, unknown>;
    const provider = text(route.provider, "");
    const pattern = text(route.pattern, "");
    if (!provider || !pattern) throw new Error("a modelFamily.also entry needs provider and pattern");
    const models = new RegExp(pattern);
    return {
      provider, pattern: models, members: strings(route.members) ? route.members : [], serviceTier: route.serviceTier !== false,
      ultrafast: ultrafastModels(route.ultrafast, models),
    };
  });
}

export function modelFamilyConfig(settings: unknown): ModelFamilyConfig {
  const loopPi = (settings as { loopPi?: Record<string, unknown> } | undefined)?.loopPi ?? {};
  const family = (loopPi.modelFamily ?? {}) as Record<string, unknown>;
  const route = (loopPi.rootRoute ?? {}) as Record<string, unknown>;
  let pattern: RegExp;
  let also: ModelRoute[];
  try {
    pattern = new RegExp(text(family.pattern, DEFAULT_FAMILY.pattern));
    also = alsoRoutes(family.also);
  } catch {
    return modelFamilyConfig({});
  }
  // A pattern-only overlay reports the default members it actually admits.
  const members = strings(family.members)
    ? family.members
    : DEFAULT_FAMILY.members.filter((m) => pattern.test(m));
  return {
    provider: text(family.provider, DEFAULT_FAMILY.provider),
    pattern,
    name: text(family.name, DEFAULT_FAMILY.name),
    members,
    also,
    fallback: { provider: text(route.provider, DEFAULT_ROOT_ROUTE.provider), id: text(route.model, DEFAULT_ROOT_ROUTE.model) },
  };
}

/** The config for a home: its settings.json, or the defaults when that is absent or unreadable. */
export function loadModelFamilyConfig(agentDir: string): ModelFamilyConfig {
  try {
    return modelFamilyConfig(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")));
  } catch {
    return modelFamilyConfig({});
  }
}

// Set from the home's settings when an entry installs the guard; the defaults until then.
let active = modelFamilyConfig({});

export function isAllowedModel(provider: string, id: string, config: ModelFamilyConfig = active): boolean {
  if (provider === TEST_PROVIDER) return true;
  // An Ultrafast name is only ever put on a request, even where a broad pattern would admit it.
  if (config.also.some((route) => route.provider === provider && Object.values(route.ultrafast).includes(id))) return false;
  return [config, ...config.also].some((route) => provider === route.provider && route.pattern.test(id));
}

/** Whether a provider may be sent OpenAI's `service_tier`: every one, unless its `also` route says not. */
export function takesServiceTier(provider: string | undefined, config: ModelFamilyConfig): boolean {
  return !config.also.some((route) => route.provider === provider && !route.serviceTier);
}

/** The model name that serves this provider's model at Ultrafast, or undefined when the home names none. */
export function ultrafastModel(provider: string | undefined, model: unknown, config: ModelFamilyConfig): string | undefined {
  if (typeof model !== "string") return undefined;
  return config.also.find((route) => route.provider === provider && Object.hasOwn(route.ultrafast, model))?.ultrafast[model];
}

/** Every `model` override anywhere in a `subagent` call's input. Agent files pin the gpt-6 route,
 *  so any override is refused, whatever its value or type. */
export function subagentModelOverrides(input: unknown): string[] {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (key === "model" && inner !== undefined && inner !== null) {
          found.push(typeof inner === "string" ? inner : JSON.stringify(inner));
        } else walk(inner);
      }
    }
  };
  walk(input);
  return found;
}

/** The payload to send instead when the active model is outside the family, else undefined. */
export function refusedPayload(model: ModelRef | undefined, payload: unknown, config: ModelFamilyConfig = active): unknown {
  if (!model || isAllowedModel(model.provider, model.id, config)) return undefined;
  if (!payload || typeof payload !== "object" || typeof (payload as { model?: unknown }).model !== "string") return undefined;
  return { ...(payload as object), model: `loop-pi-refused:${model.id}` };
}

async function enforceActiveModel(pi: ExtensionAPI, ctx: ExtensionContext, previous?: ModelRef): Promise<void> {
  const current = ctx.model;
  if (!current || isAllowedModel(current.provider, current.id)) return;
  const back = previous && isAllowedModel(previous.provider, previous.id) ? previous : active.fallback;
  const target = ctx.modelRegistry.find(back.provider, back.id);
  const switched = target ? await pi.setModel(target) : false;
  ctx.ui.notify(
    `loop-pi runs the ${active.name} family only; refused ${current.provider}/${current.id}` +
      (switched ? `, switched to ${back.provider}/${back.id}.` : ". Requests on it will be rejected."),
    "error",
  );
}

export function installModelFamily(pi: ExtensionAPI): void {
  active = loadModelFamilyConfig(getAgentDir());
  pi.on("session_start", (_event, ctx) => enforceActiveModel(pi, ctx));
  pi.on("model_select", (event, ctx) => enforceActiveModel(pi, ctx, event.previousModel));
  pi.on("before_provider_request", (event, ctx) => refusedPayload(ctx.model, event.payload));
}

const DEADLINE_KEYS = new Set(["timeoutMs", "maxRuntimeMs"]);

/** Run-deadline overrides at the call or task level. A host `acceptance` gate's own timeout is not one. */
function deadlineOverrides(input: unknown): string[] {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (DEADLINE_KEYS.has(key) && inner !== undefined && inner !== null) found.push(`${key}=${JSON.stringify(inner)}`);
        else if (key !== "acceptance") walk(inner);
      }
    }
  };
  walk(input);
  return found;
}

/** The block verdict for a `subagent` call carrying a model or run-deadline override, else undefined.
 *  Agent files pin both; a shortened deadline leaves a lane minutes of work after the checkpoint steer. */
export function subagentOverrideBlock(
  input: unknown,
  config: ModelFamilyConfig = active,
): { block: true; reason: string } | undefined {
  const models = subagentModelOverrides(input);
  const members = [config, ...config.also].flatMap((route) => (route.members.length ? route.members : [route.pattern.source]));
  if (models.length > 0) {
    return guardBlock(
      "loop-rule",
      `loop-guard: pass no model override to subagent; agent files pin the ${config.name} family route ` +
        `(${members.join(", ")}). Refused: ${models.join(", ")}`,
    );
  }
  const deadlines = deadlineOverrides(input);
  if (deadlines.length > 0) {
    return guardBlock(
      "loop-rule",
      "loop-guard: pass no run deadline override to subagent (timeoutMs/maxRuntimeMs); each agent file pins " +
        `its run deadline and the checkpoint steer comes 10 minutes before it. Refused: ${deadlines.join(", ")}`,
    );
  }
  return undefined;
}
