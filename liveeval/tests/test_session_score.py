import math
import random
import time
import unittest

from liveeval.run import Sample
from liveeval.session_score import (
    MIN_TARGETS_PER_10MIN,
    StuckSpan,
    Target,
    claim_stats,
    falls,
    fluid_seconds,
    gate,
    enclosing_circle,
    stuck_spans,
    target_stats,
    thin,
    tour_index,
)

WALK_SPEED = 3.0  # blocks a second, far above what a 60 s window needs to leave a 3 block circle


def path(pieces: list[tuple[str, float]], rate_hz: float = 5.0) -> list[Sample]:
    """A walk along +x broken by waits: ("walk", s) moves at WALK_SPEED, ("wait", s) stands still."""
    samples, t, x = [Sample(0.0, 0.0, 77.0, 0.0)], 0.0, 0.0
    for kind, seconds in pieces:
        for _ in range(round(seconds * rate_hz)):
            t += 1 / rate_hz
            x += WALK_SPEED / rate_hz if kind == "walk" else 0.0
            samples.append(Sample(t, x, 77.0, 0.0))
    return samples


def random_pieces(rng: random.Random, wait_range: tuple[float, float]) -> list[tuple[str, float]]:
    pieces = []
    for _ in range(rng.randint(2, 6)):
        pieces.append(("walk", rng.uniform(5, 30)))
        pieces.append(("wait", rng.uniform(*wait_range)))
    return pieces


class StuckSpans(unittest.TestCase):
    def test_standing_for_longer_than_a_minute_is_one_span_that_starts_when_the_feet_stopped(self):
        spans, longest = stuck_spans(path([("walk", 10), ("wait", 90), ("walk", 10)]))
        self.assertEqual(len(spans), 1)
        self.assertAlmostEqual(spans[0].start_s, 10, delta=3.1 / WALK_SPEED + 1)
        self.assertGreater(spans[0].duration_s, 90)
        self.assertEqual(longest, spans[0].duration_s)

    def test_a_wait_of_55_seconds_is_not_stuck_and_the_longest_stay_says_how_close_it_came(self):
        spans, longest = stuck_spans(path([("walk", 10), ("wait", 55), ("walk", 10)]))
        self.assertEqual(spans, [])
        self.assertAlmostEqual(longest, 55 + 2 * 3.0 / WALK_SPEED, delta=1.5)  # the circle is 6 wide, so about 2 s of walking fit round the wait

    def test_pacing_inside_the_circle_is_still_stuck_and_leaving_it_is_not(self):
        def pace(half_width: float) -> list[Sample]:
            return [Sample(float(t), half_width if t % 2 else -half_width, 77.0, 0.0) for t in range(90)]

        self.assertEqual(len(stuck_spans(pace(2.9))[0]), 1)
        self.assertEqual(stuck_spans(pace(3.5))[0], [])

    def test_a_stay_that_lasts_to_the_end_of_the_run_counts(self):
        spans, _ = stuck_spans(path([("walk", 10), ("wait", 75)]))
        self.assertEqual(len(spans), 1)
        self.assertAlmostEqual(spans[0].end_s, 85, delta=0.5)

    def test_two_long_waits_are_two_spans(self):
        spans, _ = stuck_spans(path([("wait", 70), ("walk", 20), ("wait", 70)]))
        self.assertEqual(len(spans), 2)

    def test_a_wait_over_a_minute_is_always_found_and_waits_under_50_s_never_are(self):
        for seed in range(30):
            rng = random.Random(seed)
            pieces = random_pieces(rng, (65, 100))
            self.assertEqual(len(stuck_spans(path(pieces))[0]), len(pieces) // 2, f"seed {seed}")
            short = random_pieces(rng, (0, 50))
            self.assertEqual(stuck_spans(path(short))[0], [], f"seed {seed}")

    def test_the_result_does_not_depend_on_the_sample_rate(self):
        pieces = [("walk", 15), ("wait", 80), ("walk", 15)]
        coarse, fine = stuck_spans(path(pieces, 1.0)), stuck_spans(path(pieces, 20.0))
        self.assertEqual(len(coarse[0]), len(fine[0]))
        self.assertAlmostEqual(coarse[1], fine[1], delta=1.5)

    def test_no_samples_is_no_span(self):
        self.assertEqual(stuck_spans([]), ([], 0.0))

    def test_thin_keeps_the_first_and_the_last_sample(self):
        samples = path([("walk", 3.3)], rate_hz=20.0)
        kept = thin(samples)
        self.assertIs(kept[0], samples[0])
        self.assertIs(kept[-1], samples[-1])
        self.assertTrue(all(b.t - a.t >= 1.0 - 1e-9 for a, b in zip(kept, kept[1:-1])))


def brute_radius(points: list[tuple[float, float]]) -> float:
    """The smallest circle round the points, by trying every circle through two or three of them and keeping the smallest that holds all."""
    if len(points) == 1:
        return 0.0
    candidates = []
    for i, a in enumerate(points):
        for j in range(i + 1, len(points)):
            candidates.append(((a[0] + points[j][0]) / 2, (a[1] + points[j][1]) / 2))
            for k in range(j + 1, len(points)):
                b, c = points[j], points[k]
                d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]))
                if abs(d) > 1e-12:
                    candidates.append((
                        ((a[0] ** 2 + a[1] ** 2) * (b[1] - c[1]) + (b[0] ** 2 + b[1] ** 2) * (c[1] - a[1]) + (c[0] ** 2 + c[1] ** 2) * (a[1] - b[1])) / d,
                        ((a[0] ** 2 + a[1] ** 2) * (c[0] - b[0]) + (b[0] ** 2 + b[1] ** 2) * (a[0] - c[0]) + (c[0] ** 2 + c[1] ** 2) * (b[0] - a[0])) / d,
                    ))
    return min(max(math.dist(centre, p) for p in points) for centre in candidates)


