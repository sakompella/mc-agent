"""Payload parity: runs agent/sonnet.py and this harness against one fake endpoint and fake bridge, then diffs the requests.

    cd <repo root> && uv run --with httpx --with python-dotenv python agent-ts-blocking/scripts/capture_payloads.py [OUT_DIR]

Both agents see the same frames in the same order and get the same scripted replies, so the requests must be equal,
image bytes included. Ports 17318 (endpoint) and 17766 (bridge), 127.0.0.1 only. No game, no real model, a fake key.
"""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))
ENDPOINT_PORT, BRIDGE_PORT = 17318, 17766
FRAMES = [REPO / "agent-ts-blocking/test/fixtures/lava-start.png", *(REPO / f"logs/frames/sodium-min-{n}.png" for n in ("05", "06", "07", "08"))]
OBJECTIVE = "walk to the gold block"
# One reply per model call. Seven calls fill the five-line memory and push the first two out of it.
REPLIES = [
    {"control": "turn_left", "turn_deg": 15, "reason": "Gold is left of the lava, so turn toward it first."},
    {"control": "forward", "duration_ms": 500, "reason": "Stone ahead."},
    {"control": "stop", "reason": "Look again."},
    {"control": "strafe_left", "duration_ms": 250, "reason": "Step away from the edge."},
    {"control": "forward", "duration_ms": 1000, "reason": "Clear path."},
    {"control": "turn_right", "turn_deg": 45, "reason": "Line up with the gold."},
    {"control": "jump_forward", "duration_ms": 250, "reason": "Hop the gap."},
    {"control": "done", "reason": "On the gold."},
]


class Fake:
    """State of one agent run. `frames` start at id 1 and advance on every /input, like the real bridge."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        self.frame_id = 1
        self.requests: list[dict] = []
        self.inputs: list[dict] = []

    def frame(self) -> tuple[int, bytes]:
        with self.lock:
            return self.frame_id, FRAMES[self.frame_id % len(FRAMES)].read_bytes()


FAKE = Fake()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args) -> None:
        pass

    def reply(self, code: int, body: bytes, kind: str, headers: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        frame_id, png = FAKE.frame()
        self.reply(200, png, "image/png", {"X-Frame-Id": str(frame_id), "X-Age-Ms": "90"})

    def do_POST(self) -> None:
        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path == "/input":
            with FAKE.lock:
                FAKE.frame_id += 1
                FAKE.inputs.append(json.loads(raw))
            self.reply(200, b"{}", "application/json")
            return
        with FAKE.lock:
            FAKE.requests.append({"path": self.path, "headers": dict(self.headers), "body": json.loads(raw)})
            n = len(FAKE.requests)
        time.sleep(0.3)
        text = json.dumps(REPLIES[min(n - 1, len(REPLIES) - 1)])
        usage = {"input_tokens": 100, "output_tokens": 50, "output_tokens_details": {"thinking_tokens": 20}}
        content = [{"type": "thinking", "thinking": "fake", "signature": "x"}, {"type": "text", "text": text}]
        self.reply(200, json.dumps({"id": f"msg_{n}", "type": "message", "role": "assistant", "content": content, "usage": usage}).encode(), "application/json")


class Server(ThreadingHTTPServer):
    daemon_threads = True


def run_python(log: Path) -> None:
    driver = (
        "import sys; sys.path.insert(0, %r)\n"
        "from pathlib import Path\n"
        "from agent import sonnet\n"
        "from agent.bridge import Bridge\n"
        "sonnet.ENDPOINT_URL = 'http://127.0.0.1:%d/v1/messages'\n"
        "print(sonnet.run(sonnet.Sonnet(sonnet.Endpoint('fake-key')), Bridge(url='http://127.0.0.1:%d'), %r, 60, Path(%r)))\n"
    ) % (str(REPO), ENDPOINT_PORT, BRIDGE_PORT, OBJECTIVE, str(log))
    subprocess.run(["uv", "run", "--with", "httpx", "--with", "python-dotenv", "python", "-c", driver], cwd=REPO, check=True, capture_output=True)


def run_ts(log: Path, store: Path) -> None:
    for leftover in store.parent.glob(f"{store.name}*"):
        leftover.unlink()
    command = ["bun", "run", "src/main.ts", OBJECTIVE, "--seconds", "60", "--log", str(log), "--store", str(store), "--endpoint-url", f"http://127.0.0.1:{ENDPOINT_PORT}", "--bridge-url", f"http://127.0.0.1:{BRIDGE_PORT}"]
    subprocess.run(command, cwd=REPO / "agent-ts-blocking", check=True, capture_output=True, env={**__import__("os").environ, "MODEL_API_KEY": "fake-key"})


def differences(a, b, path: str = "") -> list[str]:
    if isinstance(a, dict) and isinstance(b, dict):
        return [d for k in sorted(a.keys() | b.keys()) for d in differences(a.get(k, "<missing>"), b.get(k, "<missing>"), f"{path}.{k}")]
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b):
        return [d for i, (x, y) in enumerate(zip(a, b)) for d in differences(x, y, f"{path}[{i}]")]
    return [] if a == b else [f"{path}: python={str(a)[:80]!r} ts={str(b)[:80]!r}"]


def summarize(body: dict) -> dict:
    """The request with image data replaced by its length, for the report."""
    out = json.loads(json.dumps(body))
    for message in out["messages"]:
        for block in message["content"]:
            if block["type"] == "image":
                block["source"]["data"] = f"<{len(block['source']['data'])} base64 chars>"
    return out


def main() -> None:
    out_dir = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/blocking_payloads")
    out_dir.mkdir(parents=True, exist_ok=True)
    servers = [Server(("127.0.0.1", port), Handler) for port in (ENDPOINT_PORT, BRIDGE_PORT)]
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    captured = {}
    for name in ("python", "ts"):
        FAKE.reset()
        log = out_dir / f"{name}_steps.jsonl"
        log.unlink(missing_ok=True)
        (run_python if name == "python" else lambda p: run_ts(p, out_dir / "ts.sqlite"))(log)
        captured[name] = {"requests": list(FAKE.requests), "inputs": list(FAKE.inputs)}
        for k, request in enumerate(FAKE.requests, 1):
            (out_dir / f"{name}_request_{k}.json").write_text(json.dumps({**request, "body": summarize(request["body"])}, indent=1))
    py, ts = captured["python"], captured["ts"]
    lines = [f"calls: python {len(py['requests'])}, ts {len(ts['requests'])}"]
    for k, (a, b) in enumerate(zip(py["requests"], ts["requests"]), 1):
        diffs = differences(a["body"], b["body"])
        lines.append(f"request {k}: " + ("identical body" if not diffs else "DIFFERS " + "; ".join(diffs)))
    lines.append("bridge inputs: " + ("identical" if py["inputs"] == ts["inputs"] else f"DIFFER python={py['inputs']} ts={ts['inputs']}"))
    header_keys = ("x-api-key", "authorization", "anthropic-version", "content-type")
    lines.append("headers: " + ("identical on " + ", ".join(header_keys) if all({k: a["headers"].get(k) for k in header_keys} == {k: b["headers"].get(k) for k in header_keys} for a, b in zip(py["requests"], ts["requests"])) else "DIFFER"))
    lines.append("paths: " + ", ".join(sorted({r["path"] for r in py["requests"]} | {r["path"] for r in ts["requests"]})))
    report = "\n".join(lines)
    (out_dir / "payload_diff.txt").write_text(report + "\n")
    print(report)
    for server in servers:
        server.shutdown()


main()
