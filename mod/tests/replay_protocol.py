#!/usr/bin/env python3
"""Replay the mod/README.md request cases against a running lamo client and print a normalized transcript.

Run it once per jar and diff the outputs: same statuses, error bodies, header names and JSON key types
mean the HTTP protocol did not change. Values that change every frame (ids, timings, pixels) are dropped.

Usage: replay_protocol.py --token-file run/bridge-token [--url http://127.0.0.1:8766] > out.json
"""
from __future__ import annotations

import argparse
import json
import time
import urllib.error
import urllib.request
from pathlib import Path

README_INPUT = {"hold": ["forward"], "hold_ms": 250, "release": [], "tap": ["jump"], "release_all": False,
                "look": {"yaw_deg": 30.0, "pitch_deg": -10.0}}
JSON = {"Content-Type": "application/json"}


def envelope(input: bytes) -> bytes:
    """The input in a session envelope naming no held session, so a valid input is refused and nothing moves."""
    return b'{"session":"replay","generation":1,"sequence":1,"commandId":"replay","deadlineMs":1,"input":' + input + b"}"


CASES: list[tuple[str, str, str, dict[str, str], bytes | None]] = [
    ("health", "GET", "/health", {}, None),
    ("health no token", "GET", "/health", {"Authorization": ""}, None),
    ("health wrong token", "GET", "/health", {"Authorization": "Bearer wrong"}, None),
    ("health from a browser", "GET", "/health", {"Origin": "http://example.com"}, None),
    ("health POST without json", "POST", "/health", {}, b"{}"),
    ("health POST", "POST", "/health", JSON, b"{}"),
    ("unknown path", "GET", "/nope", {}, None),
    ("stats", "GET", "/stats", {}, None),
    ("stats reset GET", "GET", "/stats/reset", {}, None),
    ("stats reset", "POST", "/stats/reset", JSON, b"{}"),
    ("frame default", "GET", "/frame", {}, None),
    ("frame jpeg 640x360", "GET", "/frame?format=jpeg&width=640&height=360&quality=85", {}, None),
    ("frame png", "GET", "/frame?format=png&width=320&height=180", {}, None),
    ("frame max size", "GET", "/frame?width=1920&height=1080&quality=1", {}, None),
    ("frame width 0", "GET", "/frame?width=0", {}, None),
    ("frame width 1921", "GET", "/frame?width=1921", {}, None),
    ("frame height 1081", "GET", "/frame?height=1081", {}, None),
    ("frame quality 101", "GET", "/frame?quality=101", {}, None),
    ("frame gif", "GET", "/frame?format=gif", {}, None),
    ("frame unknown option", "GET", "/frame?foo=1", {}, None),
    ("frame duplicate option", "GET", "/frame?width=1&width=2", {}, None),
    ("frame option without value", "GET", "/frame?width", {}, None),
    ("frame non-numeric width", "GET", "/frame?width=abc", {}, None),
    ("frame POST", "POST", "/frame", JSON, b"{}"),
    ("input without an envelope", "POST", "/input", JSON, json.dumps(README_INPUT).encode()),
    ("input README example", "POST", "/input", JSON, envelope(json.dumps(README_INPUT).encode())),
    ("input empty", "POST", "/input", JSON, envelope(b"{}")),
    ("input look only", "POST", "/input", JSON, envelope(b'{"look":{"yaw_deg":-30.0}}')),
    ("input release_all", "POST", "/input", JSON, envelope(b'{"release_all":true}')),
    ("input text/plain", "POST", "/input", {"Content-Type": "text/plain"}, envelope(b"{}")),
    ("input unknown name", "POST", "/input", JSON, envelope(b'{"hold":["fly"]}')),
    ("input wrong case", "POST", "/input", JSON, envelope(b'{"hold":["Forward"]}')),
    ("input hold_ms 0", "POST", "/input", JSON, envelope(b'{"hold_ms":0}')),
    ("input hold_ms 5001", "POST", "/input", JSON, envelope(b'{"hold_ms":5001}')),
    ("input hold_ms fraction", "POST", "/input", JSON, envelope(b'{"hold_ms":2.5}')),
    ("input unknown field", "POST", "/input", JSON, envelope(b'{"foo":1}')),
    ("input duplicate field", "POST", "/input", JSON, envelope(b'{"hold":[],"hold":[]}')),
    ("input null list", "POST", "/input", JSON, envelope(b'{"hold":null}')),
    ("input release_all string", "POST", "/input", JSON, envelope(b'{"release_all":"true"}')),
    ("input look NaN", "POST", "/input", JSON, envelope(b'{"look":{"yaw_deg":NaN}}')),
    ("input look overflow", "POST", "/input", JSON, envelope(b'{"look":{"pitch_deg":1e999}}')),
    ("input look unknown field", "POST", "/input", JSON, envelope(b'{"look":{"roll_deg":1}}')),
    ("input not an object", "POST", "/input", JSON, envelope(b"[]")),
    ("input malformed", "POST", "/input", JSON, envelope(b'{"hold":[}')),
    ("input trailing content", "POST", "/input", JSON, envelope(b"{} {}")),
    ("input 33 names", "POST", "/input", JSON, envelope(json.dumps({"tap": ["jump"] * 33}).encode())),
    ("input 8193 bytes", "POST", "/input", JSON, b"{}" + b" " * 8191),
]


def shape(value):
    if isinstance(value, dict):
        return {k: shape(v) for k, v in sorted(value.items())}
    return type(value).__name__


def request(url: str, token: str, method: str, path: str, headers: dict[str, str], body: bytes | None) -> dict:
    sent = {"Authorization": f"Bearer {token}", **headers}
    req = urllib.request.Request(url + path, data=body, method=method,
                                 headers={k: v for k, v in sent.items() if v})
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            status, got, raw = response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        status, got, raw = error.code, error.headers, error.read()
    content_type = got.get("Content-Type", "")
    out = {"status": status, "content_type": content_type, "cache_control": got.get("Cache-Control"),
           "x_headers": sorted(k.lower() for k in got.keys() if k.lower().startswith("x-"))}
    if content_type == "application/json":
        parsed = json.loads(raw)
        out["body"] = parsed if status != 200 or path.startswith(("/input", "/stats/reset")) else shape(parsed)
    else:
        out["magic"] = raw[:4].hex()
        out["frame_size"] = [got.get("X-Frame-Width"), got.get("X-Frame-Height")]
        out["readback_timing"] = got.get("X-Readback-Timing")
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:8766")
    parser.add_argument("--token-file", type=Path, required=True)
    args = parser.parse_args()
    token = args.token_file.read_text().strip()
    transcript = {}
    for name, method, path, headers, body in CASES:
        transcript[name] = request(args.url, token, method, path, headers, body)
        time.sleep(0.1)
    print(json.dumps(transcript, indent=1, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