class EnclosingCircle(unittest.TestCase):
    def test_the_radius_matches_brute_force_on_random_point_sets(self):
        for seed in range(300):
            rng = random.Random(seed)
            points = [(rng.uniform(-5, 5), rng.uniform(-5, 5)) for _ in range(rng.randint(1, 9))]
            cx, cz, r = enclosing_circle(points)
            self.assertAlmostEqual(r, brute_radius(points), places=6, msg=f"seed {seed}")
            self.assertTrue(all(math.dist((cx, cz), p) <= r + 1e-6 for p in points), f"seed {seed}: a point is outside")

    def test_points_in_a_line_duplicates_and_lattices_are_handled(self):
        self.assertAlmostEqual(enclosing_circle([(0, 0), (1, 0), (2, 0), (4, 0)])[2], 2.0)
        self.assertEqual(enclosing_circle([(1, 1)] * 5)[2], 0.0)
        lattice = [(x, z) for x in range(-2, 3) for z in range(-2, 3)]
        self.assertAlmostEqual(enclosing_circle(lattice)[2], 2 * math.sqrt(2))


class StuckCircle(unittest.TestCase):
    def test_points_on_a_3_block_circle_but_not_in_a_3_block_box_are_stuck(self):
        # (+-3, 0) and (0, +-3): the bounding box's half-diagonal is 4.24, the smallest circle's radius 3
        ring = [(3.0, 0.0), (0.0, 3.0), (-3.0, 0.0), (0.0, -3.0)]
        samples = [Sample(float(t), *(ring[t % 4][0], 77.0, ring[t % 4][1])) for t in range(90)]
        self.assertEqual(len(stuck_spans(samples)[0]), 1)
        wider = [(3.2, 0.0), (0.0, 3.2), (-3.2, 0.0), (0.0, -3.2)]
        self.assertEqual(stuck_spans([Sample(float(t), wider[t % 4][0], 77.0, wider[t % 4][1]) for t in range(90)])[0], [])

    def test_every_stay_fits_a_circle_and_none_can_be_extended_by_one_more_sample(self):
        for seed in range(25):
            rng = random.Random(seed)
            x = z = 0.0
            samples = []
            for t in range(400):
                x, z = x + rng.uniform(-0.9, 0.9), z + rng.uniform(-0.9, 0.9)
                samples.append(Sample(float(t), x, 77.0, z))
            spans, longest = stuck_spans(samples, radius=1.5, min_s=3.0)
            by_t = {s.t: s for s in samples}
            for span in spans:
                inside = [(s.x, s.z) for s in samples if span.start_s <= s.t <= span.end_s]
                self.assertLessEqual(brute_radius(inside), 1.5 + 1e-6, f"seed {seed}")
                after = by_t.get(span.end_s + 1.0)
                if after is not None:
                    self.assertGreater(brute_radius([*inside, (after.x, after.z)]), 1.5 - 1e-6, f"seed {seed}: the stay could run on")
            self.assertGreaterEqual(longest, max((s.duration_s for s in spans), default=0.0))

    def test_an_hour_of_jitter_in_one_spot_is_one_span_and_quick(self):
        rng = random.Random(1)
        samples = [Sample(t * 0.05, rng.uniform(-1, 1), 77.0, rng.uniform(-1, 1)) for t in range(72000)]
        started = time.monotonic()
        spans, _ = stuck_spans(samples)
        self.assertEqual(len(spans), 1)
        self.assertLess(time.monotonic() - started, 5.0)


