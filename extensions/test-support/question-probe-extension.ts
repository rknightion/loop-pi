// For loop-questions/chat.test.ts: reports the pending question count and active tools as RPC status lines.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  let ctx: ExtensionContext | undefined;
  pi.on("session_start", (_event, next) => {
    ctx = next;
  });
  pi.on("before_agent_start", () => {
    ctx?.ui.setStatus("probe-tools", pi.getActiveTools().join(","));
  });
  pi.events.on("loop-questions:changed", (data) => {
    ctx?.ui.setStatus("probe-pending", String((data as { pendingCount: number }).pendingCount));
  });
}
