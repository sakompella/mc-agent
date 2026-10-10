import unittest

from liveeval.run import DEFAULT_AGENT_CMD, DEFAULT_LABEL, ROOT, agent_label


class DefaultAgent(unittest.TestCase):
    def test_the_default_agent_is_the_async_harness_and_its_entry_point_exists(self):
        self.assertEqual(DEFAULT_AGENT_CMD, ["bun", "run", "agent-ts/src/main.ts"])
        self.assertTrue((ROOT / DEFAULT_AGENT_CMD[-1]).is_file())

    def test_label_names_the_default_agent_and_marks_any_other_as_custom(self):
        self.assertEqual(agent_label(DEFAULT_AGENT_CMD, None), DEFAULT_LABEL)
        self.assertEqual(agent_label(["bun", "run", "agent-ts-blocking/src/main.ts"], None), "custom")
        self.assertEqual(agent_label(["bun", "run", "agent-ts-blocking/src/main.ts"], "ts-blocking"), "ts-blocking")


if __name__ == "__main__":
    unittest.main()
