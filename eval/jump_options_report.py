#!/usr/bin/env python3
"""Offline comparison of how the instinct asks for jump (issue #29), from stored results; makes no model call.

Options (see eval/results/2026-10-18-instinct-jump-options.md):
  a    instinct_v1: one flat Choice, jump-forward one of 11 options.
  b    jump as its own question in the same request (jump_noul, jump_choice) next to instinct_v0's movement
       question; composed in code. A yes (P >= tau, 0.5 by default) gives `jump-forward`, unless the movement
       answer is a hand-back, which wins. The "forward only" rows let a yes upgrade only a forward answer.
  c    a threshold on P(jump-forward) read from option a: `jump-forward` when P >= tau, else the argmax.
  d1   a, with P(forward-short) + P(forward-medium) summed into one `forward` before the argmax.
  d2   instinct_v1_merged: one `forward` option asked, in place of the two.
  Combinations: d1 with b or c, and d2 with c.

Confidence of a composed action, for ECE and AUROC: P(yes) of the jump question (or P(jump-forward) for c) when
the composed action is `jump-forward` by the threshold, else the top probability of the movement answer.

Accuracy, ECE and AUROC come from score.metrics, so they are defined as in score.py. A threshold tau is chosen by
a rule fixed in advance: the grid TAUS, the most acceptable-set hits on the choosing cases, ties to the higher tau.
"""

import argparse
import json
import math
import statistics
from collections import Counter, defaultdict
from pathlib import Path
from typing import Callable, NamedTuple

from score import metrics, read_labels

CATEGORIES = ("obstacle", "hazard", "hostile", "open_path", "target", "ui")
HAND_BACKS = ("not-movement", "ask-main")
FORWARDS = ("forward-short", "forward-medium", "forward")
# 0.01 ... 0.99, then infinity: "never jump by threshold", which is the argmax (option a).
TAUS = [n / 100 for n in range(1, 100)] + [math.inf]
CURVE_TAUS = (math.inf, 0.3, 0.2, 0.15, 0.1, 0.075, 0.05, 0.03)
QUESTION_CURVE_TAUS = (0.9, 0.7, 0.5, 0.3, 0.1)
MODELS = {
    "Decider v1.2": ("pplx_v1_2", "pplx_v1_2_instinct_20261017", "pplx_v1_2_jump_options_20261018"),
    "Mercury Decide": ("mercury_decide", "mercury_decide_instinct_20261017", "mercury_decide_jump_options_20261018"),
}


def top(probs):
    """The argmax and its probability; the first of tied options wins, as in adapters.normalize_answers."""
    choice = max(probs, key=probs.get)
    return choice, probs[choice]


def merge_forward(probs):
    """forward-short and forward-medium summed into one `forward`, at the position of the first."""
    merged = {}
    for key, p in probs.items():
        key = "forward" if key in ("forward-short", "forward-medium") else key
        merged[key] = merged.get(key, 0) + p
    return merged


def compose_question(movement, p_jump, tau=0.5, forward_only=False):
    """Movement answer plus a separate jump answer: (action, confidence). A hand-back wins over a jump."""
    choice, p = top(movement)
    if choice in HAND_BACKS or p_jump < tau or (forward_only and choice not in FORWARDS):
        return choice, p
    return "jump-forward", p_jump


def compose_threshold(probs, tau):
    """`jump-forward` when its probability is at least tau, else the argmax of the same distribution."""
    if probs["jump-forward"] >= tau:
        return "jump-forward", probs["jump-forward"]
    return top(probs)


def choose_tau(ids, decide, accepted, grid=TAUS):
    """The tau in grid with the most acceptable-set hits on ids; ties go to the higher tau."""
    return max(grid, key=lambda tau: (sum(decide(i, tau)[0] in accepted[i] for i in ids), tau))


def halves(ids, category, is_step):
    """A fixed split: within each (category, step or not) stratum, in id order, alternate cases between A and B."""
    strata = defaultdict(list)
    for i in sorted(ids):
        strata[category[i], is_step[i]].append(i)
    return (
        [i for members in strata.values() for i in members[0::2]],
        [i for members in strata.values() for i in members[1::2]],
    )


