#!/usr/bin/env python3
"""Sample MSPT, RSS and CPU of the running server (client connected) for a fixed time.

Samples non-overlapping 5 s tick-query windows; does not start or stop the server.
With MC_SERVER_SSH in run/site.env, the server's pid, RSS and CPU are read on that host over ssh,
and the result gets the TCP round-trip time from this Mac to the game port.
Writes bench/results/<variant>-idle-<timestamp>.json.
"""
import argparse, json, re, shlex, socket, statistics, subprocess, sys, time
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import site_env  # noqa: E402
from rcon import Rcon  # noqa: E402

SERVER = ROOT / "server"
RESULTS = ROOT / "bench" / "results"
WINDOW_S = 5
QUERY_RE = re.compile(
    r"Average time per tick: ([\d.]+)ms.*?P50: ([\d.]+)ms P95: ([\d.]+)ms P99: ([\d.]+)ms\. Sample: (\d+)",
    re.S,
)


def parse_tick_query(text):
    m = QUERY_RE.search(text)
    if not m:
        raise ValueError(f"unparseable /tick query: {text!r}")
    avg, p50, p95, p99, n = m.groups()
    return {"avg": float(avg), "p50": float(p50), "p95": float(p95), "p99": float(p99), "ticks": int(n)}


def cpu_seconds(pid, prefix=()):
    out = subprocess.run([*prefix, "ps", "-o", "time=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    parts = [float(p) for p in out.replace("-", ":").split(":")]
    return sum(v * 60**i for i, v in enumerate(reversed(parts)))


def rss_mb(pid, prefix=()):
    out = subprocess.run([*prefix, "ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True).stdout
    return int(out.strip()) / 1024


def summarize(samples):
    mean = lambda key: statistics.fmean(s[key] for s in samples)
    return {
        "mspt_avg": mean("avg"), "mspt_p50": mean("p50"), "mspt_p95": mean("p95"),
        "mspt_p99_worst": max(s["p99"] for s in samples), "mspt_p99_mean": mean("p99"),
        "rss_mb_max": max(s["rss_mb"] for s in samples), "cpu_pct_mean": mean("cpu_pct"),
        "windows": len(samples),
    }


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
    variant = "paper"
    if prefix:
        ask = ["cat", shlex.quote(f"{env['MC_SERVER_DIR']}/server/run.pid")]
        pid = int(subprocess.run([*prefix, *ask], capture_output=True, text=True, check=True).stdout)
    else:
        pid = int((SERVER / "run.pid").read_text())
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
