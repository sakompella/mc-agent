"""bench/site_env.py: which file a set's settings come from, and the set's player and bridge. No game, no network."""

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
        (run / "sets" / "lamo_b.env").write_text("MC_SERVER_PORT=25566\nMC_PLAYER=lamo_b\nMC_CLIENT_PORT=8767\nMC_CLIENT_TOKEN_FILE=/t/b.token\n")
        (run / "sets" / "lamo_c.env").write_text("MC_CLIENT_PORT=8768\n")
        for name, value in (("SITE_ENV", run / "site.env"), ("SETS_DIR", run / "sets")):
            patcher = mock.patch.object(site_env, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def load(self, lamo_set: str | None, read=site_env.load):
        environment = {k: v for k, v in os.environ.items() if not k.startswith("MC_") and k != "LAMO_SET"}
        with mock.patch.dict(os.environ, {**environment, **({"LAMO_SET": lamo_set} if lamo_set is not None else {})}, clear=True):
            return read()

    def test_without_lamo_set_the_settings_are_run_site_env(self):
        self.assertEqual(self.load(None), {"MC_SERVER_PORT": "25565", "MC_RCON_PASSWORD": "a b"})

    def test_the_default_set_by_name_is_run_site_env_too(self):
        self.assertEqual(self.load("lamo"), self.load(None))

    def test_a_named_set_reads_only_its_own_file(self):
        self.assertEqual(self.load("lamo_b"), {"MC_SERVER_PORT": "25566", "MC_PLAYER": "lamo_b", "MC_CLIENT_PORT": "8767", "MC_CLIENT_TOKEN_FILE": "/t/b.token"})

    def test_a_named_set_without_its_file_stops_with_the_path(self):
        with self.assertRaisesRegex(SystemExit, r"lamo_d\.env"):
            self.load("lamo_d")

    def test_a_set_name_that_is_not_a_plain_word_stops(self):
        for name in ("../site", "a-b", "a" * 17, "a b"):
            with self.subTest(name), self.assertRaisesRegex(SystemExit, "LAMO_SET"):
                self.load(name)

    def test_the_environment_still_overrides_a_set_file(self):
        with mock.patch.dict(os.environ, {"LAMO_SET": "lamo_b", "MC_SERVER_PORT": "1"}):
            self.assertEqual(site_env.load()["MC_SERVER_PORT"], "1")

    def test_the_default_set_is_player_name_txt_on_the_bridge_programs_find_without_flags(self):
        default = self.load(None, site_env.selected)
        self.assertEqual(default.player, (site_env.ROOT / "client" / "player_name.txt").read_text().strip())
        self.assertEqual((default.bridge_url, default.bridge_token_file), ("http://127.0.0.1:8766", site_env.ROOT / "run" / "bridge-token"))

    def test_a_named_set_has_its_player_and_bridge_from_its_file(self):
        named = self.load("lamo_b", site_env.selected)
        self.assertEqual((named.name, named.player, named.bridge_url, named.bridge_token_file), ("lamo_b", "lamo_b", "http://127.0.0.1:8767", Path("/t/b.token")))

    def test_the_sets_are_the_default_and_each_set_file(self):
        self.assertEqual(site_env.names(), ["lamo", "lamo_b", "lamo_c"])

    def test_a_set_by_name_ignores_lamo_set(self):
        self.assertEqual(self.load("lamo_b", lambda: site_env.named("lamo")), self.load(None, site_env.selected))

    def test_a_named_set_without_its_bridge_settings_stops_with_their_names(self):
        with self.assertRaisesRegex(SystemExit, "MC_CLIENT_TOKEN_FILE"):
            self.load("lamo_c", site_env.selected)


if __name__ == "__main__":
    unittest.main()
