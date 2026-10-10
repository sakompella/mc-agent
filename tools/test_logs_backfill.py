"""Migrating old logs. The export is done by the TypeScript tool, so these tests need bun and agent-ts/node_modules."""

import base64
import json
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import logs_backfill
import runlog

PNG = bytes([0x89, 0x50, 0x4E, 0x47]) + bytes(range(256)) * 3
HAVE_EXPORTER = (
    shutil.which("bun") is not None
    and (logs_backfill.ROOT / "agent-ts" / "node_modules").exists()
)


def make_store(
    path: Path, *, outcome: str | None = "reached", with_lines: bool = False
) -> None:
    db = sqlite3.connect(path)
    db.execute(
        "CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, record TEXT NOT NULL)"
    )
    db.execute(
        "CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (document_id, seq))"
    )
    db.execute(
        "CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)"
    )
    db.execute("INSERT INTO documents VALUES (6, ?, '{}')", ('"pi.agent"',))
    db.execute("INSERT INTO documents VALUES (7, ?, '{}')", ('"clef.episode"',))
    agent = {
        "model": {"provider": "claude", "modelId": "claude-sonnet-5-5"},
        "thinkingLevel": "medium",
    }
    episode = {
        "objective": "walk to the gold block",
        "logPath": "/x/logs/agent/20261009-062343-gold-ts-sonnet.jsonl",
        "startedAtMs": 1791541426324,
        "step": 0,
        "outcome": None,
    }
    if with_lines:
        episode["lines"] = []
    db.execute(
        "INSERT INTO document_revisions VALUES (6, 1, 'base', 1, ?)",
        (json.dumps(agent, separators=(",", ":")),),
    )
    db.execute(
        "INSERT INTO document_revisions VALUES (7, 1, 'base', 1, ?)",
        (json.dumps(episode, separators=(",", ":")),),
    )
    db.execute(
        "INSERT INTO document_revisions VALUES (7, 9, 'delta', 1, ?)",
        (
            json.dumps(
                [["s", ["step"], 8], ["s", ["outcome"], outcome]], separators=(",", ":")
            ),
        ),
    )
    image = {
        "model": [
            {
                "content": [
                    {"type": "image", "data": base64.b64encode(PNG).decode()},
                    {"type": "text", "text": "hi"},
                ]
            }
        ]
    }
    db.execute(
        "INSERT INTO entries VALUES (1, 1, NULL, 1, ?)",
        (json.dumps(image, separators=(",", ":")),),
    )
    db.commit()
    db.close()