def auroc(scores, positive):
    """How well scores rank the positives over the rest (Mann-Whitney; ties count half)."""
    pos = [s for s, y in zip(scores, positive) if y]
    neg = [s for s, y in zip(scores, positive) if not y]
    return sum((p > n) + 0.5 * (p == n) for p in pos for n in neg) / (len(pos) * len(neg))


class Option(NamedTuple):
    name: str
    labels: str  # "v1" or "merged": which acceptable sets the actions are scored against
    decide: Callable  # (case id, tau) -> (action, confidence)
    tau: float | None  # None: nothing to tune. Otherwise the default tau (inf: no threshold)
    calls: str  # the variant whose requests it costs


class Run(NamedTuple):
    """One run of one model: answers by variant and case id, and the cost of the calls."""

    answers: dict
    usage: dict

    def probs(self, variant, question="action"):
        return {i: a[question]["probabilities"] for i, a in self.answers[variant].items() if question in a}

    def calls(self, variant):
        records = self.usage[variant]
        return {
            "input_tokens": statistics.mean(r["input_tokens"] for r in records),
            "usd": statistics.mean(r.get("cost") or 0 for r in records),
        }


def load_run(paths, backend):
    answers, usage = defaultdict(dict), defaultdict(list)
    for path in paths:
        for r in map(json.loads, Path(path).read_text().splitlines()):
            if r["backend"] == backend:
                answers[r["variant"]][r["id"]] = r["answers"]
                usage[r["variant"]].append(r["usage"])
    return Run(dict(answers), dict(usage))


def options(run):
    v1, merged = run.probs("instinct_v1"), run.probs("instinct_v1_merged")
    asked = {
        name: {i: (run.probs(variant)[i], run.answers[variant][i]["jump"]["probabilities"][yes]) for i in run.probs(variant)}
        for name, variant, yes in (("noul", "jump_noul", "yes"), ("choice", "jump_choice", "jump"))
    }
    result = [
        Option("a: instinct_v1", "v1", lambda i, t: top(v1[i]), None, "instinct_v1"),
        Option("reference: instinct_v0", "v1", lambda i, t, v0=run.probs("instinct_v0"): top(v0[i]), None, "instinct_v0"),
    ]
    for name, variant in (("noul", "jump_noul"), ("choice", "jump_choice")):
        pairs = asked[name]
        result += [
            Option(f"b: jump_{name}", "v1", lambda i, t, p=pairs: compose_question(*p[i], t), 0.5, variant),
            Option(f"b: jump_{name}, forward only", "v1", lambda i, t, p=pairs: compose_question(*p[i], t, True), 0.5, variant),
        ]
    result += [
        Option("c: threshold on P(jump-forward)", "v1", lambda i, t: compose_threshold(v1[i], t), math.inf, "instinct_v1"),
        Option("d1: forward merged after the fact", "merged", lambda i, t: top(merge_forward(v1[i])), None, "instinct_v1"),
        Option("d2: instinct_v1_merged", "merged", lambda i, t: top(merged[i]), None, "instinct_v1_merged"),
    ]
    for name, variant in (("noul", "jump_noul"), ("choice", "jump_choice")):
        pairs = asked[name]
        result.append(
            Option(
                f"d1 + b: jump_{name}",
                "merged",
                lambda i, t, p=pairs: compose_question(merge_forward(p[i][0]), p[i][1], t),
                0.5,
                variant,
            )
        )
    result += [
        Option("d1 + c", "merged", lambda i, t: compose_threshold(merge_forward(v1[i]), t), math.inf, "instinct_v1"),
        Option("d2 + c", "merged", lambda i, t: compose_threshold(merged[i], t), math.inf, "instinct_v1_merged"),
    ]
    return result


class Data(NamedTuple):
    category: dict
    is_step: dict
    accepted: dict  # {"v1" | "merged": {case id: set of acceptable ids}}

    @property
    def ids(self):
        return sorted(self.category)


