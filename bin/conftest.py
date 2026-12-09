"""Scrub caller run/agent/session/child state for all Python test entrypoints."""

from __future__ import annotations

import os
import re
from collections.abc import MutableMapping

_INHERITED_GIT_CONFIG = re.compile(r"^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$")
_PRESERVED_LOOP_PI_ENV = frozenset({"LOOP_PI_FRONTMATTER_NEGATIVE", "LOOP_PI_PROVIDER_ID_NEGATIVE"})


def is_caller_state_env(key: str) -> bool:
    """Return True for caller run/agent/session/child/git state that tests must not inherit."""
    if key.startswith("LOOP_PI_"):
        return key not in _PRESERVED_LOOP_PI_ENV and not key.endswith("_EVIDENCE")
    if key.startswith("PI_") or key == "AI_AGENT":
        return True
    return bool(_INHERITED_GIT_CONFIG.match(key))


def scrub_caller_env(env: MutableMapping[str, str]) -> MutableMapping[str, str]:
    """Delete caller state keys from `env` in place and return `env`."""
    for key in [k for k in env if is_caller_state_env(k)]:
        env.pop(key, None)
    return env


def scrub_caller_process_env() -> None:
    """Delete caller state keys from `os.environ` in place."""
    scrub_caller_env(os.environ)


def hermetic_env(**overrides: str) -> dict[str, str]:
    """Copy `os.environ` with caller state scrubbed, then apply explicit fixture overrides."""
    env = dict(os.environ)
    scrub_caller_env(env)
    env.update(overrides)
    return env


scrub_caller_process_env()