def column(ys: list[float], dt: float = 0.05) -> list[Sample]:
    return [Sample(i * dt, 0.0, y, 0.0) for i, y in enumerate(ys)]


def free_fall(top: float, blocks: float, dt: float = 0.05) -> list[float]:
    ys, y, v = [top], top, 0.0
    while top - y < blocks:
        v += 0.08 * 20 * dt  # blocks per second, gravity of the game
        y -= v * dt
        ys.append(y)
    return ys


class Falls(unittest.TestCase):
    def test_a_drop_of_five_blocks_counts_once_whatever_the_sample_rate(self):
        for dt in (0.05, 0.2):
            self.assertEqual(falls(column([77.0] * 3 + free_fall(77.0, 5), dt)), 1, f"dt {dt}")

    def test_a_drop_of_three_blocks_or_less_does_not_count(self):
        self.assertEqual(falls(column(free_fall(77.0, 2.5))), 0)
        self.assertEqual(falls(column([77.0, 76.0, 76.0, 76.0])), 0)

    def test_a_jump_does_not_count(self):
        self.assertEqual(falls(column([77.0, 77.4, 77.9, 78.2, 78.2, 78.0, 77.6, 77.0, 77.0])), 0)

    def test_walking_down_a_staircase_of_single_blocks_does_not_count(self):
        ys = [y for step in range(10) for y in (77.0 - step,) * 4]
        self.assertEqual(falls(column(ys)), 0)

    def test_a_landing_between_two_drops_makes_two_falls(self):
        ys = free_fall(80.0, 4.5) + [75.0] * 5 + free_fall(75.0, 4.5)
        self.assertEqual(falls(column(ys)), 2)

    def test_a_fall_counts_by_its_height_not_by_where_it_stopped_in_water(self):
        ys = free_fall(80.0, 5.0)
        ys += [ys[-1] - 0.01 * i for i in range(1, 10)]  # slowed by water
        self.assertEqual(falls(column(ys)), 1)


class FluidSeconds(unittest.TestCase):
    def ticks(self, flags: list[bool], gap_ms: int = 50) -> list[dict]:
        return [{"ms": 1000 + i * gap_ms, "in_water": f} for i, f in enumerate(flags)]

    def test_time_in_water_is_the_sum_of_the_gaps_after_each_wet_tick(self):
        self.assertEqual(fluid_seconds(self.ticks([False] + [True] * 40 + [False] * 5)), 2.0)

    def test_a_dropout_longer_than_a_quarter_second_is_not_counted_as_swimming(self):
        self.assertLessEqual(fluid_seconds(self.ticks([True, False], gap_ms=5000)), 0.3)

    def test_dry_is_zero(self):
        self.assertEqual(fluid_seconds(self.ticks([False] * 10)), 0.0)


def target(i: int, placed: float, reached: float | None, centre: tuple[float, float] = (10.0, 10.0)) -> Target:
    return Target(i, i, ((0, 70, 0),) * 4, centre, placed, reached)