def load_data(manifest, labels_v1, labels_merged):
    cases = {c["id"]: c for c in map(json.loads, Path(manifest).read_text().splitlines())}
    labels = read_labels(Path(labels_v1), Path(labels_merged))
    ids = [i for i in labels["instinct_v1"]]
    return Data(
        {i: cases[i]["category"] for i in ids},
        {i: not labels["instinct_v0"][i]["acceptable"] for i in ids},
        {
            "v1": {i: set(row["acceptable"]) for i, row in labels["instinct_v1"].items()},
            "merged": {i: set(row["acceptable"]) for i, row in labels["instinct_v1_merged"].items()},
        },
    )


def evaluate(option, tau, data, ids=None):
    """Counts and calibration of the option's composed actions over ids (all action cases by default)."""
    ids = ids or data.ids
    accepted = data.accepted[option.labels]
    decisions = {i: option.decide(i, tau) for i in ids}
    items = [
        (
            None,
            {"id": "action", "choices": [{"id": a} for a in {action, *accepted[i]}], "acceptable": list(accepted[i])},
            {"probabilities": {a: conf * (a == action) for a in {action, *accepted[i]}}, "ranking": [action]},
        )
        for i, (action, conf) in decisions.items()
    ]
    stepping = [i for i in ids if data.is_step[i]]
    false = Counter(data.category[i] for i in ids if not data.is_step[i] and decisions[i][0] == "jump-forward")
    m = metrics(items)
    return {
        "n": len(ids),
        "hits": sum(decisions[i][0] in accepted[i] for i in ids),
        "hazard": sum(decisions[i][0] in accepted[i] for i in ids if data.category[i] == "hazard"),
        "n_hazard": sum(data.category[i] == "hazard" for i in ids),
        "steps": sum(decisions[i][0] == "jump-forward" for i in stepping),
        "n_steps": len(stepping),
        "false": sum(false.values()),
        "n_other": len(ids) - len(stepping),
        "false_categories": dict(false),
        "ece": m["ece_10_bins"],
        "auroc": m["auroc_top_p"],
    }


def fmt_false(e):
    where = ", ".join(f"{c} {n}" for c, n in sorted(e["false_categories"].items()))
    return f"{e['false']}/{e['n_other']}" + (f" ({where})" if where else "")


def tau_text(tau):
    return "none" if tau == math.inf else f"{tau:.2f}"


