"""Frame-time soak test for the running hidden client: windowed FPS and frame-time percentiles over time.

Every --window seconds: read /stats, reset it, and append one JSON line with FPS, p50/p95/p99/max frame
time, Java CPU %, RSS and the latest GC pause. Read-only apart from resetting the bridge's frame stats.
Usage: python3 tools/frame_soak.py --minutes 60 --window 10 --out logs/soak/<name>.jsonl
"""
import argparse
import json
import subprocess
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = "http://127.0.0.1:8766"


def bridge(path: str, data: bytes | None = None) -> dict:
    token = (ROOT / "run/bridge-token").read_text().strip()
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    with urllib.request.urlopen(urllib.request.Request(BASE + path, data=data, headers=headers), timeout=5) as r:
        return json.loads(r.read() or b"{}")


def game_pid() -> int | None:
    out = subprocess.run(["pgrep", "-f", f"^{Path.home()}/Library/Java/.*/bin/java .*clef.hidden=true"], capture_output=True, text=True).stdout.split()
    return int(out[0]) if out else None


def cpu_seconds_and_rss(pid: int) -> tuple[float, int]:
    fields = subprocess.run(["ps", "-o", "time=,rss=", "-p", str(pid)], capture_output=True, text=True).stdout.split()
    parts = [float(p) for p in fields[0].split(":")]
    seconds = sum(v * 60 ** i for i, v in enumerate(reversed(parts)))
    return seconds, int(fields[1]) // 1024


def last_gc_pause(log: Path) -> str | None:
    if not log.exists():
        return None
    pauses = [l for l in log.read_text(errors="replace").splitlines()[-200:] if "Pause" in l]
    return pauses[-1].split("] ", 1)[-1] if pauses else None


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--minutes", type=float, default=60)
    p.add_argument("--window", type=float, default=10)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--gc-log", type=Path, default=ROOT / "run/logs/client-gc.log")
    a = p.parse_args()
    a.out.parent.mkdir(parents=True, exist_ok=True)
    pid = game_pid()
    if pid is None:
        raise SystemExit("no hidden client running; start it with tools/mc.sh up")
    bridge("/stats/reset", b"{}")
    cpu0, _ = cpu_seconds_and_rss(pid)
    t0 = time.monotonic()
    end = t0 + a.minutes * 60
    with a.out.open("a") as out:
        while time.monotonic() < end:
            time.sleep(a.window)
            stats = bridge("/stats")
            bridge("/stats/reset", b"{}")
            now = time.monotonic()
            cpu, rss = cpu_seconds_and_rss(pid)
            row = {
                "t_s": round(now - t0, 1),
                "fps": round(stats.get("mean_fps", 0), 1),
                "p50_ms": stats.get("frame_time_p50_ms"),
                "p95_ms": stats.get("frame_time_p95_ms"),
                "p99_ms": stats.get("frame_time_p99_ms"),
                "max_ms": stats.get("frame_time_max_ms"),
                "frames": stats.get("frames"),
                "cpu_pct": round(100 * (cpu - cpu0) / a.window, 1),
                "rss_mb": rss,
                "last_gc": last_gc_pause(a.gc_log),
            }
            cpu0 = cpu
            out.write(json.dumps(row) + "\n")
            out.flush()


if __name__ == "__main__":
    main()
