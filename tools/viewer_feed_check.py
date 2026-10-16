"""Live check of the viewer feed (#15). Standard library only; never prints a token.

Measures the bridge's frame rate with no viewer, then connects to the feed, decodes the snapshot and the live
stream, and measures the frame rate again with the feed's own per-tick cost from /feed-stats. With --block-change it
then places and removes one block over RCON and records the feed messages for its section that followed. Writes summary.json
to the output directory. With --expect-off it only checks that nothing listens on the feed port.
"""
import argparse
import json
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HELLO, PALETTE, SECTION, CLEAR, UNLOAD, ENTITY_TYPES, ENTITIES, POSE, SNAPSHOT_DONE = range(1, 10)


class Reader:
    """Reads a chunked HTTP body from a socket as one byte stream."""

    def __init__(self, sock):
        self.file = sock.makefile("rb")
        self.left = 0

    def head(self):
        lines = []
        while (line := self.file.readline()) not in (b"\r\n", b""):
            lines.append(line.decode("latin-1").strip())
        return lines

    def read(self, n):
        out = bytearray()
        while len(out) < n:
            if self.left == 0:
                size = int(self.file.readline().strip(), 16)
                if size == 0:
                    raise EOFError
                self.left = size
            chunk = self.file.read(min(self.left, n - len(out)))
            if not chunk:
                raise EOFError
            out += chunk
            self.left -= len(chunk)
            if self.left == 0:
                self.file.read(2)
        return bytes(out)


class Body:
    def __init__(self, data):
        self.data, self.at = data, 0

    def take(self, fmt):
        values = struct.unpack_from(">" + fmt, self.data, self.at)
        self.at += struct.calcsize(">" + fmt)
        return values if len(values) > 1 else values[0]

    def string(self):
        n = self.take("H")
        self.at += n
        return self.data[self.at - n : self.at].decode()


def check_section(body):
    key = body.take("iii")
    body.string()
    palette = [body.take("i") for _ in range(body.take("H"))]
    bits = body.take("B")
    longs = body.take("H")
    body.at += 8 * longs
    expected = 0 if bits == 0 else -(-4096 // (64 // bits))
    assert longs == expected and len(palette) >= 1 and (bits == 0) == (len(palette) == 1), "bad section packing"
    return key


class Viewer:
    def __init__(self):
        self.counts = {}
        self.snapshot_sections = None
        self.snapshot_seconds = None
        self.entities = 0
        self.pose = None
        self.bytes = 0
        self.error = None
        self.section_updates = {}

    def frame(self, data):
        body = Body(data)
        kind = body.take("B")
        self.counts[kind] = self.counts.get(kind, 0) + 1
        if kind == HELLO:
            assert body.take("H") == 1, "feed version"
            body.string()
            body.take("ii")
        elif kind == PALETTE:
            for _ in range(body.take("H")):
                body.take("i")
                body.string()
                body.take("Bi")
        elif kind == SECTION:
            self.section_updates.setdefault(check_section(body), []).append(("section", time.monotonic()))
        elif kind == CLEAR:
            self.section_updates.setdefault(body.take("iii"), []).append(("clear", time.monotonic()))
        elif kind == UNLOAD:
            body.take("ii")
        elif kind == ENTITY_TYPES:
            for _ in range(body.take("H")):
                body.take("H")
                body.string()
        elif kind == ENTITIES:
            self.entities = body.take("H")
            body.at += 26 * self.entities
        elif kind == POSE:
            self.pose = body.take("dddff")
        elif kind == SNAPSHOT_DONE:
            self.snapshot_sections = body.take("i")
        else:
            raise ValueError(f"unknown type {kind}")
        assert body.at == len(data), f"{len(data) - body.at} bytes left in a type {kind} frame"

    def run(self, sock, started):
        reader = Reader(sock)
        status = reader.head()[0]
        assert " 200 " in status, status
        try:
            while True:
                (length,) = struct.unpack(">I", reader.read(4))
                self.frame(reader.read(length))
                self.bytes += 4 + length
                if self.snapshot_sections is not None and self.snapshot_seconds is None:
                    self.snapshot_seconds = time.monotonic() - started
        except (EOFError, OSError):
            pass
        except Exception as e:
            self.error = repr(e)


def http(port, path, token, data=None):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, headers=headers)
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.loads(response.read())


