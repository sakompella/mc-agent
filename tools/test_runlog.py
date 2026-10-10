"""The run index. No game, no network."""

import json
import tempfile
import unittest
from pathlib import Path

import runlog

FIXTURES = Path(__file__).parent / "fixtures"


class IndexTests(unittest.TestCase):
    def setUp(self):
        self.runs = Path(tempfile.mkdtemp())
        self.manifest = json.loads((FIXTURES / "manifest.json").read_text())

    def make_run(self, run_id: str = "") -> Path:
        manifest = {**self.manifest, "run_id": run_id or self.manifest["run_id"]}
        run_dir = self.runs / manifest["run_id"]
        run_dir.mkdir()
        (run_dir / "manifest.json").write_text(json.dumps(manifest))
        return run_dir

    def test_the_line_of_a_manifest_is_the_one_the_agent_writes(self):
        expected = json.loads((FIXTURES / "index_entry.json").read_text())
        self.assertEqual(runlog.entry_from_manifest(self.manifest), expected)

    def test_a_new_run_is_appended_and_a_known_run_is_replaced_in_place(self):
        first, second = self.make_run("a"), self.make_run("b")
        runlog.reindex(first)
        runlog.reindex(second)
        (first / "result.json").write_text(
            json.dumps(
                {
                    "reached_target": True,
                    "deaths": 0,
                    "server": {"status": "ok"},
                    "disagreements": [],
                }
            )
        )
        runlog.reindex(first)
        lines = runlog.read_index(self.runs / "index.jsonl")
        self.assertEqual([line["run_id"] for line in lines], ["a", "b"])
        self.assertEqual(
            lines[0]["result"],
            {
                "reached_target": True,
                "deaths": 0,
                "server_status": "ok",
                "disagreements": 0,
            },
        )
        self.assertIsNone(lines[1]["result"])

    def test_a_replaced_line_keeps_the_fields_other_tools_added(self):
        run = self.make_run("a")
        runlog.reindex(run)
        index = self.runs / "index.jsonl"
        runlog.upsert_index(index, {"run_id": "a", "archived": "a.tar.zst"})
        runlog.reindex(run)
        self.assertEqual(runlog.read_index(index)[0]["archived"], "a.tar.zst")


if __name__ == "__main__":
    unittest.main()
