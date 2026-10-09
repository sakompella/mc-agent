"""Offline behavior parity: one recorded lava-start frame, N decisions through Python v0.1 and N through this harness.

    uv run --with httpx --with python-dotenv python agent-ts/scripts/replay_step0.py [N] [OUT.jsonl]   # from the repo root

Real model through the real endpoint, no game. The harness runs as a whole episode of one step against a fake bridge (127.0.0.1:16767)
that serves the frame. Python runs `Sonnet.decide` on the same frame. Both run at the same time, so drift in the model hits both alike.
"""

from __future__ import annotations

import json
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))
from agent import sonnet  # noqa: E402
from agent.bridge import Frame  # noqa: E402

PNG = REPO / "agent-ts/test/fixtures/lava-start.png"
OBJECTIVE = "walk to the gold block"
BRIDGE_PORT = 16767
FRAME_IDS = iter(range(1, 10**6))


class FakeBridge(BaseHTTPRequestHandler):
    def log_message(self, *args) -> None:
        pass

    def do_GET(self) -> None:
        body = PNG.read_bytes()
        self.send_response(200)
        for key, value in {"Content-Type": "image/png", "X-Frame-Id": str(next(FRAME_IDS)), "X-Age-Ms": "90", "Content-Length": str(len(body))}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")


def python_call(brain: sonnet.Sonnet) -> dict:
    started = time.perf_counter()
    frame = Frame(1, PNG.read_bytes(), 90.0, time.monotonic())
    try:
        verdict = brain.decide(OBJECTIVE, frame, [])
    except Exception as e:  # a failed call is a row, not a crash
        return {"path": "python", "error": f"{type(e).__name__}: {e}"[:200]}
    a = verdict.action
    usage = verdict.usage
    return {"path": "python", "control": a.control, "amount": a.amount, "reason": a.reason, "error": None, "thinking_tokens": usage.get("output_tokens_details", {}).get("thinking_tokens", 0), "output_tokens": usage.get("output_tokens"), "latency_ms": round((time.perf_counter() - started) * 1000)}


def ts_call(token: Path, work: Path, i: int) -> dict:
    log = work / f"ts{i}.jsonl"
    command = ["bun", "run", "src/main.ts", OBJECTIVE, "--seconds", "30", "--max-steps", "1", "--log", str(log), "--store", str(work / f"ts{i}.sqlite"),
               "--bridge-url", f"http://127.0.0.1:{BRIDGE_PORT}", "--bridge-token-file", str(token)]
    subprocess.run(command, cwd=REPO / "agent-ts", capture_output=True, text=True)
    line = json.loads(log.read_text().splitlines()[0])
    return {"path": "ts", "control": line["control"], "amount": line["amount"], "reason": line["reason"], "error": line["error"], "thinking_tokens": line["thinking_tokens"] or 0, "output_tokens": (line["usage"] or {}).get("output_tokens"), "latency_ms": line["latency_ms"]}


def summary(rows: list[dict]) -> str:
    ok = [r for r in rows if not r.get("error")]
    opening = Counter(f"{r['control']} {r['amount']}" for r in ok)
    turns = [r["amount"] for r in ok if r["control"] == "turn_left"]
    return (
        f"n={len(rows)} errors={len(rows) - len(ok)} openings={dict(opening.most_common())} "
        f"turn_left_15={sum(t == 15 for t in turns)} turn_left_45={sum(t == 45 for t in turns)} "
        f"thinking_tokens mean={statistics.mean(r['thinking_tokens'] for r in ok):.0f} median={statistics.median(r['thinking_tokens'] for r in ok):.0f} zero={sum(r['thinking_tokens'] == 0 for r in ok)} "
        f"reason_chars median={statistics.median(len(r['reason']) for r in ok):.0f} latency_p50_ms={statistics.median(r['latency_ms'] for r in ok):.0f}"
    )


def main() -> None:
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 20
    out = Path(sys.argv[2] if len(sys.argv) > 2 else "/tmp/async_replay.jsonl")
    work = Path(tempfile.mkdtemp(prefix="replay-"))
    token = work / "fake-token"
    token.write_text("fake-bridge-token\n")
    server = ThreadingHTTPServer(("127.0.0.1", BRIDGE_PORT), FakeBridge)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    brain = sonnet.Sonnet(sonnet.Endpoint(sonnet.api_key()))
    try:
        with ThreadPoolExecutor(6) as pool:
            ts_futures = [pool.submit(ts_call, token, work, i) for i in range(n)]
            py = list(pool.map(lambda _: python_call(brain), range(n)))
            ts = [f.result() for f in ts_futures]
    finally:
        server.shutdown()
    out.write_text("".join(json.dumps(r) + "\n" for r in [*py, *ts]))
    print("python:", summary(py))
    print("ts:    ", summary(ts))


main()
