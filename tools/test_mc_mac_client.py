"""Named Mac plists keep the set, priority and files separate. No launchd or game."""
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class MacPlistTests(unittest.TestCase):
    def test_each_set_gets_its_label_logs_and_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("tools/mc_plists.py", "bench/site_env.py", "client/player_name.txt"):
                dest = root / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(ROOT / name, dest)
            (root / "run/sets").mkdir(parents=True)
            (root / "run/sets/lamo_c.env").write_text(
                "MC_PLAYER=lamo_c\nMC_CLIENT_PORT=8771\nMC_CLIENT_TOKEN_FILE=/tokens/c\n")
            for name, label, logs in (
                ("lamo", "dev.lamo.mc.client", "run/logs"),
                ("lamo_c", "dev.lamo.mc.lamo_c.client", "run/client/lamo_c/logs"),
            ):
                env = {k: v for k, v in os.environ.items() if not k.startswith("MC_")}
                done = subprocess.run([sys.executable, str(root / "tools/mc_plists.py")],
                                      env={**env, "LAMO_SET": name}, capture_output=True, text=True)
                self.assertEqual(done.returncode, 0, done.stderr)
                plist = plistlib.loads((root / "run/launchd" / f"{label}.plist").read_bytes())
                self.assertEqual(plist["Label"], label)
                self.assertEqual(plist["EnvironmentVariables"]["LAMO_SET"], name)
                self.assertEqual(plist["ProgramArguments"][:3], ["/usr/bin/nice", "-n", "10"])
                self.assertEqual(plist["StandardOutPath"], str(root / logs / "client.out"))
                self.assertNotIn("KeepAlive", plist)


if __name__ == "__main__":
    unittest.main()
