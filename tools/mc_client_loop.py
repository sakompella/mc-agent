#!/usr/bin/env python3
"""Run the hidden client under the guard, forever, for launchd.

Policy:
  guard breach (exit 30-34)  -> record run/guard-breach.json and stop. Never relaunch.
  clean exit (0)             -> stop.
  signal exit               -> stop; the game may be orphaned.
  other nonzero exit        -> wait for the server and relaunch, at most MAX_RESTARTS times.

Game output goes to run/logs/client.log, rotated at 10 MB (3 files kept).
The process tree's RSS is sampled every 5 minutes into run/logs/client-rss.log.
"""
from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "bench"))
import site_env  # noqa: E402

SET = site_env.selected()
RUN = ROOT / "run" / (f"client/{SET.player}" if not SET.is_default else "")
LOGS = RUN / "logs"
INSTANCE = "sodium-min" if SET.is_default else str(RUN / "instance")
MAX_RESTARTS = 3
BREACH_CODES = range(30, 35)
LOG_LIMIT, LOG_KEEP = 10_000_000, 3
RSS_EVERY_S, RSS_LOG_LIMIT = 300, 1_000_000
GUARD_TICK_MS = 20

stopping = threading.Event()
child: subprocess.Popen | None = None


def server_up() -> bool:
    try:
        socket.create_connection(site_env.server_address(), timeout=2).close()
        return True
    except OSError:
        return False


class RotatingLog:
    def __init__(self, path: Path):
        self.path, self.file = path, path.open("ab")

    def write(self, line: bytes) -> None:
        self.file.write(line)
        self.file.flush()
        if self.file.tell() > LOG_LIMIT:
            self.file.close()
            numbered = lambda i: self.path.with_name(f"{self.path.name}.{i}")  # noqa: E731
            for i in range(LOG_KEEP, 1, -1):
                if numbered(i - 1).exists():
                    numbered(i - 1).replace(numbered(i))
            self.path.replace(numbered(1))
            self.file = self.path.open("ab")


def tree_rss_mb(root_pid: int) -> float:
    rows = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,rss="], capture_output=True, text=True).stdout.split("\n")
    procs = [tuple(map(int, r.split())) for r in rows if r.strip()]
    tree, grew = {root_pid}, True
    while grew:
        grew = False
        for pid, ppid, _ in procs:
            if ppid in tree and pid not in tree:
                tree.add(pid)
                grew = True
    return sum(rss for pid, _, rss in procs if pid in tree) / 1024


def watch_rss(proc: subprocess.Popen) -> None:
    path = LOGS / "client-rss.log"
    while not stopping.wait(RSS_EVERY_S) and proc.poll() is None:
        if path.exists() and path.stat().st_size > RSS_LOG_LIMIT:
            path.write_text("".join(path.read_text().splitlines(True)[-2000:]))
        with path.open("a") as f:
            f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} rss_mb={tree_rss_mb(proc.pid):.0f}\n")


def run_once(log: RotatingLog) -> int:
    global child
    cmd = [sys.executable, str(ROOT / "tools/run_hidden_client.py"), INSTANCE, "world",
           "--deadline-ms", "0", "--sample-ms", str(GUARD_TICK_MS), "--handshake-ms", "30000"]
    child = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    proc = child
    try:
        threading.Thread(target=watch_rss, args=(proc,), daemon=True).start()
        reader = threading.Thread(target=lambda: [log.write(line) for line in proc.stdout], daemon=True)
        reader.start()
        code = proc.wait()
        reader.join(timeout=5)
        return code
    finally:
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            proc.wait()
        child = None


def on_term(_signum, _frame) -> None:
    stopping.set()
    if child is not None and child.poll() is None:
        child.send_signal(signal.SIGTERM)  # the guard kills the game's whole process group


def record_breach(code: int) -> None:
    tail = (LOGS / "client.log").read_text(errors="replace").splitlines()[-40:] if (LOGS / "client.log").exists() else []
    (RUN / "guard-breach.json").write_text(json.dumps(
        {"exit_code": code, "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "log_tail": tail}, indent=1))


def main() -> int:
    LOGS.mkdir(parents=True, exist_ok=True)
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    log = RotatingLog(LOGS / "client.log")
    restarts = 0
    while not stopping.is_set():
        while not server_up() and not stopping.wait(5):
            pass
        if stopping.is_set():
            break
        code = run_once(log)
        log.write(f"[loop] client exited with {code}\n".encode())
        if stopping.is_set() or code == 0:
            return 0
        if code < 0:
            return 128 - code
        if code in BREACH_CODES:
            record_breach(code)
            return code
        restarts += 1
        if restarts > MAX_RESTARTS:
            log.write(b"[loop] too many crashes; giving up\n")
            return 1
        stopping.wait(10)
    return 0


if __name__ == "__main__":
    sys.exit(main())
