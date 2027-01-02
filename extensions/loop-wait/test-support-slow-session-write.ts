// Test-only companion extension for child-delivery.e2e.test.ts, loaded into the scout only. Holds
// the session-file write of each of its assistant replies. pi notifies its listeners, including
// pi-subagents' artifact transcript writer, before it appends the session entry, so this widens the
// window in which the reply is in the transcript but not yet in the session file.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HOLD_MS = 1500;

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    const manager = ctx.sessionManager as unknown as { appendMessage(message: { role: string }): string };
    const append = manager.appendMessage.bind(manager);
    manager.appendMessage = (message) => {
      if (message.role === "assistant") {
        // Synchronous: pi appends in the same turn of the event loop as it notifies listeners.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
      }
      return append(message);
    };
  });
}
