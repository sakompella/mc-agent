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
import papercuts
import records
import server
import summaries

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
    """A run from before bash: a `repl_eval` and a `view_image`."""
    run_dir, eval_dir = root / "programming-runs" / run_id, root / "runs" / run_id
    records_dir, blobs = run_dir / "records", run_dir / "records" / "blobs"
    for directory in (blobs, run_dir / "control", eval_dir):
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

    def test_a_repl_evaluation_reads_as_a_tool_call_that_failed_when_its_report_says_so(self) -> None:
        [evaluation] = self.of("tool")
        self.assertEqual((evaluation["id"], evaluation["name"], evaluation["at"], evaluation["end"]), ("c1", "repl_eval", START + 3_000, START + 4_000))
        self.assertEqual(evaluation["args"], {"code": "await mcsdk.core.observe({})", "takeControl": True})
        self.assertFalse(evaluation["ok"])
        self.assertEqual(json.loads(evaluation["result"])["error"], "NoControl")

    def test_the_main_conversation_gives_words_and_user_messages_without_forks(self) -> None:
        self.assertEqual([moment["text"] for moment in self.of("user")], ["User message: Make a stone pickaxe."])
        self.assertEqual([(moment["text"], moment["thinking"]) for moment in self.of("words")], [("Checking the view.", "Look first.")])

    def test_looks_name_the_frame_blob_the_agent_was_shown(self) -> None:
        looks = self.of("look")
        self.assertEqual(
            [(look["via"], look["image"]) for look in looks], [("view_image", records.blob_name(SEEN)), ("llm.generate", records.blob_name(FRAME))]
        )
        for look in looks:
            self.assertIn(records.image(self.run_dir / "records", look["image"]), {(PNG, "image/png"), (PNG + b"seen", "image/png")})

    def test_observed_frames_are_png_blobs_at_their_write_time(self) -> None:
        frames = {moment["image"]: moment["at"] for moment in self.of("frame")}
        self.assertEqual(set(frames), {records.blob_name(FRAME), records.blob_name(SEEN)})
        self.assertEqual(frames[records.blob_name(FRAME)], START + 3_500)

    def test_the_clients_recorded_frames_are_moments_at_their_capture_times(self) -> None:
        self.assertEqual([(m["at"], m["image"]) for m in self.of("client")], [(START + 2_000, f"{START + 2_000}.jpg"), (START + 3_000, f"{START + 3_000}.jpg")])
        self.assertEqual(records.client_frame(self.eval_dir, f"{START + 2_000}.jpg"), JPEG)

    def test_model_calls_and_turns_carry_their_text_and_spend(self) -> None:
        [call], [turn] = self.of("llm"), self.of("turn")
        self.assertEqual((call["answer"], call["cost"]), ("a tree, left of the crosshair", 0.5))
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
        self.assertFalse([moment for moment in run["moments"] if moment["kind"] in {"tool", "words", "user"}])

    def test_an_interrupted_run_ends_when_it_was_reconciled(self) -> None:
        manifest_path = self.run_dir / "records" / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        manifest_path.write_text(json.dumps({**manifest, "status": "interrupted", "endedAt": None, "outcome": {"interrupted": {"reconciledAt": iso(START + 31_000)}}}))
        self.assertEqual(records.read_run(self.run_dir, self.eval_dir)["endedAt"], START + 31_000)

    def test_a_run_that_has_not_ended_has_no_end_even_when_its_outcome_is_null(self) -> None:
        manifest_path = self.run_dir / "records" / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        manifest_path.write_text(json.dumps({**manifest, "status": "running", "endedAt": None, "outcome": None}))
        self.assertIsNone(records.read_run(self.run_dir, self.eval_dir)["endedAt"])


CROP = b"\xff\xd8\xff\xe0a crop the agent saved"
WALK = "import { mcsdk } from 'mcsdk';\nawait mcsdk.core.takeControl();\n"


