import unittest

from hypothesis import given, strategies as st

from agent.bridge import Frame
from agent.loop import decide
from agent.backends import DecisionTimeout
from agent.policy import Approach, Control
from agent.schema import QUESTIONS, Perception


def frame(age_ms_at_fetch=40.0, fetched_at=100.0):
    return Frame(7, b"png", age_ms_at_fetch, fetched_at)


class FakeBackend:
    def __init__(self, picks=None, error=None):
        self.picks, self.error = picks, error

    def decide(self, case, png, variant):
        if self.error:
            raise self.error
        answers = {q.id: {"choice": self.picks[q.id], "probabilities": {self.picks[q.id]: 1.0}} for q in QUESTIONS}
        return answers, 0.1, {}


CLEAR = {"menu": "no", "arrived": "no", "ahead": "open", "hazard": "none", "hostile": "none", "target": "ahead"}


class FrameAge(unittest.TestCase):
    def test_age_grows_with_time_since_fetch(self):
        self.assertAlmostEqual(frame().age_ms(100.5), 540.0)

    def test_stale_only_beyond_the_limit(self):
        self.assertFalse(frame().is_stale(100.0, 1000))
        self.assertFalse(frame().is_stale(100.96, 1000))
        self.assertTrue(frame().is_stale(100.97, 1000))

    @given(st.floats(0, 5000), st.floats(0, 5), st.floats(1, 5000))
    def test_stale_iff_age_exceeds_limit(self, age, wait, limit):
        f = frame(age, 10.0)
        self.assertEqual(f.is_stale(10.0 + wait, limit), f.age_ms(10.0 + wait) > limit)

    def test_parses_bridge_headers(self):
        f = Frame.from_response({"X-Frame-Id": "27533", "X-Age-Ms": "67"}, b"x", 5.0)
        self.assertEqual((f.id, f.age_ms_at_fetch, f.fetched_at), (27533, 67.0, 5.0))


class DecideFailsSafe(unittest.TestCase):
    def test_good_answers_choose_a_control(self):
        d = decide(FakeBackend(CLEAR), {}, frame(), Approach())
        self.assertEqual((d.control, d.error), (Control.FORWARD, None))

    def test_backend_error_means_stop(self):
        d = decide(FakeBackend(error=DecisionTimeout("slow")), {}, frame(), Approach())
        self.assertEqual(d.control, Control.STOP)
        self.assertTrue(d.timed_out)

    def test_unknown_choice_means_stop(self):
        d = decide(FakeBackend({**CLEAR, "ahead": "lava_lake"}), {}, frame(), Approach())
        self.assertEqual(d.control, Control.STOP)

    def test_every_question_is_in_the_parse(self):
        self.assertIsInstance(Perception.from_answers(FakeBackend(CLEAR).decide({}, b"", "base")[0]), Perception)


if __name__ == "__main__":
    unittest.main()
