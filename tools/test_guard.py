"""The guard keeps sampling when the window list fails. Needs macOS and swiftc; no game."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parent / "guard/guard.swift"


@unittest.skipUnless(sys.platform == "darwin" and shutil.which("swiftc"), "builds the macOS guard")
class WindowListFailureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = Path(tempfile.mkdtemp())
        cls.addClassCleanup(shutil.rmtree, cls.dir)
        cls.binary = cls.dir / "guard"
        subprocess.run(["swiftc", "-O", "-D", "GUARD_TEST_HOOKS", str(SOURCE), "-o", str(cls.binary)], check=True)

    def run_guard(self, failing_samples: str, *args: str) -> tuple[int, dict, list[dict]]:
        log = self.dir / "guard.jsonl"
        done = subprocess.run(
            [str(self.binary), "--sample-ms", "10", "--log", str(log), *args],
            env={**os.environ, "GUARD_FAIL_WINDOW_LIST_SAMPLES": failing_samples},
            capture_output=True, text=True, check=False,
        )
        events = [json.loads(line) for line in log.read_text().splitlines()]
        return done.returncode, json.loads(done.stdout), events

    def test_a_failed_window_list_is_logged_once_and_counted_while_the_guard_keeps_running(self):
        code, summary, events = self.run_guard("3-9", "--deadline-ms", "0", "--", "sleep", "1")
        failed = [e for e in events if e["event"] == "window_list_failed"]
        self.assertEqual(code, 0)
        self.assertEqual(summary["result"], "child_exited")
        self.assertGreater(summary["samples"], 9)
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0]["power_off_seen"], False)
        self.assertIn("session_on_console", failed[0])
        self.assertEqual(summary["window_list_failures"], 7)
        self.assertEqual(summary["window_list_failure_streaks"], 1)
        self.assertFalse([e for e in events if e["event"] == "breach"])

    def test_other_exit_codes_still_fire_while_the_window_list_keeps_failing(self):
        everything = "1-1000000"
        code, summary, _ = self.run_guard(
            everything, "--deadline-ms", "0", "--handshake-file", str(self.dir / "never"), "--handshake-ms", "300",
            "--", "sleep", "5")
        self.assertEqual((code, summary["result"]), (33, "handshake_missing"))
        self.assertGreater(summary["window_list_failures"], 0)
        code, summary, _ = self.run_guard(everything, "--deadline-ms", "300", "--", "sleep", "5")
        self.assertEqual((code, summary["result"]), (20, "deadline"))


if __name__ == "__main__":
    unittest.main()
