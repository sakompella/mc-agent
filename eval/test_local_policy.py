"""Offline checks for the local-policy backends. No model is loaded.

The scene-probe tests need numpy and scipy: uv run --with numpy --with scipy python -m unittest discover -s eval -p test_local_policy.py
"""

import hashlib
import importlib.util
import json
import math
import random
import unittest
from pathlib import Path

from adapters import questions_for, visible_input
import os
from unittest.mock import patch

from local_choice_logits import LETTERS, reverse_options_if_asked, QUESTION_BREAK, lettered_options, prompt_text, slot_prompt, softmax
import local_policy_report as report

EVAL = Path(__file__).parent
CASES = [json.loads(line) for line in (EVAL / "manifest.jsonl").read_text().splitlines()]
V2 = [json.loads(line) for line in (EVAL / "perception-v2.jsonl").read_text().splitlines()]
HAS_NUMPY = all(importlib.util.find_spec(m) for m in ("numpy", "scipy"))


class ChoiceLogitPromptTests(unittest.TestCase):
    def test_every_option_gets_its_own_letter(self):
        for case in CASES:
            for variant in ("base", "instinct_v1"):
                for question in visible_input(case, variant)["questions"].values():
                    options = lettered_options(question)
                    self.assertEqual([cid for _, cid, _ in options], list(question["criteria"]))
                    self.assertEqual([letter for letter, _, _ in options], list(LETTERS[: len(options)]))

    def test_noul_questions_are_refused(self):
        with self.assertRaises(ValueError):
            lettered_options({"type": "noul", "instructions": "Is it?"})

    def test_prompts_carry_no_labels_or_provenance(self):
        for case in CASES + V2:
            visible = visible_input(case, "instinct_v1" if case in CASES else "base")
            texts = [prompt_text(visible, qid) for qid in visible["questions"]] + [slot_prompt(visible)]
            for text in texts:
                self.assertNotIn("provenance", text)
                self.assertNotIn("acceptable", text)
                for command in case["provenance"]["commands"]:
                    self.assertNotIn(command, text)
                self.assertNotIn(case["id"], text)
                self.assertNotIn(case["location"], text)
                self.assertNotIn(case["category"] + "-", text)

    def test_questions_of_one_frame_share_the_prefix(self):
        for case in CASES:
            visible = visible_input(case, "instinct_v1")
            prefixes = {prompt_text(visible, qid).split(QUESTION_BREAK)[0] for qid in visible["questions"]}
            self.assertEqual(len(prefixes), 1)

    def test_slot_prompt_has_one_answer_slot_per_question_after_its_options(self):
        for case in CASES:
            visible = visible_input(case, "instinct_v1")
            text = slot_prompt(visible)
            questions = list(visible["questions"].values())
            numbers = [f" {k}" for k in range(1, len(questions) + 1)] if len(questions) > 1 else [""]
            self.assertTrue(text.startswith("Context:\nObjective: "))
            self.assertTrue(text.endswith(f"Answer{numbers[-1]}: ("))
            for number, question in zip(numbers, questions):
                block = text.split(f"Question{number}: ", 1)[1].split(f"Answer{number}: (", 1)[0]
                self.assertEqual(block.count("\n("), len(question["criteria"]))

    def test_reversed_order_keeps_every_choice_and_flips_the_letters(self):
        visible = visible_input(CASES[0], "instinct_v1")
        with patch.dict(os.environ, {"DECISIONS_OPTION_ORDER": "reversed"}):
            flipped = reverse_options_if_asked(visible)
        for qid, question in visible["questions"].items():
            self.assertEqual(list(flipped["questions"][qid]["criteria"]), list(reversed(question["criteria"])))
            self.assertEqual(flipped["questions"][qid]["criteria"], question["criteria"])
        with patch.dict(os.environ, {}, clear=True):
            self.assertIs(reverse_options_if_asked(visible), visible)

    def test_softmax_covers_every_option_and_keeps_the_order(self):
        rng = random.Random(7)
        for _ in range(500):
            logits = {f"c{i}": rng.uniform(-50, 50) for i in range(rng.randint(2, 11))}
            probs = softmax(logits)
            self.assertEqual(set(probs), set(logits))
            self.assertAlmostEqual(sum(probs.values()), 1, places=9)
            self.assertEqual(max(probs, key=probs.get), max(logits, key=logits.get))
            shift = rng.uniform(-1e3, 1e3)
            shifted = softmax({k: v + shift for k, v in logits.items()})
            for k in logits:
                self.assertAlmostEqual(shifted[k], probs[k], places=9)


