"""tools/mc.sh drives the server in the VM when run/site.env sets MC_SERVER_SSH, else runs the checkout's server/run.sh
on the files in $MC_SERVER_DIR/server on this Mac. Runs a copy of mc.sh in a temporary checkout with fake launchctl, curl,
run.sh and ssh. No game, no network."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

MC_SH = Path(__file__).parent / "mc.sh"
RECORDING_SCRIPT = '#!/bin/sh\necho "$(basename "$0") $*" >> "$CALLS"\n'
FAKE_RUN_SH = RECORDING_SCRIPT + 'echo "SERVER_DIR=$SERVER_DIR" >> "$CALLS"\necho "running pid 4242 variant paper"\n'


def executable(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)


class Checkout:
    """A temporary checkout holding tools/mc.sh, its run/site.env and a fake server/run.sh, and a separate server directory."""

    def __init__(self, directory: Path, site_env: str):
        self.root = directory / "checkout"
        self.server_dir = directory / "elsewhere"
        self.calls = directory / "calls.log"
        self.calls.touch()
        (self.root / "tools").mkdir(parents=True)
        shutil.copy(MC_SH, self.root / "tools" / "mc.sh")
        (self.root / "client").mkdir()
        (self.root / "client" / "player_name.txt").write_text("lamo\n")
        (self.root / "run").mkdir()
        (self.root / "run" / "site.env").write_text(site_env.replace("$SERVER_DIR", str(self.server_dir)))
        executable(self.root / "server" / "run.sh", FAKE_RUN_SH)
        (self.server_dir / "server" / "logs").mkdir(parents=True)
        (self.server_dir / "server" / ".variant").write_text("paper\n")
        (self.server_dir / "server" / "logs" / "console-paper.log").write_text("[Server thread/INFO]: Done (3.1s)!\n")
        self.bin = directory / "bin"
        for tool in ("launchctl", "curl", "ssh", "pkill"):  # a real pkill would end the live game
            executable(self.bin / tool, RECORDING_SCRIPT)

    def mc(self, *args: str) -> str:
        # HOME too: down removes the client's plist link from ~/Library/LaunchAgents.
        env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "CALLS": str(self.calls), "HOME": str(self.root.parent)}
        env = {k: v for k, v in env.items() if not k.startswith("MC_")}
        return subprocess.run(["bash", str(self.root / "tools" / "mc.sh"), *args], env=env, capture_output=True, text=True).stdout

    def recorded(self) -> list[str]:
        return self.calls.read_text().splitlines()


class LocalServerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name), "MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=$SERVER_DIR\n")

    def test_status_asks_the_local_run_sh_about_the_server_directory(self):
        out = self.checkout.mc("status")
        self.assertIn("== server (server/run.sh on this Mac)\n  running pid 4242 variant paper", out)
        self.assertIn("run.sh status", self.checkout.recorded())
        self.assertIn(f"SERVER_DIR={self.checkout.server_dir}/server", self.checkout.recorded())
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith("ssh")])

    def test_down_stops_the_local_run_sh(self):
        self.checkout.mc("down")
        self.assertIn("run.sh stop", self.checkout.recorded())
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith("ssh")])

    def test_server_log_is_the_console_log_run_sh_writes(self):
        self.assertIn("Done (3.1s)!", self.checkout.mc("logs", "server"))


class VmServerTests(unittest.TestCase):
    def test_status_asks_systemd_in_the_vm(self):
        with tempfile.TemporaryDirectory() as directory:
            checkout = Checkout(Path(directory), 'MC_SERVER_SSH="ssh user@vm"\nMC_SERVER_UNIT=clef-mc.service\n')
            out = checkout.mc("status")
            self.assertIn("== server (systemd in the VM)", out)
            self.assertIn("ssh user@vm systemctl --user show clef-mc.service -p ActiveState -p SubState -p MainPID -p NRestarts", checkout.recorded())
            self.assertNotIn("run.sh status", checkout.recorded())


class SshRunShServerTests(unittest.TestCase):
    """MC_SERVER_SSH without MC_SERVER_UNIT: the server's own copy of run.sh, run through ssh."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name), 'MC_SERVER_SSH="ssh host"\nMC_SERVER_DIR=mc-server\n')

    def test_status_runs_the_remote_run_sh(self):
        out = self.checkout.mc("status")
        self.assertIn("== server (server/run.sh over ssh)", out)
        self.assertIn("ssh host bash mc-server/server/run.sh status", self.checkout.recorded())
        self.assertNotIn("run.sh status", self.checkout.recorded())  # the checkout's own run.sh stays out of it

    def test_down_stops_the_remote_run_sh(self):
        self.checkout.mc("down")
        self.assertIn("ssh host bash mc-server/server/run.sh stop", self.checkout.recorded())
        self.assertFalse([call for call in self.checkout.recorded() if "systemctl" in call])

    def test_every_remote_command_sources_mc_server_env_first(self):
        with tempfile.TemporaryDirectory() as directory:
            checkout = Checkout(Path(directory), 'MC_SERVER_SSH="ssh host"\nMC_SERVER_DIR=lamo/server\nMC_SERVER_ENV=lamo/env.sh\n')
            checkout.mc("status")
            checkout.mc("logs", "server")
            ssh_calls = [call for call in checkout.recorded() if call.startswith("ssh")]
            self.assertIn("ssh host . lamo/env.sh && bash lamo/server/server/run.sh status", ssh_calls)
            self.assertEqual(len(ssh_calls), 2)
            self.assertTrue(all(call.startswith("ssh host . lamo/env.sh && ") for call in ssh_calls))


if __name__ == "__main__":
    unittest.main()
