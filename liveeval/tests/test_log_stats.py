import json
import tempfile
import unittest
from pathlib import Path

from liveeval import run


def applied(control="forward", latency=900, age=50) -> dict:
    return {"frame_age_ms": age, "latency_ms": latency, "usage": None, "control": control, "timeout": False, "dropped_stale": False, "error": None, "refused": None}


def refused(reason: str, control="forward", latency=900, age=50) -> dict:
    return {**applied(control, latency, age), "dropped_stale": reason in ("stale-basis", "intervening-input"), "refused": reason}


def stats_of(lines: list[dict]) -> dict:
    with tempfile.TemporaryDirectory() as d:
        log = Path(d) / "steps.jsonl"
        log.write_text("".join(json.dumps(line) + "\n" for line in lines))
        return run.log_stats(str(log))


class LogStatsRefusals(unittest.TestCase):
    LINES = [applied(), applied(), applied(), refused("intervening-input"), refused("intervening-input"), refused("stale-basis"), refused("wrong-owner")]

    def test_refusals_are_counted_by_reason_and_stale_drops_are_the_ones_that_mean_the_world_changed(self):
        stats = stats_of(self.LINES)
        self.assertEqual(stats["refusals"], {"intervening-input": 2, "stale-basis": 1, "wrong-owner": 1})
        self.assertEqual(stats["stale_drops"], 3)

    def test_applied_and_decisions_split_the_lines(self):
        stats = stats_of(self.LINES)
        self.assertEqual((stats["applied"], stats["decisions"]), (3, 7))

    def test_a_refused_respawn_is_not_a_respawn(self):
        stats = stats_of([applied("respawn"), refused("intervening-input", "respawn"), applied()])
        self.assertEqual(stats["respawns"], 1)

    def test_the_slow_replies_that_went_stale_count_in_the_latency_percentiles(self):
        stats = stats_of([applied(latency=800)] * 9 + [refused("stale-basis", latency=4000)] * 10)
        self.assertEqual(stats["latency_p95_ms"], 4000)

    def test_a_log_from_before_refusals_were_written_reads_as_all_applied(self):
        old = [{k: v for k, v in applied().items() if k != "refused"} for _ in range(4)]
        stats = stats_of(old)
        self.assertEqual((stats["applied"], stats["decisions"], stats["refusals"], stats["stale_drops"]), (4, 4, {}, 0))


if __name__ == "__main__":
    unittest.main()
