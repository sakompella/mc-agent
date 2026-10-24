import itertools
import threading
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
