// Test-only companion extension. It plays the parts of a root the status line reads but a bare
// test session lacks: pi-subagents' async lane events, loop-continuation's launch answer and its
// persisted state entry. Driven by prompt text, handled before any model turn:
//   lane-start <id> | lane-done <id> | lane-usage <id> (a completion with one costed step, $0.12) | timer <iso> | nudges <n> | launch <report path> | cap <n> |
//   jobs-changed <any> (pi-subagents 0.83.0's change notice, which carries no payload but a version)
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  let reportPath: string | null = null;
  let concurrency: number | null = null;
  pi.events.on("loop-continuation:query-launch", (data) => {
    (data as { reply: (r: unknown) => void }).reply(concurrency === null ? { reportPath } : { reportPath, concurrency });
  });
  pi.on("input", (event, ctx) => {
    const m = /^(lane-start|lane-done|lane-usage|timer|nudges|launch|cap|jobs-changed) (\S+)$/.exec(event.text.trim());
    if (!m) return { action: "continue" as const };
    const [, verb, arg] = m;
    const sessionId = ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId();
    if (verb === "lane-start") {
      pi.events.emit("subagent:async-started", { id: arg, sessionId, agent: "worker", deadlineAt: Date.now() + 3_600_000 });
    } else if (verb === "lane-done") {
      pi.events.emit("subagent:async-complete", { runId: arg, triggerTurn: false, results: [] });
    } else if (verb === "lane-usage") {
      const usage = { input: 100, output: 20, cacheRead: 30, cacheWrite: 4, cost: 0.12, turns: 3 };
      pi.events.emit("subagent:async-complete", { runId: arg, triggerTurn: false, results: [{ index: 0, model: "openai/gpt-6.2-sol:medium", usage }] });
    } else if (verb === "timer") {
      pi.events.emit("loop-wait:arm-timer", { at: arg, reason: "status test timer", reply: () => {} });
    } else if (verb === "nudges") {
      pi.appendEntry("loop-continuation-state", { armed: true, launch: null, nudgeCount: Number(arg), chainIncidentWritten: false });
    } else if (verb === "jobs-changed") {
      pi.events.emit("subagent:jobs-changed", { version: 1 });
    } else if (verb === "cap") {
      concurrency = Number(arg);
    } else {
      reportPath = arg;
    }
    return { action: "handled" as const };
  });
}
