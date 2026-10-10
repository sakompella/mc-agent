"""The archive tool. No game, no network."""

import json
import os
import base64
import hashlib
import random
import sqlite3
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import logs_archive
import runlog

PNG = bytes([0x89, 0x50, 0x4E, 0x47]) + random.Random(1).randbytes(5000)
SESSION_IMAGE = logs_archive.PNG_MAGIC + random.Random(2).randbytes(5000)


def make_run(
    runs: Path, run_id: str, *, days_ago: float = 10, **manifest_changes
) -> Path:
    run_dir = runs / run_id
    (run_dir / "frames").mkdir(parents=True)
    ended = datetime.now() - timedelta(days=days_ago)
    manifest = {
        "schema": 1,
        "run_id": run_id,
        "harness": "agent-ts",
        "label": "t",
        "objective": "o",
        "status": "finished",
        "started_at": (ended - timedelta(seconds=90)).isoformat(),
        "ended_at": ended.isoformat(),
        "outcome": "reached",
        "steps": 2,
        "model": {"id": "m", "request_fields": {"thinking": {"type": "adaptive"}}},
        "prompt": {"variant": "v01"},
        "context": {"scenario": "gold"},
        "store": None,
        "store_deleted": False,
        **manifest_changes,
    }
    (run_dir / "manifest.json").write_text(json.dumps(manifest))
    (run_dir / "steps.jsonl").write_text('{"step":1}\n' * 50)
    (run_dir / "calls.jsonl").write_text(
        '{"call":"a","text":"' + "walk to the gold block " * 200 + '"}\n'
    )
    (run_dir / "frames" / "00000001-aaaaaaaaaaaa.png").write_bytes(PNG)
    return run_dir


def make_session(run_dir: Path, *, age_days: float = 1) -> list[tuple]:
    """A session.sqlite in WAL mode with a PNG inside a row, a blob, a float and an empty table. Returns the rows of `entries`."""
    db = run_dir / logs_archive.SESSION_DB
    conn = sqlite3.connect(db)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute(
        "CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL, raw BLOB, score REAL)"
    )
    conn.execute("CREATE TABLE empty (id INTEGER PRIMARY KEY)")
    image = base64.b64encode(SESSION_IMAGE).decode()
    record = (
        '{"content":[{"type":"image","data":"' + image + '","mimeType":"image/png"}]}'
    )
    conn.executemany(
        "INSERT INTO entries VALUES (?, ?, ?, ?)",
        [
            (1, record, b"\x00\xff", 0.1),
            (2, "plain \u00e9 text", None, 3.0),
            (3, "x" * 1500, b"", None),
        ],
    )
    conn.commit()
    rows = conn.execute("SELECT * FROM entries ORDER BY id").fetchall()
    conn.close()
    old = time.time() - age_days * 86400
    for path in run_dir.glob(f"{logs_archive.SESSION_DB}*"):
        os.utime(path, (old, old))
    return rows


def tree(path: Path) -> dict[str, bytes]:
    return {
        p.relative_to(path).as_posix(): p.read_bytes()
        for p in sorted(path.rglob("*"))
        if p.is_file() and p.name != logs_archive.MARKER
    }


