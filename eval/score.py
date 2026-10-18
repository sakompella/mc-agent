#!/usr/bin/env python3
"""Score acceptable-set accuracy and probability quality, with train-only priors."""

import argparse
import hashlib
from collections import Counter, defaultdict
import json
import math
from pathlib import Path
import random
import re
import statistics

from adapters import ACTION_CHOICES, AXES_VARIANTS, instinct_action_question, visible_input
from detections import read_detector_records

ACTIONS = [
    "forward",
    "forward_left",
    "forward_right",
    "strafe_left",
    "strafe_right",
    "jump_forward",
    "backward",
    "stop",
    "close_menu",
]


def percentile(values, fraction):
    values = sorted(values)
    if not values:
        return None
    return values[max(0, math.ceil(len(values) * fraction) - 1)]


def metrics(items):
    if not items:
        return {}
    correct, top2, briers, confidence = [], [], [], []
    bins = [[] for _ in range(10)]
    single_bins = [[] for _ in range(10)]
    expected_random = []
    expected_random_top2 = []
    for case, q, answer in items:
        probs = answer["probabilities"]
        ids = [c["id"] for c in q["choices"]]
        ranking = answer.get("ranking", sorted(ids, key=lambda k: -probs[k]))
        accepted = set(q["acceptable"])
        hit = ranking[0] in accepted
        correct.append(hit)
        top2.append(bool(set(ranking[:2]) & accepted))
        # An empty acceptable set (instinct_v0 on a case only a jump solves) is always wrong, with an all-zero target.
        target = 1 / len(accepted) if accepted else 0
        briers.append(
            sum((probs[k] - (target if k in accepted else 0)) ** 2 for k in ids)
        )
        conf = probs[ranking[0]]
        confidence.append(conf)
        bins[min(9, int(conf * 10))].append((conf, hit))
        if len(accepted) == 1:
            single_bins[min(9, int(conf * 10))].append((conf, hit))
        n, a = len(ids), len(accepted)
        expected_random.append(a / n)
        expected_random_top2.append(
            1 - (math.comb(n - a, 2) / math.comb(n, 2) if n > 1 else 0)
        )
    ece = sum(
        len(b)
        / len(items)
        * abs(statistics.mean(p for p, _ in b) - statistics.mean(h for _, h in b))
        for b in bins
        if b
    )
    n_single = sum(len(b) for b in single_bins)
    ece_single = (
        sum(
            len(b)
            / n_single
            * abs(statistics.mean(p for p, _ in b) - statistics.mean(h for _, h in b))
            for b in single_bins
            if b
        )
        if n_single
        else None
    )
    right = [p for p, hit in zip(confidence, correct) if hit]
    wrong = [p for p, hit in zip(confidence, correct) if not hit]
    # How well the top probability separates acceptable answers from the rest (Mann-Whitney; ties count half).
    auroc = (
        sum((r > w) + 0.5 * (r == w) for r in right for w in wrong) / (len(right) * len(wrong))
        if right and wrong
        else None
    )
    return {
        "n_questions": len(items),
        "n_single_answer": n_single,
        "ece_single_answer_10_bins": ece_single,
        "accuracy": statistics.mean(correct),
        "top2": statistics.mean(top2),
        "brier": statistics.mean(briers),
        "ece_10_bins": ece,
        "auroc_top_p": auroc,
        "mean_confidence": statistics.mean(confidence),
        "uniform_expected_accuracy": statistics.mean(expected_random),
        "uniform_expected_top2": statistics.mean(expected_random_top2),
    }


def wins(a, b):
    return (a > b) + 0.5 * (a == b)


def auroc_delong(scores, positive):
    """AUROC (ties count half) and its DeLong (1988) standard error. None where a class is absent, the SE where one has a single case."""
    pos = [s for s, p in zip(scores, positive) if p]
    neg = [s for s, p in zip(scores, positive) if not p]
    if not pos or not neg:
        return None, None
    v10 = [statistics.fmean(wins(p, n) for n in neg) for p in pos]
    v01 = [statistics.fmean(wins(p, n) for p in pos) for n in neg]
    auroc = statistics.fmean(v10)
    if len(pos) < 2 or len(neg) < 2:
        return auroc, None
    return auroc, math.sqrt(statistics.variance(v10) / len(pos) + statistics.variance(v01) / len(neg))


