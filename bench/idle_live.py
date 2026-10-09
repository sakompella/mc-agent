#!/usr/bin/env python3
"""Sample MSPT, RSS and CPU of the running server (client connected) for a fixed time.

Same windows and result shape as server_bench.py idle; does not start or stop the server.
Writes bench/results/<variant>-idle-<timestamp>.json.
"""
import argparse, json, time
from datetime import datetime
from pathlib import Path

from rcon import Rcon
from server_bench import RESULTS, SERVER, WINDOW_S, cpu_seconds, parse_tick_query, rss_mb, summarize


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--duration", type=int, default=120)
    ap.add_argument("--tag", default="")
    args = ap.parse_args()
    pid = int((SERVER / "run.pid").read_text())
    variant = (SERVER / ".variant").read_text().strip()
    samples = []
    with Rcon() as rcon:
        rcon.command("tick query")
        cpu0, t0 = cpu_seconds(pid), time.time()
        for _ in range(args.duration // WINDOW_S):
            time.sleep(WINDOW_S)
            sample = parse_tick_query(rcon.command("tick query"))
            cpu1, t1 = cpu_seconds(pid), time.time()
            sample["rss_mb"] = rss_mb(pid)
            sample["cpu_pct"] = 100 * (cpu1 - cpu0) / (t1 - t0)
            cpu0, t0 = cpu1, t1
            samples.append(sample)
    result = {"variant": variant, "scene": "idle-client-connected" + args.tag, "seed": 424242, "mc": "1.21.11",
              "summary": summarize(samples), "samples": samples}
    out = RESULTS / f"{variant}-idle-{datetime.now():%Y%m%d-%H%M%S}.json"
    out.write_text(json.dumps(result, indent=2))
    print(out)
    print(json.dumps(result["summary"], indent=2))


if __name__ == "__main__":
    main()
