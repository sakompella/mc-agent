import json
import unittest

from agent import sonnet
from agent.sonnet import Action, parse_action


class ParseAction(unittest.TestCase):
    def test_valid_actions(self):
        self.assertEqual(parse_action('{"control":"forward","duration_ms":500,"reason":"go"}'), Action("forward", 500, "go"))
        self.assertEqual(parse_action('```json\n{"control":"turn_left","turn_deg":45,"reason":"r"}\n```'), Action("turn_left", 45, "r"))
        self.assertEqual(parse_action('{"control":"done","reason":"at gold"}').control, "done")

    def test_invalid_becomes_stop(self):
        for text in ["", "not json", "[]", "null", '{"control":"fly"}', '{"control":"forward"}',
                     '{"control":"forward","duration_ms":999}', '{"control":"turn_right","turn_deg":10}',
                     '{"control":"forward","duration_ms":"500"}', '{"reason":"x"}']:
            self.assertEqual(parse_action(text).control, "stop", text)

    def test_respawn_taps_respawn(self):
        self.assertEqual(parse_action('{"control":"respawn","reason":"dead"}').request()["tap"], ["respawn"])

    def test_pulse_bounds(self):
        for control in sonnet.HELD_KEYS:
            for ms in sonnet.PULSE_MS:
                body = parse_action(json.dumps({"control": control, "duration_ms": ms})).request()
                self.assertEqual(body["hold_ms"], ms)
                self.assertTrue(body["release_all"])
        self.assertNotIn("hold", Action("stop", None, "").request())
        self.assertEqual(Action("turn_left", 90, "").request()["look"], {"yaw_deg": -90})


class BuildRequest(unittest.TestCase):
    def test_memory_is_last_five_and_prompt_has_only_public_facts(self):
        actions = [Action("forward", 250, f"reason{i}") for i in range(8)]
        memory = actions[-sonnet.MEMORY_STEPS:]
        request = sonnet.build_request("walk to the gold block", b"png", memory)
        text = request["messages"][0]["content"][1]["text"]
        self.assertEqual(text.count("forward"), 5)
        self.assertNotIn("reason2", text)
        self.assertIn("reason7", text)
        blob = json.dumps({k: v for k, v in request.items() if k != "messages"}) + text
        for private in ["RCON", "rcon", "coordinate", "lamo", "900.5", "lava pool", "906"]:
            self.assertNotIn(private, blob)
        self.assertEqual(request["output_config"], {"effort": "medium"})


if __name__ == "__main__":
    unittest.main()
