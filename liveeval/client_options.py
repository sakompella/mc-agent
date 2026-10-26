"""The hidden client's options.txt as the evaluator guards it (#163). Field of view, render distance, GUI scale and key binds change what the agent
sees or how its input lands, so a run in which one differs from the template, or from what it was before the run, is not comparable with the others.
The game rewrites the whole file when a setting changes, so only these keys are compared, as the text the game wrote."""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATE = ROOT / "client" / "options.template.txt"
INSTANCES = ROOT / "run" / "client"
GUARDED = ("fov", "renderDistance", "guiScale")
KEY_BIND_PREFIX = "key_"
STATUS = "options-changed"


def options_path(set_name: str) -> Path:
    return INSTANCES / set_name / "instance" / "options.txt"


def guarded(text: str) -> dict[str, str]:
    """The guarded settings of an options file's text: `name:value` lines naming `GUARDED` or a key bind."""
    pairs = (line.partition(":") for line in text.splitlines())
    return {name: value for name, _, value in pairs if name in GUARDED or name.startswith(KEY_BIND_PREFIX)}


def read(path: Path) -> dict[str, str] | None:
    """The guarded settings in the file at `path`, or None where the client's instance is not on this host."""
    return guarded(path.read_text()) if path.exists() else None


def changed(before: dict[str, str] | None, after: dict[str, str] | None) -> list[str]:
    """The settings that differ in `after` from `before` and from the template, which names the ones it sets: sorted names. Nothing is
    known of a client whose file was not there before the run; a file that is gone afterwards is reported as `options.txt`."""
    if before is None:
        return []
    if after is None:
        return ["options.txt"]
    expected = before | guarded(TEMPLATE.read_text())
    return sorted(name for name in expected.keys() | after.keys() if expected.get(name) != after.get(name))
