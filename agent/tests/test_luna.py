import unittest

from hypothesis import given, strategies as st

from agent import haiku, luna
from agent.bridge import Frame
from agent.fast_eval import LETTER_TO_EVAL, pick_ids, score, wilson
from agent.luna import Luna, parse_response
from agent.sonnet import Action

FRAME = Frame(1, b"\x89PNG", 0.0, 0.0)


def body(text, status="completed", reasoning=0):
    return {
        "status": status,
        "output": [{"type": "reasoning"}, {"type": "message", "content": [{"type": "output_text", "text": text}]}],
        "usage": {"input_tokens": 300, "output_tokens": 5 + reasoning, "output_tokens_details": {"reasoning_tokens": reasoning}},
    }


class FakeResponses:
    def __init__(self, text):
        self.text_reply, self.requests = text, []

    def text(self, request):
        self.requests.append(request)
        return self.text_reply, {"input_tokens": 300, "output_tokens": 5, "reasoning_tokens": 0}


class ParseResponse(unittest.TestCase):
    def test_text_and_flat_usage(self):
        self.assertEqual(parse_response(body("left clear L", reasoning=7)), ("left clear L", {"input_tokens": 300, "output_tokens": 12, "reasoning_tokens": 7}))

    def test_incomplete_response_raises(self):
        with self.assertRaises(ValueError):
            parse_response(body("lef", status="incomplete"))

    def test_no_message_is_empty_text(self):
        self.assertEqual(parse_response({"output": [{"type": "reasoning"}], "usage": {}})[0], "")


class LunaBrain(unittest.TestCase):
    def test_request_shape(self):
        endpoint = FakeResponses("mid clear F")
        Luna(endpoint, "none").decide("walk to the gold block", FRAME, [Action("forward", 500, "")])
        request = endpoint.requests[0]
        self.assertEqual(request["model"], luna.LUNA_MODEL)
        self.assertEqual(request["reasoning"], {"effort": "none"})
        self.assertEqual(request["instructions"], haiku.SYSTEM)
        parts = request["input"][0]["content"]
        self.assertEqual([p["type"] for p in parts], ["input_image", "input_text"])
        self.assertTrue(parts[0]["image_url"].startswith("data:image/png;base64,"))
        self.assertIn("F", parts[1]["text"])

    def test_reply_becomes_the_haiku_action(self):
        verdict = Luna(FakeResponses("**Left**, clear, L"), "low").decide("x", FRAME, [])
        self.assertEqual(verdict.action, haiku.LETTERS["L"])
        self.assertEqual(verdict.extra["letter"], "L")

    def test_bad_reply_stops(self):
        self.assertEqual(Luna(FakeResponses("forward"), "low").decide("x", FRAME, []).action.control, "stop")

    def test_minimal_effort_is_refused(self):
        with self.assertRaises(ValueError):
            Luna(FakeResponses(""), "minimal")


class PlannedWithLuna(unittest.TestCase):
    def test_planner_hint_reaches_the_given_executor(self):
        class Planner:
            requests = []

            def text(self, request):
                return "Turn left.", {}

        executor_endpoint = FakeResponses("left clear L")
        brain = haiku.Planned(Planner(), executor=Luna(executor_endpoint, "low"))
        verdict = brain.decide("x", FRAME, [])
        self.assertEqual(verdict.action, haiku.LETTERS["L"])
        self.assertIn("Turn left.", executor_endpoint.requests[0]["input"][0]["content"][1]["text"])


class Mapping(unittest.TestCase):
    def test_every_letter_maps_and_matches_its_control(self):
        self.assertEqual(set(LETTER_TO_EVAL), set(haiku.LETTERS) - {"P", "X"})
        for letter, action in LETTER_TO_EVAL.items():
            control = haiku.LETTERS[letter].control
            self.assertEqual(control == "stop", action == "stop", letter)

    def case(self, category, acceptable):
        return {"category": category, "questions": [{"id": "action", "acceptable": acceptable}]}

    def test_strict_and_lenient(self):
        hazard = self.case("hazard", ["stop", "backward", "strafe_left"])
        self.assertTrue(score(hazard, "S")["correct"])
        self.assertTrue(score(hazard, "Z")["correct"])
        self.assertFalse(score(hazard, "L")["correct"])
        self.assertTrue(score(hazard, "L")["correct_lenient"])
        self.assertFalse(score(hazard, "F")["correct_lenient"])
        self.assertFalse(score(self.case("target", ["forward_left"]), "R")["correct_lenient"])
        self.assertFalse(score(hazard, haiku.NO_VOTE)["correct_lenient"])


class Sampling(unittest.TestCase):
    cases = [{"id": f"{c}-{i}", "category": c, "questions": [{"id": "action"}]} for c in "abcdef" for i in range(24)]

    def test_stratified_deterministic_and_unique(self):
        ids = pick_ids(self.cases)
        self.assertEqual(ids, pick_ids(self.cases))
        self.assertEqual(len(set(ids)), 100)
        counts = sorted(sum(i.startswith(c) for i in ids) for c in "abcdef")
        self.assertEqual(counts, [16, 16, 17, 17, 17, 17])


class Wilson(unittest.TestCase):
    @given(st.integers(1, 200).flatmap(lambda n: st.tuples(st.integers(0, n), st.just(n))))
    def test_interval_contains_the_rate_and_stays_in_bounds(self, kn):
        k, n = kn
        lo, hi = wilson(k, n)
        self.assertLessEqual(0.0, lo)
        self.assertLessEqual(hi, 1.0 + 1e-12)
        self.assertLessEqual(lo, k / n + 1e-12)
        self.assertGreaterEqual(hi, k / n - 1e-12)

    def test_known_value(self):
        lo, hi = wilson(50, 100)
        self.assertAlmostEqual(lo, 0.4038, places=3)
        self.assertAlmostEqual(hi, 0.5962, places=3)


if __name__ == "__main__":
    unittest.main()
