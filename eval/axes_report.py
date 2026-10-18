#!/usr/bin/env python3
"""Offline comparison of the flat instinct question with one small question per control axis (variant instinct_axes),
from stored results; makes no model call. See eval/results/2026-10-18-instinct-axes.md.

instinct_axes asks walk, strafe, jump, turn and handback in one request (adapters.AXIS_QUESTIONS). The answers are
combined here, on the scoring side, into one action: a tuple (walk, strafe, jump, turn), or ("handback", id).

Combination, fixed before any result was seen:
  - If the handback argmax is `not-movement` or `ask-main`, the action is that hand-back.
  - Otherwise, per movement axis: rule "floor f": the non-`none` options with P >= f; if several pass, the highest
    wins (a tie gives `none`); if none passes, the axis is `none`. Rule "max": the argmax of the axis.
  - Floors reported: 0.30, max, and a tuned floor (grid FLOORS, the most strict hits, ties to the higher floor).

Scoring against acceptable tuples (eval/labels/instinct-axes.jsonl, from instinct_labels.py --axes):
  STRICT (primary): the action is one of the tuples of an acceptable action.
  LENIENT (secondary): also acceptable if it is not a hand-back or all `none`, and every non-`none` value on an axis is
  a value some acceptable tuple takes on that axis (back + strafe left counts where backward and strafe_left are
  acceptable). Staying in place counts only as strict.
The flat instinct_v1 answers map to tuples (instinct_labels.FLAT_TUPLES) and are scored the same way.

Per-axis accuracy and AUROC are score.metrics on each axis question: argmax in the axis's acceptable values, and the
top probability against that.
"""

import argparse
import json
import statistics
from collections import Counter, defaultdict
from itertools import product
from pathlib import Path
from typing import Callable, NamedTuple

from adapters import AXIS_QUESTIONS
from instinct_labels import AXES, FLAT_TUPLES, HAND_BACKS, MOVEMENT_AXES, NEUTRAL, hand_back, read_axes_labels
from jump_options_report import auroc, auroc_se, choose_tau, halves, load_run
from score import metrics

CATEGORIES = ("obstacle", "hazard", "hostile", "open_path", "target", "ui")
FLOORS = [n / 20 for n in range(1, 20)]
MAX = "max"
DEFAULT_FLOOR = 0.30
CURVE_FLOORS = (MAX, 0.5, 0.4, 0.3, 0.25, 0.2, 0.15, 0.1, 0.05)
MANIFEST = Path("eval/manifest.jsonl")
LABELS = Path("eval/labels/instinct-axes.jsonl")
FLAT_STEM = "instinct_20261017"
AXES_STEM = "instinct_axes_20261018"
MODELS = {"Decider v1.2": "pplx_v1_2", "Mercury Decide": "mercury_decide"}
ALL_MOVES = list(product(*(AXIS_QUESTIONS[axis][1] for axis in MOVEMENT_AXES)))


def is_move(action):
    return action[0] != "handback"


def jumps(action):
    return is_move(action) and action[2] == "jump"


def describe(action):
    """An action in words: its non-neutral axes, `stay` when there are none, or the hand-back."""
    if not is_move(action):
        return f"hand back {action[1]}"
    parts = [f"{axis} {v}" if axis != "jump" else v for axis, v in zip(MOVEMENT_AXES, action) if v != NEUTRAL[axis]]
    return " + ".join(parts) or "stay"