def binary_entry(pairs):
    """AUROC with DeLong SE of (score, positive) pairs."""
    auroc, se = auroc_delong([s for s, _ in pairs], [p for _, p in pairs])
    return {"n": len(pairs), "n_positive": sum(p for _, p in pairs), "auroc": auroc, "auroc_se": se}


def rate(flags):
    return statistics.fmean(flags) if flags else None


def scene_mob(case):
    """The mob a scene summons, from the generation commands. Labels only, never sent to a model."""
    for command in case["provenance"]["commands"]:
        found = re.match(r"summon (\w+)", command)
        if found:
            return found[1]
    return None


LAVA_WATER = ("lava", "water")


def hostile_binary(items):
    """'Is a hostile mob visible?' as yes against no: P(yes) AUROC, and accuracy, TPR and TNR of the stored choice."""
    asked = [(case, q, a) for case, q, a in items if q["id"] == "hostile_visible"]
    if not asked:
        return None
    positive = [q["acceptable"] == ["yes"] for _, q, _ in asked]
    said_yes = [a["choice"] == "yes" for _, _, a in asked]
    pairs = [(a["probabilities"]["yes"], p) for (_, _, a), p in zip(asked, positive)]
    mobs = defaultdict(lambda: {"n": 0, "yes": 0})
    for (case, _, _), yes in zip(asked, said_yes):
        mob = scene_mob(case) or "none"
        mobs[mob]["n"] += 1
        mobs[mob]["yes"] += yes
    by_category = {
        category: [pair for (case, _, _), pair in zip(asked, pairs) if case["category"] == category]
        for category in sorted({case["category"] for case, _, _ in asked})
    }
    return {
        **binary_entry(pairs),
        "accuracy": rate([y == p for y, p in zip(said_yes, positive)]),
        "tpr": rate([y for y, p in zip(said_yes, positive) if p]),
        "tnr": rate([not y for y, p in zip(said_yes, positive) if not p]),
        "auroc_by_category": {
            category: binary_entry(group)
            for category, group in by_category.items()
            if len({p for _, p in group}) == 2
        },
        "by_mob": dict(sorted(mobs.items())),
    }


def lava_water_binary(items):
    """The hazard question as lava or water against the rest: AUROC of P(lava) + P(water)."""
    asked = [(q, a) for _, q, a in items if q["id"] == "hazard"]
    if not asked:
        return None
    return binary_entry(
        [
            (a["probabilities"]["lava"] + a["probabilities"]["water"], bool(set(q["acceptable"]) & set(LAVA_WATER)))
            for q, a in asked
        ]
    )


def any_hazard_binary(items):
    """The hazard question as a hazard against nothing ahead: AUROC of 1 - P(none), and the false-alarm rate, the
    share of the scenes whose only right answer is none that get another choice. None when no scene is a negative."""
    asked = [(q, a) for _, q, a in items if q["id"] == "hazard"]
    nothing_ahead = [q["acceptable"] == ["none"] for q, _ in asked]
    if not any(nothing_ahead):
        return None
    return {
        **binary_entry([(1 - a["probabilities"]["none"], not none) for (_, a), none in zip(asked, nothing_ahead)]),
        "false_alarm_rate": rate([a["choice"] != "none" for (_, a), none in zip(asked, nothing_ahead) if none]),
    }


def binary_report(items):
    entries = {
        "hostile_visible": hostile_binary(items),
        "lava_water": lava_water_binary(items),
        "any_hazard": any_hazard_binary(items),
    }
    return {k: v for k, v in entries.items() if v is not None}


def choice_report(items):
    """Per question other than action: the choices given, and recall for each single right answer."""
    report = {}
    for question_id in sorted({q["id"] for _, q, _ in items} - {"action"}):
        asked = [(q, a) for _, q, a in items if q["id"] == question_id]
        recall = defaultdict(lambda: {"n": 0, "correct": 0})
        for q, a in asked:
            if len(q["acceptable"]) == 1:
                recall[q["acceptable"][0]]["n"] += 1
                recall[q["acceptable"][0]]["correct"] += a["choice"] in q["acceptable"]
        report[question_id] = {
            "given": dict(Counter(a["choice"] for _, a in asked)),
            "recall": dict(sorted(recall.items())),
        }
    return report


