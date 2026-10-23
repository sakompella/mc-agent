#!/usr/bin/env python3
"""Launch a visible, offline human client on macOS, outside the hidden-client guard."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import urllib.request

import make_launch_cmd as launch


def prepare(instance: Path) -> None:
    instance.mkdir(parents=True, exist_ok=True)
    mods = instance / "mods"
    mods.mkdir(exist_ok=True)
    sodium = json.loads((launch.CLIENT / "mods.json").read_text())["sodium"]
    jar = mods / sodium["file"]
    unexpected = [p.name for p in mods.iterdir() if p.name != jar.name]
    if unexpected:
        raise RuntimeError(f"Human instance must contain only Sodium, found: {unexpected}")
    if not jar.exists():
        with urllib.request.urlopen(sodium["url"], timeout=60) as response:
            data = response.read()
        if hashlib.sha512(data).hexdigest() != sodium["sha512"]:
            raise RuntimeError("Sodium checksum mismatch")
        jar.write_bytes(data)
    if hashlib.sha512(jar.read_bytes()).hexdigest() != sodium["sha512"]:
        raise RuntimeError("Sodium checksum mismatch")
    options = instance / "options.txt"
    if not options.exists():
        options.write_text((launch.CLIENT / "options.template.txt").read_text())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", required=True, help="HOST:PORT")
    parser.add_argument("--username", default="human_a")
    parser.add_argument("--instance", type=Path, default=Path.home() / "lamo/human-client/instance")
    args = parser.parse_args()
    instance = args.instance.expanduser().resolve()
    prepare(instance)
    command = launch.build(str(instance), args.server, username=args.username,
                           gc_log=instance / "client-gc.log")
    os.chdir(instance)
    os.execv(command[0], command)


if __name__ == "__main__":
    main()