class Cases(NamedTuple):
    category: dict  # case id -> category
    tuples: dict  # case id -> acceptable actions (strict)
    axes: dict  # case id -> {axis: acceptable values, or None}

    @property
    def ids(self):
        return sorted(self.tuples)

    def is_step(self, i):
        """A case where a jump is acceptable."""
        return any(map(jumps, self.tuples[i]))

    def lenient(self, i, action):
        if action in self.tuples[i]:
            return True
        if not is_move(action) or action == tuple(NEUTRAL[a] for a in MOVEMENT_AXES):
            return False
        return all(
            v == NEUTRAL[axis] or (self.axes[i][axis] is not None and v in self.axes[i][axis])
            for axis, v in zip(MOVEMENT_AXES, action)
        )

    def ignoring_turn(self, i, action):
        """Exploratory reading: the action's (walk, strafe, jump) equals that of an acceptable tuple; the turn is not scored."""
        if not is_move(action):
            return action in self.tuples[i]
        return any(is_move(t) and t[:3] == action[:3] for t in self.tuples[i])

    def reading_group(self, i):
        """The group of the harm-and-progress reading (exploratory) a case falls in, or None for a category it does not read."""
        category = self.category[i]
        if self.is_step(i):
            return "step"
        if category in ("hazard", "hostile", "obstacle"):
            return "danger"
        if category in ("open_path", "ui"):
            return category
        if category == "target":
            return "target, turn needed" if self.axes[i]["turn"] != ["none"] else "target, straight"
        return None

    def reading(self, i, action):
        """Exploratory, added after the results: what the action does, not whether it is a listed tuple.
        danger (hazard, hostile, non-step obstacle): ok unless it walks forward. step: caught only by walk forward + jump.
        open_path: ok if it walks forward. target needing a turn: ok if the turn or the strafe is toward the target side
        and it does not walk back; target straight: ok if it walks forward. ui: ok only by the hand-back.
        A hand-back that no acceptable tuple lists, on a movement case, is its own outcome."""
        group = self.reading_group(i)
        if not is_move(action):
            return "ok" if action in self.tuples[i] else "hand-back on a movement case"
        walk, strafe, jump, turn = action
        if group == "ui":
            return "movement on a menu case"
        if group == "danger":
            return "toward danger (walks forward)" if walk == "forward" else "ok"
        if group == "step":
            return "caught" if walk == "forward" and jump == "jump" else f"missed, walk {walk}"
        if group == "open_path":
            return f"not walking, walk {walk}" if walk != "forward" else "ok, with a strafe" if strafe != "none" else "ok"
        if group == "target, turn needed":
            side = next(v for v in self.axes[i]["turn"] if v != "none")
            return "ok" if side in (turn, strafe) and walk != "back" else "missed"
        return "ok" if walk == "forward" else f"missed, walk {walk}"


def load_cases(manifest, labels):
    category = {c["id"]: c["category"] for c in map(json.loads, Path(manifest).read_text().splitlines())}
    rows = read_axes_labels(labels)
    return Cases({i: category[i] for i in rows}, {i: t for i, (t, _) in rows.items()}, {i: a for i, (_, a) in rows.items()})


def axis_value(axis, probs, floor):
    """The value of one axis: its argmax (first option wins a tie, as in adapters.normalize_answers) when floor is MAX,
    else the highest option other than the neutral one with P >= floor, `none` if none passes or two tie."""
    options = list(AXIS_QUESTIONS[axis][1])
    if floor == MAX:
        return max(options, key=probs.get)
    passing = [o for o in options if o != NEUTRAL[axis] and probs[o] >= floor]
    best = max((probs[o] for o in passing), default=None)
    top = [o for o in passing if probs[o] == best]
    return top[0] if len(top) == 1 else NEUTRAL[axis]


def combine(answers, floor, hand_backs=HAND_BACKS):
    """The combined action of one case: answers is {axis: probabilities}. A hand-back argmax wins. `hand_backs` names
    the hand-backs that can win; the default is both."""
    candidates = {o: p for o, p in answers["handback"].items() if o in hand_backs or o == NEUTRAL["handback"]}
    back = max((o for o in AXIS_QUESTIONS["handback"][1] if o in candidates), key=candidates.get)
    if back != NEUTRAL["handback"]:
        return hand_back(back)
    return tuple(axis_value(axis, answers[axis], floor) for axis in MOVEMENT_AXES)


TUNED = "tuned"


class Source(NamedTuple):
    """One way of deciding an action for a case. `cut` is the floor it is run at: MAX, a number, or TUNED (chosen on
    the cases it is scored on, unless a held-out table chooses it elsewhere). The flat question has no floor."""

    name: str
    variant: str  # whose requests it costs
    cut: float | str | None
    decide: Callable  # (case id, floor) -> action