def make_bash_run(root: Path) -> tuple[Path, Path]:
    """A run of the agent with bash: a command that ran a program, one interrupted by the run's end, a `read` of a JPEG the conversation
    alone holds, and a `parallel` call of a failing command, a `read` and a `write`."""
    run_id = "20270116-120000-early_game-3-pickaxe-bash"
    run_dir, eval_dir = root / "programming-runs" / run_id, root / "runs" / run_id
    records_dir = run_dir / "records"
    for directory in (records_dir / "blobs", records_dir / "bash", records_dir / "workspace" / ".bash", run_dir / "control", eval_dir):
        directory.mkdir(parents=True)
    manifest = {"run": run_id, "status": "finished", "startedAt": iso(START), "endedAt": iso(START + 60_000), "objective": "Make a stone pickaxe.", "set": {"player": "lamo"}, "models": {}, "mainModel": "main"}
    (records_dir / "manifest.json").write_text(json.dumps(manifest))
    crop = base64.b64encode(CROP).decode()
    batch = [
        {"recipient_name": "bash", "parameters": {"command": "exit 3"}},
        {"recipient_name": "read", "parameters": {"path": "crop.jpg"}},
        {"recipient_name": "write", "parameters": {"path": "note.txt", "content": "one\ntwo\nthree\nfour"}},
    ]
    write_session(
        records_dir / "session.sqlite",
        [
            {"role": "user", "content": "User message: Make a stone pickaxe.", "timestamp": START + 100},
            {
                "role": "assistant",
                "timestamp": START + 1_000,
                "durationMs": 1_000,
                "content": [
                    {"type": "toolCall", "id": "b1", "name": "bash", "arguments": {"command": "bun run walk.ts"}},
                    {"type": "toolCall", "id": "r1", "name": "read", "arguments": {"path": "crop.jpg"}},
                    {"type": "toolCall", "id": "p1", "name": "parallel", "arguments": {"tool_uses": batch}},
                ],
            },
            {"role": "toolResult", "toolCallId": "b1", "toolName": "bash", "isError": False, "timestamp": START + 5_000, "content": [{"type": "text", "text": "exit code 0. Output (tail of /work/.bash/1.log):\nwalked\n"}]},
            {"role": "toolResult", "toolCallId": "r1", "toolName": "read", "isError": False, "timestamp": START + 5_100, "content": [{"type": "text", "text": "Read image file [image/jpeg]"}, {"type": "image", "mimeType": "image/jpeg", "data": crop}]},
            {
                "role": "toolResult",
                "toolCallId": "p1",
                "toolName": "parallel",
                "isError": True,
                "timestamp": START + 6_000,
                "content": [
                    {"type": "text", "text": "[0] bash (error)\n"},
                    {"type": "text", "text": "exit code 3. Output (tail of /work/.bash/2.log):\n"},
                    {"type": "text", "text": "[1] read\n"},
                    {"type": "text", "text": "Read image file [image/jpeg]"},
                    {"type": "image", "mimeType": "image/jpeg", "data": crop},
                    {"type": "text", "text": "[2] write\n"},
                    {"type": "text", "text": "Successfully wrote 1 bytes to note.txt"},
                ],
            },
        ],
    )
    commands = [
        {"id": 1, "command": "bun run walk.ts", "mode": "waited", "span": "span-bash-1", "parent": "span-call-1", "log": "/work/.bash/1.log", "timeoutS": None, "startedAt": iso(START + 2_000), "sourceRevision": None, "end": {"at": iso(START + 5_000), "status": {"kind": "exited", "code": 0}, "tail": "walked\n", "event": False}},
        {"id": 2, "command": "sleep 100", "mode": "async", "span": "span-bash-2", "parent": "span-call-2", "log": "/work/.bash/2.log", "timeoutS": None, "startedAt": iso(START + 5_500), "sourceRevision": None, "end": None},
    ]
    for command in commands:
        (records_dir / "bash" / f"{command['id']}.json").write_text(json.dumps(command))
    (records_dir / "workspace" / ".bash" / "1.log").write_text("starting\nwalked\n")
    (records_dir / "blobs" / records.blob_name(WALK)).write_text(WALK)
    trace = [
        {"execution": "x-1", "kind": "event", "name": "hello", "start": iso(START + 2_500), "end": iso(START + 2_500), "status": "ok", "parent": "e-span", "attrs": {"claimedParent": "span-bash-1", "program": "/work/walk.ts"}},
        {"execution": "x-2", "kind": "event", "name": "hello", "start": iso(START + 5_600), "end": iso(START + 5_600), "status": "ok", "parent": "e-span-2", "attrs": {"claimedParent": "made-up", "program": "/work/watch.ts"}},
        {"execution": "x-1", "kind": "execution", "name": "execution", "start": iso(START + 2_500), "end": iso(START + 4_900), "status": "ok", "parent": "span-bash-1", "attrs": {"socket": "main", "fork": None, "program": "/work/walk.ts", "source": records.blob_name(WALK), "spendUsd": 0}},
    ]
    (run_dir / "control" / "trace.jsonl").write_text("".join(json.dumps(span) + "\n" for span in trace))
    return run_dir, eval_dir


