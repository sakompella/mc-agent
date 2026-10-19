#!/usr/bin/env python3
"""Fit the scene probe's heads on frozen DINOv2 features, with every reported answer held out by scene group.

Scenes are grouped by (location, category) by default: images of one built layout at one place stay in one group, so
near duplicates (one hazard pool at several distances) never sit on both sides of a split. `--split location` is
stricter: every scene at one place (the reused natural lot or arena, all categories) is held out together. For each
group, heads are fitted on the other groups and answer only that group (the outer folds). Inside each outer fold a
temperature per head is fitted on held-out logits: leave-one-group-out over the fold's own training groups, never the
outer group. A last set of heads ("all") is fitted on every group, with temperatures from all outer held-out logits; it
answers images that are in no group.

Writes <output>/probe.npz (per fold: feature mean and std, per head weights, bias and temperature) and
<output>/probe.json (encoder, preprocessing, split, label counts, held-out image hashes per fold).
"""

import argparse
import hashlib
import json
from collections import Counter
from pathlib import Path

import numpy as np

from scene_probe import ENCODER_REPO, HEADS, INPUT_SIZE, DinoEncoder, fit_softmax, fit_temperature, standardize

L2 = 1.0


def label_index(case, head):
    answer = next(q["acceptable"] for q in case["questions"] if q["id"] == head)
    if len(answer) != 1:
        raise ValueError(f"{case['id']} {head}: expected one acceptable answer")
    return HEADS[head].index(answer[0])


SPLITS = {
    "layout": lambda case: f"{case['location']}/{case['category']}",
    "location": lambda case: case["location"],
}


def fit_heads(features, labels, rows):
    """Standardisation and one softmax head per question, fitted on `rows`."""
    mean, std = standardize(features[rows])
    x = (features[rows] - mean) / std
    heads = {head: fit_softmax(x, labels[head][rows], len(choices), L2) for head, choices in HEADS.items()}
    return mean, std, heads


def logits_for(fitted, features, rows):
    mean, std, heads = fitted
    x = (features[rows] - mean) / std
    return {head: x @ w + b for head, (w, b) in heads.items()}


def held_out_logits(features, labels, groups, rows):
    """Leave-one-group-out logits over `rows`: each row answered by heads fitted on the other groups in `rows`."""
    out = {head: np.zeros((len(features), len(choices))) for head, choices in HEADS.items()}
    for group in sorted(set(groups[rows])):
        test = rows[groups[rows] == group]
        train = rows[groups[rows] != group]
        for head, values in logits_for(fit_heads(features, labels, train), features, test).items():
            out[head][test] = values
    return {head: values[rows] for head, values in out.items()}


def temperatures(features, labels, groups, rows):
    logits = held_out_logits(features, labels, groups, rows)
    return {head: fit_temperature(logits[head], labels[head][rows]) for head in HEADS}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=Path("eval/perception-v2.jsonl"))
    parser.add_argument("--output", type=Path, default=Path("eval/models/scene-probe-v1"))
    parser.add_argument("--encoder-revision", help="Hugging Face commit SHA or ref of the encoder")
    parser.add_argument(
        "--split",
        choices=list(SPLITS),
        default="layout",
        help="layout: a group is one (location, category); location: a group is every scene at one place",
    )
    args = parser.parse_args()
    cases = [json.loads(line) for line in args.manifest.read_text().splitlines()]
    images = [(args.manifest.parent / case["image"]).read_bytes() for case in cases]
    hashes = [hashlib.sha256(image).hexdigest() for image in images]
    if len(set(hashes)) != len(hashes):
        raise ValueError("an image appears twice; the split would not be by image")
    encoder = DinoEncoder(args.encoder_revision)
    features = np.stack([encoder.features(image) for image in images])
    labels = {head: np.array([label_index(case, head) for case in cases]) for head in HEADS}
    groups = np.array([SPLITS[args.split](case) for case in cases])
    every = np.arange(len(cases))

    arrays, folds = {}, []
    outer_logits = {head: np.zeros((len(cases), len(choices))) for head, choices in HEADS.items()}
    for n, group in enumerate(sorted(set(groups))):
        name = f"fold-{n:02d}"
        test, train = every[groups == group], every[groups != group]
        fitted = fit_heads(features, labels, train)
        for head, values in logits_for(fitted, features, test).items():
            outer_logits[head][test] = values
        temps = temperatures(features, labels, groups, train)
        store(arrays, name, fitted, temps)
        folds.append(
            {
                "name": name,
                "held_out_group": group,
                "held_out_images": [hashes[i] for i in test],
                "held_out_cases": [cases[i]["id"] for i in test],
                "train_label_counts": {head: label_counts(labels[head][train], head) for head in HEADS},
                "temperatures": temps,
            }
        )
    all_temps = {head: fit_temperature(outer_logits[head], labels[head]) for head in HEADS}
    store(arrays, "all", fit_heads(features, labels, every), all_temps)

    args.output.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(args.output / "probe.npz", **arrays)
    meta = {
        "encoder": ENCODER_REPO,
        "encoder_revision": encoder.revision,
        "input_size": list(INPUT_SIZE),
        "feature": "final CLS token concatenated with the mean patch token (768)",
        "heads": {head: list(choices) for head, choices in HEADS.items()},
        "l2": L2,
        "training_manifest": str(args.manifest),
        "training_manifest_sha256": hashlib.sha256(args.manifest.read_bytes()).hexdigest(),
        "split": f"leave one scene group out; group = {args.split}",
        "n_groups": len(folds),
        "label_counts": {head: label_counts(labels[head], head) for head in HEADS},
        "all_temperatures": all_temps,
        "folds": folds,
    }
    (args.output / "probe.json").write_text(json.dumps(meta, indent=1) + "\n")
    print(f"{len(folds)} folds; temperatures of the all-data heads {all_temps}")


def label_counts(values, head):
    counts = Counter(int(v) for v in values)
    return {choice: counts[i] for i, choice in enumerate(HEADS[head])}


def store(arrays, name, fitted, temps):
    mean, std, heads = fitted
    arrays[f"{name}/mean"], arrays[f"{name}/std"] = mean, std
    for head, (w, b) in heads.items():
        arrays[f"{name}/{head}_w"], arrays[f"{name}/{head}_b"] = w, b
        arrays[f"{name}/{head}_t"] = np.array(temps[head])


if __name__ == "__main__":
    main()
