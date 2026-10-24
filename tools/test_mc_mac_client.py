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
                if name == "lamo":
                    self.assertEqual(Path(plist["ProgramArguments"][0]).name, "python3")
                else:
                    self.assertEqual(plist["ProgramArguments"][:3], ["/usr/bin/nice", "-n", "10"])
                self.assertEqual(plist["StandardOutPath"], str(root / logs / "client.out"))
                self.assertNotIn("KeepAlive", plist)

    def test_loop_cleans_its_child_when_wait_raises(self):
        code = r"""
import importlib.util
import signal
from unittest.mock import Mock, patch
spec = importlib.util.spec_from_file_location("client_loop", "tools/mc_client_loop.py")
loop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(loop)
child = Mock()
child.wait.side_effect = [RuntimeError("wait failed"), 0]
child.poll.return_value = None
with patch.object(loop.subprocess, "Popen", return_value=child), patch.object(loop.threading, "Thread"):
    try:
        loop.run_once(Mock())
    except RuntimeError:
        pass
    else:
        raise AssertionError("wait error swallowed")
child.send_signal.assert_called_once_with(signal.SIGTERM)
assert child.wait.call_count == 2
assert loop.child is None
"""
        done = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)


if __name__ == "__main__":
    unittest.main()
