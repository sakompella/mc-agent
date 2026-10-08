"""Bounded HTTP measurements. Does not launch a client or access the desktop."""
import argparse
import json
import subprocess
import time
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("output")
parser.add_argument("--seconds", type=float, default=8)
parser.add_argument("--warmup", type=float, default=0)
parser.add_argument("--interval", type=float, default=0.1)
parser.add_argument("--port", type=int, default=8766)
parser.add_argument("--instance", choices=["sodium-min", "vulkan-min", "sodium-full"])
args = parser.parse_args()
if not (0 < args.seconds <= 40 and 0 <= args.warmup and args.seconds + args.warmup <= 40):
    parser.error("warmup plus measurement must be at most 40 seconds")
if args.interval <= 0:
    parser.error("interval must be positive")
base = f"http://127.0.0.1:{args.port}"


def get(path):
    with urllib.request.urlopen(base + path, timeout=3) as response:
        return response.read(), dict(response.headers)


def cpu_seconds(pid):
    if pid is None:
        return None
    value = subprocess.check_output(["ps", "-p", str(pid), "-o", "time="], text=True).strip()
    return sum(float(part) * 60**index for index, part in enumerate(reversed(value.split(":"))))


time.sleep(args.warmup)
health = json.loads(get("/health")[0])
pid = None
if args.instance:
    pattern = rf"^{Path.home()}/Library/Java/.*/bin/java .*" + args.instance
    matches = subprocess.check_output(["pgrep", "-f", pattern], text=True).split()
    if len(matches) != 1:
        raise RuntimeError("Expected one client Java pid")
    pid = int(matches[0])
request = urllib.request.Request(
    base + "/stats/reset", data=b"{}", headers={"Content-Type": "application/json"}
)
with urllib.request.urlopen(request, timeout=3) as response:
    response.read()
samples = []
cpu_start = cpu_seconds(pid)
start = time.monotonic()
while time.monotonic() - start < args.seconds:
    _, headers = get("/frame?format=jpeg&width=320&height=180&quality=70")
    samples.append({
        "at": time.monotonic() - start,
        **{key: value for key, value in headers.items() if key.lower().startswith("x-")},
    })
    time.sleep(args.interval)
cpu_end = cpu_seconds(pid)
elapsed = time.monotonic() - start
result = {
    "cpu_percent": None if pid is None else 100 * (cpu_end - cpu_start) / elapsed,
    "java_pid": pid,
    "health_start": health,
    "health_end": json.loads(get("/health")[0]),
    "stats": json.loads(get("/stats")[0]),
    "samples": samples,
}
Path(args.output).write_text(json.dumps(result, indent=2))
print(json.dumps({key: value for key, value in result.items() if key != "samples"}))
