#!/usr/bin/env python3
"""Scores the flat instinct_v1 question and the per-axis instinct_axes question on the combined-v1 case set
(eval/manifest-combined-v1.jsonl), from stored results; makes no model call. See
eval/results/2026-10-18-instinct-axes.md, "New combined-control cases".

Fixed before any result on this set was seen. Per source (flat instinct_v1; instinct_axes at the max rule, at floor 0.30,
and at the floor chosen on the 144 cases of eval/manifest.jsonl, applied unchanged):
  - acceptable: the chosen tuple is in the case's acceptable_tuples. A hand-back is never acceptable here.
  - best: the chosen tuple is the best_tuple; best movement part: its (walk, strafe, turn) equals the best's, and the jump
    too when jump_needed (ignoring jump when it is not).
  - progress: the fall in cost to go (path blocks plus 0.06 per degree of facing error, so not blocks walked) when the chosen
    tuple is held for 0.5 s, simulated by tools/combined_geometry.py on the case's stored geometry (provenance.geometry); mean and median over the cases. A hand-back is 0 and a move blocked by a
    solid counts as the progress it simulates. "pressed": the simulation ends pressed against a solid (the label rule's harm).
  - false jumps: jump where jump_needed is false; missed jumps: no jump where jump_needed is true.
  - the same per template (doorway, obstacle, step_beside, step_ahead).
Flat answers map to tuples by instinct_labels.FLAT_TUPLES; instinct_axes answers combine by axes_report.combine.
"""

import argparse
import json
import statistics
import sys
from pathlib import Path
from typing import NamedTuple

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
from combined_geometry import Geometry, judge

import axes_report as axes
from instinct_labels import AXES, FLAT_TUPLES, MOVEMENT_AXES, NEUTRAL, acceptable_tuples
from jump_options_report import load_run

MODELS = axes.MODELS

TEMPLATES = ("doorway", "obstacle", "step_beside", "step_ahead")
STAY = tuple(NEUTRAL[a] for a in MOVEMENT_AXES)


class CombinedCases(NamedTuple):
    ids: list
    template: dict
    acceptable: dict  # case id -> set of acceptable tuples
    best: dict
    jump_needed: dict
    progress: dict  # case id -> {tuple: (blocks of progress, pressed)}


def load_combined(manifest):
    rows = [json.loads(line) for line in Path(manifest).read_text().splitlines()]
    questions = {r["id"]: next(q for q in r["questions"] if q["id"] == "action") for r in rows}
    progress = {}
    for r in rows:
        g = r["provenance"]["geometry"]
        verdicts = judge(Geometry(tuple(tuple(b) for b in g["boxes"]), tuple(g["target"])))
        progress[r["id"]] = {v.control: (v.progress, v.pressed) for v in verdicts}
    return CombinedCases(
        [r["id"] for r in rows],
        {r["id"]: r["template"] for r in rows},
        {i: set(acceptable_tuples({"questions": [q]})) for i, q in questions.items()},
        {i: tuple(q["best_tuple"]) for i, q in questions.items()},
        {i: q["jump_needed"] for i, q in questions.items()},
        progress,
    )


def movement_part(action):
    return action[:2] + action[3:] if action[0] != "handback" else action


def evaluate(actions, cc, ids=None):
    """Counts and progress of the chosen actions ({case id: tuple}) over ids (all cases by default)."""
    ids = ids or cc.ids
    gains = [0.0 if a[0] == "handback" else cc.progress[i][a][0] for i, a in ((i, actions[i]) for i in ids)]
    moves = {i: actions[i] for i in ids if actions[i][0] != "handback"}
    return {
        "n": len(ids),
        "acceptable": sum(actions[i] in cc.acceptable[i] for i in ids),
        "best": sum(actions[i] == cc.best[i] for i in ids),
        "best_move": sum(
            actions[i][0] != "handback" and (actions[i] == cc.best[i] if cc.jump_needed[i] else movement_part(actions[i]) == movement_part(cc.best[i]))
            for i in ids
        ),
        "mean_progress": statistics.mean(gains),
        "median_progress": statistics.median(gains),
        "pressed": sum(cc.progress[i][a][1] for i, a in moves.items()),
        "false_jumps": sum(a[2] == "jump" and not cc.jump_needed[i] for i, a in moves.items()),
        "missed_jumps": sum(a[2] != "jump" and cc.jump_needed[i] for i, a in moves.items()),
        "hand_backs": sum(actions[i][0] == "handback" for i in ids),
    }