def table_of_options(run, data):
    print("| option | tau | action | hazard | steps caught | false jumps | ECE | AUROC top P | mean input tokens | USD per call |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for option in options(run):
        tau = option.tau
        if tau == math.inf:
            tau = choose_tau(data.ids, option.decide, data.accepted[option.labels])
        e = evaluate(option, tau, data)
        c = run.calls(option.calls)
        label = tau_text(tau) + (" (in-sample)" if option.tau == math.inf else "")
        print(
            f"| {option.name} | {label if option.tau is not None else '-'} | {e['hits']}/{e['n']} ({100 * e['hits'] / e['n']:.1f}%) "
            f"| {e['hazard']}/{e['n_hazard']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)} | {e['ece']:.3f} | {e['auroc']:.3f} "
            f"| {c['input_tokens']:.0f} | {c['usd']:.5f} |"
        )


def table_of_auroc(run, data):
    steps = [data.is_step[i] for i in data.ids]
    print("| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other |")
    print("|---|---|---|---|")
    sources = {
        "instinct_v1 P(jump-forward)": [run.probs("instinct_v1")[i]["jump-forward"] for i in data.ids],
        "instinct_v1_merged P(jump-forward)": [run.probs("instinct_v1_merged")[i]["jump-forward"] for i in data.ids],
        "jump_noul P(yes)": [run.answers["jump_noul"][i]["jump"]["probabilities"]["yes"] for i in data.ids],
        "jump_choice P(jump)": [run.answers["jump_choice"][i]["jump"]["probabilities"]["jump"] for i in data.ids],
    }
    for name, scores in sources.items():
        on = [s for s, y in zip(scores, steps) if y]
        off = [s for s, y in zip(scores, steps) if not y]
        print(f"| {name} | {statistics.mean(on):.3f} | {statistics.mean(off):.3f} | {auroc(scores, steps):.3f} |")


def table_of_curves(run, data):
    print("| option | tau | action | steps caught | false jumps |")
    print("|---|---|---|---|---|")
    by_name = {o.name: o for o in options(run)}
    for name, taus in (
        ("c: threshold on P(jump-forward)", CURVE_TAUS),
        ("d1 + c", CURVE_TAUS),
        ("b: jump_noul", QUESTION_CURVE_TAUS),
        ("b: jump_choice", QUESTION_CURVE_TAUS),
    ):
        for tau in taus:
            e = evaluate(by_name[name], tau, data)
            print(f"| {name} | {tau_text(tau)} | {e['hits']}/{e['n']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)} |")


def held_out_rows(runs, data):
    """(label, option name, choosing ids and run, reporting ids and run) for every split, in both directions."""
    ids = data.ids
    a, b = halves(ids, data.category, data.is_step)
    for r, run in enumerate(runs, 1):
        yield f"run {r}: cases A to B", run, a, run, b
        yield f"run {r}: cases B to A", run, b, run, a
    yield "run 1 to run 2 (all cases)", runs[0], ids, runs[1], ids
    yield "run 2 to run 1 (all cases)", runs[1], ids, runs[0], ids


def table_of_held_out(runs, data):
    print("| option | split | tau chosen | action (held out) | steps caught | false jumps | action of a on the same cases | steps caught by a |")
    print("|---|---|---|---|---|---|---|---|")
    names = [o.name for o in options(runs[0]) if o.tau is not None]
    for label, choose_run, choose_ids, report_run, report_ids in held_out_rows(runs, data):
        baseline = {o.name: o for o in options(report_run)}["a: instinct_v1"]
        base = evaluate(baseline, None, data, report_ids)
        chosen = {o.name: o for o in options(choose_run)}
        reported = {o.name: o for o in options(report_run)}
        for name in names:
            o = chosen[name]
            tau = choose_tau(choose_ids, o.decide, data.accepted[o.labels])
            e = evaluate(reported[name], tau, data, report_ids)
            print(
                f"| {name} | {label} | {tau_text(tau)} | {e['hits']}/{e['n']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)} "
                f"| {base['hits']}/{base['n']} | {base['steps']}/{base['n_steps']} |"
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--results-dir", type=Path, default=Path("eval/results"))
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--labels", type=Path, default=Path("eval/labels/instinct-v1.jsonl"))
    parser.add_argument("--merged-labels", type=Path, default=Path("eval/labels/instinct-v1-merged.jsonl"))
    parser.add_argument("--model", choices=list(MODELS), help="one model; default both")
    args = parser.parse_args()
    data = load_data(args.manifest, args.labels, args.merged_labels)
    for model, (backend, old, new) in MODELS.items():
        if args.model and model != args.model:
            continue
        runs = [
            load_run([args.results_dir / f"{prefix}{suffix}_eval.jsonl" for prefix in (old, new)], backend)
            for suffix in ("", "_run2")
        ]
        steps = sorted(i for i in data.ids if data.is_step[i])
        print(f"\n## {model}: {len(data.ids)} action cases, {len(steps)} step cases ({', '.join(steps)})")
        new_usd = sum(
            r.get("cost") or 0
            for variant in ("jump_noul", "jump_choice", "instinct_v1_merged")
            for run in runs
            for r in run.usage[variant]
        )
        print(f"\nSpend on the new variants (jump_noul, jump_choice, instinct_v1_merged; both runs): USD {new_usd:.4f}")
        for n, run in enumerate(runs, 1):
            print(f"\n### {model}, run {n}: options\n")
            table_of_options(run, data)
            print(f"\n### {model}, run {n}: how well P(jump) separates the steps\n")
            table_of_auroc(run, data)
            print(f"\n### {model}, run {n}: tau against steps caught and false jumps\n")
            table_of_curves(run, data)
        print(f"\n### {model}: tau chosen on one set, reported on the other\n")
        table_of_held_out(runs, data)


if __name__ == "__main__":
    main()