def sources(flat, axes):
    flat_choice = {i: a["action"]["choice"] for i, a in flat.answers["instinct_v1"].items() if "action" in a}
    axes_answers = {i: {axis: a[axis]["probabilities"] for axis in AXES} for i, a in axes.answers["instinct_axes"].items() if "walk" in a}
    return (
        Source("flat instinct_v1", "instinct_v1", None, lambda i, f: FLAT_TUPLES[flat_choice[i]]),
        Source("axes, rule max", "instinct_axes", MAX, lambda i, f: combine(axes_answers[i], f)),
        Source(f"axes, floor {DEFAULT_FLOOR:.2f}", "instinct_axes", DEFAULT_FLOOR, lambda i, f: combine(axes_answers[i], f)),
        Source("axes, floor tuned", "instinct_axes", TUNED, lambda i, f: combine(axes_answers[i], f)),
        # Added after seeing the results (Mercury answers ask-main on many movement scenes): exploratory.
        Source("axes, rule max, ask-main never wins (exploratory)", "instinct_axes", MAX, lambda i, f: combine(axes_answers[i], f, ("not-movement",))),
    )


def in_sample_floor(source, cases):
    """The floor a source runs at when it is scored on all its cases."""
    return tune_floor(source.decide, cases, cases.ids) if source.cut == TUNED else source.cut


def evaluate(decide, floor, cases, ids=None):
    """Counts of the combined actions over ids (all labelled cases by default)."""
    ids = ids or cases.ids
    actions = {i: decide(i, floor) for i in ids}
    strict = {i: actions[i] in cases.tuples[i] for i in ids}
    lenient = {i: cases.lenient(i, actions[i]) for i in ids}
    steps = [i for i in ids if cases.is_step(i)]
    false = Counter(cases.category[i] for i in ids if not cases.is_step(i) and jumps(actions[i]))
    hazard = [i for i in ids if cases.category[i] == "hazard"]
    return {
        "n": len(ids),
        "strict": sum(strict.values()),
        "lenient": sum(lenient.values()),
        "hazard": sum(strict[i] for i in hazard),
        "n_hazard": len(hazard),
        "steps": sum(strict[i] and jumps(actions[i]) for i in steps),
        "n_steps": len(steps),
        "false": sum(false.values()),
        "n_other": len(ids) - len(steps),
        "false_categories": dict(false),
        "by_category": {
            c: (sum(strict[i] for i in ids if cases.category[i] == c), sum(lenient[i] for i in ids if cases.category[i] == c), sum(cases.category[i] == c for i in ids))
            for c in sorted({cases.category[i] for i in ids})
        },
        "strict_ids": {i for i in ids if strict[i]},
        "actions": actions,
    }


def tune_floor(decide, cases, ids):
    """The floor in FLOORS with the most strict hits on ids; ties go to the higher floor."""
    return choose_tau(ids, lambda i, f: (decide(i, f), None), {i: set(cases.tuples[i]) for i in ids}, FLOORS)


def combine_counts(parts):
    """Sum evaluate() results over disjoint sets of cases."""
    counts = ("n", "strict", "lenient", "hazard", "n_hazard", "steps", "n_steps", "false", "n_other")
    return {
        **{k: sum(p[k] for p in parts) for k in counts},
        "false_categories": dict(sum((Counter(p["false_categories"]) for p in parts), Counter())),
    }


def crossfit(decide, cases, first, second):
    """Tune the floor on each set and score the other; returns the combined counts and the two floors."""
    floors = [tune_floor(decide, cases, chosen) for chosen in (first, second)]
    parts = [evaluate(decide, floor, cases, reported) for floor, reported in zip(floors, (second, first))]
    return combine_counts(parts), floors


def floor_text(floor):
    return floor if floor == MAX else f"{floor:.2f}"


def fmt_false(e):
    where = ", ".join(f"{c} {n}" for c, n in sorted(e["false_categories"].items()))
    return f"{e['false']}/{e['n_other']}" + (f" ({where})" if where else "")


def result_cells(e):
    return f"{e['strict']}/{e['n']} ({100 * e['strict'] / e['n']:.1f}%) | {e['lenient']}/{e['n']} | {e['hazard']}/{e['n_hazard']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)}"


