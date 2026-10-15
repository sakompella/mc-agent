"""`player_online` in tools/mc.sh must match the player name exactly. No game, no network."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

MC_SH = Path(__file__).parent / "mc.sh"
FAKE_RCON = "#!/bin/sh\nprintf '%s\\n' \"$LIST_REPLY\"\n"


def player_online(list_reply: str, player: str = "lamo") -> bool:
    """Runs mc.sh's own `player_online` line against a fake RCON that answers `list` with `list_reply`."""
    definition = next(line for line in MC_SH.read_text().splitlines() if line.startswith("player_online()"))
    with tempfile.TemporaryDirectory() as directory:
        rcon = Path(directory) / "rcon"
        rcon.write_text(FAKE_RCON)
        rcon.chmod(0o755)
        env = {**os.environ, "RCON": str(rcon), "PLAYER": player, "LIST_REPLY": list_reply}
        return subprocess.run(["bash", "-c", f"{definition}\nplayer_online"], env=env).returncode == 0


class PlayerOnlineTests(unittest.TestCase):
    def test_the_player_among_others_is_online(self):
        self.assertTrue(player_online("There are 2 of a max of 20 players online: lamo, tb_alpha"))
        self.assertTrue(player_online("There are 1 of a max of 20 players online: lamo"))

    def test_a_test_bot_whose_name_contains_the_player_is_not_the_player(self):
        self.assertFalse(player_online("There are 1 of a max of 20 players online: tb_lamo"))
        self.assertFalse(player_online("There are 2 of a max of 20 players online: lamo2, tb_lamo"))

    def test_nobody_online_is_not_online(self):
        self.assertFalse(player_online("There are 0 of a max of 20 players online: "))


if __name__ == "__main__":
    unittest.main()
