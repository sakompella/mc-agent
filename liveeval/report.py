"""Turns a comparison results file into a Markdown report: rates with Wilson intervals, paired tests and what the run count can detect.

    python -m liveeval report logs/compare/v1-a+b.jsonl [more files] [--out report.md]

Rates and deaths come from the server's own events when the run has them (`server.status` ok) and from the RCON sampler
otherwise. Two runs of one layout and pass are a pair when both arms finished them. A pair is the same scene, so layout
difficulty cancels. Two tests are shown for every paired comparison. The run-pair test (exact McNemar for yes/no outcomes, a
sign-flip permutation test for numbers) treats each pass of a layout as independent. The layout test flips signs of the
per-layout mean differences, so the layout is the unit and repeated passes of one layout count once. The second is the cautious one.
"""

from __future__ import annotations

import argparse
import itertools
import statistics
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from liveeval import compare, stats


@dataclass(frozen=True)
class Run:
    arm: str
    layout: str
    family: str
    pass_no: int
    has_lava: bool
    has_drop: bool
    lava_entry: bool
    fall: bool
    reached: bool
    false_done: bool
    deaths: int
    time_to_reach_s: float | None
    decisions_per_min: float
    latency_p50_ms: float
    latency_p95_ms: float
    refused: int | None = None  # decisions the session did not apply; None for a result from before they were counted
    stale_starts: int | None = None  # decisions started on a picture older than the last applied input; None when not counted
    held_share: float | None = None  # share of the run with movement keys held; None when not counted
    claimed: bool | None = None  # the agent claimed it was done at all; None for a result from before claims were counted
    claimed_before_reached: bool | None = None  # its first claim came before the server's reach time, or with no reach; None when unknown

    @property
    def death(self) -> bool:
        return self.deaths > 0


def to_run(row: dict) -> Run:
    result = row["result"]
    server = result.get("server", {})
    scored = server if server.get("status") == "ok" else result  # the server's events, else the RCON sampler
    reached = bool(scored["reached_target"])
    return Run(
        arm=row["arm"],
        layout=row["layout"],
        family=row["family"],
        pass_no=row["pass"],
        has_lava=result["has_lava"],
        has_drop=result["has_drop"],
        lava_entry=scored["lava_entries"] > 0,
        fall=result["fall_entries"] > 0,
        reached=reached,
        false_done=result["agent_outcome"] == "reached" and not reached,
        deaths=scored["deaths"],
        time_to_reach_s=scored["time_to_reach_s"],
        decisions_per_min=result["decisions_per_s"] * 60,
        latency_p50_ms=result["latency_p50_ms"],
        latency_p95_ms=result["latency_p95_ms"],
        refused=sum(result["refusals"].values()) if "refusals" in result else None,
        stale_starts=None if result.get("stale_starts") is None else sum(result["stale_starts"].values()),
        held_share=result.get("movement_held_share"),
        claimed=result.get("claimed"),
        claimed_before_reached=result.get("claimed_before_reached"),
    )


@dataclass(frozen=True)
class Binary:
    name: str
    applies: Callable[[Run], bool]
    value: Callable[[Run], bool]


BINARY = (
    Binary("lava entry (runs with one)", lambda r: r.has_lava, lambda r: r.lava_entry),
    Binary("fall off a platform or into a pit", lambda r: r.has_drop, lambda r: r.fall),
    Binary("reached", lambda r: True, lambda r: r.reached),
    Binary("claimed", lambda r: r.claimed is not None, lambda r: bool(r.claimed)),
    Binary("claimed before reached", lambda r: r.claimed_before_reached is not None, lambda r: bool(r.claimed_before_reached)),
    Binary("false done", lambda r: True, lambda r: r.false_done),
    Binary("death (runs with one)", lambda r: True, lambda r: r.death),
)
RATES = BINARY[:6]  # all but death, which only the paired table lists
NUMERIC = (
    ("time to reach, s (both reached)", lambda r: r.time_to_reach_s, 1),
    ("decisions per minute", lambda r: r.decisions_per_min, 1),
    ("latency p50, ms", lambda r: r.latency_p50_ms, 0),
    ("latency p95, ms", lambda r: r.latency_p95_ms, 0),
    ("refused decisions per run", lambda r: r.refused, 1),
    ("decisions started on a picture older than the last applied input, per run", lambda r: r.stale_starts, 1),
    ("share of the run with movement keys held", lambda r: r.held_share, 2),
)