class CalibrationTests(unittest.TestCase):
    def test_temperature_keeps_the_top_choice(self):
        rng = random.Random(3)
        for _ in range(300):
            raw = [rng.random() for _ in range(rng.randint(2, 11))]
            probs = {f"c{i}": p / sum(raw) for i, p in enumerate(raw)}
            scaled = report.rescaled(probs, rng.uniform(0.1, 10))
            self.assertEqual(max(scaled, key=scaled.get), max(probs, key=probs.get))
            self.assertAlmostEqual(sum(scaled.values()), 1, places=9)

    def test_overconfident_answers_get_a_temperature_above_one(self):
        # Always 0.99 on the first option, right half the time: the held-out fit should soften it.
        rows = [
            ({"answers": {"action": {"probabilities": {"a": 0.99, "b": 0.01}}}}, {"a"} if n % 2 else {"b"})
            for n in range(40)
        ]
        self.assertGreater(report.fit_temperature(rows), 1)

    def test_every_location_gets_its_own_held_out_temperature(self):
        labels = report.read_labels(EVAL / "labels/instinct-v1.jsonl")
        records = []
        for case in CASES:
            action = next((q for q in questions_for(case, "instinct_v1") if q["id"] == "action"), None)
            if action is None:
                continue
            probs = {c["id"]: 0.9 if c["id"] == "stop" else 0.01 for c in action["choices"]}
            records.append({"id": case["id"], "answers": {"action": {"choice": "stop", "probabilities": probs}}})
        _, temperatures = report.cross_fitted(records, CASES, labels, "instinct_v1")
        self.assertEqual(set(temperatures), {c["location"] for c in CASES})


@unittest.skipUnless(HAS_NUMPY, "needs numpy and scipy")
class SceneProbeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from scene_probe import SceneProbe

        cls.probe = SceneProbe(EVAL / "models/scene-probe-v1")
        cls.probes = [cls.probe, SceneProbe(EVAL / "models/scene-probe-v1-by-location")]

    def test_no_perception_v2_image_is_answered_by_heads_trained_on_it(self):
        from train_scene_probe import SPLITS

        for probe in self.probes:
            with self.subTest(split=probe.meta["split"]):
                self.check_held_out(probe, SPLITS[probe.meta["split"].rsplit(" ", 1)[1]])

    def check_held_out(self, probe, group):
        groups = {group(c) for c in V2}
        folds = {fold["name"]: fold for fold in probe.meta["folds"]}
        self.assertEqual({fold["held_out_group"] for fold in folds.values()}, groups)
        held = [sha for fold in folds.values() for sha in fold["held_out_images"]]
        self.assertEqual(len(held), len(set(held)))
        for case in V2:
            sha = hashlib.sha256((EVAL / case["image"]).read_bytes()).hexdigest()
            fold = folds[probe.heads_for(sha)]
            self.assertEqual(fold["held_out_group"], group(case))

    def test_unseen_images_get_the_all_data_heads(self):
        self.assertEqual(self.probe.heads_for("0" * 64), "all")

    def test_answers_are_full_distributions(self):
        import numpy as np

        answers = self.probe.answer("all", np.zeros_like(self.probe.folds["all"]["mean"]))
        for head, probs in answers.items():
            self.assertAlmostEqual(sum(probs.values()), 1, places=6)

    def test_movement_questions_are_refused(self):
        from scene_probe import SceneProbeSystemOne

        backend = SceneProbeSystemOne.__new__(SceneProbeSystemOne)
        action_case = next(c for c in CASES if any(q["id"] == "action" for q in c["questions"]))
        with self.assertRaises(ValueError):
            backend.decide(action_case, b"png", "base")

    def test_temperature_fit_recovers_a_known_temperature(self):
        import numpy as np
        from scene_probe import fit_temperature, softmax_rows

        rng = np.random.default_rng(0)
        logits = rng.normal(size=(4000, 4)) * 3
        labels = np.array([rng.choice(4, p=p) for p in softmax_rows(logits / 2.0)])
        self.assertTrue(math.isclose(fit_temperature(logits, labels), 2.0, rel_tol=0.15))


if __name__ == "__main__":
    unittest.main()
