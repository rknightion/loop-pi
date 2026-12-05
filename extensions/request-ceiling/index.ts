// Per-request ceiling (SEAMS.md "Request ceiling"). Installed by both loop-guard entries, so the
// root and every lane get it. pi's own bounds do not cover a request that keeps streaming
// reasoning: `httpIdleTimeoutMs` is an idle timer that every streamed event resets, and the
// provider `timeoutMs` stops at the response headers. This adds inactivity and absolute bounds per model
// request, and turns an empty output-budget stop into an incident instead of a silent stop.
//
// - A timer starts at `turn_start` (pi's agent loop sends exactly one model request per turn, and
//   a retry is a new turn) and ends at the assistant `message_end`. `before_provider_request` is
//   not used: only providers that call `onPayload` emit it. When the timer fires first, the run is
//   aborted (`ctx.abort()`, the supported way to stop the in-flight request).
// - An assistant `length` stop with no text and no tool call is rewritten at `message_end` as an
//   error whose text pi neither retries nor compacts for.
// - At `agent_settled` either case sends one `loop-request-incident` custom message that starts a
//   new turn, up to `maxFollowUps` in a row; a request that completes resets the chain. After
//   that, the message is appended without starting a turn and an `-exhausted` incident is written.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow, isRetryableAssistantError, retryDelayMs } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { newProgress, observeAssistantEvent, type RequestProgress } from "../call-timing/progress.ts";
import { publishCeilingPolicy } from "../call-timing/writer.ts";
import { AUTH_RETRY_LIMIT, AUTH_RETRY_MIN_DELAY_MS, AUTH_RETRY_TEXT, hardStopFor, hardStopText, isRetryableAuthentication } from "./hard-stop.ts";
import { backoffConfig, classifyRetryError, extraRetryDelayMs, retryAfterMs, retryPolicy } from "./backoff.ts";
import {
  type CeilingConfig,
  EMPTY_LENGTH_ERROR,
  INCIDENT_CUSTOM_TYPE,
  type Incident,
  ceilingConfig,
  incidentText,
  isEmptyLengthStop,
  writeRequestIncident,
} from "./core.ts";

function readSettings(ctx?: ExtensionContext): unknown {
  if (ctx) {
    const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
    // A settings file pi could not read falls back to the home's own settings, as pi itself does.
    if (settings.drainErrors().length) return settings.getGlobalSettings();
    return settings.getSettings();
  }
  try {
    return JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"));
  } catch {
    return {};
  }
}

function loadConfig(): CeilingConfig {
  return ceilingConfig(readSettings());
}

