"""The hidden client's options.txt as the evaluator guards it (#163). Field of view, brightness (`gamma`), render distance, GUI scale and key binds change what the agent
sees or how its input lands, so a run in which one differs from the template, or from the client's baseline, is not comparable with the others.
The game rewrites the whole file when a setting changes, so only these keys are compared, as the text the game wrote."""

from __future__ import annotations

import shlex
import subprocess
from collections.abc import Mapping
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATE = ROOT / "client" / "options.template.txt"
INSTANCES = ROOT / "run" / "client"
GUARDED = ("fov", "gamma", "renderDistance", "guiScale")
KEY_BIND_PREFIX = "key_"
STATUS = "options-changed"


RESTORE = (
    "Stop the set's client, rebuild its instance (client/setup_instances.py rewrites options.txt from the template) and start it again. "
    "If the new GUI scale or key binds are meant, delete run/client/NAME/options.baseline.txt so the next run stores them."
)


def options_path(set_name: str) -> Path:
    return INSTANCES / set_name / "instance" / "options.txt"


def baseline_path(set_name: str) -> Path:
    return INSTANCES / set_name / "options.baseline.txt"


def guarded(text: str) -> dict[str, str]:
    """The guarded settings of an options file's text: `name:value` lines naming `GUARDED` or a key bind."""
    pairs = (line.partition(":") for line in text.splitlines())
    return {name: value for name, _, value in pairs if name in GUARDED or name.startswith(KEY_BIND_PREFIX)}


def read(path: Path) -> dict[str, str] | None:
    """The guarded settings in the file at `path`, or None where the client's instance is not on this host."""
    return guarded(path.read_text()) if path.exists() else None


def fetch(set_name: str, settings: Mapping[str, str]) -> dict[str, str] | None:
    """The guarded settings of the set's client: from its host over ssh where the set names `MC_CLIENT_SSH`, else from this host's instance.
    None where the file cannot be had."""
    if not (ssh := settings.get("MC_CLIENT_SSH")):
        return read(options_path(set_name))
    remote = f"{settings['MC_CLIENT_DIR']}/run/client/{set_name}/instance/options.txt"
    try:
        shown = subprocess.run([*shlex.split(ssh), "cat", shlex.quote(remote)], capture_output=True, text=True, timeout=30)
    except (subprocess.TimeoutExpired, OSError):
        return None
    return guarded(shown.stdout) if shown.returncode == 0 else None


def changed_by_run(set_name: str, settings: Mapping[str, str], before: dict[str, str] | None) -> list[str]:
    """`changed` for the client's options after a run. A remote file that cannot be read is unknown, not changed: the run's options are then not checked."""
    after = fetch(set_name, settings)
    return [] if after is None and settings.get("MC_CLIENT_SSH") else changed(before, after)


def expected(set_name: str, settings: Mapping[str, str]) -> dict[str, str] | None:
    """The guarded settings the set's client should have: those it had when first seen standard, kept in `baseline_path`, so a run that
    changed one is not taken for the new normal by the next. The first run on a client that agrees with the template stores them. None where
    the client's file is not on this host."""
    current = fetch(set_name, settings)
    stored = baseline_path(set_name)
    if current is None:
        return None
    if stored.exists():
        return guarded(stored.read_text())
    if all(current.get(name) == value for name, value in guarded(TEMPLATE.read_text()).items()):
        stored.write_text("".join(f"{name}:{value}\n" for name, value in current.items()))
    return current


def changed(expected: dict[str, str] | None, after: dict[str, str] | None) -> list[str]:
    """The settings that differ in `after` from `expected` and from the template, which names the ones it sets: sorted names. Nothing is
    known of a client whose file was not there before the run; a file that is gone afterwards is reported as `options.txt`."""
    if expected is None:
        return []
    if after is None:
        return ["options.txt"]
    wanted = expected | guarded(TEMPLATE.read_text())
    return sorted(name for name in wanted.keys() | after.keys() if wanted.get(name) != after.get(name))
