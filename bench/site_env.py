"""Read KEY=value settings from a set's settings file (untracked; keys documented in run/site.env.example and run/set.env.example).

A set is one server with its own client and player (CONTEXT.md). The default set, `lamo`, keeps its settings in run/site.env; a set
named NAME keeps them in run/sets/NAME.env. LAMO_SET in the environment names the set, so `--set NAME` of tools/mc.sh and liveeval
reaches every program they start. The files are also sourced by bash, so only plain `KEY=value` lines count here. Shell functions and
anything else are ignored. Values may be single- or double-quoted. The environment overrides the file.
"""
from __future__ import annotations

import os
import re
import shlex
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE_ENV = ROOT / "run" / "site.env"
SETS_DIR = ROOT / "run" / "sets"
DEFAULT_SET = "lamo"
_SET_NAME = re.compile(r"[A-Za-z0-9_]{1,16}")
_ASSIGNMENT = re.compile(r"^([A-Z][A-Z0-9_]*)=(.*)$")


def selected_set() -> str:
    """The set LAMO_SET names, or the default set."""
    name = os.environ.get("LAMO_SET") or DEFAULT_SET
    if not _SET_NAME.fullmatch(name):
        raise SystemExit(f"LAMO_SET must be 1 to 16 letters, digits or _: {name!r}")
    return name


def set_file(name: str) -> Path:
    return SITE_ENV if name == DEFAULT_SET else SETS_DIR / f"{name}.env"


def load(path: Path | None = None) -> dict[str, str]:
    """The settings in `path`, or else in the selected set's file. A named set without its file stops the program; the default set may have none."""
    if path is None:
        name = selected_set()
        path = set_file(name)
        if name != DEFAULT_SET and not path.exists():
            raise SystemExit(f"set {name} has no settings file {path} (keys in run/set.env.example)")
    values: dict[str, str] = {}
    if path.exists():
        for line in path.read_text().splitlines():
            match = _ASSIGNMENT.match(line)
            if match:
                words = shlex.split(match.group(2), comments=True)
                values[match.group(1)] = words[0] if len(words) == 1 else " ".join(words)
    return {**values, **{k: v for k, v in os.environ.items() if k in values or k.startswith("MC_")}}


def player(values: dict[str, str]) -> str:
    """The set's player: MC_PLAYER, else the name in client/player_name.txt."""
    return values.get("MC_PLAYER") or (ROOT / "client" / "player_name.txt").read_text().strip()


def server_address() -> tuple[str, int]:
    values = load()
    return values.get("MC_SERVER_HOST", "127.0.0.1"), int(values.get("MC_SERVER_PORT", "25565"))