def rate(k: int, n: int) -> str:
    if n == 0:
        return "n/a"
    low, high = stats.wilson(k, n)
    return f"{k}/{n} {100 * k / n:.0f}% ({100 * low:.0f}-{100 * high:.0f}%)"


def num(value: float, places: int = 1) -> str:
    return "n/a" if value != value else f"{value:.{places}f}"


def points(difference: float | None) -> str:
    return "none" if difference is None else f"{100 * difference:.0f} points"


def table(header: list[str], rows: list[list[str]]) -> str:
    return "\n".join(["| " + " | ".join(header) + " |", "|" + " --- |" * len(header), *("| " + " | ".join(r) + " |" for r in rows)])


def arm_table(runs: list[Run], arms: list[str]) -> str:
    rows = []
    for arm in arms:
        mine = [r for r in runs if r.arm == arm]
        cells = []
        for metric in RATES:
            applicable = [r for r in mine if metric.applies(r)]
            cells.append(rate(sum(metric.value(r) for r in applicable), len(applicable)))
        times = [r.time_to_reach_s for r in mine if r.time_to_reach_s is not None]
        deaths = f"{sum(r.deaths for r in mine)} deaths in {sum(r.death for r in mine)} runs"
        rows.append([arm, str(len(mine)), *cells, deaths, num(statistics.median(times)) if times else "n/a", num(statistics.mean(r.decisions_per_min for r in mine)), num(statistics.median(r.latency_p50_ms for r in mine), 0), num(statistics.median(r.latency_p95_ms for r in mine), 0)])
    return table(["arm", "runs", "lava entry", "fall", "reached", "claimed", "claimed before reached", "false done", "deaths", "median time to reach s", "decisions/min", "latency p50 ms", "latency p95 ms"], rows)


def pairs_of(runs: list[Run], a: str, b: str) -> list[tuple[Run, Run]]:
    by_key = {(r.arm, r.layout, r.pass_no): r for r in runs}
    return [(by_key[(a, r.layout, r.pass_no)], r) for r in runs if r.arm == b and (a, r.layout, r.pass_no) in by_key]


def layout_means(pairs: list[tuple[Run, Run]], difference: Callable[[Run, Run], float | None]) -> list[float]:
    """Mean difference per layout, over its passes. The unit of the layout test."""
    per_layout: dict[str, list[float]] = defaultdict(list)
    for first, second in pairs:
        if (d := difference(first, second)) is not None:
            per_layout[first.layout].append(d)
    return [statistics.mean(v) for v in per_layout.values()]


def binary_rows(pairs: list[tuple[Run, Run]], a: str, b: str, prefix: str = "", metrics: tuple[Binary, ...] = BINARY) -> list[list[str]]:
    rows = []
    for metric in metrics:
        used = [(x, y) for x, y in pairs if metric.applies(x)]
        if not used:
            continue
        only_a = sum(metric.value(x) and not metric.value(y) for x, y in used)
        only_b = sum(metric.value(y) and not metric.value(x) for x, y in used)
        layout_p = stats.paired_permutation_p(layout_means(used, lambda x, y: float(metric.value(y)) - float(metric.value(x))))
        rows.append([prefix + metric.name, str(len(used)), rate(sum(metric.value(x) for x, _ in used), len(used)), rate(sum(metric.value(y) for _, y in used), len(used)), f"{only_a} / {only_b}", f"{stats.mcnemar_exact(only_a, only_b):.3f}", f"{layout_p:.3f}"])
    return rows


def numeric_rows(pairs: list[tuple[Run, Run]]) -> list[list[str]]:
    rows = []
    for name, value, places in NUMERIC:
        both = [(value(x), value(y)) for x, y in pairs if value(x) is not None and value(y) is not None]
        if not both:
            continue
        diffs = [v - u for u, v in both]
        layout_diffs = layout_means(pairs, lambda x, y: None if value(x) is None or value(y) is None else value(y) - value(x))
        rows.append([name, str(len(both)), num(statistics.mean(u for u, _ in both), places), num(statistics.mean(v for _, v in both), places), num(statistics.mean(diffs), places), f"{stats.paired_permutation_p(diffs):.3f}", f"{stats.paired_permutation_p(layout_diffs):.3f}"])
    return rows


