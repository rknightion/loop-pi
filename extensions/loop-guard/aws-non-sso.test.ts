// aws-non-sso beyond the shared corpus (command-guard-corpus.test.ts): the AWS config reader, the
// shapes the corpus does not name, the fail-closed paths and the verdict wording.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import { awsProfileIsSso, parseAwsConfig } from "./guard-paths.ts";
import { evaluateBashCommand, parseCommand, type LaneContext, type Role } from "./rules.ts";

const ROLES: readonly Role[] = ["root", "lane"];
const MESSAGE =
  "[guard:loop-rule] BLOCKED: AWS is reached only through AWS SSO. If the SSO session has expired, stop and ask " +
  "the user to run 'aws sso login' (name the profile); do not try other profiles, static keys or ~/.aws/credentials.";
// Built at run time so the public repository carries no home-path literal.
const HOME_DIR = `/${"U"}sers/alice`;

const SAVED = { AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE, HOME: process.env.HOME };
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "loop-guard-aws-"));
});

afterEach(() => {
  for (const [name, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

function useConfig(text: string, name = "config"): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  process.env.AWS_CONFIG_FILE = path;
  return path;
}

test("awsProfileIsSso: the SSO keys, [default] and credential_process", () => {
  useConfig(`[default]
sso_session = work

[profile keyed]
SSO_Start_URL: https://example.invalid/start

[profile account]
sso_account_id = 111111111111

[profile util]
credential_process = /opt/bin/aws-sso-util credential-process --profile keyed

[profile other-process]
credential_process = /opt/bin/fetch-keys

[profile bare]
region = eu-west-2

[profile empty]
sso_session =

[profile nested]
s3 =
  sso_session = looks-like-a-key

[profile static]
# sso_session = commented out
; sso_account_id = commented out
region = eu-west-2
`);
  for (const profile of ["default", "keyed", "account", "util"]) assert.equal(awsProfileIsSso(profile), true, profile);
  for (const profile of ["other-process", "bare", "empty", "nested", "static", "missing", "work"]) {
    assert.equal(awsProfileIsSso(profile), false, profile);
  }
});

test("awsProfileIsSso: [profile default] counts for default, and repeated sections merge", () => {
  useConfig("[profile default]\nsso_session = work\n\n[profile twice]\nregion = eu-west-2\n\n[profile twice]\nsso_session = work\n");
  assert.equal(awsProfileIsSso("default"), true);
  assert.equal(awsProfileIsSso("twice"), true);
});

test("awsProfileIsSso: a file that cannot be read names no SSO profile", () => {
  useConfig("sso_session = before-any-section\n[default]\nsso_session = work\n");
  assert.equal(awsProfileIsSso("default"), false);
  useConfig("[default]\nsso_session = work\nthis line has no separator\n");
  assert.equal(awsProfileIsSso("default"), false);
  useConfig("[default]\n= value\n");
  assert.equal(awsProfileIsSso("default"), false);
  process.env.AWS_CONFIG_FILE = join(dir, "absent");
  assert.equal(awsProfileIsSso("default"), false);
});

test("awsProfileIsSso: no AWS_CONFIG_FILE reads ~/.aws/config, and a leading ~ expands", () => {
  process.env.HOME = dir;
  delete process.env.AWS_CONFIG_FILE;
  assert.equal(awsProfileIsSso("home"), false);
  mkdirSync(join(dir, ".aws"));
  writeFileSync(join(dir, ".aws", "config"), "[profile home]\nsso_session = work\n");
  assert.equal(awsProfileIsSso("home"), true);
  process.env.AWS_CONFIG_FILE = "";
  assert.equal(awsProfileIsSso("home"), true);
  writeFileSync(join(dir, "extra"), "[profile extra]\nsso_session = work\n");
  process.env.AWS_CONFIG_FILE = "~/extra";
  assert.equal(awsProfileIsSso("extra"), true);
  assert.equal(awsProfileIsSso("home"), false);
});

test("parseAwsConfig: keys are lower-cased and continuation lines stay with their key", () => {
  const sections = parseAwsConfig("[profile p]\nS3 =\n  max_concurrent_requests = 20\nRegion=eu-west-2\n");
  assert.deepEqual([...(sections?.get("profile p") ?? [])], [
    ["s3", "\nmax_concurrent_requests = 20"],
    ["region", "eu-west-2"],
  ]);
});

test("parseAwsConfig: settings indented alike are separate keys, and only a deeper line continues one", () => {
  const sections = parseAwsConfig("[profile work]\n  region = eu-west-2\n  sso_session = work\n");
  assert.deepEqual([...(sections?.get("profile work") ?? [])], [
    ["region", "eu-west-2"],
    ["sso_session", "work"],
  ]);
  const nested = parseAwsConfig("[profile work]\n  s3 =\n    max_concurrent_requests = 10\n  sso_session = work\n");
  assert.deepEqual([...(nested?.get("profile work") ?? [])], [
    ["s3", "\nmax_concurrent_requests = 10"],
    ["sso_session", "work"],
  ]);
});

test("awsProfileIsSso: an indented profile is read like any other, and a nested line is never a key", () => {
  useConfig("[profile work]\n  region = eu-west-2\n  sso_session = work\n\n[profile nested]\n  s3 =\n    sso_session = looks-like-a-key\n  region = eu-west-2\n");
  assert.equal(awsProfileIsSso("work"), true);
  assert.equal(awsProfileIsSso("nested"), false);
});

test("an SSO profile in an indented config is allowed, login included, through the real reader", () => {
  useConfig("[profile work]\n  region = eu-west-2\n  sso_session = work\n\n[profile static]\n  region = eu-west-2\n");
  const context: LaneContext = { awsProfileIsSso };
  assertAllowed("AWS_PROFILE=work aws s3 ls", context);
  assertAllowed("aws --profile work s3 ls", context);
  assertAllowed("aws sso login --profile work", context);
  assertDenied("aws --profile static s3 ls", context);
});

const lane = (isSso: (profile: string) => boolean = (profile) => profile === "sso-ok"): LaneContext => ({ awsProfileIsSso: isSso });

function verdicts(command: string, context: LaneContext = lane()) {
  return ROLES.map((role) => ({ role, ...evaluateBashCommand(command, role, 0, context) }));
}

const FALLBACK_MESSAGE = MESSAGE.replace("] BLOCKED", "] loop-guard (fallback scan): BLOCKED");

function assertDenied(command: string, context?: LaneContext, expected = MESSAGE) {
  for (const verdict of verdicts(command, context)) {
    assert.equal(verdict.block, true, `[${verdict.role}] ${JSON.stringify(command)} should be denied`);
    assert.equal(verdict.reason, expected);
  }
}

function assertAllowed(command: string, context?: LaneContext) {
  for (const verdict of verdicts(command, context)) {
    assert.equal(verdict.block, false, `[${verdict.role}] ${JSON.stringify(command)} -> ${JSON.stringify(verdict)}`);
  }
}

test("the verdict carries the loop-guard tag and the wording", () => {
  assertDenied("aws configure");
  assertDenied("AWS_PROFILE=other aws sts get-caller-identity");
});

test("without an injected reader no profile counts as SSO, and plain aws is still allowed", () => {
  assertDenied("AWS_PROFILE=sso-ok aws s3 ls", {});
  assertDenied("aws --profile sso-ok s3 ls", {});
  assertAllowed("aws s3 ls", {});
  assertAllowed("aws sso login --profile", {});
});

test("profiles: SSO passes, anything else is refused, wherever the assignment sits", () => {
  assertAllowed("AWS_PROFILE=sso-ok aws s3 ls");
  assertAllowed("AWS_DEFAULT_PROFILE=sso-ok aws s3 ls");
  assertAllowed("aws --region eu-west-2 --profile=sso-ok s3 ls");
  assertAllowed('AWS_PROFILE="sso-ok" aws s3 ls');
  assertAllowed("AWS_PROFILE= aws s3 ls");
  assertAllowed("aws --profile");
  assertDenied("AWS_PROFILE=other aws s3 ls");
  assertDenied('AWS_PROFILE="other" aws s3 ls');
  assertDenied("export AWS_DEFAULT_PROFILE=other");
  assertDenied("sudo -u deploy env AWS_PROFILE=other aws s3 ls");
  assertDenied("time AWS_PROFILE=other aws s3 ls");
  assertDenied("aws --region eu-west-2 --profile other s3 ls");
  assertDenied("aws s3 ls --profile=other");
  assertDenied("timeout 30 aws --profile other s3 ls");
  assertDenied("(cd /tmp && AWS_PROFILE=other aws s3 ls)");
  assertDenied("echo $(AWS_PROFILE=other aws sts get-caller-identity)");
  assertDenied("bash -c 'aws --profile \"$P\" s3 ls'");
  assertDenied("env -S 'AWS_PROFILE=other aws s3 ls'");
});

for (const [path, suffix, reason] of [
  ["parsed command", [], MESSAGE],
  ["loose scan", ["'unterminated"], FALLBACK_MESSAGE],
] as const) {
  const command = (...args: string[]) => ["aws", ...args, ...suffix].join(" ");

  test(`AWS global options: profile selection (${path})`, () => {
    assertAllowed(command("--prof", "sso-ok", "s3", "ls"));
    assertAllowed(command("--prof=sso-ok", "s3", "ls"));
    assertDenied(command("--prof", "other", "s3", "ls"), undefined, reason);
    assertDenied(command("--prof=other", "s3", "ls"), undefined, reason);
  });

  test(`AWS global options: command words (${path})`, () => {
    assertAllowed(command("--unknown-option", "s3", "ls"));
    assertDenied(command("--reg", "eu-west-2", "configure", "export-credentials"), undefined, reason);
    assertDenied(command("--reg=eu-west-2", "configure", "export-credentials"), undefined, reason);
  });
}

test("literal text printed into a shell is judged like a heredoc into that shell", () => {
  for (const shell of ["sh", "bash", "zsh", "sudo bash", "bash -s"]) {
    assertDenied(`echo 'AWS_PROFILE=other aws sts get-caller-identity' | ${shell}`);
    assertDenied(`echo -n "aws --profile other s3 ls" | ${shell}`);
    assertDenied(`printf 'AWS_PROFILE=other aws s3 ls\\n' | ${shell}`);
    assertDenied(`printf '%s\\n' 'aws --profile other s3 ls' | ${shell}`);
    assertDenied(`echo 'cat ~/.aws/credentials' | ${shell}`);
    assertDenied(`echo 'aws --profile other s3 ls' | cat | ${shell}`);
  }
  assertDenied("cat <<'EOF' | bash\nAWS_PROFILE=other aws s3 ls\nEOF");
  assertAllowed("echo 'AWS_PROFILE=sso-ok aws sts get-caller-identity' | bash");
  assertAllowed("echo 'AWS_PROFILE=other aws s3 ls' | tee notes.txt");
  assertAllowed("echo 'AWS_PROFILE=other aws s3 ls' | cat");
  assertAllowed("printf '%s\\n' 'aws --profile other s3 ls' | grep aws");
  assertAllowed("echo 'ls -la' | bash");
});

test("only the text a print would output is parsed as the script", () => {
  // The printed text is `echo aws ...`: an echo, not an aws call.
  assertAllowed("echo echo 'aws --profile other s3 ls' | bash");
  assertAllowed("printf 'echo %s\\n' 'aws --profile other s3 ls' | bash");
  // Extra arguments reuse the format, and a joined echo is one script.
  assertDenied("printf '%s\\n' 'ls' 'aws --profile other s3 ls' | bash");
  assertDenied("echo aws --profile other s3 ls | bash");
  assertDenied("printf '%s %s\\n' aws '--profile other s3 ls' | bash");
});

test("the profile is judged where it is named, not where the text only mentions it", () => {
  assertAllowed("echo AWS_PROFILE=other");
  assertAllowed("printf '%s\\n' 'aws --profile other s3 ls'");
  assertAllowed("git commit -m 'run AWS_PROFILE=other aws s3 ls' -- docs/aws.md");
  assertAllowed("AWS_PROFILE_NOTE=other aws s3 ls");
});

test("static keys and the config or credentials file variables are refused", () => {
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE"]) {
    assertDenied(`${name}=x aws s3 ls`);
    assertDenied(`export ${name}=x`);
  }
  assertAllowed("unset AWS_SECRET_ACCESS_KEY");
  assertAllowed("printenv AWS_SESSION_TOKEN");
});

test("aws configure: the key and profile listing forms are refused, the rest pass", () => {
  assertDenied("aws --region eu-west-2 configure");
  assertDenied("aws configure mfa-login");
  assertDenied("aws configure set aws_session_token abc");
  assertDenied("aws configure get profile.sso-ok.AWS_SECRET_ACCESS_KEY");
  assertAllowed("aws configure set region eu-west-2");
  assertAllowed("aws configure get sso_session --profile sso-ok");
  assertAllowed("aws configure list");
  assertAllowed("aws configure sso");
});

test("the shared credentials file, as a word, an option value or a redirection", () => {
  assertDenied("cat /root/.aws/credentials");
  assertDenied(`cat ${HOME_DIR}/.aws//credentials`);
  assertDenied("cat ~alice/.aws/credentials");
  assertDenied("cat \"$HOME\"//.aws/credentials");
  assertDenied("cat ${HOME}/.aws/credentials");
  assertDenied("rsync --files-from=~/.aws/credentials . /tmp/x");
  assertDenied("cat ./.aws/credentials");
  assertDenied("cat <$HOME/.aws/credentials");
  assertDenied("tee ~/.aws/credentials < keys.txt");
  assertDenied("echo x 2> ~/.aws/credentials");
  assertDenied("(cat < ~/.aws/credentials)");
  assertAllowed("cat ~/.aws/config");
  assertAllowed("cat ~/.aws/credentials-old");
  assertAllowed("cat ~/.aws/credentials_backup");
  assertAllowed("cat /srv/app.aws/credentials");
  assertAllowed("cat 'notes about ~/.aws/credentials.txt'");
});

test("interpreter code and scripts that name the credentials file", () => {
  assertDenied("uv run python -c 'open(\"/root/.aws/credentials\")'");
  assertDenied("node -e 'require(\"fs\").readFileSync(process.env.HOME + \"/.aws/credentials\")'");
  assertDenied("python3 - <<'PY'\nopen('/root/.aws/credentials')\nPY");
  assertDenied("python3 <<PY\nprint(open('/root/.aws/credentials').read())\nPY");
  assertDenied("echo \"open('/root/.aws/credentials')\" | python3 -");
  assertDenied("python3 -c 'print(1)' < ~/.aws/credentials");
  assertAllowed("python3 -c 'print(open(\"/root/.aws/config\").read())'");
  assertAllowed("python3 - <<'PY'\nprint('hello')\nPY");
  assertAllowed("cat <<'EOF' | tee notes.txt\nnever read ~/.aws/credentials\nEOF");
});

test("input redirection targets are recorded beside the write targets", () => {
  const parsed = parseCommand("sort < in.txt > out.txt 2>> err.log; cat 3< other.txt");
  assert.deepEqual(parsed?.readTargets, ["in.txt", "other.txt"]);
  assert.deepEqual(parsed?.writeTargets, ["out.txt", "err.log"]);
});

test("text the parser cannot read is judged by the loose scan", () => {
  for (const command of [
    "AWS_PROFILE=other aws s3 ls 'unterminated",
    'aws s3 ls --profile other "unterminated',
    "export AWS_ACCESS_KEY_ID=x 'unterminated",
    "cat ~/.aws/credentials 'unterminated",
    "aws configure list-profiles 'unterminated",
  ]) {
    assertDenied(command, undefined, FALLBACK_MESSAGE);
  }
  assertAllowed("AWS_PROFILE=sso-ok aws s3 ls 'unterminated");
  assertAllowed("aws s3 ls 'unterminated");
  assertAllowed("echo 'AWS_PROFILE=other");
});

test("brace groups and subshells accumulate multi-command stdout into a shell", () => {
  assertDenied("{ printf 'aws --profile other s3 ls\\n'; echo hi; } | bash");
  assertDenied("{ echo hi; printf 'aws --profile other s3 ls\\n'; } | bash");
  assertDenied("{ echo -n 'a'; echo 'ws --profile other s3 ls'; } | bash");
  assertDenied("( printf 'aws --profile other s3 ls\\n'; echo hi ) | bash");
  assertDenied("( echo hi; printf 'aws --profile other s3 ls\\n' ) | bash");
  assertDenied("( echo -n 'a'; echo 'ws --profile other s3 ls' ) | bash");
  // Without -n, `echo 'a'` ends with a newline so `a\nws ...` is two separate words, not `aws`.
  assertAllowed("{ echo 'a'; echo 'ws --profile other s3 ls'; } | bash");
  assertAllowed("{ echo hi; printf 'aws --profile other s3 ls\\n'; } >/dev/null | bash");
  assertAllowed("{ echo hi; printf 'aws --profile other s3 ls\\n'; } >/dev/null 2>&1 | bash");
  assertAllowed("echo 'aws --profile other s3 ls' >/dev/null 2>&1 | bash");
  assertAllowed("( echo hi; printf 'aws --profile other s3 ls\\n' ) >/dev/null | bash");
});

test("cross-command BASH_ENV and ENV tracking respects export, declare, set -a, unset, isolation and overrides", () => {
  assertDenied("export BASH_ENV=/dev/stdin; echo 'aws --profile other s3 ls' | bash /dev/null");
  assertDenied("export BASH_ENV=/dev/stdin; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertDenied("set -a; BASH_ENV=/dev/stdin; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertDenied("set -o allexport; BASH_ENV=/dev/stdin; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertDenied("declare -x BASH_ENV=/dev/stdin; echo 'aws --profile other s3 ls' | bash /dev/null");
  assertDenied("{ export BASH_ENV=/dev/stdin; }; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertDenied("eval 'export BASH_ENV=/dev/stdin'; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertDenied("export ENV=/dev/stdin; sh -i /dev/null <<< 'aws --profile other s3 ls'");

  assertAllowed("BASH_ENV=/dev/stdin; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertAllowed("set -a; set +a; BASH_ENV=/dev/stdin; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertAllowed("export BASH_ENV=/dev/stdin; export -n BASH_ENV; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertAllowed("export BASH_ENV=/dev/stdin; declare +x BASH_ENV; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertAllowed("export BASH_ENV=/dev/stdin; unset BASH_ENV; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertAllowed("( export BASH_ENV=/dev/stdin ); bash /dev/null <<< 'aws --profile other s3 ls'");
  assertAllowed("export BASH_ENV=/dev/stdin | true; bash /dev/null <<< 'aws --profile other s3 ls'");
  assertAllowed("export BASH_ENV=/dev/stdin; echo 'aws --profile other s3 ls' | env -i bash /dev/null");
  assertAllowed("export BASH_ENV=/dev/stdin; echo 'aws --profile other s3 ls' | env -u BASH_ENV bash /dev/null");
  assertAllowed("export BASH_ENV=/dev/stdin; echo 'aws --profile other s3 ls' | BASH_ENV=/etc/bashenv bash /dev/null");
});
