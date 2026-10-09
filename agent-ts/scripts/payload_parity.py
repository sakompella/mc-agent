"""Captures the requests of v0.1 (Python) and of this harness against one fake endpoint and one fake bridge, and diffs them.

    uv run --with httpx --with python-dotenv python agent-ts/scripts/payload_parity.py [--steps 6] [--out DIR]

Both agents see the same frames and get the same scripted replies. The fake endpoint keeps every request body and its headers,
the fake bridge the inputs. Ports 16318 (endpoint) and 16766 (bridge), 127.0.0.1 only. No game, no real endpoint, no key.
Run it from the repo root. It exits 1 when any request body differs from Python's.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
ENDPOINT_PORT, BRIDGE_PORT = 16318, 16766
FRAMES = [REPO / "eval" / "images" / f"hazard-00{i}.png" for i in range(4)]
REPLIES = [
    {"control": "turn_left", "turn_deg": 15, "reason": "line up with the gold"},
    {"control": "forward", "duration_ms": 500, "reason": "lava is to the right, so go straight"},
    {"control": "forward", "duration_ms": 250, "reason": "short step"},
    {"control": "strafe_left", "duration_ms": 500, "reason": "away from the edge"},
    {"control": "turn_right", "turn_deg": 45, "reason": "gold is right"},
    {"control": "forward", "duration_ms": 1000, "reason": "open stone"},
]
MODEL_DELAY_S = 0.3


class Fakes:
    """State of one capture. `reset` before each agent."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.requests: list[dict] = []
            self.inputs: list[dict] = []
            self.frame_id = 1

    def png(self) -> bytes:
        return FRAMES[self.frame_id % len(FRAMES)].read_bytes()


def handler(fakes: Fakes, role: str):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args) -> None:
            pass

        def _send(self, status: int, body: bytes, headers: dict | None = None) -> None:
            self.send_response(status)
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            with fakes.lock:
                frame_id, png = fakes.frame_id, fakes.png()
            self._send(200, png, {"Content-Type": "image/png", "X-Frame-Id": str(frame_id), "X-Age-Ms": "90"})

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if role == "bridge":
                with fakes.lock:
                    fakes.inputs.append(body)
                    fakes.frame_id += 1
                self._send(200, b"{}")
                return
            with fakes.lock:
                n = len(fakes.requests)
                fakes.requests.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
            time.sleep(MODEL_DELAY_S)
            text = json.dumps(REPLIES[min(n, len(REPLIES) - 1)])
            usage = {"input_tokens": 2, "output_tokens": 30, "output_tokens_details": {"thinking_tokens": 10}}
            self._send(200, json.dumps({"content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": text}], "usage": usage}).encode(), {"Content-Type": "application/json"})

    return Handler


PYTHON_DRIVER = """
import sys
from pathlib import Path
from agent import sonnet
from agent.bridge import Bridge
sonnet.ENDPOINT_URL = "http://127.0.0.1:%d/v1/messages"
steps, token, log = int(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
bridge = Bridge(url="http://127.0.0.1:%d", token_file=token)
print(sonnet.run(sonnet.Sonnet(sonnet.Endpoint("fake-key")), bridge, "walk to the gold block", 60, log, max_steps=steps))
""" % (ENDPOINT_PORT, BRIDGE_PORT)


def summarize(request: dict) -> dict:
    """The request with each image replaced by its byte count and hash, so a diff stays readable."""
    body = json.loads(json.dumps(request["body"]))
    for message in body["messages"]:
        for block in message["content"]:
            if block["type"] == "image":
                data = block["source"]["data"]
                block["source"]["data"] = f"<{len(data)} base64 chars, sha256 {hashlib.sha256(data.encode()).hexdigest()[:12]}>"
    return body


def run_agent(name: str, command: list[str], fakes: Fakes, work: Path, steps: int) -> list[dict]:
    fakes.reset()
    env = {**os.environ, "MODEL_API_KEY": "fake-key"}
    reply = subprocess.run(command, cwd=REPO if name == "python" else REPO / "agent-ts", env=env, capture_output=True, text=True, timeout=120)
    if reply.returncode != 0:
        sys.exit(f"{name} failed:\n{reply.stderr[-800:]}")
    print(f"{name}: {len(fakes.requests)} requests, {len(fakes.inputs)} inputs, last line: {reply.stdout.strip().splitlines()[-1]}")
    (work / f"{name}_requests.json").write_text(json.dumps([{**r, "body": summarize(r)} for r in fakes.requests], indent=1))
    (work / f"{name}_inputs.json").write_text(json.dumps(fakes.inputs, indent=1))
    return list(fakes.requests)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--steps", type=int, default=6)
    parser.add_argument("--out", default=tempfile.mkdtemp(prefix="parity-"))
    args = parser.parse_args()
    work = Path(args.out)
    work.mkdir(parents=True, exist_ok=True)
    token = work / "fake-token"
    token.write_text("fake-bridge-token\n")
    fakes = Fakes()
    servers = [ThreadingHTTPServer(("127.0.0.1", port), handler(fakes, role)) for port, role in ((ENDPOINT_PORT, "endpoint"), (BRIDGE_PORT, "bridge"))]
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        python = run_agent("python", ["uv", "run", "--with", "httpx", "--with", "python-dotenv", "python", "-c", PYTHON_DRIVER, str(args.steps), str(token), str(work / "python.jsonl")], fakes, work, args.steps)
        ts = run_agent(
            "ts",
            ["bun", "run", "src/main.ts", "walk to the gold block", "--seconds", "60", "--max-steps", str(args.steps), "--log", str(work / "ts.jsonl"), "--store", str(work / "ts.sqlite"),
             "--endpoint-url", f"http://127.0.0.1:{ENDPOINT_PORT}", "--bridge-url", f"http://127.0.0.1:{BRIDGE_PORT}", "--bridge-token-file", str(token)],
            fakes,
            work,
            args.steps,
        )
    finally:
        for server in servers:
            server.shutdown()
    differ = 0
    for k in (0, args.steps - 1):
        a, b = summarize(python[k]), summarize(ts[k])
        same = json.dumps(a, sort_keys=False) == json.dumps(b, sort_keys=False)
        differ += not same
        print(f"step {k}: request body {'identical (keys, order, text, image hash)' if same else 'DIFFERS'}")
        if not same:
            (work / f"python_step{k}.json").write_text(json.dumps(a, indent=1))
            (work / f"ts_step{k}.json").write_text(json.dumps(b, indent=1))
            subprocess.run(["diff", str(work / f"python_step{k}.json"), str(work / f"ts_step{k}.json")])
    for k in range(args.steps):
        if json.dumps(summarize(python[k])) != json.dumps(summarize(ts[k])):
            differ += 1
            print(f"step {k} differs")
    headers = lambda r: sorted(k for k in r["headers"] if k not in ("host", "user-agent", "content-length", "accept", "accept-encoding", "connection", "accept-language", "sec-fetch-mode"))
    print("path:", python[0]["path"], "|", ts[0]["path"])
    print("headers python:", headers(python[0]))
    print("headers ts:    ", headers(ts[0]))
    print("inputs identical:", json.loads((work / "python_inputs.json").read_text()) == json.loads((work / "ts_inputs.json").read_text()))
    print("files:", work)
    return 1 if differ else 0


if __name__ == "__main__":
    sys.exit(main())
