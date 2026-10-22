"""A suite is a named, fixed list of layouts: family and seed, with the digest of the scene they must still build.

The digest makes a change to the generator loud. A suite whose digest no longer matches fails to load, instead of
quietly measuring a different layout than the one its old results used.
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path

from liveeval.early_game import TASKS
from liveeval.scene import TARGETLESS, Scene

SUITES_DIR = Path(__file__).resolve().parent / "suites"


class SuiteDrift(Exception):
    """A layout of the suite no longer builds the scene it was recorded with."""


@dataclass(frozen=True)
class Layout:
    """A scene, and for a family with no gold the early-game task played on it (`liveeval/early_game.py`), so one scene can hold two layouts."""

    family: str
    seed: int
    digest: str
    task: str | None = None

    @property
    def id(self) -> str:
        return f"{self.family}-{self.seed}" + (f"-{self.task}" if self.task else "")

    def scene(self) -> Scene:
        scene = Scene.from_seed(self.family, self.seed)
        if scene.digest != self.digest:
            raise SuiteDrift(f"{self.id} builds digest {scene.digest}, the suite has {self.digest}")
        return scene


@dataclass(frozen=True)
class Suite:
    name: str
    layouts: tuple[Layout, ...]

    def scenes(self) -> list[tuple[Layout, Scene]]:
        return [(layout, layout.scene()) for layout in self.layouts]

    def dump(self) -> str:
        rows = ",\n".join("  " + json.dumps({k: v for k, v in asdict(layout).items() if v is not None}) for layout in self.layouts)
        return f'{{\n "name": {json.dumps(self.name)},\n "layouts": [\n{rows}\n ]\n}}\n'


def build(name: str, picks: list[tuple[str, int] | tuple[str, int, str]]) -> Suite:
    """A suite from (family, seed) picks, or (family, seed, task) for the early-game family, with each digest taken from the scene as it builds now."""
    return Suite(name, tuple(Layout(family, seed, Scene.from_seed(family, seed).digest, *task) for family, seed, *task in picks))


def load(name_or_path: str) -> Suite:
    """`v1` reads liveeval/suites/v1.json. A path to a suite file works too. Every layout is checked against its digest."""
    path = Path(name_or_path) if name_or_path.endswith(".json") else SUITES_DIR / f"{name_or_path}.json"
    data = json.loads(path.read_text())
    suite = Suite(data["name"], tuple(Layout(**layout) for layout in data["layouts"]))
    if len({layout.id for layout in suite.layouts}) != len(suite.layouts):
        raise ValueError(f"{path}: a layout appears twice")
    for layout in suite.layouts:
        if (layout.task is not None) != (layout.family in TARGETLESS) or (layout.task is not None and layout.task not in TASKS):
            raise ValueError(f"{path}: {layout.id} needs a task from {sorted(TASKS)} if and only if its family has no gold")
    suite.scenes()
    return suite
