set shell := ["bash", "-euo", "pipefail", "-c"]

python_tests := "bin/test_loop_pi_install.py bin/test_loop_pi_preflight.py bin/test_loop_pi_audit.py bin/test_leak_scan.py bin/test_loop_state.py bin/test_loop_gate_lock.py bin/test_python_floor.py bin/test_installed_python.py bin/test_loop_smoke.py"
# All owned Python paths (excludes the untouched scanners bin/leak-scan and .github/privacy/sweep).
python_files := "bin/conftest.py bin/leak-terms-hash bin/loop-gate-lock bin/loop-pi-audit bin/loop-pi-install bin/loop-pi-preflight bin/loop-state bin/test_installed_python.py bin/test_leak_scan.py bin/test_loop_gate_lock.py bin/test_loop_pi_audit.py bin/test_loop_pi_install.py bin/test_loop_pi_preflight.py bin/test_loop_smoke.py bin/test_loop_state.py bin/test_python_floor.py bin/verify-pi-progress.py extensions/test-support/hook-scripts/backlog-guard.py extensions/test-support/hook-scripts/staging-guard.py extensions/test-support/pty-session.py"

# List the recipes
default:
    @just --list

# Install npm dependencies and the leak-gate git hooks
setup:
    npm ci --omit=peer --ignore-scripts --no-audit --no-fund
    just hooks

# Format the justfile and owned Python files
[group('dev')]
fmt:
    just --fmt
    uv run --locked ruff format --no-cache {{ python_files }}

# Fail if the justfile or owned Python files are not formatted
[group('check')]
fmt-check:
    just --fmt --check
    uv run --locked ruff format --check --no-cache {{ python_files }}

# Lint the extensions (Biome and Knip), owned Python files and parse the extensionless bin tools and scanner
[group('check')]
lint:
    npx biome lint --diagnostic-level=error .
    npx knip
    uv run --locked ruff check --no-cache {{ python_files }}
    uv run --locked python -c 'import ast, sys; [ast.parse(open(f).read(), f) for f in sys.argv[1:]]' bin/loop-pi-install bin/loop-pi-preflight bin/loop-pi-audit bin/leak-scan bin/leak-terms-hash bin/loop-state bin/loop-gate-lock

# Type-check the extensions and all owned Python files
[group('check')]
typecheck:
    npx tsc --noEmit -p tsconfig.json
    uv run --locked ty check {{ python_files }}

# Run the extension tests (faux provider, no live model) and the Python tool tests
[group('check')]
test: test-node test-python

# Run the extension tests (faux provider, no live model). CI splits them by test file across shards:
# pass shard as INDEX/TOTAL (for example 2/3) to run one slice; with no argument it runs every file.
# The npm test script turns TEST_SHARD into node's --test-shard, which must come before the file pattern.
[group('check')]
test-node shard="":
    TEST_SHARD={{ quote(shard) }} uv run --locked npm test

# The macOS-only leg on pull requests: what differs by platform (the Python tools and their path,
# interpreter and git handling, the push log, the launch-detect/arm code that branches on
# process.platform, the watch shell that must run on bash 3.2 and the PTY question flow). The full
# suite runs on Linux every time and on macOS for pushes to main and manual runs.
[group('check')]
test-macos:
    uv run --locked node --import ./extensions/test-support/hermetic-preload.ts --test --test-reporter=spec extensions/loop-guard/push-log.test.ts extensions/loop-continuation/arm.test.ts extensions/loop-continuation/cli.test.ts extensions/loop-guard/launcher-pin.e2e.test.ts extensions/loop-wait/core.test.ts extensions/loop-questions/e2e.test.ts
    just test-python

# Run the Python tool tests under the checkout's locked interpreter, spread over the cores: each test
# uses its own temporary homes and repositories, so they share nothing.
[group('check')]
test-python:
    uv run --locked --group test python -m pytest -q -n auto --dist load {{ python_tests }}

# Audit what ships: the installer builds with --omit=dev --omit=peer, so audit exactly that tree
# (a full audit also walks agento11y-pi's retired @mariozechner peers, which no build contains)
[group('check')]
audit:
    npm audit --omit=dev --omit=peer

# Run diff-scoped Stryker mutation testing on extensions/loop-guard/rules.ts (<90s budget, >=75% kill target)
[group('check')]
mutate-diff base_ref="origin/main":
    node --import ./extensions/test-support/hermetic-preload.ts extensions/test-support/mutate-diff.ts --base {{ quote(base_ref) }}

# The pre-commit gate: formatting, types, tests and the leak scan
[group('check')]
check: fmt-check lint typecheck test leak

# Install the leak-gate git hooks from hooks/
[group('dev')]
hooks:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n "$(git config --get core.hooksPath || true)" ]; then echo "core.hooksPath is set; unset it" >&2; exit 1; fi
    dir="$(git rev-parse --git-path hooks)"
    mkdir -p "$dir"
    for hook in pre-commit commit-msg pre-push; do install -m 0755 "hooks/$hook" "$dir/$hook"; done

# Scan the tree and every reachable commit for forbidden terms; verify the installed hooks
[group('check')]
leak:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n "$(git config --get core.hooksPath || true)" ]; then echo "core.hooksPath is set; unset it" >&2; exit 1; fi
    dir="$(git rev-parse --git-path hooks)"
    for hook in pre-commit commit-msg pre-push; do
      if ! cmp -s "hooks/$hook" "$dir/$hook" || [ ! -x "$dir/$hook" ]; then
        echo "hook $hook is missing or differs from hooks/$hook; run just setup" >&2
        exit 1
      fi
    done
    uv run --locked python bin/leak-scan --path .
    uv run --locked python bin/leak-scan --history

# Print the newest request-progress checkpoint in a pi home: field names, counts and times only
[group('dev')]
verify-pi-progress home=(home_directory() / ".loop-pi-personal"):
    uv run --locked python bin/verify-pi-progress.py {{ quote(home) }}