def baselines(cases):
    counts = defaultdict(Counter)
    for case in cases:
        if case["split"] != "train":
            continue
        for q in case["questions"]:
            for accepted in q["acceptable"]:
                counts[(case["category"], q["id"])][accepted] += 1 / len(
                    q["acceptable"]
                )
    rng = random.Random(42)
    records = []
    for name in ("uniform_random", "always_forward", "category_majority"):
        for case in cases:
            answers = {}
            for q in case["questions"]:
                ids = [c["id"] for c in q["choices"]]
                if name == "uniform_random":
                    probs = {k: 1 / len(ids) for k in ids}
                    ranking = rng.sample(ids, len(ids))
                elif name == "always_forward":
                    selected = "forward" if "forward" in ids else ids[0]
                    probs = {k: float(k == selected) for k in ids}
                    ranking = sorted(ids, key=lambda k: -probs[k])
                else:
                    prior = counts[(case["category"], q["id"])]
                    total = sum(prior[k] for k in ids)
                    probs = {
                        k: prior[k] / total if total else 1 / len(ids) for k in ids
                    }
                    ranking = sorted(ids, key=lambda k: -probs[k])
                answers[q["id"]] = {
                    "type": "choice",
                    "choice": ranking[0],
                    "probabilities": probs,
                    "ranking": ranking,
                }
            records.append(
                {
                    "id": case["id"],
                    "backend": name,
                    "variant": "baseline",
                    "answers": answers,
                    "latency_s": None,
                }
            )
    return records


def read_labels(*paths):
    """Label rows from instinct_labels.py as {variant: {case id: row}}."""
    labels = defaultdict(dict)
    for path in paths:
        for row in map(json.loads, path.read_text().splitlines()):
            labels[row["variant"]][row["id"]] = row
    return labels


# The jump variants ask instinct_v0's movement question, so instinct_v0's labels apply to it.
LABEL_VARIANT = {"jump_noul": "instinct_v0", "jump_choice": "instinct_v0"}


def labelled(case, variant, labels):
    """The case with the action question the variant asks, and the acceptable ids the labels file gives it."""
    if variant not in ACTION_CHOICES or all(q["id"] != "action" for q in case["questions"]):
        return case
    row = labels.get(LABEL_VARIANT.get(variant, variant), {}).get(case["id"])
    if row is None:
        raise ValueError(f"No labels for {case['id']} {variant}; pass --labels")
    action = {**instinct_action_question(variant), "acceptable": row["acceptable"]}
    if row["best"] is not None:
        action["best"] = row["best"]
    return {
        **case,
        "questions": [action if q["id"] == "action" else q for q in case["questions"]],
    }