class JsonLinesTest(unittest.TestCase):
    def test_unicode_separators_in_trace_fields_are_not_record_boundaries(self) -> None:
        event = {"kind": "log", "fields": {"message": "one\u2028two\u2029three\u0085four"}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "trace.jsonl"
            path.write_text(json.dumps(event, ensure_ascii=False) + "\n")
            self.assertEqual(records.read_jsonl(path), [event])


class BashRunTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.run_dir, self.eval_dir = make_bash_run(Path(temp.name))
        self.parsed = records.read_run(self.run_dir, self.eval_dir)

    def of(self, kind: str) -> list:
        return [moment for moment in self.parsed["moments"] if moment["kind"] == kind]

    def test_calls_inside_parallel_follow_it_in_batch_order_with_their_own_results_and_errors(self) -> None:
        tools = [(t["name"], t.get("batch"), t.get("index"), t["ok"], None if t["name"] == "parallel" else t["result"]) for t in self.of("tool")]
        self.assertEqual(
            tools,
            [
                ("bash", None, None, True, "exit code 0. Output (tail of /work/.bash/1.log):\nwalked\n"),
                ("read", None, None, True, "Read image file [image/jpeg]"),
                ("parallel", None, None, False, None),
                ("bash", "p1", 0, False, "exit code 3. Output (tail of /work/.bash/2.log):\n"),
                ("read", "p1", 1, True, "Read image file [image/jpeg]"),
                ("write", "p1", 2, True, "Successfully wrote 1 bytes to note.txt"),
            ],
        )
        self.assertEqual((self.of("tool")[3]["id"], self.of("tool")[3]["args"]), ("p1.0", {"command": "exit 3"}))

    def test_a_bash_call_names_the_command_it_started(self) -> None:
        self.assertEqual([(t["id"], t.get("bash")) for t in self.of("tool") if t["name"] == "bash"], [("b1", 1), ("p1.0", None)])

    def test_a_session_store_without_its_tables_yet_has_no_moments(self) -> None:
        session = self.run_dir / "new.sqlite"
        sqlite3.connect(session).close()
        self.assertEqual(records.read_session(session), [])

    def test_a_parallel_call_whose_uses_came_as_a_string_reads_as_the_call_alone(self) -> None:
        session = self.run_dir / "other.sqlite"
        call = {"type": "toolCall", "id": "p2", "name": "parallel", "arguments": {"tool_uses": '[{"recipient_name": "read"}]'}}
        result = {"role": "toolResult", "toolCallId": "p2", "toolName": "parallel", "isError": True, "timestamp": START + 10, "content": [{"type": "text", "text": "tool_uses must be an array"}]}
        write_session(session, [{"role": "assistant", "timestamp": START, "content": [call]}, result])
        self.assertEqual([(m["kind"], m["ok"]) for m in records.read_session(session)], [("tool", False)])

    def test_images_read_are_looks_served_from_the_conversation_with_their_type(self) -> None:
        looks = self.of("look")
        self.assertEqual([(look["via"], look["label"], look["call"]) for look in looks], [("read", "crop.jpg", "r1"), ("read", "crop.jpg", "p1.1")])
        self.assertEqual(records.image(self.run_dir / "records", looks[0]["image"]), (CROP, "image/jpeg"))
        self.assertIsNone(records.image(self.run_dir / "records", records.blob_name("nothing")))

    def test_image_cache_replaces_each_runs_previous_snapshot(self) -> None:
        directory = self.run_dir / "records"
        session = directory / "session.sqlite"
        name = records.blob_name(base64.b64encode(CROP).decode())
        self.assertEqual(records.image(directory, name), (CROP, "image/jpeg"))
        before = records._session_image_cache[session]
        self.assertEqual(records.image(directory, name), (CROP, "image/jpeg"))
        self.assertIs(records._session_image_cache[session], before)
        db = sqlite3.connect(session)
        try:
            db.execute("INSERT INTO entries (record) SELECT record FROM entries LIMIT 1")
            db.commit()
        finally:
            db.close()
        records.image(directory, name)
        self.assertIsNot(records._session_image_cache[session], before)

    def test_bash_commands_carry_their_status_and_whole_saved_log_and_one_left_running_was_interrupted(self) -> None:
        commands = [(c["id"], c["status"], c["output"], c["tail"], c["end"]) for c in self.of("bash")]
        self.assertEqual(commands, [(1, "exit 0", "starting\nwalked\n", "walked\n", START + 5_000), (2, "interrupted", None, None, None)])

    def test_executions_carry_their_source_and_the_bash_command_they_claimed_and_an_open_one_shows_from_its_hello(self) -> None:
        executions = [(e["execution"], e["program"], e["source"], e["bash"], e["at"], e["end"]) for e in self.of("execution")]
        self.assertEqual(executions, [("x-1", "/work/walk.ts", WALK, 1, START + 2_500, START + 4_900), ("x-2", "/work/watch.ts", None, None, START + 5_600, None)])


class ServerTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.run_dir, _ = make_run(self.root)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), server.handler(self.root / "programming-runs", self.root / "runs", live.Feeds(dict), summaries.Summarizer(self.root / "summaries", None, 1_000), papercuts.Decisions(self.root / "papercuts" / "decisions.jsonl"), {}))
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

    def test_a_runs_summaries_are_served_apart_from_it_and_say_when_they_are_off(self) -> None:
        status, _, body = self.get(f"/api/runs/{self.run_dir.name}/summaries")
        self.assertEqual((status, json.loads(body)["state"]), (200, "off"))
        self.assertEqual(self.get("/api/runs/no-such-run/summaries")[0], 404)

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
