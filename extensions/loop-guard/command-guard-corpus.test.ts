import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { awsProfileIsSso } from "./guard-paths.ts";
import { evaluateBashCommand, type LaneContext, type Role } from "./rules.ts";

interface CorpusVector {
  id: string;
  rule: string;
  command: string;
  cwd?: string;
  expect: "allow" | "deny";
  harnesses?: string[];
  inject_parser_error?: string;
}

interface CorpusFile {
  schema_version: number;
  description: string;
  harnesses: string[];
  parsers: string[];
  pending_harnesses: string[];
  vectors: CorpusVector[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS_PATH = join(HERE, "fixtures", "command-guard-vectors.json");
const CORPUS = JSON.parse(readFileSync(CORPUS_PATH, "utf-8")) as CorpusFile;

// Build macOS home path at runtime so the public repo stays free of home-path literals.
const MACOS_HOME = `/${"U"}sers/alice`;
const REPO = "/tmp/corpus-repo";
const OTHER_REPO = "/tmp/corpus-other-repo";
const NESTED_WT = `${REPO}/codex/automations/renovate/owned-work/run-1`;

function expand(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value
    .replaceAll("{repo}", REPO)
    .replaceAll("{other_repo}", OTHER_REPO)
    .replaceAll("{nested_wt}", NESTED_WT)
    .replaceAll("{macos_home}", MACOS_HOME);
}

function fakeRepoRoot(dir: string): string | undefined {
  if (dir === NESTED_WT || dir.startsWith(`${NESTED_WT}/`)) return NESTED_WT;
  if (dir === OTHER_REPO || dir.startsWith(`${OTHER_REPO}/`)) return OTHER_REPO;
  if (dir === REPO || dir.startsWith(`${REPO}/`)) return REPO;
  return undefined;
}

// The AWS config the aws-non-sso vectors are judged against: which profiles count as AWS SSO. The
// guard reads $AWS_CONFIG_FILE, so the corpus never touches a real ~/.aws/config.
const AWS_CONFIG = `\
[default]
sso_session = corpus
sso_account_id = 111111111111
sso_role_name = ReadOnly
region = eu-west-2

[profile corpus-sso.AdministratorAccess]
sso_session = corpus
sso_account_id = 111111111111
sso_role_name = AdministratorAccess

[profile corpus-sso-legacy]
sso_start_url = https://corpus.awsapps.com/start
sso_region = eu-west-2
sso_account_id = 111111111111
sso_role_name = ReadOnly

[profile corpus-sso-util]
credential_process = aws-sso-util credential-process --profile corpus-sso.AdministratorAccess

[profile corpus-static-process]
credential_process = /usr/local/bin/fetch-static-keys

[profile corpus-static-admin]
region = eu-west-2
s3 =
  max_concurrent_requests = 20

[sso-session corpus]
sso_start_url = https://corpus.awsapps.com/start
sso_region = eu-west-2
`;
const AWS_DIR = mkdtempSync(join(tmpdir(), "loop-guard-aws-corpus-"));
const AWS_CONFIG_PATH = join(AWS_DIR, "config");
writeFileSync(AWS_CONFIG_PATH, AWS_CONFIG);
process.env.AWS_CONFIG_FILE = AWS_CONFIG_PATH;
after(() => rmSync(AWS_DIR, { recursive: true, force: true }));

const SYMMETRIC_VECTORS = CORPUS.vectors.filter((v) => v.harnesses === undefined);

// Vectors allowed by the five promoted every-role guards (and thus allowed for root),
// but intentionally blocked for lanes by lane-only GitHub secret/API write rules.
const LANE_ONLY_DENY_IDS = new Set([
  "revoked-secret-allow-other-secret",
  "revoked-secret-allow-variables-endpoint",
  "revoked-secret-allow-redirect-target",
]);

const RULE_DENY_NEEDLES: Record<string, RegExp> = {
  "revoked-secret": /revoked/i,
  "codex-staging": /machine-local/i,
  "native-config-dir": /CLAUDE_CONFIG_DIR/,
  "repl-unicode-escape": /\\u\{1b\}/,
  "aws-non-sso": /aws sso login/,
};

test("command-guard corpus metadata and unique vector ids", () => {
  assert.equal(CORPUS.schema_version, 1);
  assert.ok(CORPUS.parsers.includes("loop-guard"));
  assert.deepEqual(CORPUS.pending_harnesses, []);
  const ids = CORPUS.vectors.map((v) => v.id);
  assert.equal(ids.length, new Set(ids).size, "duplicate vector id in corpus");
  assert.ok(SYMMETRIC_VECTORS.length >= 90, `expected expanded symmetric corpus, got ${SYMMETRIC_VECTORS.length}`);
});

for (const role of ["root", "lane"] as const satisfies readonly Role[]) {
  test(`command-guard shared corpus parity (${role})`, async (t) => {
    for (const vector of SYMMETRIC_VECTORS) {
      await t.test(vector.id, () => {
        const command = expand(vector.command) ?? "";
        const cwd = expand(vector.cwd) ?? REPO;
        const lane: LaneContext = { cwd, repoRoot: fakeRepoRoot, awsProfileIsSso };
        const decision = evaluateBashCommand(command, role, 0, lane);
        const expectDeny = vector.expect === "deny" || (role === "lane" && LANE_ONLY_DENY_IDS.has(vector.id));
        assert.equal(
          decision.block,
          expectDeny,
          `[${role}] ${vector.id}: ${JSON.stringify(command)} -> ${JSON.stringify(decision)}`,
        );
        if (vector.expect === "deny") {
          const needle = RULE_DENY_NEEDLES[vector.rule];
          assert.ok(needle, `missing needle for rule ${vector.rule}`);
          assert.match(
            decision.reason ?? "",
            needle,
            `[${role}] ${vector.id}: expected ${needle} in ${JSON.stringify(decision.reason)}`,
          );
        }
      });
    }
  });
}
