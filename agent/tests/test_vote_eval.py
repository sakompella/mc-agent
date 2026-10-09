import unittest

from hypothesis import given, strategies as st

from agent import vote_eval


def case(i, category):
    return {"id": f"{category}-{i}", "category": category, "objective": "go", "questions": [{"id": "action", "text": "q", "choices": [{"id": "forward", "description": "go"}, {"id": "stop", "description": "halt"}]}]}


class SampleCases(unittest.TestCase):
    def test_is_balanced_deterministic_and_skips_cases_without_an_action_question(self):
        cases = [case(i, c) for c in "abc" for i in range(9)] + [{"id": "x", "category": "d", "questions": []}]
        first = vote_eval.sample_cases(cases, per_category=4)
        self.assertEqual(first, vote_eval.sample_cases(cases, per_category=4))
        self.assertEqual(len(first), 12)
        self.assertEqual({c["category"] for c in first}, {"a", "b", "c"})

    def test_prompt_letters_follow_choice_order(self):
        text, letters = vote_eval.prompt(case(0, "a"))
        self.assertEqual(letters, {"A": "forward", "B": "stop"})
        self.assertIn("B) halt", text)


class Summarize(unittest.TestCase):
    def test_accuracy_and_threshold_coverage(self):
        records = [
            {"votes": ["forward"] * 5, "acceptable": ["forward"]},
            {"votes": ["stop", "forward", "forward", "stop", "stop"], "acceptable": ["forward"]},
        ]
        s = vote_eval.summarize(records)
        self.assertEqual(s["single_sample_accuracy"], 0.5)
        self.assertEqual(s["vote_accuracy"], 0.5)
        self.assertEqual(s["by_threshold"]["1.0"], {"coverage": 0.5, "accuracy_when_acting": 1.0})
        self.assertEqual(s["by_threshold"]["0.6"], {"coverage": 1.0, "accuracy_when_acting": 0.5})

    @given(st.lists(st.tuples(st.floats(0.2, 1), st.booleans()), min_size=1, max_size=40))
    def test_ece_is_a_probability_and_zero_when_perfect(self, pairs):
        self.assertTrue(0 <= vote_eval.calibration(pairs)["ece"] <= 1)
        self.assertEqual(vote_eval.calibration([(1.0, True)] * 3)["ece"], 0)


if __name__ == "__main__":
    unittest.main()
