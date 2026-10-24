#!/usr/bin/env python3
"""Write the dev.lamo.mc.* LaunchAgent plists into run/launchd/. Prints their paths.

Only the client runs from launchd. tools/mc.sh starts the server on the host run/site.env names.
"""
from __future__ import annotations

import os
import plistlib
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "bench"))
import site_env  # noqa: E402

SET = site_env.selected_set()
LABEL = "dev.lamo.mc" + (f".{SET}" if SET != "lamo" else "")
OUT = ROOT / "run/launchd"
LOGS = ROOT / "run" / (f"client/{site_env.selected().player}/logs" if SET != "lamo" else "logs")
PYTHON = shutil.which("python3") or "/usr/bin/python3"
BASE_ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(Path.home()), "LAMO_SET": SET}


def agent(name: str, argv: list[str], cwd: Path, keep_alive: dict | None) -> dict:
    plist = {
        "Label": f"{LABEL}.{name}",
        "ProgramArguments": argv,
        "WorkingDirectory": str(cwd),
        "EnvironmentVariables": BASE_ENV,
        "LimitLoadToSessionType": "Aqua",
        "RunAtLoad": False,
        "ProcessType": "Interactive",  # keeps launchd from throttling the game and the guard
        "StandardOutPath": str(LOGS / f"{name}.out"),
        "StandardErrorPath": str(LOGS / f"{name}.out"),
        "ExitTimeOut": 60,
    }
    if keep_alive is not None:
        plist["KeepAlive"] = keep_alive
        plist["ThrottleInterval"] = 30
    return plist


AGENTS = {
    # No KeepAlive: tools/mc_client_loop.py owns the restart policy (3 crashes, never after a guard breach).
    "client": agent("client", (["/usr/bin/nice", "-n", "10"] if SET != "lamo" else []) + [PYTHON, str(ROOT / "tools/mc_client_loop.py")], ROOT, None),
}


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    LOGS.mkdir(parents=True, exist_ok=True)
    for name, plist in AGENTS.items():
        path = OUT / f"{LABEL}.{name}.plist"
        path.write_bytes(plistlib.dumps(plist))
        os.chmod(path, 0o644)
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
