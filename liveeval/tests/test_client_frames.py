import json
import tempfile
import time
import unittest
from pathlib import Path

from liveeval import client_frames
from liveeval.tests.fake_bridge import FakeBridge


class ClientFrames(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.run_dir = Path(directory.name)

    def record(self, answers: list[tuple[int, int]], polls: int) -> tuple[client_frames.Recording, FakeBridge]:
        bridge = FakeBridge(answers)
        self.addCleanup(bridge.close)
        recording = client_frames.Recording(self.run_dir, bridge.url, "test-token", interval_s=0.01)
        deadline = time.monotonic() + 10
        while len(bridge.requests) < polls and time.monotonic() < deadline:
            time.sleep(0.01)
        recording.stop()
        return recording, bridge

    def index(self) -> list[dict]:
        return [json.loads(line) for line in (self.run_dir / "client-frames" / "index.jsonl").read_text().splitlines()]

    def test_each_new_frame_is_kept_once_under_its_capture_time_and_indexed_oldest_first(self):
        recording, _ = self.record([(200, 1), (200, 1), (200, 2), (200, 5), (200, 5)], polls=6)
        index = self.index()
        self.assertEqual([line["frame"] for line in index], [1, 2, 5])
        for line in index:
            stored = self.run_dir / "client-frames" / line["file"]
            self.assertEqual(stored.name, f"{line['at']}.jpg")
            self.assertEqual(stored.read_bytes(), f"jpeg of frame {line['frame']}".encode())
            self.assertEqual((line["bytes"], line["screen"], line["encode_ms"]), (stored.stat().st_size, line["frame"] // 10, 7.5))
        self.assertEqual([line["at"] for line in index], sorted(line["at"] for line in index))
        self.assertEqual(sorted(path.name for path in (self.run_dir / "client-frames").glob("*.jpg")), sorted(line["file"] for line in index))
        summary = recording.summary()
        self.assertEqual((summary["frames"], summary["bytes"], summary["busy"], summary["failed"]), (3, sum(line["bytes"] for line in index), 0, 0))

    def test_it_asks_for_the_source_size_as_a_jpeg_with_the_sets_token(self):
        _, bridge = self.record([(200, 1)], polls=1)
        self.assertEqual(bridge.requests[0], (f"/frame?format=jpeg&size=source&quality={client_frames.QUALITY}", "Bearer test-token"))

    def test_a_busy_encoder_or_a_missing_frame_is_counted_and_recording_goes_on(self):
        recording, _ = self.record([(429, 0), (503, 0), (429, 0), (200, 3)], polls=5)
        self.assertEqual([line["frame"] for line in self.index()], [3])
        self.assertEqual((recording.summary()["busy"], recording.summary()["failed"]), (2, 1))

    def test_a_bridge_that_does_not_answer_is_counted_and_stops_cleanly(self):
        recording = client_frames.Recording(self.run_dir, "http://127.0.0.1:9", "test-token", interval_s=0.01)
        time.sleep(0.1)
        recording.stop()
        self.assertEqual(self.index(), [])
        self.assertGreater(recording.summary()["failed"], 0)


if __name__ == "__main__":
    unittest.main()