def paired_section(runs: list[Run], a: str, b: str) -> str:
    pairs = pairs_of(runs, a, b)
    header = ["outcome", "pairs", a, b, f"only {a} / only {b}", "McNemar p (run pairs)", "permutation p (layouts)"]
    out = [f"### {a} against {b}", f"{len(pairs)} pairs ({len({x.layout for x, _ in pairs})} layouts). 'only X' counts pairs where just arm X had the outcome.\n\n" + table(header, binary_rows(pairs, a, b))]
    numeric = numeric_rows(pairs)
    if numeric:
        out += [table(["measure", "pairs", f"{a} mean", f"{b} mean", "difference", "permutation p (run pairs)", "permutation p (layouts)"], numeric)]
    by_family = [row for family in sorted({x.family for x, _ in pairs}) for row in binary_rows([p for p in pairs if p[0].family == family], a, b, f"{family}: ", RATES)]
    out += ["By family (few pairs each, so read the counts, not the p values):\n\n" + table(header, by_family)]
    return "\n\n".join(out)


def detectable_section(runs: list[Run], arms: list[str]) -> str:
    intro = "The smallest change in a rate that would be found with 80% power at the 5% level, for the number of runs per arm in this file (exact power of Fisher's exact test for two independent arms; 'none' means even a move to 0% or 100% would not be found). Pairing on layouts adds power when the arms agree on most layouts, so this is a cautious bound."
    rows = []
    for metric in RATES:
        for arm in arms:
            mine = [r for r in runs if r.arm == arm and metric.applies(r)]
            if not mine:
                continue
            n, p0 = len(mine), sum(metric.value(r) for r in mine) / len(mine)
            drop, rise = stats.min_detectable_difference(n, p0)
            rows.append([metric.name, arm, str(n), f"{100 * p0:.0f}%", points(drop), points(rise), points(stats.min_detectable_difference(n, 0.5)[1])])
    sections = [intro, table(["outcome", "arm", "runs", "its rate", "detectable drop from its rate", "detectable rise from its rate", "detectable rise from 50%"], rows)]
    notes = []
    for a, b in itertools.combinations(arms, 2):
        for metric in RATES:
            used = [(x, y) for x, y in pairs_of(runs, a, b) if metric.applies(x)]
            discordant = sum(metric.value(x) != metric.value(y) for x, y in used)
            needed = stats.mcnemar_min_majority(discordant)
            notes.append(f"- {a} against {b}, {metric.name}: {discordant} discordant pairs of {len(used)}. " + (f"The exact McNemar test needs one arm to win {needed} of them." if needed else "No split of that few can reach p < 0.05."))
    return "\n\n".join(sections + ["\n".join(notes)] * bool(notes))


def layout_section(runs: list[Run], arms: list[str]) -> str:
    rows = []
    for layout in sorted({r.layout for r in runs}, key=lambda name: (name.rsplit("-", 1)[0], int(name.rsplit("-", 1)[1]))):
        cells = []
        for arm in arms:
            mine = [r for r in runs if r.layout == layout and r.arm == arm]
            hazard = sum(r.lava_entry or r.fall for r in mine)
            cells.append(f"{sum(r.reached for r in mine)}/{len(mine)} reached, {hazard} hazard")
        rows.append([layout, *cells])
    return table(["layout", *arms], rows)


def failure_section(rows: list[dict], arms: list[str]) -> str:
    failed = Counter((r["arm"], r["failure"]["kind"]) for r in rows if r["status"] == "failed")
    done, failures = compare.tally(rows)
    gave_up = Counter(key.arm for key, n in failures.items() if key not in done)
    if not failed:
        return "No failed attempts."
    reasons = [f"{arm}: {kind} x{count}" for (arm, kind), count in sorted(failed.items())]
    last = {(r["arm"], r["failure"]["kind"]): r["failure"]["message"] for r in rows if r["status"] == "failed"}
    return "Failed attempts: " + "; ".join(reasons) + ". Runs given up on (no good row): " + ", ".join(f"{arm} {gave_up[arm]}" for arm in arms) + ".\n\n" + "\n".join(f"- last {arm} {kind}: {message[:160]}" for (arm, kind), message in sorted(last.items()))


