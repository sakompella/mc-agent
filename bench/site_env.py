"""Read KEY=value settings from run/site.env (untracked; keys documented in run/site.env.example).

run/site.env is also sourced by bash, so only plain `KEY=value` lines count here. Shell functions and
anything else are ignored. Values may be single- or double-quoted. The environment overrides the file.
"""
from __future__ import annotations

import os
import re
import shlex
from pathlib import Path

SITE_ENV = Path(__file__).resolve().parent.parent / "run" / "site.env"
_ASSIGNMENT = re.compile(r"^([A-Z][A-Z0-9_]*)=(.*)$")


def load(path: Path = SITE_ENV) -> dict[str, str]:
    values: dict[str, str] = {}
    if path.exists():
        for line in path.read_text().splitlines():
            match = _ASSIGNMENT.match(line)
            if match:
                words = shlex.split(match.group(2), comments=True)
                values[match.group(1)] = words[0] if len(words) == 1 else " ".join(words)
    return {**values, **{k: v for k, v in os.environ.items() if k in values or k.startswith("MC_")}}


def server_address() -> tuple[str, int]:
    values = load()
    return values.get("MC_SERVER_HOST", "127.0.0.1"), int(values.get("MC_SERVER_PORT", "25565"))
