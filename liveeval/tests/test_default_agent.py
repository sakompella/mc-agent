import unittest

from pathlib import Path

from liveeval.run import DEFAULT_AGENT_CMD, DEFAULT_LABEL, ROOT, agent_label, run_dir_env


class DefaultAgent(unittest.TestCase):
    def test_the_default_agent_is_the_async_agent_and_its_entry_point_exists(self):
        self.assertEqual(DEFAULT_AGENT_CMD, ["bun", "--env-file=.env", "run", "agent-ts/src/main.ts"])
        self.assertEqual(DEFAULT_LABEL, "async")
        self.assertTrue((ROOT / DEFAULT_AGENT_CMD[-1]).is_file())

    def test_the_agent_gets_the_run_directory_and_context_under_lamo_names_only(self):
        env = run_dir_env(Path("/tmp/run-1"), {"label": "async"})
        self.assertEqual((env["LAMO_RUN_DIR"], env["LAMO_RUN_CONTEXT"]), ("/tmp/run-1", '{"label": "async"}'))
        self.assertEqual([name for name in env if name.startswith("CLEF_RUN_")], [])

    def test_label_names_the_default_agent_and_marks_any_other_as_custom(self):
        self.assertEqual(agent_label(DEFAULT_AGENT_CMD, None), DEFAULT_LABEL)
        self.assertEqual(agent_label(["bun", "run", "other/agent.ts"], None), "custom")
        self.assertEqual(agent_label(["bun", "run", "other/agent.ts"], "other"), "other")


if __name__ == "__main__":
    unittest.main()