def table_of_audit(cases):
    """What the case set can show: its acceptable actions, and how many cases need a combination of two axes."""
    groups = defaultdict(int)
    for i in cases.ids:
        groups[cases.category[i], tuple(describe(t) for t in cases.tuples[i])] += 1
    print("| category | acceptable actions | cases |\n|---|---|---|")
    for (category, actions), n in sorted(groups.items()):
        print(f"| {category} | {'; '.join(actions)} | {n} |")
    two_axes = Counter()
    for i in cases.ids:
        pairs = {
            " + ".join(axis for axis, v in zip(MOVEMENT_AXES, t) if v != NEUTRAL[axis])
            for t in cases.tuples[i]
            if is_move(t) and sum(v != NEUTRAL[a] for a, v in zip(MOVEMENT_AXES, t)) >= 2
        }
        two_axes.update(pairs)
    lenient_only = Counter(
        (cases.category[i], describe(t))
        for i in cases.ids
        for t in ALL_MOVES
        if cases.lenient(i, t) and t not in cases.tuples[i] and t != tuple(NEUTRAL[a] for a in MOVEMENT_AXES)
    )
    cases_with_lenient = sum(any(cases.lenient(i, t) and t not in cases.tuples[i] for t in ALL_MOVES) for i in cases.ids)
    print(f"\nCases with an acceptable action that uses two axes at once (counted per axis pair): {dict(two_axes)}")
    print(f"Cases where lenient accepts an action strict does not (back + strafe and the like): {cases_with_lenient} of {len(cases.ids)}")
    print("\n| category | action accepted only by lenient | cases |\n|---|---|---|")
    for (category, action), n in sorted(lenient_only.items()):
        print(f"| {category} | {action} | {n} |")


def table_of_options(run_sources, cases, usage):
    print("| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |")
    print("|---|---|---|---|---|---|---|---|---|")
    for source in run_sources:
        floor = in_sample_floor(source, cases)
        label = "-" if source.cut is None else floor_text(floor) + (" (in-sample)" if source.cut == TUNED else "")
        c = usage[source.variant]
        print(f"| {source.name} | {label} | {result_cells(evaluate(source.decide, floor, cases))} | {c['input_tokens']:.0f} | {1000 * c['usd']:.4f} |")


def table_of_turn_ignored(run_sources, cases):
    """Added after the results: strict hits when the turn axis is not scored (flat answers read the same way)."""
    print("| source | floor | strict | turn not scored | hazard (turn not scored) | hostile | obstacle | target |\n|---|---|---|---|---|---|---|---|")
    for source in run_sources:
        if source.cut == TUNED or "exploratory" in source.name:
            continue
        floor = in_sample_floor(source, cases)
        actions = evaluate(source.decide, floor, cases)["actions"]
        hits = {i for i in cases.ids if cases.ignoring_turn(i, actions[i])}
        by = lambda c: f"{sum(cases.category[i] == c for i in hits)}/{sum(cases.category[i] == c for i in cases.ids)}"
        strict = evaluate(source.decide, floor, cases)["strict"]
        print(f"| {source.name} | {'-' if source.cut is None else floor_text(floor)} | {strict}/{len(cases.ids)} | {len(hits)}/{len(cases.ids)} | {by('hazard')} | {by('hostile')} | {by('obstacle')} | {by('target')} |")


