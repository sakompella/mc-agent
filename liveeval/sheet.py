"""A contact sheet of a suite's start frames, for a human to check the scenes before they are used.

    uv run --with pillow python -m liveeval sheet --suite v1 [--out logs/sheet-v1.png] [--only lava-1 cliff-2] [--ascii]

For each scene it builds it in the arena, puts `lamo` on the start pose, grabs the bridge's /frame and restores the arena
(under the arena lock). Pillow draws the sheet and is imported only here, so the rest of liveeval needs the standard library.
`--ascii` prints each scene as text and touches no server.
"""

from __future__ import annotations

import argparse
import io
import sys
import time
import urllib.request
from collections.abc import Callable
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
from rcon import Rcon  # noqa: E402

from liveeval import compare, run, suite  # noqa: E402
from liveeval.scene import Scene, render  # noqa: E402

BRIDGE = "http://127.0.0.1:8766"
SETTLE_S = 2.5  # the client needs a moment to mesh the rebuilt blocks and the new view
MAX_FRAME_AGE_MS = 1000
TILE = (480, 270)
LABEL_HEIGHT = 26
COLUMNS = 4


def bridge_frame() -> tuple[bytes, int]:
    """The newest 640x360 PNG from the hidden client and its age in ms. The token is read from run/bridge-token and goes only in the header."""
    token = (run.ROOT / "run" / "bridge-token").read_text().strip()
    request = urllib.request.Request(f"{BRIDGE}/frame?format=png&width=640&height=360", headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(request, timeout=20) as response:
        return response.read(), int(response.headers.get("X-Age-Ms", "999999"))


def fresh_frame(grab: Callable[[], tuple[bytes, int]], tries: int = 6) -> bytes:
    for _ in range(tries):
        png, age_ms = grab()
        if age_ms <= MAX_FRAME_AGE_MS:
            return png
        time.sleep(0.5)
    raise RuntimeError(f"no frame fresher than {MAX_FRAME_AGE_MS} ms in {tries} tries")


def capture(scenes: list[tuple[str, Scene]], rcon, grab: Callable[[], tuple[bytes, int]] = bridge_frame, settle: float = SETTLE_S) -> list[tuple[str, bytes]]:
    """Start frame of each scene, in order. The arena is saved first and put back at the end, even when a grab fails."""
    frames = []
    run.save_world(rcon)
    try:
        for scene_name, scene in scenes:
            run.park_and_heal(rcon)
            run.build_scene(rcon, scene)
            time.sleep(settle)
            frames.append((scene_name, fresh_frame(grab)))
    finally:
        rcon.command(f"tp {run.PLAYER} {run.SPAWN_POSE}")
        run.restore_world(rcon)
    return frames


def compose(tiles: list[tuple[str, bytes]], out: Path, columns: int = COLUMNS) -> None:
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        raise SystemExit("the contact sheet needs Pillow: uv run --with pillow python -m liveeval sheet ...") from None
    rows = -(-len(tiles) // columns)
    cell_w, cell_h = TILE[0], TILE[1] + LABEL_HEIGHT
    sheet = Image.new("RGB", (columns * cell_w, rows * cell_h), "white")
    draw, font = ImageDraw.Draw(sheet), ImageFont.load_default(size=18)
    for i, (label, png) in enumerate(tiles):
        x, y = (i % columns) * cell_w, (i // columns) * cell_h
        sheet.paste(Image.open(io.BytesIO(png)).convert("RGB").resize(TILE), (x, y + LABEL_HEIGHT))
        draw.text((x + 6, y + 3), label, fill="black", font=font)
    out.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out)


def describe(layout: suite.Layout, scene: Scene) -> str:
    return f"{layout.id}  yaw {scene.start.yaw}  {scene.digest}"


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval sheet")
    parser.add_argument("--suite", default="v1")
    parser.add_argument("--out", type=Path, help="default logs/sheet-<suite>.png; each tile also goes in a folder of the same name")
    parser.add_argument("--only", nargs="*", default=[], help="layout ids, such as lava-1")
    parser.add_argument("--ascii", action="store_true", help="print the scenes as text and stop")
    args = parser.parse_args(argv)
    chosen = [(layout, scene) for layout, scene in suite.load(args.suite).scenes() if not args.only or layout.id in args.only]
    if args.ascii:
        for layout, scene in chosen:
            print(f"{describe(layout, scene)}\n{render(scene)}\n")
        return
    out = args.out or run.ROOT / "logs" / f"sheet-{args.suite}.png"
    if reason := compare.probe_server():  # a client that was dropped from the server shows the title screen, and the frame is still fresh
        raise SystemExit(f"cannot take frames: {reason}")
    with run.arena_lock(), Rcon() as rcon:
        frames = capture([(describe(layout, scene), scene) for layout, scene in chosen], rcon)
    folder = out.with_suffix("")
    folder.mkdir(parents=True, exist_ok=True)
    for (layout, _), (_, png) in zip(chosen, frames):
        (folder / f"{layout.id}.png").write_bytes(png)
    compose(frames, out)
    print(out)