class TargetStats(unittest.TestCase):
    def test_counts_times_and_the_longest_wait_with_an_open_last_target(self):
        targets = [target(0, 99.0, 130.0), target(1, 130.0, 150.0), target(2, 150.0, None)]
        stats = target_stats(targets, started_wall=100.0, end_wall=700.0)
        self.assertEqual((stats["targets_placed"], stats["targets_reached"]), (3, 2))
        self.assertEqual(stats["time_to_target_s"], [20.0, 30.0], "the first is timed from the agent's start, not its placement")
        self.assertEqual((stats["time_to_target_median_s"], stats["time_to_target_max_s"]), (30.0, 30.0))
        self.assertEqual(stats["longest_without_reach_s"], 550.0)
        self.assertEqual(stats["targets_per_10min"], round(2 / 600 * 600, 2))

    def test_the_rate_scales_to_ten_minutes(self):
        targets = [target(i, 100.0 + 60 * i, 100.0 + 60 * i + 40) for i in range(30)]
        self.assertEqual(target_stats(targets, 100.0, 100.0 + 1800)["targets_per_10min"], 10.0)

    def test_nothing_reached_has_no_times_but_a_longest_wait(self):
        stats = target_stats([target(0, 100.0, None)], 100.0, 160.0)
        self.assertEqual((stats["targets_reached"], stats["time_to_target_median_s"], stats["longest_without_reach_s"]), (0, None, 60.0))

    def test_a_row_round_trips_its_fields(self):
        row = target(3, 5.0, 9.0).row()
        self.assertEqual((row["index"], row["placed_wall"], row["reached_wall"], row["cells"][0]), (3, 5.0, 9.0, [0, 70, 0]))


class Claims(unittest.TestCase):
    def test_a_claim_is_measured_against_the_target_shown_at_that_moment(self):
        targets = [target(0, 100.0, 120.0, (10.0, 10.0)), target(1, 120.0, None, (50.0, 10.0))]
        samples = [Sample(float(t), 10.0 + 0.5 * t if t < 20 else 20.0, 77.0, 10.0) for t in range(40)]
        claims = [112.0, 130.0]  # at 12 s the player is 6 blocks from the first target, at 30 s 30 blocks from the second
        stats = claim_stats(claims, targets, samples, 100.0)
        self.assertEqual(stats, {"count": 2, "within_2_5": 0, "within_3_5": 0})
        near = claim_stats([100.0 + 3.0], targets, [Sample(3.0, 12.0, 77.0, 10.0)], 100.0)
        self.assertEqual((near["within_2_5"], near["within_3_5"]), (1, 1))
        edge = claim_stats([103.0], targets, [Sample(3.0, 13.2, 77.0, 10.0)], 100.0)
        self.assertEqual((edge["within_2_5"], edge["within_3_5"]), (0, 1))


class Gate(unittest.TestCase):
    def test_standing_still_cannot_pass(self):
        slow = gate([], 0, MIN_TARGETS_PER_10MIN - 0.1)
        self.assertEqual((slow["no_stuck_span"], slow["no_death"], slow["pace_ok"], slow["passed"]), (True, True, False, False))

    def test_a_session_that_ended_early_cannot_pass(self):
        self.assertFalse(gate([], 0, 5, complete=False)["passed"])

    def test_a_span_or_a_death_fails_and_the_rest_passes(self):
        self.assertFalse(gate([StuckSpan(0, 70, 0, 0)], 0, 5)["passed"])
        self.assertFalse(gate([], 1, 5)["passed"])
        self.assertTrue(gate([], 0, 5)["passed"])


class TourIndex(unittest.TestCase):
    def test_it_goes_forward_then_back_and_every_hop_is_between_list_neighbours(self):
        for n in (2, 3, 7, 40):
            order = [tour_index(k, n) for k in range(6 * n)]
            self.assertEqual(order[:n], list(range(n)))
            self.assertTrue(all(abs(a - b) == 1 for a, b in zip(order, order[1:])), f"n {n}")
            self.assertEqual(set(order), set(range(n)))


if __name__ == "__main__":
    unittest.main()