def table_of_harm(run_sources, cases):
    """Exploratory, added after the results: the harm-and-progress reading (Cases.reading) of flat and the axes."""
    shown = [s for s in run_sources if s.cut != TUNED and "exploratory" not in s.name]
    outcomes = {}
    for source in shown:
        actions = evaluate(source.decide, in_sample_floor(source, cases), cases)["actions"]
        outcomes[source.name] = (actions, Counter((cases.reading_group(i), cases.reading(i, actions[i])) for i in cases.ids if cases.reading_group(i)))
    groups = sorted({g for _, c in outcomes.values() for g, _ in c})
    sizes = Counter(cases.reading_group(i) for i in cases.ids)
    print("| group (cases) | outcome | " + " | ".join(s.name for s in shown) + " |\n|---|---|" + "---|" * len(shown))
    for group in groups:
        for outcome in sorted({o for _, c in outcomes.values() for g, o in c if g == group}):
            print(f"| {group} ({sizes[group]}) | {outcome} | " + " | ".join(str(outcomes[s.name][1][group, outcome]) for s in shown) + " |")
    print("\n| all-none (stay) actions | " + " | ".join(s.name for s in shown) + " |\n|---|" + "---|" * len(shown))
    stay = tuple(NEUTRAL[a] for a in MOVEMENT_AXES)
    print("| all cases | " + " | ".join(str(sum(a == stay for a in outcomes[s.name][0].values())) for s in shown) + " |")
    print("| hazard cases with walk none | " + " | ".join(str(sum(a[0] == "none" for i, a in outcomes[s.name][0].items() if cases.category[i] == "hazard" and is_move(a))) for s in shown) + " |")
    print("| cases where stay is acceptable and given | " + " | ".join(str(sum(a == stay and stay in cases.tuples[i] for i, a in outcomes[s.name][0].items())) for s in shown) + " |")


def table_of_examples(flat, axes, run_sources, cases, ids):
    """Per case: the flat answer, the axes answer (each axis argmax with its P), and floor 0.30's combined action."""
    print("| case | flat answer | axes max (axis: value P) | max action | floor 0.30 action (axes that pass) |\n|---|---|---|---|---|")
    for i in ids:
        answer = flat.answers["instinct_v1"][i]["action"]
        shown = ", ".join(f"{axis} {(c := axes.answers['instinct_axes'][i][axis]['choice'])} {axes.answers['instinct_axes'][i][axis]['probabilities'][c]:.2f}" for axis in AXES)
        at_floor = combine({axis: axes.answers["instinct_axes"][i][axis]["probabilities"] for axis in AXES}, DEFAULT_FLOOR)
        passing = [
            f"{axis} " + "/".join(f"{o} {axes.answers['instinct_axes'][i][axis]['probabilities'][o]:.2f}" for o in AXIS_QUESTIONS[axis][1] if o != NEUTRAL[axis] and axes.answers["instinct_axes"][i][axis]["probabilities"][o] >= DEFAULT_FLOOR)
            for axis, v in zip(MOVEMENT_AXES, at_floor) if is_move(at_floor) and v != NEUTRAL[axis]
        ]
        max_action = combine({axis: axes.answers["instinct_axes"][i][axis]["probabilities"] for axis in AXES}, MAX)
        print(f"| {i} | {answer['choice']} {answer['probabilities'][answer['choice']]:.2f} | {shown} | {describe(max_action)} | {describe(at_floor)} ({'; '.join(passing) or '-'}) |")


def table_of_categories(run_sources, cases):
    print("| source | " + " | ".join(CATEGORIES) + " |\n|---|" + "---|" * len(CATEGORIES))
    for source in run_sources:
        e = evaluate(source.decide, in_sample_floor(source, cases), cases)
        cells = [f"{s}/{n} ({l}/{n})" if l != s else f"{s}/{n}" for s, l, n in (e["by_category"][c] for c in CATEGORIES)]
        print(f"| {source.name} | " + " | ".join(cells) + " |")


def table_of_curve(source, cases):
    print("| floor | strict | lenient | hazard (strict) | steps caught | false jumps |\n|---|---|---|---|---|---|")
    for floor in CURVE_FLOORS:
        e = evaluate(source.decide, floor, cases)
        print(f"| {floor_text(floor)} | {e['strict']}/{e['n']} | {e['lenient']}/{e['n']} | {e['hazard']}/{e['n_hazard']} | {e['steps']}/{e['n_steps']} | {fmt_false(e)} |")


def axis_items(axes_run, cases, axis):
    """score.metrics items for one axis question, over the cases where the axis has acceptable values."""
    options = list(AXIS_QUESTIONS[axis][1])
    return [
        (None, {"id": axis, "choices": [{"id": o} for o in options], "acceptable": cases.axes[i][axis]}, {"probabilities": a[axis]["probabilities"]})
        for i, a in sorted(axes_run.answers["instinct_axes"].items())
        if i in cases.axes and cases.axes[i][axis] is not None
    ]


