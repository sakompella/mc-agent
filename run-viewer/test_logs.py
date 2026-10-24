import json
import tempfile
import unittest
from pathlib import Path

import records


class Logs(unittest.TestCase):
    def test_agent_log_keeps_execution_severity_and_fields(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "trace.jsonl"
            path.write_text(json.dumps({"kind": "log", "start": "2026-10-24T00:00:00Z", "execution": "repl-1", "name": "agent.check", "attrs": {"level": "warn", "count": 4}}) + "\n")
            self.assertEqual(records.read_trace(path, Path(root)), [{"kind": "log", "at": 1792800000000, "execution": "repl-1", "event": "agent.check", "level": "warn", "fields": {"count": 4}}])
