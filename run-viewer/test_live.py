import http.client
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import live
import papercuts
import server
import summaries

TOKEN = "bridge-token"
CAPTURE_PERIOD_S = 0.05


class FakeBridge:
    """A bridge that captures a frame every CAPTURE_PERIOD_S and counts the /frame requests it is serving and has served."""

    def __init__(self):
        self.started = time.monotonic()
        self.requests = 0
        self.in_flight = 0
        self.most_in_flight = 0
        self.lock = threading.Lock()
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                assert self.headers["Authorization"] == f"Bearer {TOKEN}"
                with bridge.lock:
                    bridge.requests += 1
                    bridge.in_flight += 1
                    bridge.most_in_flight = max(bridge.most_in_flight, bridge.in_flight)
                time.sleep(0.005)
                frame = int((time.monotonic() - bridge.started) / CAPTURE_PERIOD_S)
                body = f"jpeg {frame}".encode()
                self.send_response(200)
                self.send_header("X-Frame-Id", str(frame))
                self.send_header("X-Captured-At-Ms", str(int(1e9 + frame * CAPTURE_PERIOD_S * 1000)))
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                with bridge.lock:
                    bridge.in_flight -= 1

            def log_message(self, format, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Live(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        token_file = root / "token"
        token_file.write_text(TOKEN + "\n")
        self.bridge = FakeBridge()
        self.addCleanup(self.bridge.close)
        bridges = {"lamo": live.Bridge(f"http://127.0.0.1:{self.bridge.server.server_address[1]}", token_file)}
        self.viewer = ThreadingHTTPServer(("127.0.0.1", 0), server.handler(root / "programming-runs", root / "runs", live.Feeds(lambda: bridges), summaries.Summarizer(root / "summaries", None, 1_000), papercuts.Decisions(root / "papercuts" / "decisions.jsonl"), {}))
        threading.Thread(target=self.viewer.serve_forever, daemon=True).start()
        self.addCleanup(self.viewer.server_close)
        self.addCleanup(self.viewer.shutdown)

    def open(self, path: str) -> http.client.HTTPResponse:
        connection = http.client.HTTPConnection("127.0.0.1", self.viewer.server_address[1], timeout=5)
        self.addCleanup(connection.close)
        connection.request("GET", path)
        return connection.getresponse()

    def frames(self, stream: http.client.HTTPResponse, count: int) -> list[bytes]:
        frames = []
        for _ in range(count):
            self.assertEqual(stream.readline(), f"--{server.LIVE_BOUNDARY}\r\n".encode())
            headers = dict(line.decode().strip().split(": ", 1) for line in iter(stream.readline, b"\r\n"))
            self.assertEqual(headers["Content-Type"], "image/jpeg")
            frames.append(stream.read(int(headers["Content-Length"])))
            stream.readline()
        return frames

    def requests_settle(self) -> int:
        while True:
            before = self.bridge.requests
            time.sleep(0.3)
            if self.bridge.requests == before:
                return before

    def test_the_sets_are_listed_and_an_unknown_set_has_no_stream(self):
        self.assertEqual(self.open("/api/sets").read(), b'["lamo"]')
        self.assertEqual(self.open("/api/sets/nope/live").status, 404)

    def test_nothing_asks_the_bridge_until_a_page_watches_and_after_it_stops(self):
        time.sleep(0.2)
        self.assertEqual(self.bridge.requests, 0)
        stream = self.open("/api/sets/lamo/live")
        self.assertTrue(stream.headers["Content-Type"].startswith("multipart/x-mixed-replace"))
        frames = self.frames(stream, 5)
        self.assertEqual(len(set(frames)), 5, "a frame was sent twice")
        stream.close()
        stopped = self.requests_settle()
        time.sleep(0.3)
        self.assertEqual(self.bridge.requests, stopped)

    def test_pages_share_one_poller_that_asks_about_once_per_captured_frame(self):
        streams = [self.open("/api/sets/lamo/live") for _ in range(3)]
        started = self.bridge.requests
        received = [self.frames(stream, 10) for stream in streams]
        self.assertEqual(self.bridge.most_in_flight, 1)
        self.assertTrue(all(len(set(frames)) == 10 for frames in received))
        self.assertLess(self.bridge.requests - started, 10 * 1.6)


if __name__ == "__main__":
    unittest.main()
