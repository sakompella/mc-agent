#!/usr/bin/env python3
"""Server tick time with the lamo-telemetry recording on and off, measured inside one server process.

Alternates the plugin's run on and off every BLOCK_WINDOWS windows of `tick query` (5 s each), so JVM warm-up and
drift hit both states equally. Holds the arena lock, so no other live run disturbs it.

python3 bench/plugin_overhead.py idle [seconds]      # lamo stands at the spawn
python3 bench/plugin_overhead.py moving [seconds]    # the programming agent walks lamo around for the whole time
"""
import json
import math
import statistics
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tools")]
from rcon import Rcon  # noqa: E402

from liveeval import programming_agent, run as live_eval, server_telemetry  # noqa: E402
from liveeval.scene import Scene  # noqa: E402
from liveeval.tasks import LOG, Task  # noqa: E402
from tick_query import WINDOW  # noqa: E402

WINDOW_S = 5
BLOCK_WINDOWS = 2
WALK = "walk around in wide circles on the stone floor and never stop"


def windows(rcon, seconds: float, agent: programming_agent.ProgrammingAgent | None) -> list[tuple[str, tuple[float, ...]]]:
    """(state, (mean, p50, p95, p99)) per window. State flips every BLOCK_WINDOWS windows, starting with recording on."""
    rows, recording, stamp = [], False, int(time.time())
    end = time.monotonic() + seconds
    index = 0
    while time.monotonic() < end and (agent is None or not agent.ended()):
        if index % BLOCK_WINDOWS == 0:
            if recording:
                server_telemetry.stop_run(rcon)
            else:
                server_telemetry.start_run(rcon, f"ab-{stamp}-{index}")
            recording = not recording
        time.sleep(WINDOW_S)
        if match := WINDOW.search(rcon.command("tick query")):
            rows.append(("on" if recording else "off", tuple(map(float, match.groups()))))
        index += 1
    if recording:
        server_telemetry.stop_run(rcon)
    return rows


def summarize(rows) -> dict:
    by_state = {state: [r for s, r in rows if s == state] for state in ("on", "off")}
    out = {}
    for state, got in by_state.items():
        out[state] = {"windows": len(got), "mean_ms": round(statistics.mean(r[0] for r in got), 3), "p95_ms": round(statistics.mean(r[2] for r in got), 3), "p99_ms": round(statistics.mean(r[3] for r in got), 3)}
    blocks = [(rows[i : i + BLOCK_WINDOWS]) for i in range(0, len(rows) - BLOCK_WINDOWS + 1, BLOCK_WINDOWS)]
    on = [statistics.mean(r[0] for _, r in b) for b in blocks if b[0][0] == "on"]
    off = [statistics.mean(r[0] for _, r in b) for b in blocks if b[0][0] == "off"]
    n = min(len(on), len(off))
    diffs = [a - b for a, b in zip(on[:n], off[:n])]
    out["on_minus_off_mean_ms"] = round(statistics.mean(diffs), 3)
    out["stderr_ms"] = round(statistics.stdev(diffs) / math.sqrt(n), 3) if n > 1 else None
    return out


def main() -> None:
    mode = sys.argv[1]
    seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 360
    with live_eval.arena_lock(), Rcon() as rcon:
        agent = None
        try:
            if mode == "moving":
                live_eval.save_world(rcon)
                for command in Scene.from_seed("gold", 0).commands():
                    rcon.command(command)
                rcon.command(f"tp {live_eval.PLAYER} 900.5 77 101.5 0 5")
                time.sleep(1)
                run_dir = live_eval.RUNS_DIR / f"{live_eval.run_stamp()}-plugin-overhead"
                run_dir.mkdir(parents=True)
                agent = programming_agent.ProgrammingAgent()
                agent.start(Task("walk", WALK, LOG, int(seconds)), seconds, run_dir, {})
            rows = windows(rcon, seconds, agent)
        finally:
            if agent:
                agent.stop()
            if mode == "moving":
                rcon.command(f"tp {live_eval.PLAYER} 900.5 77 101.5 0 5")
                live_eval.restore_world(rcon)
    print(json.dumps({"mode": mode, **summarize(rows)}))


if __name__ == "__main__":
    main()