export function installRequestCeiling(pi: ExtensionAPI, supplied: CeilingConfig = loadConfig()): void {
  const config = ceilingConfig({loopPi: {requestCeiling: supplied}});
  publishCeilingPolicy(config);
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startedAt = 0;
  let progress: RequestProgress | undefined;
  let active = false;
  let pending: Incident | undefined;
  let consecutive = 0;
  let sessionId = "";

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    // A new or switched session starts a fresh chain; nothing carries over from the last one.
    stopTimer();
    generation++;
    pending = undefined;
    active = false;
    progress = undefined;
    consecutive = 0;
    sessionId = ctx.sessionManager.getSessionId();
  });

  const expiredLimit = (now: number): "inactivity" | "absolute" | undefined => {
    if (now - startedAt >= config.absoluteMs) return "absolute";
    if (now - (progress?.lastModelEventAt ?? startedAt) >= config.inactivityMs) return "inactivity";
    return undefined;
  };
  const expire = (ctx: ExtensionContext, kind: "inactivity" | "absolute", now: number) => {
    stopTimer(); active = false;
    pending = {kind: "wall-clock", model: ctx.model?.id ?? "unknown", elapsedMs: now - startedAt,
      wallClockMs: kind === "absolute" ? config.absoluteMs : config.inactivityMs,
      limitType: kind, absoluteMs: config.absoluteMs, inactivityMs: config.inactivityMs,
      idleMs: now - (progress?.lastModelEventAt ?? startedAt), lastModelEventAt: progress?.lastModelEventAt ?? null};
    // An owner Esc already aborted this run: the stop is theirs, so announce no harness abort
    // (loop-state would rewrite the owner's held notices). abort() on an aborted run is a no-op.
    if (!ctx.signal?.aborted) pi.events.emit("loop-recovery:request-timeout", { limitType: kind });
    ctx.abort();
  };
  const arm = (ctx: ExtensionContext) => {
    stopTimer();
    if (!active) return;
    const mine = generation;
    const now = Date.now(); const kind = expiredLimit(now);
    if (kind) { expire(ctx, kind, now); return; }
    const next = Math.min(startedAt + config.absoluteMs, (progress?.lastModelEventAt ?? startedAt) + config.inactivityMs);
    timer = setTimeout(() => { if (active && mine === generation) arm(ctx); }, Math.max(1, next - now));
    timer.unref?.();
  };
  pi.on("turn_start", (_event, ctx: ExtensionContext) => {
    stopTimer(); generation++; active = true; startedAt = Date.now();
    progress = newProgress({session: sessionId || null, request: "ceiling", turn: 1,
      provider: ctx.model?.provider ?? null, model: ctx.model?.id ?? null, api: ctx.model?.api ?? null}, startedAt);
    arm(ctx);
  });
  pi.on("message_update", (event, ctx: ExtensionContext) => {
    if (!active || !progress || event.message.role !== "assistant") return;
    const now = Date.now(); const kind = expiredLimit(now);
    if (kind) { expire(ctx, kind, now); return; }
    if (observeAssistantEvent(progress, event.assistantMessageEvent, now)) arm(ctx);
  });

  pi.on("message_end", (event, ctx: ExtensionContext) => {
    const message = event.message as { role?: string; stopReason?: string; model?: string; content?: unknown };
    if (message.role !== "assistant") return;
    // The SDK emits terminal done directly as message_end, without a progress update.
    // A delayed timer must not let terminal success execute tools after its deadline.
    const overdue = active && (message.stopReason === "stop" || message.stopReason === "toolUse")
      ? expiredLimit(Date.now()) : undefined;
    if (overdue) {
      expire(ctx, overdue, Date.now());
      generation++;
      return {message: {...event.message, stopReason: "aborted", errorMessage: "Request was aborted at the loop-pi request deadline"} as typeof event.message};
    }
    stopTimer();
    active = false;
    generation++;
    if (message.stopReason === "stop" || message.stopReason === "toolUse") {
      consecutive = 0;
      return;
    }
    if (isEmptyLengthStop(message)) {
      pending = {
        kind: "empty-length",
        model: message.model ?? ctx.model?.id ?? "unknown",
        elapsedMs: startedAt ? Date.now() - startedAt : 0,
        wallClockMs: config.wallClockMs,
      };
      return { message: { ...event.message, stopReason: "error", errorMessage: EMPTY_LENGTH_ERROR } as typeof event.message };
    }
    return;
  });

  pi.on("agent_settled", (_event, ctx: ExtensionContext) => {
    active = false;
    stopTimer();
    const incident = pending;
    pending = undefined;
    if (!incident) return;
    consecutive++;
    const continuing = consecutive <= config.maxFollowUps;
    const attempt = continuing ? consecutive : config.maxFollowUps;
    writeRequestIncident(getAgentDir(), sessionId, ctx.cwd, incident, consecutive, !continuing);
    pi.sendMessage(
      {
        customType: INCIDENT_CUSTOM_TYPE,
        content: incidentText(incident, attempt, config.maxFollowUps, continuing),
        display: true,
        details: { limitType: incident.limitType ?? null, inactivityMs: incident.inactivityMs ?? config.inactivityMs, absoluteMs: incident.absoluteMs ?? config.absoluteMs, wallClockMs: incident.wallClockMs, idleMs: incident.idleMs ?? null, lastModelEventAt: incident.lastModelEventAt ?? null, kind: incident.kind, attempt: consecutive, exhausted: !continuing, elapsedMs: incident.elapsedMs },
      },
      { triggerTurn: continuing },
    );
  });

  pi.on("session_shutdown", () => {
    active = false;
    stopTimer();
  });
}

/**
 * Retry and hard stops (SEAMS.md "Retry and hard stops"): pi's native retry handles every transient
 * failure. At `message_end` we either scrub and admit a narrowly evidenced HTTP 401 to that
 * same retry machinery, or scrub an owner-actionable refusal so pi's classifier rejects it.
 *
 * Retry backoff (SEAMS.md "Retry backoff"): jitter on ordinary retries and minimum waits on 429
 * and these 401s, added in front of pi's own retry wait. pi awaits `agent_end` before it decides to
 * retry and sleeps its own `retryDelayMs`, so a wait here delays the retry without touching pi's
 * policy. Without this extension pi's backoff is unchanged.
 *
 * The attempt number mirrors pi's counter: pi retries a run whose last assistant message is a
 * retryable error (not a context overflow) while attempts remain, resets on any non-error
 * assistant message, and is always back at zero once the run settles.
 */
