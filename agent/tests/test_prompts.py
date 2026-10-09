import json
import unittest
from pathlib import Path

from agent import sonnet
from agent.sonnet import Action

FIXTURES = Path(__file__).parent / "fixtures"


def v01_cases() -> list[dict]:
    return json.loads((FIXTURES / "v01_requests.json").read_text())


class V01Request(unittest.TestCase):
    def test_request_equals_the_saved_v01_request(self):
        """The fixture was made by sonnet.py before the prompt moved into files."""
        for case in v01_cases():
            with self.subTest(case["name"]):
                memory = [Action(*step) for step in case["memory"]]
                built = sonnet.build_request(case["objective"], bytes.fromhex(case["image_hex"]), memory)
                self.assertEqual(json.dumps(built), json.dumps(case["request"]))

    def test_explicit_v01_prompt_is_the_default(self):
        case = v01_cases()[1]
        args = (case["objective"], bytes.fromhex(case["image_hex"]), [Action(*step) for step in case["memory"]])
        self.assertEqual(sonnet.build_request(*args), sonnet.build_request(*args, sonnet.load_prompt("v01")))


class PromptFiles(unittest.TestCase):
    def test_system_text_names_the_controls_and_bounds_the_code_accepts(self):
        for name in sonnet.PROMPT_NAMES:
            system = sonnet.load_prompt(name).system
            with self.subTest(name):
                for control in sonnet.CONTROLS:
                    self.assertIn(control, system)
                for amount in (*sonnet.PULSE_MS, *sonnet.TURN_DEG):
                    self.assertIn(str(amount), system)

    def test_loader_strips_only_trailing_newlines(self):
        for name in sonnet.PROMPT_NAMES:
            prompt = sonnet.load_prompt(name)
            self.assertFalse(prompt.system.endswith("\n"))
            self.assertFalse(prompt.step.endswith("\n"))
            self.assertEqual(prompt.system, prompt.system.lstrip())

    def test_placeholder_inside_a_value_is_not_replaced_again(self):
        prompt = sonnet.Prompt("t", "s", "A {objective} B {recent}")
        self.assertEqual(prompt.render_step(objective="{recent}", recent="x"), "A {recent} B x")

    def test_every_step_template_uses_only_known_placeholders(self):
        for name in sonnet.PROMPT_NAMES:
            step = sonnet.load_prompt(name).step
            with self.subTest(name):
                self.assertIn("{objective}", step)
                self.assertIn("{recent}", step)
                self.assertNotRegex(sonnet.Prompt(name, "", step).render_step(objective="", recent="", notes=""), r"\{(objective|recent|notes)\}")


class Notes(unittest.TestCase):
    def test_notes_are_parsed_and_capped(self):
        action = sonnet.parse_action('{"control":"stop","reason":"r","notes":"%s"}' % ("n" * 1000))
        self.assertEqual(action.notes, "n" * sonnet.NOTES_CHARS)
        self.assertEqual(sonnet.parse_action('{"control":"stop","notes":null}').notes, "")
        self.assertEqual(sonnet.parse_action('{"control":"stop"}').notes, "")

    def test_last_notes_come_back_only_in_prompts_that_ask_for_them(self):
        memory = [Action("forward", 250, "a", "old plan"), Action("turn_left", 45, "b", "new plan")]
        asked = sonnet.build_request("walk to the gold block", b"png", memory, sonnet.load_prompt("general_notes"))
        text = asked["messages"][0]["content"][1]["text"]
        self.assertIn("new plan", text)
        self.assertNotIn("old plan", text)
        plain = sonnet.build_request("walk to the gold block", b"png", memory, sonnet.load_prompt("general"))
        self.assertNotIn("plan", plain["messages"][0]["content"][1]["text"])

    def test_first_step_has_no_notes_yet(self):
        text = sonnet.build_request("x", b"png", [], sonnet.load_prompt("general_notes"))["messages"][0]["content"][1]["text"]
        self.assertIn("Your notes: (none yet)", text)

    def test_memory_without_notes_says_none_yet(self):
        text = sonnet.build_request("x", b"png", [Action("stop", None, "r")], sonnet.load_prompt("general_notes"))["messages"][0]["content"][1]["text"]
        self.assertIn("Your notes: (none yet)", text)


if __name__ == "__main__":
    unittest.main()