def block_change(viewer, x, y, z):
    """Places then removes a block with RCON and reports which feed messages for its section followed each change."""
    key = (x >> 4, y >> 4, z >> 4)
    steps = []
    for block in ("minecraft:stone", "minecraft:air"):
        at = time.monotonic()
        reply = subprocess.run(
            [sys.executable, str(ROOT / "bench/rcon.py"), f"setblock {x} {y} {z} {block}"], capture_output=True, text=True, check=True
        ).stdout.strip()
        time.sleep(2)
        after = [(kind, round(when - at, 3)) for kind, when in viewer.section_updates.get(key, []) if when >= at]
        steps.append({"block": block, "rcon": reply, "feed_messages_after": after})
    return {"section": key, "steps": steps}


def frame_rate(bridge_port, bridge_token, seconds):
    http(bridge_port, "/stats/reset", bridge_token, b"{}")
    time.sleep(seconds)
    stats = http(bridge_port, "/stats", bridge_token)
    return {key: stats.get(key) for key in ("frames", "mean_fps", "frame_time_p50_ms", "frame_time_p99_ms", "one_percent_low_fps")}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("out")
    parser.add_argument("--feed-port", type=int, default=8767)
    parser.add_argument("--token-file", type=Path, default=Path.home() / ".local/state/lamo/viewer-feed-token")
    parser.add_argument("--bridge-port", type=int, default=8766)
    parser.add_argument("--bridge-token-file", type=Path)
    parser.add_argument("--seconds", type=float, default=30)
    parser.add_argument("--expect-off", action="store_true")
    parser.add_argument("--block-change", type=int, nargs=3, metavar=("X", "Y", "Z"), help="after the measurements, set and clear this block with RCON")
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    bridge_token = args.bridge_token_file.read_text().strip() if args.bridge_token_file else ""

    if args.expect_off:
        try:
            socket.create_connection(("127.0.0.1", args.feed_port), timeout=2).close()
            listening = True
        except OSError:
            listening = False
        summary = {"feed_listening": listening, "frame_rate": frame_rate(args.bridge_port, bridge_token, args.seconds)}
    else:
        token = args.token_file.read_text().strip()
        without_viewer = frame_rate(args.bridge_port, bridge_token, args.seconds)
        sock = socket.create_connection(("127.0.0.1", args.feed_port), timeout=10)
        sock.sendall(f"GET /observe HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\n\r\n".encode())
        sock.settimeout(None)
        viewer = Viewer()
        thread = threading.Thread(target=viewer.run, args=(sock, time.monotonic()), daemon=True)
        thread.start()
        deadline = time.monotonic() + 60
        while viewer.snapshot_sections is None and viewer.error is None and time.monotonic() < deadline:
            time.sleep(0.2)
        with_viewer = frame_rate(args.bridge_port, bridge_token, args.seconds)
        feed_stats = http(args.feed_port, "/feed-stats", token)
        changes = block_change(viewer, *args.block_change) if args.block_change else None
        sock.close()
        thread.join(5)
        summary = {
            "frame_rate_without_viewer": without_viewer,
            "frame_rate_with_viewer": with_viewer,
            "feed_stats": feed_stats,
            "block_change": changes,
            "viewer": {
                "error": viewer.error,
                "snapshot_sections": viewer.snapshot_sections,
                "snapshot_seconds": viewer.snapshot_seconds,
                "messages_by_type": viewer.counts,
                "bytes": viewer.bytes,
                "last_entity_count": viewer.entities,
                "saw_pose": viewer.pose is not None,
            },
        }
    (out / "summary.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
