#!/usr/bin/env python3
"""Measure dedicated-server MSPT, RSS and CPU for one (variant, scene).

Starts a fresh world via server/run.sh, waits for "Done", runs the scene,
writes bench/results/<variant>-<scene>-<timestamp>.json, then stops the server.

Scenes:
  idle      forceload a fixed area around spawn, let it settle, then sample.
  chunkgen  sample while new far-away areas are forceloaded (chunks generate).

`/tick query` reports the last 100 ticks (~5 s), so one sample is taken per
5 s window. Windows do not overlap.
"""
import argparse, json, re, statistics, subprocess, sys, time
from datetime import datetime
from pathlib import Path

from rcon import PASSWORD_FILE, Rcon

ROOT = Path(__file__).resolve().parent.parent
SERVER = ROOT / "server"
RESULTS = Path(__file__).resolve().parent / "results"
WINDOW_S = 5
FIXED_AREA = (-96, -96, 95, 95)  # blocks; 12x12 chunks around spawn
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


def wait_for_done(log, timeout=240):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if log.exists() and re.search(r"\]: Done \(", log.read_text(errors="replace")):
            return
        time.sleep(1)
    raise TimeoutError("server never printed Done")


def connect(timeout=30):
    deadline = time.time() + timeout
    while True:
        try:
            return Rcon("127.0.0.1", 25575, PASSWORD_FILE.read_text().strip())  # the local server it just started
        except OSError:
            if time.time() > deadline:
                raise
            time.sleep(1)


def forceload_fixed_area(rcon):
    x1, z1, x2, z2 = FIXED_AREA
    rcon.command(f"forceload add {x1} {z1} {x2} {z2}")
    time.sleep(20)  # let generation and the startup burst finish


def far_area(i):
    """A fresh 16x16-chunk (256x256 block) square, far from spawn, never reused."""
    x = 2000 + (i % 8) * 256
    z = 2000 + (i // 8) * 256
    return x, z, x + 255, z + 255


def run(variant, scene, duration):
    subprocess.run([SERVER / "run.sh", "start", variant, "--fresh"], check=True)
    pid = int((SERVER / "run.pid").read_text())
    try:
        wait_for_done(SERVER / "logs" / f"console-{variant}.log")
        samples = []
        with connect() as rcon:
            if scene == "idle":
                forceload_fixed_area(rcon)
            rcon.command("tick query")
            cpu0, t0 = cpu_seconds(pid), time.time()
            for i in range(duration // WINDOW_S):
                if scene == "chunkgen":
                    x1, z1, x2, z2 = far_area(i)
                    rcon.command(f"forceload add {x1} {z1} {x2} {z2}")
                time.sleep(WINDOW_S)
                sample = parse_tick_query(rcon.command("tick query"))
                cpu1, t1 = cpu_seconds(pid), time.time()
                sample["rss_mb"] = rss_mb(pid)
                sample["cpu_pct"] = 100 * (cpu1 - cpu0) / (t1 - t0)  # of one core
                cpu0, t0 = cpu1, t1
                samples.append(sample)
        return samples
    finally:
        subprocess.run([SERVER / "run.sh", "stop"])


def summarize(samples):
    mean = lambda key: statistics.fmean(s[key] for s in samples)
    return {
        "mspt_avg": mean("avg"), "mspt_p50": mean("p50"), "mspt_p95": mean("p95"),
        "mspt_p99_worst": max(s["p99"] for s in samples), "mspt_p99_mean": mean("p99"),
        "rss_mb_max": max(s["rss_mb"] for s in samples), "cpu_pct_mean": mean("cpu_pct"),
        "windows": len(samples),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--variant", choices=["vanilla", "lithium"], required=True)
    ap.add_argument("--scene", choices=["idle", "chunkgen"], required=True)
    ap.add_argument("--duration", type=int, default=60, help="seconds of sampling")
    args = ap.parse_args()
    samples = run(args.variant, args.scene, args.duration)
    result = {"variant": args.variant, "scene": args.scene, "seed": 424242, "mc": "1.21.11",
              "summary": summarize(samples), "samples": samples}
    RESULTS.mkdir(exist_ok=True)
    out = RESULTS / f"{args.variant}-{args.scene}-{datetime.now():%Y%m%d-%H%M%S}.json"
    out.write_text(json.dumps(result, indent=2))
    print(out)
    print(json.dumps(result["summary"], indent=2))


if __name__ == "__main__":
    sys.exit(main())
