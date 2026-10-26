#!/usr/bin/env python3
"""Sample the server's `tick query` over RCON in non-overlapping windows and print a JSON summary.

`tick query` reports the last 100 ticks (5 s), so the default period is 5 s. Usage: tick_query.py [seconds] [period_s]
"""
import json
import re
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
from rcon import Rcon  # noqa: E402

WINDOW = re.compile(r"Average time per tick: ([\d.]+)ms.*?P50: ([\d.]+)ms P95: ([\d.]+)ms P99: ([\d.]+)ms")


def sample(seconds: float, period_s: float) -> dict:
    rows = []
    with Rcon() as rcon:
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            time.sleep(period_s)
            if match := WINDOW.search(rcon.command("tick query")):
                rows.append(tuple(map(float, match.groups())))
    columns = list(zip(*rows)) if rows else [()] * 4
    return {
        "windows": len(rows),
        "mean_ms": round(statistics.mean(columns[0]), 3) if rows else None,
        "p50_ms": round(statistics.mean(columns[1]), 3) if rows else None,
        "p95_ms": round(statistics.mean(columns[2]), 3) if rows else None,
        "p99_ms_mean": round(statistics.mean(columns[3]), 3) if rows else None,
        "p99_ms_max": max(columns[3]) if rows else None,
    }


if __name__ == "__main__":
    print(json.dumps(sample(float(sys.argv[1]) if len(sys.argv) > 1 else 60, float(sys.argv[2]) if len(sys.argv) > 2 else 5)))