def table_of_axes(axes_run, cases):
    print("| axis | cases | accuracy | AUROC top P |\n|---|---|---|---|")
    for axis in AXES:
        items = axis_items(axes_run, cases, axis)
        m = metrics(items)
        auroc_text = "-" if m["auroc_top_p"] is None else f"{m['auroc_top_p']:.3f}"
        wrong = sum(1 for _, q, a in items if max(a["probabilities"], key=a["probabilities"].get) not in q["acceptable"])
        print(f"| {axis} | {len(items)} | {len(items) - wrong}/{len(items)} ({100 * m['accuracy']:.1f}%) | {auroc_text} |")


def table_of_axis_errors(axes_run, cases):
    """Where the axis argmax is outside the acceptable values: by category and the value given."""
    print("| axis | wrong answers (category, value given: count) |\n|---|---|")
    for axis in AXES:
        wrong = Counter()
        for i, answers in axes_run.answers["instinct_axes"].items():
            values = cases.axes.get(i, {}).get(axis)
            given = None if values is None else answers[axis]["choice"]
            if given is not None and given not in values:
                wrong[cases.category[i], given] += 1
        print(f"| {axis} | {', '.join(f'{c} {v}: {n}' for (c, v), n in sorted(wrong.items())) or '-'} |")


def table_of_jump_auroc(flat, axes, cases):
    ids = cases.ids
    steps = [cases.is_step(i) for i in ids]
    print("| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |\n|---|---|---|---|")
    for name, scores in (
        ("flat instinct_v1 P(jump-forward)", [flat.answers["instinct_v1"][i]["action"]["probabilities"]["jump-forward"] for i in ids]),
        ("instinct_axes jump axis P(jump)", [axes.answers["instinct_axes"][i]["jump"]["probabilities"]["jump"] for i in ids]),
    ):
        on = [s for s, y in zip(scores, steps) if y]
        off = [s for s, y in zip(scores, steps) if not y]
        a = auroc(scores, steps)
        print(f"| {name} | {statistics.mean(on):.3f} | {statistics.mean(off):.3f} | {a:.3f} +/- {auroc_se(a, len(on), len(off)):.3f} |")


def table_of_pairs(run_sources, cases):
    """Against the flat question: cases only one of the two gets right (strict), by category."""
    flat = evaluate(run_sources[0].decide, None, cases)["strict_ids"]
    print("| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |\n|---|---|---|---|")
    for source in run_sources[1:]:
        ids = evaluate(source.decide, in_sample_floor(source, cases), cases)["strict_ids"]
        gained, lost = ids - flat, flat - ids
        where = Counter(cases.category[i] for i in gained), Counter(cases.category[i] for i in lost)
        text = ", ".join(f"{c} {where[0][c]}/{where[1][c]}" for c in CATEGORIES if where[0][c] or where[1][c])
        print(f"| {source.name} | {len(gained)} | {len(lost)} | {text or '-'} |")


def held_out_line(name, how, floors, e):
    return f"| {name} | {how} | {' / '.join(map(floor_text, floors)) or '-'} | {result_cells(e)} |"


def table_of_held_out(runs, cases):
    """Every floor here was chosen on cases or a run other than the one it is scored on."""
    first, second = halves(cases.ids, cases.category, {i: cases.is_step(i) for i in cases.ids})
    header = "| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |\n|---|---|---|---|---|---|---|---|"
    for n, run_sources in enumerate(runs, 1):
        print(f"\nCase split, run {n}: floor chosen on cases A and scored on B, and the reverse; B and A scored together.\n")
        print(header)
        for source in run_sources:
            if source.cut == TUNED:
                e, floors = crossfit(source.decide, cases, first, second)
                print(held_out_line(source.name, "other half of the cases", floors, e))
            else:
                print(held_out_line(source.name, "(no floor chosen)", [], evaluate(source.decide, source.cut, cases)))
    print("\nRun split: floor chosen on all cases of one run and scored on all cases of the other.\n")
    print(header)
    tuned = [next(s for s in run_sources if s.cut == TUNED) for run_sources in runs]
    for chosen, reported in ((0, 1), (1, 0)):
        floor = tune_floor(tuned[chosen].decide, cases, cases.ids)
        e = evaluate(tuned[reported].decide, floor, cases)
        print(held_out_line("axes, floor tuned", f"run {chosen + 1}, scored on run {reported + 1}", [floor], e))


