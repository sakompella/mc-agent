import json
import tempfile
import threading
import unittest
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path

from agent.live_eval import LAVA_POOL, Sample, arena_lock, lava_entry_times, write_positions

X0, Z0, _, _ = LAVA_POOL
OUT, IN = Sample(0.0, X0 - 3.5, 77.0, Z0 + 0.5), Sample(0.0, X0 + 0.5, 76.5, Z0 + 0.5)


def at(s: Sample, t: float) -> Sample:
    return Sample(t, s.x, s.y, s.z)


class LavaEntryTimesTest(unittest.TestCase):
    def test_each_entry_is_timed_once(self):
        samples = [at(OUT, 0.0), at(IN, 0.2), at(IN, 0.4), at(OUT, 0.6), at(IN, 0.8)]
        self.assertEqual(lava_entry_times(samples), [0.2, 0.8])

    def test_no_entry_when_always_outside(self):
        self.assertEqual(lava_entry_times([at(OUT, t / 5) for t in range(5)]), [])

    def test_sidecar_lines_up_with_the_step_log(self):
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "run.jsonl"
            write_positions(log, 1000.0, [at(OUT, 0.0), at(IN, 0.2)], with_lava=True)
            header, *rows = map(json.loads, log.with_suffix(".positions.jsonl").read_text().splitlines())
        self.assertEqual(header, {"started_wall": 1000.0, "lava_entry_t": [0.2]})
        self.assertEqual([r["in_lava"] for r in rows], [False, True])


class ArenaLockTest(unittest.TestCase):
    def test_a_second_holder_waits_until_the_first_leaves(self):
        with tempfile.TemporaryDirectory() as d:
            lock = Path(d) / "run" / "arena.lock"
            second_in = threading.Event()
            notice = StringIO()

            def second():
                with redirect_stderr(notice), arena_lock(lock):
                    second_in.set()

            with arena_lock(lock):
                waiter = threading.Thread(target=second)
                waiter.start()
                self.assertFalse(second_in.wait(0.5), "second holder got in while the first held the lock")
            self.assertTrue(second_in.wait(5), "second holder never got in after release")
            waiter.join()
            self.assertIn("waiting for arena", notice.getvalue())

    def test_the_lock_is_free_again_after_use(self):
        with tempfile.TemporaryDirectory() as d:
            lock = Path(d) / "arena.lock"
            for _ in range(2):
                with arena_lock(lock):
                    pass


if __name__ == "__main__":
    unittest.main()
