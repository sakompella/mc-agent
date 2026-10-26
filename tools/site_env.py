"""Read KEY=value settings from a set's settings file (untracked; keys documented in run/site.env.example and run/set.env.example).

A set is one server with its own client and player (CONTEXT.md). The default set, `lamo`, keeps its settings in run/site.env; a set
named NAME keeps them in run/sets/NAME.env. LAMO_SET in the environment names the set, so `--set NAME` of tools/mc.sh and liveeval
reaches every program they start. The files are also sourced by bash, so only plain `KEY=value` lines count here. Shell functions and
anything else are ignored. Values may be single- or double-quoted. The environment overrides the file.

`python3 tools/site_env.py address` prints the selected set's game server as JSON. The TypeScript reader is tools/src/site.ts, which prints the same with `bun tools/src/site.ts address`.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import sys
from dataclasses import dataclass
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


@dataclass(frozen=True)
class Set:
    """The selected set as programs on this host reach it: its settings, its player and its client's bridge."""

    name: str
    settings: dict[str, str]
    player: str
    bridge_url: str
    bridge_token_file: Path

    @property
    def is_default(self) -> bool:
        return self.name == DEFAULT_SET


def names() -> list[str]:
    """Every set on this host: the default set and each run/sets/NAME.env."""
    return [DEFAULT_SET, *sorted(path.stem for path in SETS_DIR.glob("*.env") if _SET_NAME.fullmatch(path.stem))]


def selected() -> Set:
    """The set LAMO_SET names (`named`)."""
    return named(selected_set())


def named(name: str) -> Set:
    """The set NAME. Its player is MC_PLAYER, else the name in client/player_name.txt. A named set's bridge is MC_CLIENT_PORT and
    MC_CLIENT_TOKEN_FILE, which it must have; the default set's is the bridge every program finds without flags (8766), with its token in
    MC_CLIENT_TOKEN_FILE, else run/bridge-token as client/linux/run.sh defaults it."""
    path = set_file(name)
    if name != DEFAULT_SET and not path.exists():
        raise SystemExit(f"set {name} has no settings file {path} (keys in run/set.env.example)")
    settings = load(path)
    player = settings.get("MC_PLAYER") or (ROOT / "client" / "player_name.txt").read_text().strip()
    if name == DEFAULT_SET:
        return Set(name, settings, player, "http://127.0.0.1:8766", Path(settings.get("MC_CLIENT_TOKEN_FILE", ROOT / "run" / "bridge-token")))
    missing = [key for key in ("MC_CLIENT_PORT", "MC_CLIENT_TOKEN_FILE") if key not in settings]
    if missing:
        raise SystemExit(f"set {name} needs {' and '.join(missing)} in {set_file(name)}")
    return Set(name, settings, player, f"http://127.0.0.1:{settings['MC_CLIENT_PORT']}", Path(settings["MC_CLIENT_TOKEN_FILE"]))


def server_address() -> tuple[str, int]:
    values = load()
    return values.get("MC_SERVER_HOST", "127.0.0.1"), int(values.get("MC_SERVER_PORT", "25565"))


if __name__ == "__main__":
    if sys.argv[1:] != ["address"]:
        raise SystemExit("usage: site_env.py address")
    host, port = server_address()
    print(json.dumps({"set": selected_set(), "host": host, "port": port}))
