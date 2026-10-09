import http.server
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from agent.backends import Decider, DecisionTimeout  # noqa: E402
from agent.schema import eval_case  # noqa: E402


class SlowHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        time.sleep(1.0)

    def log_message(self, *args):
        pass


class DeciderTimeout(unittest.TestCase):
    def test_a_slow_server_times_out_without_retrying(self):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SlowHandler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        transport = SimpleNamespace(
            url=f"http://127.0.0.1:{server.server_port}/", headers={}, model="m", backend="openjev"
        )
        started = time.monotonic()
        with self.assertRaises(DecisionTimeout):
            Decider(transport, timeout_s=0.2).decide(eval_case("walk"), b"png", "base")
        self.assertLess(time.monotonic() - started, 0.8)
        server.shutdown()


if __name__ == "__main__":
    unittest.main()
