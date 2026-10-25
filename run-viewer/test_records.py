import base64
import json
import os
import re
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import UTC, datetime
from http.server import ThreadingHTTPServer
from pathlib import Path

import live
import records
import server

START = 1_800_000_000_000
PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(40))
FRAME = base64.b64encode(PNG).decode()
SEEN = base64.b64encode(PNG + b"seen").decode()
SOURCE = "console.log('chop')"
JPEG = b"\xff\xd8\xff\xe0client screen"


def iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, UTC).isoformat()


def write_session(path: Path, messages: list[dict]) -> None:
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER, record TEXT)")
    db.execute("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, head INTEGER, commit_seq INTEGER, record TEXT)")
    db.execute("INSERT INTO conversations VALUES (1, NULL, NULL, '{}'), (2, 1, 7, '{}')")
    for i, message in enumerate(messages):
        db.execute("INSERT INTO entries VALUES (?, 1, NULL, ?, ?)", (i + 1, i, json.dumps({"model": [message]})))
    db.execute(
        "INSERT INTO entries VALUES (99, 2, NULL, 99, ?)", (json.dumps({"model": [{"role": "user", "content": "a fork's message", "timestamp": START}]}),)
    )
    db.commit()
    db.close()


def make_run(root: Path, run_id: str = "20270115-120000-early_game-3-pickaxe-fixture", started: int = START) -> tuple[Path, Path]:
    run_dir, eval_dir = root / "programming-runs" / run_id, root / "runs" / run_id
    records_dir, blobs = run_dir / "records", run_dir / "records" / "blobs"
    for directory in (blobs, records_dir / "jobs", run_dir / "control", eval_dir):
        directory.mkdir(parents=True)
    manifest = {
        "run": run_id,
        "status": "finished",
        "startedAt": iso(started),
        "endedAt": iso(started + 60_000),
        "objective": "Make a stone pickaxe.",
        "set": {"player": "lamo"},
        "models": {"main": {"model": "claude-opus-5-5"}},
        "mainModel": "main",
    }
    (records_dir / "manifest.json").write_text(json.dumps(manifest))
    write_session(
        records_dir / "session.sqlite",
        [
            {"role": "user", "content": "User message: Make a stone pickaxe.", "timestamp": started + 100},
            {
                "role": "assistant",
                "timestamp": started + 1_000,
                "durationMs": 2_000,
                "content": [
                    {"type": "thinking", "thinking": "Look first."},
                    {"type": "text", "text": "Checking the view."},
                    {"type": "toolCall", "id": "c1", "name": "repl_eval", "arguments": {"code": "await mcsdk.core.observe({})", "takeControl": True}},
                    {"type": "toolCall", "id": "c2", "name": "view_image", "arguments": {"frame": "b:1"}},
                ],
            },
            {
                "role": "toolResult",
                "toolCallId": "c1",
                "toolName": "repl_eval",
                "isError": False,
                "timestamp": started + 4_000,
                "content": [{"type": "text", "text": json.dumps({"ok": False, "result": None, "logs": ["hi"], "error": "NoControl", "elapsedMs": 900})}],
            },
            {
                "role": "toolResult",
                "toolCallId": "c2",
                "toolName": "view_image",
                "isError": False,
                "timestamp": started + 5_000,
                "content": [{"type": "text", "text": "frame b:1"}, {"type": "image", "mimeType": "image/png", "data": SEEN}],
            },
        ],
    )
    answer = "a tree, left of the crosshair"
    (blobs / records.blob_name(answer)).write_text(answer)
    (blobs / records.blob_name(FRAME)).write_text(FRAME)
    (blobs / records.blob_name(SEEN)).write_text(SEEN)
    os.utime(blobs / records.blob_name(FRAME), ns=(0, (started + 3_500) * 1_000_000))
    trace = [
        {
            "kind": "turn",
            "name": "main",
            "start": iso(started + 1_000),
            "end": iso(started + 3_000),
            "status": "ok",
            "attrs": {"model": "claude-opus-5-5", "tokens": {"input": 10, "output": 5}, "cost": 0.25},
        },
        {
            "kind": "model-call",
            "name": "llm.generate",
            "start": iso(started + 6_000),
            "end": iso(started + 7_000),
            "status": "ok",
            "attrs": {"alias": "main", "cost": 0.5, "frameBlobs": [records.blob_name(FRAME)], "answerBlob": records.blob_name(answer)},
        },
    ]
    (run_dir / "control" / "trace.jsonl").write_text("".join(json.dumps(span) + "\n" for span in trace))
    (blobs / records.blob_name(SOURCE)).write_text(SOURCE)
    job = {
        "job": "x-1",
        "program": "chop.ts",
        "sourceHash": records.blob_name(SOURCE),
        "state": "done",
        "startedAt": iso(started + 8_000),
        "endedAt": iso(started + 9_000),
        "stdout": {"sha256": records.blob_name(SOURCE)},
    }
    (records_dir / "jobs" / "x-1.json").write_text(json.dumps(job))
    result = {
        "task": "pickaxe",
        "set": "lamo",
        "end": "done",
        "done": True,
        "time_to_done_s": 50.0,
        "run_s": 50.0,
        "paused_s": 0,
        "deaths": 0,
        "left_region_s": None,
        "milestones": {"planks": 20.5, "log": 10.0},
        "source_frame_size": {"width": 854, "height": 480},
    }
    (eval_dir / "result.json").write_text(json.dumps(result))
    client_frames = eval_dir / "client-frames"
    client_frames.mkdir()
    index = [{"at": started + 2_000 + i * 1_000, "file": f"{started + 2_000 + i * 1_000}.jpg", "frame": 40 + i, "screen": 1, "bytes": len(JPEG), "encode_ms": 6.0} for i in range(2)]
    for line in index:
        (client_frames / line["file"]).write_bytes(JPEG)
    (client_frames / "index.jsonl").write_text("".join(json.dumps(line) + "\n" for line in index))
    return run_dir, eval_dir


class RecordsTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.run_dir, self.eval_dir = make_run(self.root)
        self.parsed = records.read_run(self.run_dir, self.eval_dir)

    def of(self, kind: str) -> list:
        return [moment for moment in self.parsed["moments"] if moment["kind"] == kind]

    def test_moments_are_in_time_order(self) -> None:
        times = [moment["at"] for moment in self.parsed["moments"]]
        self.assertEqual(times, sorted(times))

    def test_a_repl_evaluation_joins_its_code_to_its_report(self) -> None:
        [evaluation] = self.of("eval")
        self.assertEqual((evaluation["at"], evaluation["end"]), (START + 3_000, START + 4_000))
        self.assertEqual(evaluation["code"], "await mcsdk.core.observe({})")
        self.assertTrue(evaluation["takeControl"])
        self.assertEqual((evaluation["ok"], evaluation["logs"], evaluation["error"]), (False, ["hi"], "NoControl"))

    def test_the_main_conversation_gives_words_and_user_messages_without_forks(self) -> None:
        self.assertEqual([moment["text"] for moment in self.of("user")], ["User message: Make a stone pickaxe."])
        self.assertEqual([(moment["text"], moment["thinking"]) for moment in self.of("words")], [("Checking the view.", "Look first.")])

    def test_looks_name_the_frame_blob_the_agent_was_shown(self) -> None:
        looks = self.of("look")
        self.assertEqual(
            [(look["via"], look["image"]) for look in looks], [("view_image", records.blob_name(SEEN)), ("llm.generate", records.blob_name(FRAME))]
        )
        for look in looks:
            self.assertIn(records.frame_png(self.run_dir / "records" / "blobs", look["image"]), {PNG, PNG + b"seen"})

    def test_observed_frames_are_png_blobs_at_their_write_time(self) -> None:
        frames = {moment["image"]: moment["at"] for moment in self.of("frame")}
        self.assertEqual(set(frames), {records.blob_name(FRAME), records.blob_name(SEEN)})
        self.assertEqual(frames[records.blob_name(FRAME)], START + 3_500)

    def test_the_clients_recorded_frames_are_moments_at_their_capture_times(self) -> None:
        self.assertEqual([(m["at"], m["image"]) for m in self.of("client")], [(START + 2_000, f"{START + 2_000}.jpg"), (START + 3_000, f"{START + 3_000}.jpg")])
        self.assertEqual(records.client_frame(self.eval_dir, f"{START + 2_000}.jpg"), JPEG)

    def test_model_calls_jobs_and_turns_carry_their_text_and_spend(self) -> None:
        [call], [job], [turn] = self.of("llm"), self.of("job"), self.of("turn")
        self.assertEqual((call["answer"], call["cost"]), ("a tree, left of the crosshair", 0.5))
        self.assertEqual((job["program"], job["source"], job["stdout"], job["stderr"]), ("chop.ts", SOURCE, SOURCE, None))
        self.assertEqual((turn["cost"], turn["tokens"]), (0.25, {"input": 10, "output": 5}))

    def test_milestones_are_placed_at_seconds_of_play_from_the_start(self) -> None:
        evaluator = self.parsed["evaluator"]
        assert evaluator is not None
        self.assertEqual([(m["name"], m["at"]) for m in evaluator["milestones"]], [("log", START + 10_000), ("planks", START + 20_500)])
        self.assertTrue(evaluator["done"])

    def test_the_run_list_is_newest_first(self) -> None:
        make_run(self.root, "20270115-130000-early_game-3-table-later", START + 3_600_000)
        (self.root / "programming-runs" / "not-a-run").mkdir()
        runs = records.list_runs(self.root / "programming-runs", self.root / "runs")
        self.assertEqual([run["id"] for run in runs], ["20270115-130000-early_game-3-table-later", self.run_dir.name])
        self.assertEqual(
            (runs[1]["task"], runs[1]["set"], runs[1]["frameSize"], runs[1]["timeToDoneS"]), ("pickaxe", "lamo", {"width": 854, "height": 480}, 50.0)
        )

    def test_a_run_without_an_evaluator_result_or_session_still_reads(self) -> None:
        (self.eval_dir / "result.json").unlink()
        (self.run_dir / "records" / "session.sqlite").unlink()
        run = records.read_run(self.run_dir, self.eval_dir)
        self.assertIsNone(run["evaluator"])
        self.assertFalse([moment for moment in run["moments"] if moment["kind"] in {"eval", "words", "user"}])


class ServerTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.run_dir, _ = make_run(self.root)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), server.handler(self.root / "programming-runs", self.root / "runs", live.Feeds(dict)))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def get(self, path: str, headers: dict[str, str] | None = None) -> tuple[int, dict, bytes]:
        request = urllib.request.Request(f"http://127.0.0.1:{self.server.server_address[1]}{path}", headers=headers or {})
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, dict(response.headers), response.read()
        except urllib.error.HTTPError as error:
            with error:
                return error.code, dict(error.headers), error.read()

    def test_a_run_answers_not_modified_until_its_records_grow(self) -> None:
        path = f"/api/runs/{self.run_dir.name}"
        status, headers, body = self.get(path)
        self.assertEqual((status, json.loads(body)["id"]), (200, self.run_dir.name))
        self.assertEqual(self.get(path, {"If-None-Match": headers["ETag"]})[0], 304)
        with (self.run_dir / "control" / "trace.jsonl").open("a") as trace:
            trace.write(
                json.dumps({"kind": "turn", "name": "main", "start": iso(START + 30_000), "end": iso(START + 31_000), "status": "ok", "attrs": {}}) + "\n"
            )
        self.assertEqual(self.get(path, {"If-None-Match": headers["ETag"]})[0], 200)

    def test_a_live_run_changes_when_a_client_frame_is_recorded(self) -> None:
        path = f"/api/runs/{self.run_dir.name}"
        tag = self.get(path)[1]["ETag"]
        with (self.root / "runs" / self.run_dir.name / "client-frames" / "index.jsonl").open("a") as index:
            index.write(json.dumps({"at": START + 9_000, "file": f"{START + 9_000}.jpg"}) + "\n")
        self.assertEqual(self.get(path, {"If-None-Match": tag})[0], 200)

    def test_each_page_script_it_loads_is_served(self) -> None:
        for page in ("/", "/heatmap"):
            html = self.get(page)[2].decode()
            scripts = re.findall(r'<script type="module" src="([^"]+)">', html)
            self.assertTrue(scripts, page)
            for script in scripts:
                status, headers, body = self.get(script)
                self.assertEqual((status, headers["Content-Type"]), (200, "text/javascript; charset=utf-8"))
                self.assertIn(b"getElementById", body)

    def test_frames_are_served_as_png_and_nothing_outside_the_runs_is(self) -> None:
        status, headers, body = self.get(f"/api/runs/{self.run_dir.name}/frames/{records.blob_name(FRAME)}")
        self.assertEqual((status, headers["Content-Type"], body), (200, "image/png", PNG))
        self.assertEqual(self.get(f"/api/runs/{self.run_dir.name}/frames/{records.blob_name(SOURCE)}")[0], 404)
        for path in ("/api/runs/..", "/api/runs/%2E%2E", "/api/runs/..%2Fruns", f"/api/runs/{self.run_dir.name}/frames/..%2F..%2Fmanifest.json"):
            self.assertEqual(self.get(path)[0], 404, path)

    def test_client_frames_are_served_as_jpeg_from_the_evaluators_run_dir_only(self) -> None:
        status, headers, body = self.get(f"/api/runs/{self.run_dir.name}/client-frames/{START + 2_000}.jpg")
        self.assertEqual((status, headers["Content-Type"], body), (200, "image/jpeg", JPEG))
        for name in ("1.jpg", "index.jsonl", "..%2Fresult.json", "..%2F..%2Fruns%2Fresult.json"):
            self.assertEqual(self.get(f"/api/runs/{self.run_dir.name}/client-frames/{name}")[0], 404, name)


if __name__ == "__main__":
    unittest.main()