def sources(flat, axes_run, floor_144):
    """{name: {case id: action}} for the flat question and the axis answers at the three cuts."""
    flat_choice = {i: a["action"]["choice"] for i, a in flat.answers["instinct_v1"].items()}
    answers = {i: {axis: a[axis]["probabilities"] for axis in AXES} for i, a in axes_run.answers["instinct_axes"].items()}
    return {
        "flat instinct_v1": {i: FLAT_TUPLES[c] for i, c in flat_choice.items()},
        "axes, rule max": {i: axes.combine(a, axes.MAX) for i, a in answers.items()},
        "axes, floor 0.30": {i: axes.combine(a, 0.30) for i, a in answers.items()},
        f"axes, floor {floor_144:.2f} (from the 144)": {i: axes.combine(a, floor_144) for i, a in answers.items()},
    }


def references(cc):
    """What the labels allow: the best tuple, and the best single-axis acceptable tuple by simulated progress."""
    single = {
        i: max((t for t in cc.acceptable[i] if sum(v != NEUTRAL[a] for a, v in zip(MOVEMENT_AXES, t)) == 1), key=lambda t: cc.progress[i][t][0], default=STAY)
        for i in cc.ids
    }
    return {"reference: best_tuple": dict(cc.best), "reference: best single-axis acceptable tuple": single}


def progress_differences(actions, baseline, cc):
    gain = lambda a, i: 0.0 if a[i][0] == "handback" else cc.progress[i][a[i]][0]
    return {i: gain(actions, i) - gain(baseline, i) for i in cc.ids}


def paired_progress(actions, baseline, cc):
    """Progress of `actions` minus that of `baseline`, per case: the mean, its standard error, and the cases up, down and level."""
    diffs = list(progress_differences(actions, baseline, cc).values())
    return statistics.mean(diffs), statistics.stdev(diffs) / len(diffs) ** 0.5, sum(d > 1e-9 for d in diffs), sum(d < -1e-9 for d in diffs), sum(abs(d) <= 1e-9 for d in diffs)


def table_of_pairs(by_source, cc):
    """Exploratory, added after the results: progress against the flat question, case by case."""
    print("| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |\n|---|---|---|---|---|")
    baseline = by_source["flat instinct_v1"]
    for name, actions in by_source.items():
        if not name.startswith("flat"):
            mean, se, up, down, level = paired_progress(actions, baseline, cc)
            print(f"| {name} | {mean:+.2f} +/- {se:.2f} | {up} | {down} | {level} |")


def table_of_contributions(by_source, cc):
    """Exploratory: how much of the mean progress difference against flat each template contributes (the cells add up to the mean)."""
    print("| source | " + " | ".join(TEMPLATES) + " | mean over the 24 |\n|---|" + "---|" * (len(TEMPLATES) + 1))
    baseline = by_source["flat instinct_v1"]
    for name, actions in by_source.items():
        if not name.startswith("flat"):
            diffs = progress_differences(actions, baseline, cc)
            parts = [sum(d for i, d in diffs.items() if cc.template[i] == t) / len(cc.ids) for t in TEMPLATES]
            print(f"| {name} | " + " | ".join(f"{p:+.2f}" for p in parts) + f" | {sum(parts):+.2f} |")


def result_row(name, e, usage):
    cost = "-" if usage is None else f"{usage['input_tokens']:.0f} | {1000 * usage['usd']:.4f}"
    cells = f"{e['acceptable']}/{e['n']} | {e['best']}/{e['n']} | {e['best_move']}/{e['n']} | {e['mean_progress']:.2f} | {e['median_progress']:.2f} | {e['pressed']} | {e['false_jumps']} | {e['missed_jumps']} | {e['hand_backs']}"
    return f"| {name} | {cells} | {cost} |"


HEADER = "| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |\n|---|---|---|---|---|---|---|---|---|---|---|---|"


def table_of_sources(by_source, cc, usage):
    print(HEADER)
    for name, actions in {**by_source, **references(cc)}.items():
        used = usage.get("instinct_v1" if name.startswith("flat") else "instinct_axes") if name in by_source else None
        print(result_row(name, evaluate(actions, cc), used))


