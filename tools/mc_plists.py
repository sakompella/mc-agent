#!/usr/bin/env python3
"""Write the dev.clef.mc.* LaunchAgent plists into run/launchd/. Prints their paths."""
from __future__ import annotations

import os
import plistlib
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "run/launchd"
LOGS = ROOT / "run/logs"
PYTHON = shutil.which("python3") or "/usr/bin/python3"
BASE_ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(Path.home())}


def agent(name: str, argv: list[str], cwd: Path, keep_alive: dict | None) -> dict:
    plist = {
        "Label": f"dev.clef.mc.{name}",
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
    # Only a crash (killed by a signal) restarts the server; a clean RCON stop does not.
    "server": agent("server", ["/bin/bash", str(ROOT / "server/run.sh"), "run", "lithium"],
                    ROOT / "server", {"Crashed": True}),
    # No KeepAlive: tools/mc_client_loop.py owns the restart policy (3 crashes, never after a guard breach).
    "client": agent("client", [PYTHON, str(ROOT / "tools/mc_client_loop.py")], ROOT, None),
}


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    LOGS.mkdir(parents=True, exist_ok=True)
    for name, plist in AGENTS.items():
        path = OUT / f"dev.clef.mc.{name}.plist"
        path.write_bytes(plistlib.dumps(plist))
        os.chmod(path, 0o644)
        print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
