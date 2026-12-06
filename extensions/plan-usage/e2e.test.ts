// Real-CLI test: the pinned pi in RPC mode with the faux provider, the real extension and loop-status,
// whose panel shows the reading on its `plan` line. A companion
// extension answers the usage URL in place of the network, and CODEX_HOME is a temporary directory.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanupAll, FAUX_EXTENSION, freshDir, startPiRpc, writeFauxScript, type RpcEvent } from "../loop-guard/rpc-test-helpers.ts";

after(cleanupAll);
const planLine = (e: RpcEvent): string | undefined =>
  e.type === "extension_ui_request" && e.method === "setWidget" && e.widgetKey === "loop-status" && Array.isArray(e.widgetLines)
    ? (e.widgetLines as string[]).find((line) => line.startsWith("plan "))
    : undefined;
const isStatus = (e: RpcEvent): boolean => planLine(e) !== undefined;

function start(settings: object) {
  const agentDir = freshDir("plan-usage-home-");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
  const codexHome = freshDir("plan-usage-codex-");
  const token = ["fixture", "access", "value"].join("-");
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: token, account_id: "acct" } }));
  const marker = join(codexHome, "requests.log");
  const companion = join(freshDir("plan-usage-ext-"), "fetch.ts");
  writeFileSync(companion, `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://chatgpt.com/")) return real(url, init);
  appendFileSync(${JSON.stringify(marker)}, String(url) + "\\n");
  return new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: 82, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 3600 } } }));
};
export default function () {}
`);
  const session = startPiRpc({
    extensions: [FAUX_EXTENSION, companion, join(import.meta.dirname, "index.ts"), join(import.meta.dirname, "..", "loop-status", "index.ts")], agentDir, cwd: freshDir("plan-usage-cwd-"),
    subagentTempRoot: freshDir(), fauxScriptPath: writeFauxScript([{ match: ".*", text: "ok" }]), env: { CODEX_HOME: codexHome },
  });
  return { session, token, requests: () => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : []) };
}

test("enabled, the loop panel shows the plan usage on its plan line", { timeout: 30_000 }, async () => {
  const { session, token, requests } = start({ loopPi: { planUsage: { enabled: true } } });
  try {
    const status = await session.waitFor(isStatus, 20_000);
    assert.match(planLine(status)!, /^plan  82% wk · resets [A-Z][a-z]{2} \d\d:\d\d$/);
    assert.deepEqual(requests(), ["https://chatgpt.com/backend-api/wham/usage"]);
    assert.ok(!JSON.stringify(session.events).includes(token) && !session.stderr.join("").includes(token));
  } finally {
    await session.close();
  }
});

test("off by default, a whole turn fetches nothing and the panel has no plan line", { timeout: 30_000 }, async () => {
  const { session, requests } = start({});
  try {
    session.send({ type: "prompt", id: "p", message: "hello" });
    await session.waitFor((e) => e.type === "agent_settled", 20_000);
    assert.deepEqual(requests(), []);
    assert.equal(session.events.filter(isStatus).length, 0);
  } finally {
    await session.close();
  }
});