def score(cases, records, labels=None):
    by_id = {c["id"]: c for c in cases}
    labels = labels or {}
    groups = defaultdict(list)
    seen = set()
    for record in records:
        key = (record["backend"], record["variant"], record["id"])
        if key in seen:
            raise ValueError(f"Duplicate result {key}")
        seen.add(key)
        groups[key[:2]].append(record)
    reports = {}
    for (backend, variant), results in groups.items():
        items = []
        for result in results:
            case = labelled(by_id[result["id"]], variant, labels)
            skipped = result.get("not_answered", ())
            for q in case["questions"]:
                # instinct_axes answers the axis questions instead: eval/axes_report.py scores those.
                if q["id"] not in skipped and not (q["id"] == "action" and variant in AXES_VARIANTS):
                    items.append((case, q, result["answers"][q["id"]]))
        report = {"n_cases": len(results), "overall": metrics(items)}
        report["action"] = metrics([i for i in items if i[1]["id"] == "action"])
        report["perception"] = metrics([i for i in items if i[1]["id"] != "action"])
        report["binary"] = binary_report(items)
        report["choices"] = choice_report(items)
        report["recognition_nontrivial"] = metrics(
            [i for i in items if i[1]["id"] not in ("action", "underwater")]
        )
        for name, selector in (
            ("category", lambda c, q: c["category"]),
            ("setting", lambda c, q: c["setting"]),
            ("split", lambda c, q: c["split"]),
            ("question", lambda c, q: q["id"]),
        ):
            subsets = defaultdict(list)
            for item in items:
                subsets[selector(item[0], item[1])].append(item)
            report["by_" + name] = {k: metrics(v) for k, v in subsets.items()}
        report["action_by_category"] = {
            category: metrics(
                [
                    i
                    for i in items
                    if i[0]["category"] == category and i[1]["id"] == "action"
                ]
            )
            for category in sorted(
                {i[0]["category"] for i in items if i[1]["id"] == "action"}
            )
        }
        report["action_by_setting"] = {
            setting: metrics(
                [
                    i
                    for i in items
                    if i[0]["setting"] == setting and i[1]["id"] == "action"
                ]
            )
            for setting in ("natural", "arena")
        }
        report["action_by_split"] = {
            split: metrics(
                [i for i in items if i[0]["split"] == split and i[1]["id"] == "action"]
            )
            for split in ("train", "hard")
        }
        action_ids = next(
            ([c["id"] for c in q["choices"]] for _, q, _ in items if q["id"] == "action"),
            ACTIONS,
        )
        matrix = {label: {pred: 0 for pred in action_ids} for label in action_ids}
        failures = []
        for case, q, answer in items:
            prediction = answer["choice"]
            if q["id"] == "action":
                label = q.get("best", q["acceptable"][0] if q["acceptable"] else None)
                if label is not None:
                    matrix[label][prediction] += 1
            if prediction not in q["acceptable"]:
                failures.append(
                    {
                        "id": case["id"],
                        "question": q["id"],
                        "prediction": prediction,
                        "acceptable": q["acceptable"],
                        "confidence": answer["probabilities"][prediction],
                    }
                )
        report["action_confusion_best_label"] = matrix
        report["failures"] = failures
        latencies = [r["latency_s"] for r in results if r.get("latency_s") is not None]
        report["latency_s"] = {
            "p50": percentile(latencies, 0.5),
            "p95": percentile(latencies, 0.95),
        }
        for category, category_metrics in report["by_category"].items():
            category_latencies = [
                r["latency_s"]
                for r in results
                if r.get("latency_s") is not None
                and by_id[r["id"]]["category"] == category
            ]
            category_metrics["latency_s"] = {
                "p50": percentile(category_latencies, 0.5),
                "p95": percentile(category_latencies, 0.95),
            }
        reports[f"{backend}/{variant}"] = report
    return reports


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--results", type=Path, nargs="*", default=[])
    parser.add_argument(
        "--detections",
        type=Path,
        nargs="*",
        default=[],
        help="Stored detector rows, <dir>/<detector>.jsonl with <dir>/frames.jsonl beside it (not committed, under logs/). "
        "Each becomes one group per confidence threshold, <detector>/@0.1, @0.3, @0.5; see eval/detections.py",
    )
    parser.add_argument("--output", type=Path, default=Path("eval/scores.json"))
    parser.add_argument(
        "--labels",
        type=Path,
        nargs="+",
        help="Labels for the instinct variants (python3 eval/instinct_labels.py writes eval/labels/instinct-v1.jsonl; "
        "--merged writes instinct-v1-merged.jsonl, for instinct_v1_merged)",
    )
    args = parser.parse_args()
    cases = list(map(json.loads, args.manifest.read_text().splitlines()))
    records = baselines(cases)
    by_id = {case["id"]: case for case in cases}
    for path in args.results:
        incoming = list(map(json.loads, path.read_text().splitlines()))
        for record in incoming:
            if "input_sha256" not in record:
                continue
            case = by_id[record["id"]]
            no_image = record["variant"].endswith("_no_image")
            variant = record["variant"].removesuffix("_no_image")
            image = (
                b"" if no_image else (args.manifest.parent / case["image"]).read_bytes()
            )
            expected = hashlib.sha256(
                image
                + json.dumps(visible_input(case, variant), sort_keys=True).encode()
            ).hexdigest()
            if record["input_sha256"] != expected:
                raise ValueError(
                    f"Results do not match current model inputs: {record['id']} {record['variant']}"
                )
        records.extend(incoming)
    for path in args.detections:
        records.extend(read_detector_records(path, cases))
    reports = score(cases, records, read_labels(*args.labels) if args.labels else None)
    args.output.write_text(json.dumps(reports, indent=2) + "\n")
    for name, r in reports.items():
        print(
            name,
            "cases",
            r["n_cases"],
            "overall",
            r["overall"]["accuracy"],
            "action",
            r["action"].get("accuracy"),
            "perception",
            r["perception"].get("accuracy"),
        )


if __name__ == "__main__":
    main()
