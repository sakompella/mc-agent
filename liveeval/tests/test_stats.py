import math
import unittest

from liveeval import stats


class Wilson(unittest.TestCase):
    def test_known_intervals(self):
        for (k, n), (low, high) in {(0, 10): (0.0, 0.2775), (5, 10): (0.2366, 0.7634), (8, 10): (0.4902, 0.9433)}.items():
            got = stats.wilson(k, n)
            self.assertAlmostEqual(got[0], low, places=4)
            self.assertAlmostEqual(got[1], high, places=4)

    def test_no_runs_means_no_information(self):
        self.assertEqual(stats.wilson(0, 0), (0.0, 1.0))

    def test_the_interval_holds_the_rate_and_stays_in_range(self):
        for n in range(1, 30):
            for k in range(n + 1):
                low, high = stats.wilson(k, n)
                self.assertTrue(0 <= low <= k / n <= high <= 1)


class Quantile(unittest.TestCase):
    def test_matches_numpys_linear_default(self):
        self.assertAlmostEqual(stats.quantile([1, 2, 3, 4, 10], 0.95), 8.8)
        self.assertEqual(stats.quantile([5, 1, 3], 0.5), 3)
        self.assertEqual(stats.quantile([7], 0.95), 7)
        self.assertTrue(math.isnan(stats.quantile([], 0.5)))


class McNemar(unittest.TestCase):
    def test_known_p_values(self):
        self.assertAlmostEqual(stats.mcnemar_exact(8, 2), 0.109375)
        self.assertAlmostEqual(stats.mcnemar_exact(2, 8), 0.109375)
        self.assertAlmostEqual(stats.mcnemar_exact(9, 1), 0.021484375)
        self.assertEqual(stats.mcnemar_exact(5, 5), 1.0)
        self.assertEqual(stats.mcnemar_exact(0, 0), 1.0)

    def test_the_smallest_significant_split(self):
        self.assertIsNone(stats.mcnemar_min_majority(5))  # 5 to 0 gives p = 0.0625
        self.assertEqual(stats.mcnemar_min_majority(6), 6)
        self.assertEqual(stats.mcnemar_min_majority(10), 9)
        for discordant in range(6, 30):
            m = stats.mcnemar_min_majority(discordant)
            self.assertLessEqual(stats.mcnemar_exact(m, discordant - m), stats.ALPHA)
            self.assertGreater(stats.mcnemar_exact(m - 1, discordant - m + 1), stats.ALPHA)


class PairedPermutation(unittest.TestCase):
    def test_three_equal_signs_give_the_smallest_possible_p(self):
        self.assertAlmostEqual(stats.paired_permutation_p([1, 2, 3]), 2 / 8)

    def test_known_value(self):
        self.assertAlmostEqual(stats.paired_permutation_p([1.0, 2.0, 3.5, -0.5, 4.0]), 4 / 32)

    def test_zeros_do_not_count_and_no_difference_is_p_one(self):
        self.assertEqual(stats.paired_permutation_p([0, 0]), 1.0)
        self.assertEqual(stats.paired_permutation_p([0, 1, 2, 3]), stats.paired_permutation_p([1, 2, 3]))

    def test_symmetric_differences_cancel(self):
        self.assertEqual(stats.paired_permutation_p([1, -1, 2, -2]), 1.0)

    def test_many_pairs_are_sampled_and_still_find_a_clear_shift(self):
        self.assertLess(stats.paired_permutation_p([1.0] * 30), 0.001)


class Fisher(unittest.TestCase):
    def test_known_p_values(self):
        self.assertAlmostEqual(stats.fisher_exact(3, 1, 1, 3), 0.4857142857, places=9)
        self.assertAlmostEqual(stats.fisher_exact(8, 2, 1, 5), 0.0349650350, places=9)
        self.assertAlmostEqual(stats.fisher_exact(0, 10, 7, 3), 0.0030959752, places=9)

    def test_equal_arms_are_p_one(self):
        self.assertEqual(stats.fisher_exact(4, 6, 4, 6), 1.0)


class Power(unittest.TestCase):
    def test_matches_an_enumeration_with_scipys_fisher_test(self):
        self.assertAlmostEqual(stats.power(10, 0.2, 0.7), 0.4255598905, places=9)

    def test_no_true_difference_rejects_no_more_than_alpha(self):
        for n in (10, 20, 40):
            self.assertLessEqual(stats.power(n, 0.3, 0.3), stats.ALPHA)

    def test_more_runs_and_bigger_effects_help(self):
        self.assertGreater(stats.power(40, 0.2, 0.5), stats.power(20, 0.2, 0.5))
        self.assertGreater(stats.power(20, 0.2, 0.7), stats.power(20, 0.2, 0.5))

    def test_runs_per_arm_sits_just_above_the_normal_approximation(self):
        # the normal approximation without a continuity correction gives 38.5 and 61.6, and Fisher's exact test is more cautious
        self.assertEqual(stats.runs_per_arm(0.2, 0.5), 44)
        self.assertEqual(stats.runs_per_arm(0.1, 0.3), 69)

    def test_the_run_count_found_has_the_power(self):
        n = stats.runs_per_arm(0.3, 0.7)
        self.assertGreaterEqual(stats.power(n, 0.3, 0.7), stats.POWER)
        self.assertLess(stats.power(n - 3, 0.3, 0.7), stats.POWER)

    def test_minimum_detectable_difference(self):
        drop, rise = stats.min_detectable_difference(40, 0.2)
        self.assertEqual((drop, rise), (0.2, 0.32))
        self.assertGreaterEqual(stats.power(40, 0.2, 0.2 + rise), stats.POWER)
        self.assertLess(stats.power(40, 0.2, 0.2 + rise - 0.01), stats.POWER)
        self.assertIsNone(stats.min_detectable_difference(10, 0.3)[0])


if __name__ == "__main__":
    unittest.main()
