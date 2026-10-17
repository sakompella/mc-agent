#!/usr/bin/env python3
"""Score acceptable-set accuracy and probability quality, with train-only priors."""

import argparse
import hashlib
from collections import Counter, defaultdict
import json
import math
from pathlib import Path
import random
import statistics

from adapters import ACTION_CHOICES, instinct_action_question, visible_input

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
            for q in case["questions"]:
                items.append((case, q, result["answers"][q["id"]]))
        report = {"n_cases": len(results), "overall": metrics(items)}
        report["action"] = metrics([i for i in items if i[1]["id"] == "action"])
        report["perception"] = metrics([i for i in items if i[1]["id"] != "action"])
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