def table_of_templates(by_source, cc):
    print("| template | source | acceptable | best | mean progress | pressed | false jumps | missed jumps |\n|---|---|---|---|---|---|---|---|")
    for template in TEMPLATES:
        ids = [i for i in cc.ids if cc.template[i] == template]
        for name, actions in {**by_source, **references(cc)}.items():
            e = evaluate(actions, cc, ids)
            print(f"| {template} ({len(ids)}) | {name} | {e['acceptable']}/{e['n']} | {e['best']}/{e['n']} | {e['mean_progress']:.2f} | {e['pressed']} | {e['false_jumps']} | {e['missed_jumps']} |")


def table_of_examples(by_source, cc, flat, axes_run, ids):
    print("| case | template | best tuple | source | answer | progress | acceptable |\n|---|---|---|---|---|---|---|")
    for i in ids:
        probs = axes_run.answers["instinct_axes"][i]
        shown = ", ".join(f"{a} {(c := probs[a]['choice'])} {probs[a]['probabilities'][c]:.2f}" for a in AXES)
        flat_answer = flat.answers["instinct_v1"][i]["action"]
        for name, actions in by_source.items():
            action = actions[i]
            gain = 0.0 if action[0] == "handback" else cc.progress[i][action][0]
            detail = f"{flat_answer['choice']} {flat_answer['probabilities'][flat_answer['choice']]:.2f}" if name.startswith("flat") else shown if "max" in name else "-"
            print(f"| {i} | {cc.template[i]} | {axes.describe(cc.best[i])} | {name} | {axes.describe(action)} ({detail}) | {gain:.2f} | {action in cc.acceptable[i]} |")


def floors_from_144(results_dir, backend):
    """The floor chosen on the 144 cases (axes_report's in-sample tuning) for each stored run of a model."""
    cases = axes.load_cases(axes.MANIFEST, axes.LABELS)
    return [
        axes.in_sample_floor(next(s for s in axes.sources(flat, axes_run) if s.cut == axes.TUNED), cases)
        for flat, axes_run in axes.load_runs(results_dir, backend, axes.FLAT_STEM, axes.AXES_STEM)
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--results-dir", type=Path, default=Path("eval/results"))
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest-combined-v1.jsonl"))
    parser.add_argument("--stem", default="combined_v1_20261018", help="results are <backend>_<stem>[_run2]_eval.jsonl with both variants")
    parser.add_argument("--model", choices=list(MODELS))
    parser.add_argument("--examples", nargs="+", metavar="CASE_ID", help="print the answers of these cases, run 1")
    args = parser.parse_args()
    cc = load_combined(args.manifest)
    print(f"## combined-v1: {len(cc.ids)} cases, jump needed on {sum(cc.jump_needed.values())}\n")
    print("Progress is the fall in cost to go: path blocks plus 0.06 per degree of facing error. It is not blocks walked; a 15 degree turn on the spot scores 0.90.\n")
    for model, backend in MODELS.items():
        if args.model and model != args.model:
            continue
        floors_144 = floors_from_144(args.results_dir, backend)
        for n, suffix in enumerate(("", "_run2"), 1):
            floor_144 = floors_144[n - 1]
            path = args.results_dir / f"{backend}_{args.stem}{suffix}_eval.jsonl"
            run = load_run([path], backend)
            by_source = sources(run, run, floor_144)
            missing = [i for name, actions in by_source.items() for i in cc.ids if i not in actions]
            if missing:
                raise ValueError(f"{path}: no answer for {sorted(set(missing))[:3]}")
            usage = {v: axes.calls(run, v) for v in ("instinct_v1", "instinct_axes")}
            spend = sum(r.get("cost") or 0 for v in usage for r in run.usage[v])
            print(f"\n### {model}, run {n} (spend on these calls USD {spend:.4f})\n")
            table_of_sources(by_source, cc, usage)
            print(f"\n### {model}, run {n}: progress against the flat question, case by case (exploratory, added after the results)\n")
            table_of_pairs(by_source, cc)
            print(f"\n### {model}, run {n}: where the difference against flat comes from, by template (exploratory, added after the results)\n")
            table_of_contributions(by_source, cc)
            print(f"\n### {model}, run {n}: by template\n")
            table_of_templates(by_source, cc)
            if args.examples and n == 1:
                print(f"\n### {model}, run 1: examples\n")
                table_of_examples(by_source, cc, run, run, args.examples)


if __name__ == "__main__":
    main()
