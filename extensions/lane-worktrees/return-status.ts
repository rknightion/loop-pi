import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isLaneReturnStatus, parseLaneReturn } from "../loop-state/core.ts";

const ADVISORY = "lane-worktrees-return-advisory";

/** Ask once, inside the child, without changing its report or requiring a corrected reply. */
export function registerReturnStatusAdvisory(pi: ExtensionAPI): void {
  let asked = false;
  pi.on("session_start", (_event, ctx) => {
    asked = ctx.sessionManager.getBranch().some((entry) => entry.type === "custom_message" && entry.customType === ADVISORY);
  });
  pi.on("agent_before_settle", (event) => {
    if (asked || event.outcome !== "completed") return;
    const message = event.context.contextMessages.findLast((m) => m.role === "assistant");
    if (message?.role !== "assistant" || message.stopReason !== "stop") return;
    const text = message.content.flatMap((p) => p.type === "text" ? [p.text] : []).join("\n");
    const block = parseLaneReturn(text);
    if (!block || isLaneReturnStatus(block.status)) return;
    asked = true;
    return {
      entries: [...event.entries, {
        type: "custom_message" as const,
        customType: ADVISORY,
        content: "Restate your lane return once, with the full lane-return block and a valid status: complete (proved; or for a reviewer, review finished), candidate (change done, proof owed in CI), partial (list unfinished work), blocked (needs the root), or failed. For a reviewer, put PASS or FAIL in verdict. Keep the evidence and follow-ups. Do not resume work or run tools just to restate the report.",
        display: false,
      }],
      continue: true,
    };
  });
}