export function installRetryBackoff(pi: ExtensionAPI, loadSettings: (ctx?: ExtensionContext) => unknown = readSettings): void {
  let attempt = 0;
  let authAttempts = 0;
  let routeAtTurnStart: string | undefined;
  let pendingAuthRoute: string | undefined;
  // The latest HTTP response in the current turn, including responses the provider rejected.
  let responseStatus: number | undefined;
  let serverRetryAfterMs: number | undefined;

  function route(ctx: ExtensionContext): string | undefined {
    const model = ctx.model;
    // A virtual selection can route pi's native retry to a different provider.
    return model && model.api !== "pi-virtual"
      ? JSON.stringify([model.provider, model.id, model.api, model.baseUrl, ctx.thinkingLevel])
      : undefined;
  }

  const clearRetry = () => {
    attempt = authAttempts = 0;
    pendingAuthRoute = routeAtTurnStart = undefined;
    responseStatus = serverRetryAfterMs = undefined;
  };
  pi.on("session_start", clearRetry);
  pi.on("agent_settled", clearRetry);

  pi.on("turn_start", (_event, ctx) => {
    routeAtTurnStart = route(ctx);
    if (pendingAuthRoute !== undefined && (pendingAuthRoute !== routeAtTurnStart || ctx.hasPendingMessages())) ctx.abort();
    pendingAuthRoute = undefined;
    responseStatus = serverRetryAfterMs = undefined;
  });

  pi.on("after_provider_response", (event) => {
    responseStatus = event.status;
    serverRetryAfterMs = event.status >= 400 ? retryAfterMs(event.headers) : undefined;
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const message = event.message as AssistantMessage;
    if (message.stopReason !== "error") { attempt = authAttempts = 0; return; }
    const stop = hardStopFor(message);
    if (!stop) return;
    if (stop.category === "authentication" && responseStatus === 401 && message.content.length === 0
      && authAttempts < AUTH_RETRY_LIMIT && !ctx.signal?.aborted && !ctx.hasPendingMessages()
      && routeAtTurnStart !== undefined && routeAtTurnStart === route(ctx)
      && ctx.model?.provider === message.provider && ctx.model?.id === message.model && ctx.model?.api === message.api
      && isRetryableAuthentication(message.errorMessage ?? "") && !isContextOverflow(message, ctx.model.contextWindow)) {
      const policy = retryPolicy(loadSettings(ctx));
      if (policy.enabled && attempt + 1 <= policy.maxRetries) {
        pendingAuthRoute = routeAtTurnStart;
        return { message: { ...message, errorMessage: AUTH_RETRY_TEXT,
          loopPiAuthRetry: { attempt: ++authAttempts, limit: AUTH_RETRY_LIMIT, status: 401 } } };
      }
    }
    return { message: { ...message, errorMessage: hardStopText(stop), loopPiHardStop: stop } };
  });

  pi.on("agent_end", async (event, ctx: ExtensionContext) => {
    const last = [...event.messages].reverse().find((m) => (m as { role?: string }).role === "assistant") as
      | AssistantMessage
      | undefined;
    if (!last || last.stopReason !== "error") return;
    const settings = loadSettings(ctx);
    const policy = retryPolicy(settings);
    if (!policy.enabled) return;
    if (!isRetryableAssistantError(last) || isContextOverflow(last, ctx.model?.contextWindow ?? 0)) return;
    if (attempt + 1 > policy.maxRetries) return;
    attempt++;
    const nativeDelayMs = retryDelayMs(policy, attempt);
    const extra = last.errorMessage === AUTH_RETRY_TEXT
      ? Math.max(0, AUTH_RETRY_MIN_DELAY_MS - nativeDelayMs)
      : extraRetryDelayMs(classifyRetryError(last.errorMessage), nativeDelayMs, backoffConfig(settings), Math.random, serverRetryAfterMs);
    if (extra > 0) await abortableSleep(extra, ctx.signal);
  });
}

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Standalone entry for tests; installed homes reach both through the loop-guard entries.
export default function (pi: ExtensionAPI) {
  installRequestCeiling(pi);
  installRetryBackoff(pi);
}