@unittest.skipUnless(HAVE_EXPORTER, "needs bun and agent-ts/node_modules")
class StoreMigrationTests(unittest.TestCase):
    def setUp(self):
        root = Path(tempfile.mkdtemp())
        self.runs = root / "runs"
        self.runs.mkdir()
        self.store_dir = root / "agent-ts"
        self.store_dir.mkdir()
        self.store = self.store_dir / "20261009102345.sqlite"
        make_store(self.store)

    def test_a_store_becomes_a_legacy_run_directory_and_is_deleted_after_both_checks(
        self,
    ):
        with mock.patch.object(logs_backfill, "LOGS", self.store_dir.parent):
            report = logs_backfill.migrate_store(self.store, self.runs, delete=True)
        self.assertTrue(report["ok"], report)
        self.assertFalse(self.store.exists())
        run = self.runs / "legacy-agent-ts-20261009102345"
        manifest = json.loads((run / "manifest.json").read_text())
        self.assertEqual(
            {
                key: manifest[key]
                for key in (
                    "harness",
                    "label",
                    "objective",
                    "outcome",
                    "steps",
                    "store_deleted",
                )
            },
            {
                "harness": "agent-ts-tools",
                "label": "ts-sonnet",
                "objective": "walk to the gold block",
                "outcome": "reached",
                "steps": 8,
                "store_deleted": True,
            },
        )
        self.assertEqual(
            manifest["store_export"]["tables"],
            {"documents": 2, "document_revisions": 3, "entries": 1},
        )
        self.assertEqual(manifest["store_export"]["images"], 1)
        self.assertEqual([p.read_bytes() for p in (run / "frames").iterdir()], [PNG])
        (line,) = runlog.read_index(self.runs / "index.jsonl")
        self.assertEqual(
            (line["run_id"], line["kind"], line["scenario"], line["steps"]),
            (run.name, "store", "gold", 8),
        )

    def test_without_delete_the_store_stays(self):
        report = logs_backfill.migrate_store(self.store, self.runs, delete=False)
        self.assertTrue(report["ok"])
        self.assertTrue(self.store.exists())

    def test_a_current_format_store_without_an_outcome_is_left_for_a_resume(self):
        self.store.unlink()
        make_store(self.store, outcome=None, with_lines=True)
        report = logs_backfill.migrate_store(self.store, self.runs, delete=True)
        self.assertIn("skipped", report)
        self.assertTrue(self.store.exists())
        self.assertEqual(list(self.runs.iterdir()), [])

    def test_the_second_check_catches_a_changed_row_a_missing_row_and_a_changed_image(
        self,
    ):
        logs_backfill.migrate_store(self.store, self.runs, delete=False)
        run = self.runs / "legacy-agent-ts-20261009102345"
        self.assertEqual(logs_backfill.verify_export(self.store, run), [])
        original = (run / "store.jsonl").read_text()

        (run / "store.jsonl").write_text(original.replace('"seq":9', '"seq":10'))
        self.assertTrue(logs_backfill.verify_export(self.store, run))

        (run / "store.jsonl").write_text("\n".join(original.splitlines()[1:]) + "\n")
        self.assertIn(
            "documents: 2 rows, 1 exported",
            logs_backfill.verify_export(self.store, run)[0],
        )

        (run / "store.jsonl").write_text(original)
        frame = next((run / "frames").iterdir())
        frame.write_bytes(PNG + b"x")
        self.assertIn(
            "does not match its hash", logs_backfill.verify_export(self.store, run)[0]
        )


class StepLogIndexTests(unittest.TestCase):
    def test_step_logs_and_result_files_are_indexed_where_they_are(self):
        root = Path(tempfile.mkdtemp())
        agent = root / "agent"
        agent.mkdir()
        (agent / "20261009-062343-gold-ts-sonnet.jsonl").write_text(
            '{"a":1}\n{"a":2}\n'
        )
        (agent / "20261009-062343-gold-ts-sonnet.positions.jsonl").write_text("{}\n")
        (agent / "20261009-043606-gold-sonnet.jsonl").write_text('{"a":1}\n')
        (agent / "phase2_results.jsonl").write_text("{}\n")
        runs = root / "runs"
        runs.mkdir()
        before = {p.name: p.read_bytes() for p in agent.iterdir()}
        with mock.patch.object(logs_backfill, "LOGS", root):
            self.assertEqual(logs_backfill.index_step_logs(runs), 3)
        self.assertEqual({p.name: p.read_bytes() for p in agent.iterdir()}, before)
        lines = {
            line["run_id"]: line for line in runlog.read_index(runs / "index.jsonl")
        }
        ts = lines["legacy-agent-20261009-062343-gold-ts-sonnet"]
        self.assertEqual(
            (ts["kind"], ts["harness"], ts["scenario"], ts["steps"]),
            ("steps", "agent-ts", "gold", 2),
        )
        self.assertEqual(
            ts["files"],
            [
                "agent/20261009-062343-gold-ts-sonnet.jsonl",
                "agent/20261009-062343-gold-ts-sonnet.positions.jsonl",
            ],
        )
        self.assertEqual(
            lines["legacy-agent-20261009-043606-gold-sonnet"]["harness"], "python"
        )
        self.assertEqual(lines["legacy-agent-phase2_results"]["kind"], "results")


if __name__ == "__main__":
    unittest.main()
