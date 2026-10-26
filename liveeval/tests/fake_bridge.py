import itertools
import json
from http.client import HTTPMessage
import threading
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class FakeBridge:
    """The bridge's `GET /frame` as the evaluator meets it: answers come from `answers`, a status and a frame id per poll, the last one repeated
    once they run out. A 200 carries the frame id in its body and the headers the mod sends. `requests` holds each request's path and
    Authorization header."""

    def __init__(self, answers: list[tuple[int, int]]):
        self.answers = answers
        self.requests: list[tuple[str, str | None]] = []
        self.polls = itertools.count()
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self) -> None:
                bridge.requests.append((self.path, self.headers.get("Authorization")))
                status, frame = bridge.answers[min(next(bridge.polls), len(bridge.answers) - 1)]
                body = f"jpeg of frame {frame}".encode()
                self.send_response(status)
                if status == 200:
                    for name, value in {"Content-Type": "image/jpeg", "X-Frame-Id": frame, "X-Screen-Id": frame // 10, "X-Captured-At-Ms": 1_700_000_000_000 + frame * 33, "X-Encode-Ms": 7.5}.items():
                        self.send_header(name, str(value))
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


HEALTH = {"ok": True, "minecraft_version": "1.21.11", "mod_version": "0.1.0", "mod_sha256": "cd34", "renderer": "OpenGL / test", "window_width": 1280, "window_height": 720, "fov": 90, "gamma": 1.0}
SOURCE_FRAME = {"X-Source-Width": "1280", "X-Source-Height": "720"}


def client_answers(health: dict | None = None, headers: dict | None = None):
    """A stand-in for `urlopen` as the programming agent asks the client about itself: `health` for `/health`, and `headers` on a frame,
    with lowercased names, which an HTTP client may get."""
    health = HEALTH if health is None else health
    headers = SOURCE_FRAME if headers is None else headers

    def urlopen(request, timeout: float):
        response = mock.MagicMock()
        health_asked = request.full_url.endswith("/health")
        response.__enter__.return_value.read.return_value = json.dumps(health).encode() if health_asked else b"png"
        message = HTTPMessage()
        for name, value in ({} if health_asked else headers).items():
            message[name.lower()] = value
        response.__enter__.return_value.headers = message
        return response

    return urlopen
