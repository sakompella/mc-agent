#!/usr/bin/env python3
"""Sample MSPT, RSS and CPU of the running server (client connected) for a fixed time.

Same windows and result shape as server_bench.py idle; does not start or stop the server.
With MC_SERVER_SSH in run/site.env the server runs on that host (the VM, server-box): its pid, RSS and CPU are read there over ssh,
and the result gets the TCP round-trip time from this Mac to the game port.
Writes bench/results/<variant>-idle-<timestamp>.json.
"""
import argparse, json, shlex, socket, statistics, subprocess, time
from datetime import datetime
from pathlib import Path

import site_env
from rcon import Rcon
from server_bench import RESULTS, SERVER, WINDOW_S, cpu_seconds, parse_tick_query, rss_mb, summarize


def tcp_rtt_ms(host, port, n=30):
    times = []
    for _ in range(n):
        start = time.perf_counter()
        socket.create_connection((host, port), timeout=5).close()
        times.append(1000 * (time.perf_counter() - start))
        time.sleep(0.2)
    return {"median": statistics.median(times), "max": max(times), "n": n}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--duration", type=int, default=120)
    ap.add_argument("--tag", default="")
    args = ap.parse_args()
    env = site_env.load()
    prefix = tuple(shlex.split(env["MC_SERVER_SSH"])) if "MC_SERVER_SSH" in env else ()
    if prefix:
        if "MC_SERVER_UNIT" in env:
            ask = ["systemctl", "--user", "show", env["MC_SERVER_UNIT"], "-p", "MainPID", "--value"]
        else:  # tools/mc.sh runs the server with run.sh over ssh, which writes run.pid
            ask = ["cat", shlex.quote(f"{env['MC_SERVER_DIR']}/server/run.pid")]
        pid = int(subprocess.run([*prefix, *ask], capture_output=True, text=True, check=True).stdout)
        variant = "paper"
    else:
        pid = int((SERVER / "run.pid").read_text())
        variant = (SERVER / ".variant").read_text().strip()
    host, port = site_env.server_address()
    rtt = tcp_rtt_ms(host, port)
    samples = []
    with Rcon() as rcon:
        rcon.command("tick query")
        cpu0, t0 = cpu_seconds(pid, prefix), time.time()
        for _ in range(args.duration // WINDOW_S):
            time.sleep(WINDOW_S)
            sample = parse_tick_query(rcon.command("tick query"))
            cpu1, t1 = cpu_seconds(pid, prefix), time.time()
            sample["rss_mb"] = rss_mb(pid, prefix)
            sample["cpu_pct"] = 100 * (cpu1 - cpu0) / (t1 - t0)
            cpu0, t0 = cpu1, t1
            samples.append(sample)
    result = {"variant": variant, "scene": "idle-client-connected" + args.tag, "seed": 424242, "mc": "1.21.11",
              "server": "vm" if prefix else "local", "tcp_rtt_ms": rtt,
              "summary": summarize(samples), "samples": samples}
    out = RESULTS / f"{variant}-idle-{datetime.now():%Y%m%d-%H%M%S}.json"
    out.write_text(json.dumps(result, indent=2))
    print(out)
    print(json.dumps(result["summary"], indent=2))


if __name__ == "__main__":
    main()
