"""The statistics the comparison report needs, with the standard library only.

Everything is exact where the sample is small: the Wilson interval, the exact McNemar test (a binomial test on the
discordant pairs), a sign-flip permutation test for paired differences, and the power of Fisher's exact test.
"""

from __future__ import annotations

import math
import random
from functools import cache
from statistics import NormalDist

ALPHA = 0.05
POWER = 0.8
EXACT_FLIPS_UP_TO = 20  # 2**20 sign patterns is a second or two; above that the permutation test samples
SAMPLED_FLIPS = 100_000


def wilson(k: int, n: int, confidence: float = 0.95) -> tuple[float, float]:
    """Wilson score interval for k successes in n runs. (0, 1) when n is 0."""
    if n == 0:
        return 0.0, 1.0
    z = NormalDist().inv_cdf(0.5 + confidence / 2)
    p = k / n
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return (0.0 if k == 0 else max(0.0, centre - half)), (1.0 if k == n else min(1.0, centre + half))


def quantile(values: list[float], q: float) -> float:
    """Linear interpolation between order statistics, the same as numpy's default. NaN for no values."""
    if not values:
        return math.nan
    ordered = sorted(values)
    position = q * (len(ordered) - 1)
    low = math.floor(position)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def mcnemar_exact(only_a: int, only_b: int) -> float:
    """Two-sided p for pairs where exactly one arm had the event: `only_a` where just A did, `only_b` where just B did."""
    discordant = only_a + only_b
    if discordant == 0:
        return 1.0
    tail = sum(math.comb(discordant, i) for i in range(min(only_a, only_b) + 1))
    return min(1.0, 2 * tail / 2**discordant)


def mcnemar_min_majority(discordant: int, alpha: float = ALPHA) -> int | None:
    """Fewest discordant pairs one arm must win, out of `discordant`, for a significant exact McNemar test. None if no split can."""
    return next((m for m in range(math.ceil(discordant / 2), discordant + 1) if mcnemar_exact(m, discordant - m) <= alpha), None)


def paired_permutation_p(differences: list[float]) -> float:
    """Two-sided p that the mean paired difference is 0, by flipping the sign of each difference. Exact up to 20 non-zero pairs, else sampled with a fixed seed."""
    nonzero = [d for d in differences if d != 0]
    if not nonzero:
        return 1.0
    observed = abs(sum(nonzero)) - 1e-9
    if len(nonzero) <= EXACT_FLIPS_UP_TO:
        sums = [0.0]
        for d in nonzero:
            sums = [s + d for s in sums] + [s - d for s in sums]
        return sum(abs(s) >= observed for s in sums) / len(sums)
    rng = random.Random(0)
    hits = sum(abs(sum(d if rng.random() < 0.5 else -d for d in nonzero)) >= observed for _ in range(SAMPLED_FLIPS))
    return (hits + 1) / (SAMPLED_FLIPS + 1)


def fisher_exact(a: int, b: int, c: int, d: int) -> float:
    """Two-sided p for the table [[a, b], [c, d]], summing every table no likelier than the observed one."""
    row1, col1, total = a + b, a + c, a + b + c + d

    def pmf(x: int) -> float:
        return math.comb(col1, x) * math.comb(total - col1, row1 - x) / math.comb(total, row1)

    observed = pmf(a)
    low, high = max(0, row1 + col1 - total), min(row1, col1)
    return min(1.0, sum(p for x in range(low, high + 1) if (p := pmf(x)) <= observed * (1 + 1e-9)))


@cache
def _rejects(n: int, alpha: float) -> tuple[tuple[bool, ...], ...]:
    """rejects[x][y]: Fisher's exact test of x events against y events, n runs each, is significant."""
    return tuple(tuple(fisher_exact(x, n - x, y, n - y) <= alpha for y in range(n + 1)) for x in range(n + 1))


def _binomial_pmf(n: int, p: float) -> list[float]:
    return [math.comb(n, k) * p**k * (1 - p) ** (n - k) for k in range(n + 1)]


def power(n: int, p_a: float, p_b: float, alpha: float = ALPHA) -> float:
    """Chance that Fisher's exact test finds a difference when the arms' true rates are p_a and p_b, with n runs per arm."""
    rejects, pa, pb = _rejects(n, alpha), _binomial_pmf(n, p_a), _binomial_pmf(n, p_b)
    return sum(pa[x] * pb[y] for x in range(n + 1) for y in range(n + 1) if rejects[x][y])


def runs_per_arm(p_a: float, p_b: float, target: float = POWER, alpha: float = ALPHA, limit: int = 400) -> int | None:
    """Fewest runs per arm with at least `target` power, such that the next five run counts also have it (exact power is not monotone in n)."""
    for n in range(2, limit):
        if all(power(m, p_a, p_b, alpha) >= target for m in range(n, n + 6)):
            return n
    return None


def min_detectable_difference(n: int, p_a: float, target: float = POWER, alpha: float = ALPHA) -> tuple[float | None, float | None]:
    """(smallest drop, smallest rise) in the second arm's rate, from rate `p_a` in the first, that Fisher's exact test finds with `target` power. None where none up to 0 or 1 does."""

    def first(direction: int) -> float | None:
        for step in range(1, 101):
            p_b = p_a + direction * step / 100
            if not 0 <= p_b <= 1:
                return None
            if power(n, p_a, p_b, alpha) >= target:
                return round(step / 100, 2)
        return None

    return first(-1), first(1)
