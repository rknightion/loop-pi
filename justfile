set shell := ["bash", "-euo", "pipefail", "-c"]

python_tests := "bin.test_loop_pi_install bin.test_loop_pi_preflight bin.test_loop_pi_audit bin.test_leak_scan bin.test_loop_state bin.test_loop_gate_lock bin.test_python_floor bin.test_installed_python"
# Adopt Python paths that pass the existing rules. Keep the legacy parse and test checks.
python_format := "bin/verify-pi-progress.py bin/test_installed_python.py bin/test_loop_pi_audit.py bin/test_loop_pi_preflight.py bin/test_loop_pi_install.py bin/test_loop_state.py bin/test_leak_scan.py bin/test_loop_gate_lock.py bin/test_loop_smoke.py extensions/test-support/hook-scripts/backlog-guard.py extensions/test-support/hook-scripts/staging-guard.py extensions/test-support/pty-session.py bin/test_python_floor.py"
# Lint preflight without reformatting its pinned floor block.
python_ruff := python_format + " bin/loop-pi-preflight"
# Type-check the adopted native entry points without reformatting their pinned floor blocks.
python_ty := python_format + " bin/loop-pi-audit bin/loop-pi-preflight bin/loop-state bin/loop-gate-lock bin/loop-pi-install"

# List the recipes
default:
    @just --list

# Install npm dependencies and the leak-gate git hooks
setup:
    npm ci --omit=peer --ignore-scripts --no-audit --no-fund
    just hooks

# Format the justfile and adopted Python files
[group('dev')]
fmt:
    just --fmt
    uv run --locked ruff format --no-cache {{ python_format }}

# Fail if the justfile or adopted Python files are not formatted
[group('check')]
fmt-check:
    just --fmt --check
    uv run --locked ruff format --check --no-cache {{ python_format }}

# Type-check the extensions, lint adopted Python files and parse the legacy tools and scanner
[group('check')]
lint:
    npx tsc --noEmit -p tsconfig.json
    uv run --locked ruff check --no-cache {{ python_ruff }}
    uv run --locked python -c 'import ast, sys; [ast.parse(open(f).read(), f) for f in sys.argv[1:]]' bin/loop-pi-install bin/loop-pi-preflight bin/loop-pi-audit bin/leak-scan bin/leak-terms-hash bin/loop-state bin/loop-gate-lock

# Type-check the adopted Python files and native entry points
[group('check')]
typecheck:
    uv run --locked ty check {{ python_ty }}

# Run the extension tests (faux provider, no live model) and the Python tool tests
[group('check')]
test:
    uv run --locked npm test
    just test-python

# The macOS-only leg on pull requests: what differs by platform (the Python tools and their path,
# interpreter and git handling, the push log and the launch-detect/arm code that branches on
# process.platform). The full suite runs on Linux every time and on macOS for pushes to main and manual runs.
[group('check')]
test-macos:
    uv run --locked node --test --test-reporter=spec extensions/loop-guard/push-log.test.ts extensions/loop-continuation/arm.test.ts extensions/loop-continuation/cli.test.ts extensions/loop-guard/launcher-pin.e2e.test.ts
    just test-python

# Run the Python tool tests under the checkout's locked interpreter
[group('check')]
test-python:
    uv run --locked python -m unittest {{ python_tests }}
    uv run --locked python -m unittest bin.test_loop_smoke

# Audit what ships: the installer builds with --omit=dev --omit=peer, so audit exactly that tree
# (a full audit also walks agento11y-pi's retired @mariozechner peers, which no build contains)
[group('check')]
audit:
    npm audit --omit=dev --omit=peer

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