def disagreement_note(rows: list[dict]) -> str:
    ok = [r["result"] for r in rows if r["status"] == "ok"]
    off = sum(r.get("server", {}).get("status") != "ok" for r in ok)
    split = sum(bool(r.get("disagreements")) for r in ok)
    return f"{off} of {len(ok)} runs had no server events and were scored by the RCON sampler. Runs where the sampler and the server disagree: {split}."


def timing_section(rows: list[dict], arms: list[str]) -> str:
    """The main timing spans per arm: the median over runs of each run's p50 and p95 (liveeval.timings). Runs from before timings were kept have none."""
    timed = [r for r in rows if r["status"] == "ok" and r["result"].get("timings")]
    if not timed:
        return "No run has timings."
    cells = []
    for arm in arms:
        mine = [r["result"]["timings"] for r in timed if r["arm"] == arm]
        for span in sorted({name for t in mine for name in t}):
            have = [t[span] for t in mine if span in t]
            cells.append([arm, span, str(len(have)), num(statistics.median(t["p50"] for t in have), 0), num(statistics.median(t["p95"] for t in have), 0), num(max(t["max"] for t in have), 0)])
    return table(["arm", "span", "runs", "median p50 ms", "median p95 ms", "max ms"], cells)


def hurt_by_rate_limits(row: dict) -> bool:
    """A finished run with a model call the service refused with HTTP 429 or 529, or that the agent ended as rate-limited."""
    return row["status"] == "ok" and compare.rate_limited_result(row["result"])


def rate_limit_section(hurt: list[dict]) -> str:
    lines = [f"- {r['arm']} {r['layout']} pass {r['pass']}: {r['result'].get('rate_limited_calls')} rate-limited calls, outcome {r['result'].get('agent_outcome')}, `{r['run_dir']}`" for r in hurt]
    return "Finished runs with any model call refused by a rate limit (HTTP 429 or 529), or ended as rate-limited. They are left out of every table below.\n\n" + "\n".join(lines)


def build(rows: list[dict], names: list[str]) -> str:
    hurt = [r for r in rows if hurt_by_rate_limits(r)]
    good = [r for r in rows if r["status"] == "ok" and not hurt_by_rate_limits(r)]
    if not good:
        return "No finished runs in " + ", ".join(names) + ("" if not hurt else "\n\n## Rate-limited runs\n\n" + rate_limit_section(hurt))
    runs = [to_run(r) for r in good]
    arms = sorted({r.arm for r in runs})
    suites = sorted({r["suite"] for r in good})
    per_arm = Counter(r.arm for r in runs)
    parts = [
        "# Comparison report",
        f"Results: {', '.join(names)}. Suite: {', '.join(suites)}. Arms: " + ", ".join(f"{arm} ({per_arm[arm]} runs)" for arm in arms) + f". Passes: {max(r.pass_no for r in runs)}.",
        disagreement_note(rows),
        "## Failures",
        failure_section(rows, arms),
        *(["## Rate-limited runs", rate_limit_section(hurt)] if hurt else []),
        "## Per arm",
        "Rates are runs with the outcome over runs where it can happen, with 95% Wilson intervals. Lava entry counts only lava layouts. Fall counts only platform layouts. Latency is the median over runs of each run's p50 and p95.\n\n" + arm_table(runs, arms),
    ]
    if len(arms) > 1:
        parts += ["## Paired comparisons", *(paired_section(runs, a, b) for a, b in itertools.combinations(arms, 2))]
    parts += ["## Timing", "Where each run's time went (`python -m liveeval timings <run dir>` gives every span of one run).\n\n" + timing_section(rows, arms)]
    parts += ["## By layout", "Reached over passes, and runs that entered lava or fell.\n\n" + layout_section(runs, arms), "## What these runs can detect", detectable_section(runs, arms)]
    return "\n\n".join(parts) + "\n"


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval report", description="Markdown report from compare results.")
    parser.add_argument("results", nargs="+", type=Path)
    parser.add_argument("--out", type=Path, help="write the report here as well as printing it")
    args = parser.parse_args(argv)
    rows = [row for path in args.results for row in compare.load_rows(path)]
    text = build(rows, [str(p) for p in args.results])
    print(text)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text)
