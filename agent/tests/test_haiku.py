import unittest

from hypothesis import given, strategies as st

from agent import haiku
from agent.bridge import Frame
from agent.haiku import LETTERS, NO_VOTE, Haiku, Planned, act_on, parse_letter, parse_reply, tally
from agent.sonnet import Action

FRAME = Frame(1, b"\x89PNG", 0.0, 0.0)
letters = st.sampled_from(sorted(LETTERS) + [NO_VOTE])


class FakeEndpoint:
    """Replies by model name from a script, and records every request."""

    def __init__(self, haiku_replies, planner_replies=()):
        self.replies = {haiku.HAIKU_MODEL: list(haiku_replies), haiku.PLANNER_MODEL: list(planner_replies)}
        self.requests = []

    def text(self, request):
        self.requests.append(request)
        queue = self.replies[request["model"]]
        return (queue.pop(0) if len(queue) > 1 else queue[0]), {"input_tokens": 10, "output_tokens": 1}


class ParseLetter(unittest.TestCase):
    def test_accepts_one_letter_in_any_dress(self):
        for text in ["F", " f\n", "**L**", '"R"', "`J`", "S."]:
            self.assertIn(parse_letter(text), LETTERS, text)
        self.assertEqual(parse_letter("**L**"), "L")

    def test_rejects_everything_else(self):
        for text in ["", "forward", "FF", "F or L", "1", "?", "A", "{}"]:
            self.assertEqual(parse_letter(text), NO_VOTE, text)

    def test_every_letter_round_trips_to_its_action(self):
        for letter, action in LETTERS.items():
            self.assertEqual(parse_letter(letter), letter)
            self.assertEqual(action.request()["release_all"], True)
        for letter in "FWJLRQEZCB":
            action = LETTERS[letter]
            self.assertEqual(haiku.LETTER_OF[(action.control, action.amount)], letter)


class ParseReply(unittest.TestCase):
    def test_where_then_letter(self):
        self.assertEqual(parse_reply("left clear L"), "L")
        self.assertEqual(parse_reply("Mid, clear, F"), "F")
        self.assertEqual(parse_reply("**none** wall R"), "R")

    def test_rejects_a_missing_or_unknown_where_and_extra_words(self):
        for text in ["", "F", "left L", "left clear", "up clear F", "left floor F", "left clear L now", "left clear ?", "left clear forward"]:
            self.assertEqual(parse_reply(text), NO_VOTE, text)


class Tally(unittest.TestCase):
    def test_majority_and_share(self):
        self.assertEqual(tally(list("FFFLL"))[:2], ("F", 0.6))
        self.assertEqual(tally(["F", NO_VOTE])[2], {"F": 0.5, NO_VOTE: 0.5})

    def test_ties_break_alphabetically_so_the_choice_is_stable(self):
        self.assertEqual(tally(list("RLRL"))[0], "L")

    @given(st.lists(letters, min_size=1, max_size=15))
    def test_shares_are_a_distribution_and_top_is_the_largest(self, votes):
        top, share, shares = tally(votes)
        self.assertAlmostEqual(sum(shares.values()), 1.0)
        self.assertEqual(share, max(shares.values()))
        self.assertEqual(share, votes.count(top) / len(votes))

    @given(st.lists(letters, min_size=1, max_size=15), st.floats(0, 1))
    def test_act_on_acts_only_at_or_above_threshold(self, votes, threshold):
        top, share, _ = tally(votes)
        action = act_on(votes, threshold)
        if top != NO_VOTE and share >= threshold:
            self.assertEqual(action, LETTERS[top])
        else:
            self.assertEqual(action.control, "stop")


class HaikuBrain(unittest.TestCase):
    def test_request_has_thinking_disabled_and_tiny_output(self):
        endpoint = FakeEndpoint(["mid clear F"])
        Haiku(endpoint).decide("walk to the gold block", FRAME, [])
        request = endpoint.requests[0]
        self.assertEqual(request["thinking"], {"type": "disabled"})
        self.assertLessEqual(request["max_tokens"], 8)
        self.assertEqual(request["model"], haiku.HAIKU_MODEL)

    def test_vote_sends_n_requests_and_stops_below_threshold(self):
        endpoint = FakeEndpoint(["mid clear F", "mid clear F", "left clear L", "right clear R", "mid clear F"])
        verdict = Haiku(endpoint, samples=5, threshold=0.7).decide("x", FRAME, [])
        self.assertEqual(len(endpoint.requests), 5)
        self.assertEqual(verdict.action.control, "stop")  # F has 0.6
        self.assertEqual(verdict.extra["share"], 0.6)
        self.assertEqual(verdict.usage["input_tokens"], 50)

    def test_vote_acts_at_threshold(self):
        endpoint = FakeEndpoint(["mid clear F"])
        verdict = Haiku(endpoint, samples=3, threshold=1.0).decide("x", FRAME, [])
        self.assertEqual(verdict.action, LETTERS["F"])

    def test_memory_is_shown_as_letters(self):
        endpoint = FakeEndpoint(["mid clear F"])
        Haiku(endpoint).decide("x", FRAME, [LETTERS["F"], LETTERS["L"], Action("stop", None, "")])
        self.assertIn("F L S", endpoint.requests[0]["messages"][0]["content"][1]["text"])


class PlannedBrain(unittest.TestCase):
    def kinds(self, endpoint):
        return [r["model"] for r in endpoint.requests]

    def test_plans_first_then_only_executes(self):
        endpoint = FakeEndpoint(["mid clear F"], ["Walk forward."])
        brain = Planned(endpoint, refresh_every=3)
        for _ in range(3):
            brain.decide("x", FRAME, [])
        self.assertEqual(self.kinds(endpoint), [haiku.PLANNER_MODEL] + [haiku.HAIKU_MODEL] * 3)

    def test_refreshes_every_n_steps(self):
        endpoint = FakeEndpoint(["mid clear F"], ["Walk."])
        brain = Planned(endpoint, refresh_every=2)
        for _ in range(5):
            brain.decide("x", FRAME, [])
        self.assertEqual(self.kinds(endpoint).count(haiku.PLANNER_MODEL), 3)

    def test_each_report_triggers_a_refresh_and_never_ends_the_episode(self):
        for report in "XUT":
            endpoint = FakeEndpoint(["mid clear F", f"mid clear {report}", "mid clear F"], ["Walk."])
            brain = Planned(endpoint, refresh_every=99)
            brain.decide("x", FRAME, [])
            reported = brain.decide("x", FRAME, [])
            self.assertEqual(reported.action.control, "stop")
            brain.decide("x", FRAME, [])
            self.assertEqual(self.kinds(endpoint).count(haiku.PLANNER_MODEL), 2, report)

    def test_planner_done_ends_the_episode_without_calling_haiku(self):
        endpoint = FakeEndpoint(["mid clear F"], ["DONE."])
        verdict = Planned(endpoint).decide("x", FRAME, [])
        self.assertEqual(verdict.action.control, "done")
        self.assertEqual(self.kinds(endpoint), [haiku.PLANNER_MODEL])

    def test_executor_prompt_has_the_instruction(self):
        endpoint = FakeEndpoint(["mid clear F"], ["Turn left until the gold is centred."])
        Planned(endpoint).decide("x", FRAME, [])
        self.assertIn("Turn left until the gold is centred.", endpoint.requests[1]["messages"][0]["content"][1]["text"])


if __name__ == "__main__":
    unittest.main()
