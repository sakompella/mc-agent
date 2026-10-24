#!/usr/bin/env python3
"""Launch a client instance in lamo hidden mode, wrapped by tools/guard/guard.

Usage: run_hidden_client.py INSTANCE {title,world} [--deadline-ms N] [--sample-ms P] [--handshake-ms M]

  title: no quick-play; the game stops at the title screen.
  world: quick-play into the server from client/make_launch_cmd.py (MC_SERVER_HOST:MC_SERVER_PORT of run/site.env).

The mod jar in client/INSTANCE/mods must be byte-identical to mod/build/libs/lamo-0.1.0.jar. The guard kills the
whole process group if the game is frontmost, shows any on-screen window, or never writes the
handshake. Prints the guard's JSON summary; logs go to logs/hidden-client/.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "client"))
import make_launch_cmd  # noqa: E402

BRIDGE_JAR = ROOT / "mod/build/libs/lamo-0.1.0.jar"
GUARD = ROOT / "tools/guard/guard"
HIDDEN_JVM = ["-Djava.awt.headless=true", "-Dapple.awt.UIElement=true", "-Dlamo.hidden=true"]


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def hidden_command(instance: Path, stage: str, handshake: Path) -> list[str]:
    settings = make_launch_cmd.site_env.selected()
    gc_log = ROOT / "run" / "client" / settings.player / "logs" / "client-gc.log" if not settings.is_default else None
    cmd = make_launch_cmd.build(str(instance), username=settings.player, gc_log=gc_log)
    if "-XstartOnFirstThread" not in cmd:
        raise SystemExit("launch command lacks -XstartOnFirstThread")
    cmd = [cmd[0], *HIDDEN_JVM, f"-Dlamo.handshake={handshake}", *cmd[1:]]
    for flag, size in (("--width", "320"), ("--height", "240")):
        cmd[cmd.index(flag) + 1] = size
    if stage == "title":
        i = cmd.index("--quickPlayMultiplayer")
        del cmd[i : i + 2]
    if "--fullscreen" in cmd:
        raise SystemExit("launch command asks for fullscreen")
    return cmd


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("instance")
    p.add_argument("stage", choices=["title", "world"])
    p.add_argument("--deadline-ms", type=int, help="0 = no deadline (long runs); default is 25 s title / 40 s world")
    p.add_argument("--sample-ms", type=int, help="guard tick; default 10 ms")
    p.add_argument("--handshake-ms", type=int, default=15000)
    args = p.parse_args()

    instance = ROOT / "client" / args.instance
    if stale := list((instance / "mods").glob("clef-bridge*.jar")):
        raise SystemExit(f"remove {stale[0]}: clef-bridge was renamed to lamo, and both would load")
    mods = list((instance / "mods").glob("lamo*.jar"))
    if len(mods) != 1 or sha256(mods[0]) != sha256(BRIDGE_JAR):
        raise SystemExit(f"{instance}/mods must hold exactly one lamo jar equal to {BRIDGE_JAR}")
    deadline = {"title": 25000, "world": 40000}[args.stage] if args.deadline_ms is None else args.deadline_ms

    out = ROOT / "logs/hidden-client"
    out.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    handshake = out / f"handshake-{args.stage}-{stamp}"
    sample = ["--sample-ms", str(args.sample_ms)] if args.sample_ms else []
    guard = [str(GUARD), "--deadline-ms", str(deadline), *sample, "--handshake-file", str(handshake),
             "--handshake-ms", str(args.handshake_ms), "--log", str(out / f"guard-{args.stage}-{stamp}.jsonl"), "--"]
    os.chdir(instance)
    os.execv(str(GUARD), guard + hidden_command(instance, args.stage, handshake))


if __name__ == "__main__":
    sys.exit(main())
