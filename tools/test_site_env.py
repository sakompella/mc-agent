"""bench/site_env.py: which file a set's settings come from. No game, no network."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
import site_env  # noqa: E402


class SetFileTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        run = Path(directory.name) / "run"
        (run / "sets").mkdir(parents=True)
        (run / "site.env").write_text("MC_SERVER_PORT=25565\nMC_RCON_PASSWORD='a b'\nm5_ssh() { ssh x; }\n")
        (run / "sets" / "lamo_b.env").write_text("MC_SERVER_PORT=25566\nMC_PLAYER=lamo_b\n")
        for name, value in (("SITE_ENV", run / "site.env"), ("SETS_DIR", run / "sets")):
            patcher = mock.patch.object(site_env, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def load(self, lamo_set: str | None) -> dict[str, str]:
        environment = {k: v for k, v in os.environ.items() if not k.startswith("MC_") and k != "LAMO_SET"}
        with mock.patch.dict(os.environ, {**environment, **({"LAMO_SET": lamo_set} if lamo_set is not None else {})}, clear=True):
            return site_env.load()

    def test_without_lamo_set_the_settings_are_run_site_env(self):
        self.assertEqual(self.load(None), {"MC_SERVER_PORT": "25565", "MC_RCON_PASSWORD": "a b"})

    def test_the_default_set_by_name_is_run_site_env_too(self):
        self.assertEqual(self.load("lamo"), self.load(None))

    def test_a_named_set_reads_only_its_own_file(self):
        self.assertEqual(self.load("lamo_b"), {"MC_SERVER_PORT": "25566", "MC_PLAYER": "lamo_b"})

    def test_a_named_set_without_its_file_stops_with_the_path(self):
        with self.assertRaisesRegex(SystemExit, r"lamo_c\.env"):
            self.load("lamo_c")

    def test_a_set_name_that_is_not_a_plain_word_stops(self):
        for name in ("../site", "a-b", "a" * 17, "a b"):
            with self.subTest(name), self.assertRaisesRegex(SystemExit, "LAMO_SET"):
                self.load(name)

    def test_the_environment_still_overrides_a_set_file(self):
        with mock.patch.dict(os.environ, {"LAMO_SET": "lamo_b", "MC_SERVER_PORT": "1"}):
            self.assertEqual(site_env.load()["MC_SERVER_PORT"], "1")


class PlayerTests(unittest.TestCase):
    def test_mc_player_names_the_player_and_else_player_name_txt_does(self):
        self.assertEqual(site_env.player({"MC_PLAYER": "lamo_b"}), "lamo_b")
        self.assertEqual(site_env.player({}), (site_env.ROOT / "client" / "player_name.txt").read_text().strip())


if __name__ == "__main__":
    unittest.main()
