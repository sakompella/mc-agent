"""Offline checks for the scripts' control session, against a fake bridge on loopback."""

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from bridge_control import ControlSession, Refused


class FakeMod:
    """The mod's control routes: `renew_answer` replaces the renewal, and `tick` is the state the tick gives each input."""

    def __init__(self):
        self.calls: list[tuple[str, dict | None]] = []
        self.sessions = 0
        self.renew_answer: dict | None = None
        self.tick = "applied"
        self.commands: list[dict] = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                fake.calls.append((self.path, None))
                self.answer(
                    200, {"boot": "b", "nowMs": 1000, "commands": fake.commands}
                )

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.calls.append((self.path, body))
                status, answer = fake.route(self.path, body)
                self.answer(status, answer)

            def answer(self, status: int, body: dict):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def route(self, path: str, body: dict) -> tuple[int, dict]:
        stamp = {"boot": "b", "nowMs": 1000}
        if path == "/control/acquire":
            self.sessions += 1
            return 200, {
                **stamp,
                "session": f"s{self.sessions}",
                "generation": self.sessions,
                "lease": {"id": "l", "expiresAtMs": 6000},
            }
        if path == "/control/renew":
            return 200, self.renew_answer or {
                **stamp,
                "session": body["session"],
                "generation": self.sessions,
                "lease": {"id": "l2", "expiresAtMs": 6000},
            }
        if path == "/input":
            receipt = {
                **stamp,
                "commandId": body["commandId"],
                "duplicate": False,
                "result": "admitted",
                "seq": 1,
            }
            self.commands.append({"receipt": receipt, "state": self.tick})
            return 202, receipt
        return 200, stamp

    def sent(self, path: str) -> list[dict]:
        return [
            body for called, body in self.calls if called == path and body is not None
        ]


class ControlSessionTests(unittest.TestCase):
    def setUp(self):
        self.mod = FakeMod()
        self.addCleanup(self.mod.server.server_close)
        self.addCleanup(self.mod.server.shutdown)

    def test_inputs_go_in_order_under_the_session_and_control_is_given_back(self):
        with ControlSession(self.mod.url, "token") as control:
            self.assertEqual(control.apply({"tap": ["inventory"]})["state"], "applied")
            control.apply({"tap": ["close_screen"]})
        inputs = self.mod.sent("/input")
        self.assertEqual(
            [(i["session"], i["generation"], i["sequence"]) for i in inputs],
            [("s1", 1, 1), ("s1", 1, 2)],
        )
        self.assertEqual(inputs[0]["input"], {"tap": ["inventory"]})
        self.assertEqual(self.mod.sent("/control/release"), [{"session": "s1"}])

    def test_a_lapsed_lease_is_taken_again(self):
        with ControlSession(self.mod.url, "token") as control:
            self.mod.renew_answer = {
                "boot": "b",
                "nowMs": 1000,
                "result": "rejected",
                "reason": "no-session",
            }
            control.apply({"tap": ["use"]})
        self.assertEqual(
            [(i["session"], i["sequence"]) for i in self.mod.sent("/input")],
            [("s2", 1)],
        )

    def test_control_another_sender_took_is_not_taken_back(self):
        with ControlSession(self.mod.url, "token") as control:
            self.mod.renew_answer = {
                "boot": "b",
                "nowMs": 1000,
                "result": "rejected",
                "reason": "foreign-session",
            }
            with self.assertRaises(Refused):
                control.apply({"tap": ["use"]})
        self.assertEqual(self.mod.sent("/input"), [])
        self.assertEqual(self.mod.sessions, 1)

    def test_an_input_the_tick_never_ends_times_out_and_is_sent_once(self):
        self.mod.tick = "queued"
        with ControlSession(self.mod.url, "token", wait_s=0.2) as control:
            with self.assertRaises(TimeoutError):
                control.apply({"tap": ["use"]})
        self.assertEqual(len(self.mod.sent("/input")), 1)


if __name__ == "__main__":
    unittest.main()