def load_runs(results_dir, backend, flat_stem, axes_stem):
    return [
        (
            load_run([results_dir / f"{backend}_{flat_stem}{suffix}_eval.jsonl"], backend),
            load_run([results_dir / f"{backend}_{axes_stem}{suffix}_eval.jsonl"], backend),
        )
        for suffix in ("", "_run2")
    ]


def calls(run, variant):
    records = run.usage[variant]
    return {
        "input_tokens": statistics.mean(r["input_tokens"] for r in records),
        "usd": statistics.mean(r.get("cost") or 0 for r in records),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--results-dir", type=Path, default=Path("eval/results"))
    parser.add_argument("--manifest", type=Path, default=MANIFEST)
    parser.add_argument("--labels", type=Path, default=LABELS, help="instinct_labels.py --axes for the manifest")
    parser.add_argument("--flat-stem", default=FLAT_STEM, help="results are <backend>_<stem>[_run2]_eval.jsonl, variant instinct_v1")
    parser.add_argument("--axes-stem", default=AXES_STEM, help="the same for variant instinct_axes")
    parser.add_argument("--model", choices=list(MODELS), help="one model; default both")
    parser.add_argument("--examples", nargs="+", metavar="CASE_ID", help="print the flat and axes answers of these cases, run 1")
    args = parser.parse_args()
    cases = load_cases(args.manifest, args.labels)
    print(f"## What the case set can show: {len(cases.ids)} action cases\n")
    table_of_audit(cases)
    for model, backend in MODELS.items():
        if args.model and model != args.model:
            continue
        runs = load_runs(args.results_dir, backend, args.flat_stem, args.axes_stem)
        for flat, axes in runs:
            missing = [i for i in cases.ids if "action" not in flat.answers["instinct_v1"].get(i, {}) or "walk" not in axes.answers["instinct_axes"].get(i, {})]
            if missing:
                raise ValueError(f"{model}: no flat or axes answer for {len(missing)} cases, e.g. {missing[:3]}")
        spend = sum(r.get("cost") or 0 for _, axes in runs for r in axes.usage["instinct_axes"])
        print(f"\n## {model}\n\nSpend on instinct_axes (both runs): USD {spend:.4f}")
        run_sources = [sources(flat, axes) for flat, axes in runs]
        for n, ((flat, axes), srcs) in enumerate(zip(runs, run_sources), 1):
            usage = {"instinct_v1": calls(flat, "instinct_v1"), "instinct_axes": calls(axes, "instinct_axes")}
            print(f"\n### {model}, run {n}: combined action\n")
            table_of_options(srcs, cases, usage)
            print(f"\n### {model}, run {n}: by category, strict (lenient in brackets where it differs)\n")
            table_of_categories(srcs, cases)
            print(f"\n### {model}, run {n}: turn not scored (exploratory, added after the results)\n")
            table_of_turn_ignored(srcs, cases)
            print(f"\n### {model}, run {n}: harm and progress (exploratory, added after the results)\n")
            table_of_harm(srcs, cases)
            if args.examples and n == 1:
                print(f"\n### {model}, run 1: examples\n")
                table_of_examples(flat, axes, srcs, cases, args.examples)
            print(f"\n### {model}, run {n}: right or wrong against the flat question, by category\n")
            table_of_pairs(srcs, cases)
            print(f"\n### {model}, run {n}: per axis (argmax in the axis's acceptable values)\n")
            table_of_axes(axes, cases)
            print(f"\n### {model}, run {n}: axis answers outside the acceptable values\n")
            table_of_axis_errors(axes, cases)
            print(f"\n### {model}, run {n}: how well P(jump) separates the steps\n")
            table_of_jump_auroc(flat, axes, cases)
            print(f"\n### {model}, run {n}: floor curve (axes)\n")
            table_of_curve(srcs[3], cases)
        print(f"\n### {model}: floor chosen on one set, reported on the other\n")
        table_of_held_out(run_sources, cases)


if __name__ == "__main__":
    main()
