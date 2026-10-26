import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import live
import papercuts
import server
import summaries
from test_records import START, iso, make_run

OTHER = "20270115-130000-early_game-3-pickaxe-other"


def stamped(at: int, summary: str) -> str:
    stamp = {"run": "r", "execution": "x-1", "span": f"span{at}", "sdk": "0.1.0", "at": iso(at)}
    report = {"summary": summary, "expected": "it works", "happened": "it did not", "reproduce": None}
    return json.dumps({"stamp": stamp, "claimed": {"parent": "p"}, "report": report})


def flat(at: int, summary: str) -> str:
    return json.dumps(
        {"run": "r", "execution": None, "span": f"old{at}", "parent": "p", "program": None, "sdk": "0.1.0", "at": iso(at), "summary": summary, "expected": "e", "happened": "h", "reproduce": "r"}
    )


class PapercutsTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        first, _ = make_run(self.root)
        second, _ = make_run(self.root, OTHER, START + 3_600_000)
        (first / "records" / "papercut.jsonl").write_text(flat(START + 5_000, "old shape") + "\n" + stamped(START + 20_000, "new shape") + "\n")
        (second / "records" / "papercut.jsonl").write_text(stamped(START + 3_660_000, "in the other run") + "\n")
        self.log = self.root / "papercuts" / "decisions.jsonl"
        self.server = ThreadingHTTPServer(
            ("127.0.0.1", 0),
            server.handler(self.root / "programming-runs", self.root / "runs", live.Feeds(dict), summaries.Summarizer(self.root / "summaries", None, 1_000), papercuts.Decisions(self.log)),
        )
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, path: str, body: object | None = None) -> tuple[int, bytes]:
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(f"http://127.0.0.1:{self.server.server_address[1]}{path}", data=data)
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            with error:
                return error.code, error.read()

    def items(self, query: str = "") -> list[dict]:
        return json.loads(self.request(f"/api/papercuts{query}")[1])

    def decide(self, report: str, decision: str = "rejected", **rest: str) -> int:
        body = {"report": report, "decision": decision, "reason": "why", "evidence": "what", **rest}
        return self.request("/api/papercuts/decisions", body)[0]

    def test_every_run_has_its_reports_listed_newest_first_whatever_shape_the_log_has(self) -> None:
        listed = self.items()
        self.assertEqual([item["summary"] for item in listed], ["in the other run", "new shape", "old shape"])
        self.assertEqual([item["offsetS"] for item in listed], [60.0, 20.0, 5.0])
        self.assertEqual(len({item["id"] for item in listed}), 3)
        self.assertEqual([item["id"] for item in self.items()], [item["id"] for item in listed])

    def test_one_runs_reports_are_the_ones_filed_in_it(self) -> None:
        self.assertEqual([item["summary"] for item in self.items(f"?run={OTHER}")], ["in the other run"])
        self.assertEqual(self.items("?run=no-such-run"), [])

    def test_a_decision_shows_on_its_report_and_the_latest_for_a_report_wins(self) -> None:
        target = self.items()[1]["id"]
        self.assertEqual(self.decide(target, "waiting"), 200)
        self.assertEqual(self.decide(target, "fixed", commit="abc1234"), 200)
        shown = {item["id"]: item["decision"] for item in self.items()}
        self.assertEqual((shown[target]["decision"], shown[target]["commit"]), ("fixed", "abc1234"))
        self.assertEqual([item for item in shown.values() if item is not None], [shown[target]])
        self.assertEqual(len(self.log.read_text().splitlines()), 2)

    def test_what_is_not_a_decision_is_refused_and_writes_nothing(self) -> None:
        target = self.items()[0]["id"]
        refused = [
            self.decide("0" * 12),
            self.decide(target, "maybe"),
            self.decide(target, "rejected", reason=" "),
            self.decide(target, "rejected", evidence=""),
            self.decide(target, "fixed"),
            self.decide(target, "not-a-bug", commit="abc1234"),
        ]
        self.assertEqual(refused, [400] * 6)
        self.assertEqual(self.request("/api/papercuts/decisions", [1])[0], 400)
        self.assertFalse(self.log.exists())

    def test_the_decision_log_is_outside_every_run(self) -> None:
        self.decide(self.items()[0]["id"])
        self.assertFalse(any(path.name == "decisions.jsonl" for path in (self.root / "programming-runs").rglob("*")))
        self.assertEqual(set(json.loads(self.log.read_text())), {"report", "decision", "reason", "evidence", "commit", "at"})

    def test_the_page_is_served(self) -> None:
        self.assertEqual(self.request("/papercuts")[0], 200)