class PackTests(unittest.TestCase):
    def setUp(self):
        self.runs = Path(tempfile.mkdtemp())

    def pack(self, **kwargs):
        options = {"days": 7, "level": 3, "dry_run": False, "keep": False, **kwargs}
        return logs_archive.pack(
            self.runs,
            options["days"],
            options["level"],
            options["dry_run"],
            options["keep"],
        )

    def test_an_old_finished_run_is_packed_verified_removed_and_marked_in_the_index(
        self,
    ):
        run = make_run(self.runs, "20261001-100000-gold-a")
        runlog.reindex(run)
        before = tree(run)
        (report,) = self.pack()
        self.assertTrue(report["packed"])
        self.assertFalse(run.exists())
        archive = self.runs / "20261001-100000-gold-a.tar.zst"
        self.assertEqual(
            logs_archive.archive_hashes(archive, run.name).keys(), before.keys()
        )
        (line,) = runlog.read_index(self.runs / "index.jsonl")
        self.assertEqual(line["archived"], archive.name)
        self.assertEqual(line["archive_bytes"], archive.stat().st_size)
        self.assertGreater(report["text_in"], report["text_out"] * 3)
        self.assertEqual(report["frames_in"], len(PNG))
        self.assertGreaterEqual(report["frames_out"], len(PNG) // 2)

    def test_packing_twice_changes_nothing(self):
        make_run(self.runs, "a")
        self.assertEqual(len(self.pack()), 1)
        snapshot = {p.name: p.stat().st_mtime_ns for p in self.runs.iterdir()}
        self.assertEqual(self.pack(), [])
        self.assertEqual(
            {p.name: p.stat().st_mtime_ns for p in self.runs.iterdir()}, snapshot
        )

    def test_runs_that_are_young_running_stopped_or_unexported_are_left_alone(self):
        make_run(self.runs, "young", days_ago=1)
        make_run(self.runs, "running", status="running", ended_at=None)
        make_run(self.runs, "interrupted", status="interrupted", outcome=None)
        make_run(
            self.runs, "kept-store", store="/x/episode.sqlite", store_deleted=False
        )
        make_run(self.runs, "exported", store="/x/episode.sqlite", store_deleted=True)
        (self.runs / "no-manifest").mkdir()
        self.assertEqual([r["run_id"] for r in self.pack()], ["exported"])
        self.assertEqual(
            sorted(
                p.name
                for p in self.runs.iterdir()
                if not p.name.startswith(".") and p.name != "index.jsonl"
            ),
            [
                "exported.tar.zst",
                "interrupted",
                "kept-store",
                "no-manifest",
                "running",
                "young",
            ],
        )

    def test_a_bad_archive_removes_nothing(self):
        run = make_run(self.runs, "a")
        before = tree(run)
        with mock.patch.object(logs_archive, "matches", return_value=False):
            (report,) = self.pack()
        self.assertIn("failed", report)
        self.assertEqual(tree(run), before)
        self.assertEqual([p.name for p in self.runs.iterdir()], ["a"])

    def test_dry_run_and_keep_originals(self):
        run = make_run(self.runs, "a")
        self.assertEqual(self.pack(dry_run=True), [{"run_id": "a", "would": "pack"}])
        self.assertEqual([p.name for p in self.runs.iterdir()], ["a"])
        (report,) = self.pack(keep=True)
        self.assertFalse(report["removed_dir"])
        self.assertTrue(run.exists())
        self.assertTrue((self.runs / "a.tar.zst").exists())


class SessionExportTests(unittest.TestCase):
    def setUp(self):
        self.runs = Path(tempfile.mkdtemp())

    def pack(self, days=7, dry_run=False, grace=10):
        return logs_archive.pack(self.runs, days, 3, dry_run, False, grace)

    def stores(self, run: Path) -> list[Path]:
        return sorted(run.glob(f"{logs_archive.SESSION_DB}*"))

    def test_a_finished_run_gets_text_and_the_store_is_deleted_but_a_young_run_is_not_packed(
        self,
    ):
        run = make_run(self.runs, "a", days_ago=1)
        rows = make_session(run)
        (report,) = self.pack()
        self.assertEqual(
            report, {"run_id": "a", "exported": "session.jsonl", "rows": 3}
        )
        self.assertEqual(self.stores(run), [])
        rebuilt = logs_archive.read_session_text(run / "session.jsonl", run)
        self.assertEqual(rebuilt["entries"], rows)
        self.assertEqual(rebuilt.get("empty", []), [])
        check = json.loads((run / "manifest.json").read_text())["session_export"]
        self.assertEqual(check["tables"], {"empty": 0, "entries": 3})
        self.assertEqual(check["sha256"], logs_archive.sha256_of(run / "session.jsonl"))
        self.assertTrue(run.is_dir())

    def test_a_png_in_a_row_becomes_a_frame_file_and_the_text_stays_small(self):
        run = make_run(self.runs, "a", days_ago=1)
        make_session(run)
        self.pack()
        sha = hashlib.sha256(SESSION_IMAGE).hexdigest()
        self.assertEqual(
            (run / "frames" / f"{sha[:16]}.png").read_bytes(), SESSION_IMAGE
        )
        self.assertIn(f"@@frame:{sha}@@", (run / "session.jsonl").read_text())
        self.assertLess((run / "session.jsonl").stat().st_size, len(SESSION_IMAGE))

    def test_an_old_finished_run_is_exported_then_packed_in_one_pass_and_extracts_back(
        self,
    ):
        run = make_run(self.runs, "a")
        rows = make_session(run)
        reports = self.pack()
        self.assertEqual([next(iter(r)) for r in reports], ["run_id", "run_id"])
        self.assertIn("exported", reports[0])
        self.assertTrue(reports[1]["packed"])
        self.assertFalse(run.exists())
        target = logs_archive.extract(self.runs, "a")
        self.assertEqual(self.stores(target), [])
        rebuilt = logs_archive.read_session_text(target / "session.jsonl", target)
        self.assertEqual(rebuilt["entries"], rows)

    def test_running_interrupted_and_recently_written_runs_keep_their_store(self):
        running = make_run(
            self.runs, "running", status="running", ended_at=None, outcome=None
        )
        interrupted = make_run(
            self.runs, "interrupted", status="interrupted", outcome=None
        )
        fresh = make_run(self.runs, "fresh", days_ago=0.0001)
        for run in (running, interrupted):
            make_session(run, age_days=30)
        make_session(fresh, age_days=0)
        before = {r.name: tree(r) for r in (running, interrupted, fresh)}
        self.assertEqual(self.pack(), [])
        for run in (running, interrupted, fresh):
            self.assertEqual(tree(run), before[run.name])

    def test_a_second_pass_changes_nothing(self):
        make_session(make_run(self.runs, "young", days_ago=1))
        make_session(make_run(self.runs, "old"))
        self.assertEqual(len(self.pack()), 3)
        snapshot = {p.name: p.stat().st_mtime_ns for p in self.runs.iterdir()}
        self.assertEqual(self.pack(), [])
        self.assertEqual(
            {p.name: p.stat().st_mtime_ns for p in self.runs.iterdir()}, snapshot
        )

    def test_a_failed_check_keeps_the_store_and_leaves_no_text(self):
        run = make_run(self.runs, "a")
        make_session(run)
        database = (run / logs_archive.SESSION_DB).read_bytes()
        manifest = (run / "manifest.json").read_bytes()
        with mock.patch.object(logs_archive, "session_matches", return_value=False):
            (report,) = self.pack()
        self.assertIn("failed", report)
        self.assertEqual((run / logs_archive.SESSION_DB).read_bytes(), database)
        self.assertEqual((run / "manifest.json").read_bytes(), manifest)
        self.assertFalse((run / "session.jsonl").exists())

    def test_the_check_notices_a_changed_row_a_changed_frame_and_a_missing_frame(self):
        run = make_run(self.runs, "a", days_ago=1)
        make_session(run)
        db, text = run / logs_archive.SESSION_DB, run / "session.jsonl"
        logs_archive.write_session_text(db, run, text)
        self.assertTrue(logs_archive.session_matches(db, text, run))
        original = text.read_text()
        text.write_text(original.replace("plain", "plaiN"))
        self.assertFalse(logs_archive.session_matches(db, text, run))
        text.write_text(original)
        frame = next(
            (run / "frames").glob(
                f"{hashlib.sha256(SESSION_IMAGE).hexdigest()[:16]}.png"
            )
        )
        frame.write_bytes(SESSION_IMAGE + b"x")
        with self.assertRaises(ValueError):
            logs_archive.session_matches(db, text, run)
        frame.unlink()
        with self.assertRaises(OSError):
            logs_archive.session_matches(db, text, run)

    def test_an_export_that_stopped_before_the_delete_is_redone_by_the_next_pass(self):
        run = make_run(self.runs, "a", days_ago=1)
        make_session(run)
        logs_archive.write_session_text(
            run / logs_archive.SESSION_DB, run, run / "session.jsonl"
        )
        long_ago = time.time() - 86400
        for path in self.stores(run):
            os.utime(path, (long_ago, long_ago))
        (report,) = self.pack()
        self.assertIn("exported", report)
        self.assertEqual(self.stores(run), [])

    def test_dry_run_lists_both_steps_and_changes_nothing(self):
        young = make_run(self.runs, "young", days_ago=1)
        old = make_run(self.runs, "old")
        make_session(young)
        make_session(old)
        before = tree(young), tree(old)
        self.assertEqual(
            self.pack(dry_run=True),
            [
                {"run_id": "old", "would": "export session and pack"},
                {"run_id": "young", "would": "export session"},
            ],
        )
        self.assertEqual((tree(young), tree(old)), before)

    def test_the_async_agents_utc_end_time_is_compared_in_local_time(self):
        ended = datetime.now().astimezone() - timedelta(days=10)
        stamp = ended.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        make_run(self.runs, "old", ended_at=stamp)
        (report,) = self.pack()
        self.assertTrue(report["packed"])
        young = datetime.now().astimezone() - timedelta(days=1)
        make_run(
            self.runs, "young", ended_at=young.astimezone(timezone.utc).isoformat()
        )
        self.assertEqual(self.pack(), [])

    def test_an_already_packed_run_is_left_alone(self):
        make_session(make_run(self.runs, "a"))
        self.pack()
        archive = self.runs / "a.tar.zst"
        stamp = archive.stat().st_mtime_ns
        self.assertEqual(self.pack(), [])
        self.assertEqual(archive.stat().st_mtime_ns, stamp)


class ExtractTests(unittest.TestCase):
    def setUp(self):
        self.runs = Path(tempfile.mkdtemp())
        self.run = make_run(self.runs, "a")
        self.before = tree(self.run)
        logs_archive.pack(self.runs, 7, 3, False, False)

    def test_extract_restores_every_file_byte_for_byte(self):
        target = logs_archive.extract(self.runs, "a")
        self.assertEqual(tree(target), self.before)
        self.assertTrue((target / logs_archive.MARKER).exists())

    def test_an_extracted_run_is_not_packed_again_until_it_is_old_then_removed_if_unchanged(
        self,
    ):
        logs_archive.extract(self.runs, "a")
        self.assertEqual(logs_archive.pack(self.runs, 7, 3, False, False), [])
        old = time.time() - 8 * 86400
        os.utime(self.runs / "a" / logs_archive.MARKER, (old, old))
        (report,) = logs_archive.pack(self.runs, 7, 3, False, False)
        self.assertEqual(report, {"run_id": "a", "removed_dir": True})
        self.assertFalse((self.runs / "a").exists())
        self.assertTrue((self.runs / "a.tar.zst").exists())

    def test_an_extracted_run_that_was_changed_is_kept(self):
        target = logs_archive.extract(self.runs, "a")
        (target / "result.json").write_text("{}")
        old = time.time() - 8 * 86400
        os.utime(target / logs_archive.MARKER, (old, old))
        (report,) = logs_archive.pack(self.runs, 7, 3, False, False)
        self.assertIn("differs", report["skipped"])
        self.assertTrue(target.exists())

    def test_extract_refuses_to_overwrite_a_directory(self):
        logs_archive.extract(self.runs, "a")
        with self.assertRaises(SystemExit):
            logs_archive.extract(self.runs, "a")

    def test_a_pack_that_stopped_after_the_rename_is_finished_by_the_next_run(self):
        run = make_run(self.runs, "b")
        archive = self.runs / "b.tar.zst"
        logs_archive.write_archive(run, archive, 3)
        (report,) = [
            r
            for r in logs_archive.pack(self.runs, 7, 3, False, False)
            if r["run_id"] == "b"
        ]
        self.assertEqual(report, {"run_id": "b", "removed_dir": True})
        self.assertFalse(run.exists())


if __name__ == "__main__":
    unittest.main()
