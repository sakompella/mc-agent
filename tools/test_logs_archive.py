"""The archive tool. No game, no network."""

import json
import os
import random
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

import logs_archive
import runlog

PNG = bytes([0x89, 0x50, 0x4E, 0x47]) + random.Random(1).randbytes(5000)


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
