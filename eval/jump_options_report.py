#!/usr/bin/env python3
"""Offline comparison of how the instinct asks for jump (issue #29), from stored results; makes no model call.

Options (see eval/results/2026-10-18-instinct-jump-options.md):
  a    instinct_v1: one flat Choice, jump-forward one of 11 options.
  b    jump as its own question in the same request (jump_noul, jump_choice) next to instinct_v0's movement
       question; composed in code. A yes (P >= tau, 0.5 by default) gives `jump-forward`, unless the movement
       answer is a hand-back, which wins. The "forward only" rows let a yes upgrade only a forward answer.
  c    a threshold on P(jump-forward) read from option a: `jump-forward` when P >= tau, else the argmax.
       (The "forward only" row lets it replace only a forward argmax.)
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
CURVE_TAUS = (math.inf, 0.3, 0.2, 0.15, 0.1, 0.07, 0.05, 0.03, 0.02, 0.01)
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


def compose_threshold(probs, tau, forward_only=False):
    """`jump-forward` when its probability is at least tau, else the argmax of the same distribution.
    With forward_only, the threshold replaces only a forward argmax."""
    choice, p = top(probs)
    if probs["jump-forward"] >= tau and (choice in FORWARDS or not forward_only):
        return "jump-forward", probs["jump-forward"]
    return choice, p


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


def auroc_se(a, n_pos, n_neg):
    """Hanley-McNeil approximation of the standard error of an AUROC of a from n_pos positives and n_neg others."""
    q1, q2 = a / (2 - a), 2 * a * a / (1 + a)
    return math.sqrt((a * (1 - a) + (n_pos - 1) * (q1 - a * a) + (n_neg - 1) * (q2 - a * a)) / (n_pos * n_neg))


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
        Option("c: threshold, forward only", "v1", lambda i, t: compose_threshold(v1[i], t, True), math.inf, "instinct_v1"),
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
    print("| option | tau | action | hazard | steps caught | false jumps | ECE | AUROC top P | mean input tokens | USD per 1k calls |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for option in options(run):
        tau = option.tau
        if tau == math.inf:
            tau = choose_tau(data.ids, option.decide, data.accepted[option.labels])
        e = evaluate(option, tau, data)
        c = run.calls(option.calls)
        label = "-" if option.tau is None else tau_text(tau) + (" (in-sample)" if option.tau == math.inf else "")
        print(
            f"| {option.name} | {label} | {e['hits']}/{e['n']} ({100 * e['hits'] / e['n']:.1f}%) "
            f"| {e['hazard']}/{e['n_hazard']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)} | {e['ece']:.3f} | {e['auroc']:.3f} "
            f"| {c['input_tokens']:.0f} | {1000 * c['usd']:.4f} |"
        )


def table_of_auroc(run, data):
    steps = [data.is_step[i] for i in data.ids]
    print("| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |")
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
        a = auroc(scores, steps)
        print(f"| {name} | {statistics.mean(on):.3f} | {statistics.mean(off):.3f} | {a:.3f} +/- {auroc_se(a, len(on), len(off)):.3f} |")


def table_of_curves(run, data):
    print("| option | tau | action | steps caught | false jumps |")
    print("|---|---|---|---|---|")
    by_name = {o.name: o for o in options(run)}
    for name, taus in (
        ("c: threshold on P(jump-forward)", CURVE_TAUS),
        ("c: threshold, forward only", CURVE_TAUS),
        ("d1 + c", CURVE_TAUS),
        ("b: jump_noul", QUESTION_CURVE_TAUS),
        ("b: jump_choice", QUESTION_CURVE_TAUS),
    ):
        for tau in taus:
            e = evaluate(by_name[name], tau, data)
            print(f"| {name} | {tau_text(tau)} | {e['hits']}/{e['n']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)} |")


def combine(parts):
    """Sum evaluate() results over disjoint sets of cases. ECE and AUROC of the union are not defined by the parts."""
    counts = ("n", "hits", "hazard", "n_hazard", "steps", "n_steps", "false", "n_other")
    return {
        **{k: sum(p[k] for p in parts) for k in counts},
        "false_categories": dict(sum((Counter(p["false_categories"]) for p in parts), Counter())),
    }


def crossfit(option, data, first, second):
    """Choose tau on each set and report on the other. Returns the combined counts and the two taus."""
    accepted = data.accepted[option.labels]
    taus = [choose_tau(chosen, option.decide, accepted) for chosen in (first, second)]
    parts = [evaluate(option, tau, data, reported) for tau, reported in zip(taus, (second, first))]
    return combine(parts), taus


def held_out_line(name, how, taus, e):
    return (
        f"| {name} | {how} | {' / '.join(tau_text(t) for t in taus) or '-'} | {e['hits']}/{e['n']} ({100 * e['hits'] / e['n']:.1f}%) "
        f"| {e['hazard']}/{e['n_hazard']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)} |"
    )


def table_of_held_out(runs, data):
    """Every tau here was chosen on cases other than the ones it is scored on: on the other half of the cases
    (cases A and B, scored together), or on the other run."""
    first, second = halves(data.ids, data.category, data.is_step)
    header = "| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |\n|---|---|---|---|---|---|---|"
    for n, run in enumerate(runs, 1):
        print(f"\nCase split, run {n}: tau chosen on cases A and scored on B, and the reverse; B and A scored together.\n")
        print(header)
        for option in options(run):
            if option.tau is None and option.name != "a: instinct_v1":
                continue
            if option.tau is None:
                print(held_out_line(option.name, "(no tau)", [], evaluate(option, None, data)))
            else:
                e, taus = crossfit(option, data, first, second)
                print(held_out_line(option.name, "other half of the cases", taus, e))
    print("\nRun split: tau chosen on all 144 cases of one run and scored on all 144 of the other.\n")
    print(header)
    for chosen, reported in ((0, 1), (1, 0)):
        reported_options = {o.name: o for o in options(runs[reported])}
        for option in options(runs[chosen]):
            if option.tau is None:
                continue
            tau = choose_tau(data.ids, option.decide, data.accepted[option.labels])
            e = evaluate(reported_options[option.name], tau, data)
            print(held_out_line(option.name, f"run {chosen + 1}, scored on run {reported + 1}", [tau], e))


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
