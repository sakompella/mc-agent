"""tools/mc.sh drives the server over ssh when run/site.env sets MC_SERVER_SSH, else runs the checkout's server/run.sh
on the files in $MC_SERVER_DIR/server on this Mac. With MC_CLIENT_SSH it drives the client on a Linux host through
client/linux/run.sh instead of launchd. Runs a copy of mc.sh in a temporary checkout with fake launchctl, curl,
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
        self.uname("Darwin")

    def uname(self, system: str) -> None:
        executable(self.bin / "uname", f"#!/bin/sh\necho {system}\n")

    def mc(self, *args: str) -> str:
        return self.mc_result(*args).stdout

    def mc_result(self, *args: str, lamo_set: str | None = None) -> subprocess.CompletedProcess:
        # HOME too: down removes the client's plist link from ~/Library/LaunchAgents.
        env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "CALLS": str(self.calls), "HOME": str(self.root.parent)}
        env = {k: v for k, v in env.items() if not k.startswith("MC_") and k != "LAMO_SET"} | ({"LAMO_SET": lamo_set} if lamo_set else {})
        return subprocess.run(["bash", str(self.root / "tools" / "mc.sh"), *args], env=env, capture_output=True, text=True)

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


class SshRunShServerTests(unittest.TestCase):
    """MC_SERVER_SSH runs the server's own copy of run.sh through ssh."""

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


FAKE_PLAYER_LIST = "#!/bin/sh\necho 'There are 1 of a max of 20 players online: lamo'\n"
# The ssh host's answers: the server is up, and the client is stopped until its run.sh start has been called.
FAKE_SSH = RECORDING_SCRIPT + r"""started="$(dirname "$CALLS")/started"
case "$*" in
  *client/linux/run.sh\ status*) [ -f "$started" ] ;;
  *client/linux/run.sh\ start*) touch "$started" ;;
  *client/linux/run.sh\ health*) echo '{"ok":true}' ;;
  *console-*) echo "[Server thread/INFO]: Done (1.0s)!" ;;
esac
"""
CLIENT_HOST_SITE_ENV = """MC_SERVER_SSH="ssh serverhost"
MC_SERVER_DIR=lamo/server
MC_SERVER_HOST=100.1.2.3
MC_SERVER_PORT=25565
MC_CLIENT_SSH="ssh clienthost"
MC_CLIENT_DIR=lamo/mc
MC_CLIENT_ENV=lamo/env.sh
MC_CLIENT_NODE=129
MC_CLIENT_PORT=8771
"""
CLIENT_RUN_SH = "bash lamo/mc/client/linux/run.sh"


class ClientHostTests(unittest.TestCase):
    """MC_CLIENT_SSH: the client is run.sh in the client host's checkout, and launchd and the guard stay out of it."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name), CLIENT_HOST_SITE_ENV)
        executable(self.checkout.bin / "ssh", FAKE_SSH)
        executable(self.checkout.bin / "python3", FAKE_PLAYER_LIST)

    def client_calls(self) -> list[str]:
        return [call for call in self.checkout.recorded() if call.startswith("ssh clienthost")]

    def test_up_starts_the_client_with_its_set_and_server_address(self):
        self.checkout.mc("up")
        self.assertIn(f"ssh clienthost . lamo/env.sh && {CLIENT_RUN_SH} start --name lamo --port 8771 --node 129 --server 100.1.2.3:25565", self.checkout.recorded())
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith(("launchctl", "pkill"))])

    def test_up_names_the_clients_bridge_and_token_file_not_the_macs(self):
        out = self.checkout.mc("up")
        self.assertIn("up. bridge: 127.0.0.1:8771 on the client host (token: run/client/lamo/bridge-token there)", out)
        self.assertNotIn("8766", out)

    def test_down_stops_the_server_even_when_the_client_host_is_unreachable(self):
        executable(self.checkout.bin / "ssh", RECORDING_SCRIPT + 'case "$1" in clienthost) exit 255 ;; esac\n')
        result = self.checkout.mc_result("down")
        self.assertIn("ssh serverhost bash lamo/server/server/run.sh stop", self.checkout.recorded())
        self.assertIn("down", result.stdout)
        self.assertEqual(result.returncode, 255)

    def test_up_leaves_a_running_client_alone(self):
        self.checkout.mc("up")
        out = self.checkout.mc("up")
        self.assertIn("client already running", out)
        self.assertEqual(len([call for call in self.client_calls() if " start " in call]), 1)

    def test_down_succeeds_when_the_client_and_the_server_stop(self):
        self.assertEqual(self.checkout.mc_result("down").returncode, 0)

    def test_down_stops_the_client_over_ssh_and_never_touches_launchd_or_the_guard(self):
        self.checkout.mc("down")
        self.assertIn(f"ssh clienthost . lamo/env.sh && {CLIENT_RUN_SH} stop --name lamo --port 8771", self.checkout.recorded())
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith("pkill") or "mc.client" in call])

    def test_status_asks_the_client_host_and_has_no_guard_section(self):
        out = self.checkout.mc("status")
        self.assertIn("== client (cage on the client host over ssh)", out)
        self.assertIn(f"ssh clienthost . lamo/env.sh && {CLIENT_RUN_SH} health --name lamo --port 8771", self.checkout.recorded())
        self.assertNotIn("== guard", out)
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith("launchctl")])

    def test_client_log_is_read_on_the_client_host(self):
        self.checkout.mc("logs", "client")
        self.assertIn("ssh clienthost . lamo/env.sh && tail -n 20 lamo/mc/run/client/lamo/client.log", self.checkout.recorded())


FAKE_CLIENT_RUN_SH = r"""#!/bin/sh
echo "client/linux/run.sh $*" >> "$CALLS"
started="$(dirname "$CALLS")/started"
case "$1" in
  status) [ -f "$started" ] ;;
  start) touch "$started" ;;
  stop) rm -f "$started" ;;
  health) echo '{"ok":true}' ;;
esac
"""
SET_B_ENV = """MC_SERVER_HOST=100.1.2.3
MC_SERVER_PORT=25566
MC_RCON_PORT=25576
MC_SERVER_DIR=$SERVER_DIR
MC_PLAYER=lamo_b
MC_CLIENT_PORT=8767
MC_CLIENT_TOKEN_FILE="/t/lamo b.token"
MC_CLIENT_NODE=129
"""
FAKE_RCON = 'shift\necho "rcon LAMO_SET=$LAMO_SET $*" >> "$CALLS"\necho "There are 1 of a max of 20 players online: lamo_b"\n'


class NamedSetTests(unittest.TestCase):
    """--set NAME: run/sets/NAME.env instead of run/site.env, here with the server and the client on this Linux host."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name), "MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=/the/default/set\n")
        self.checkout.uname("Linux")
        (self.checkout.root / "run" / "sets").mkdir()
        (self.checkout.root / "run" / "sets" / "lamo_b.env").write_text(SET_B_ENV.replace("$SERVER_DIR", str(self.checkout.server_dir)))
        executable(self.checkout.root / "client" / "linux" / "run.sh", FAKE_CLIENT_RUN_SH)
        executable(self.checkout.bin / "python3", "#!/bin/sh\n" + FAKE_RCON)

    def calls(self, prefix: str) -> list[str]:
        return [call for call in self.checkout.recorded() if call.startswith(prefix)]

    def test_up_starts_the_sets_client_with_its_player_port_token_node_and_server(self):
        result = self.checkout.mc_result("--set", "lamo_b", "up")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("client/linux/run.sh start --name lamo_b --port 8767 --token-file /t/lamo b.token --node 129 --server 100.1.2.3:25566", self.checkout.recorded())
        self.assertIn(f"SERVER_DIR={self.checkout.server_dir}/server", self.checkout.recorded())
        self.assertNotIn("SERVER_DIR=/the/default/set/server", self.checkout.recorded())
        self.assertFalse(self.calls("launchctl") or self.calls("pkill") or self.calls("ssh"))

    def test_rcon_reads_the_same_set_and_places_its_player(self):
        self.checkout.mc("--set", "lamo_b", "up")
        rcon = self.calls("rcon")
        self.assertTrue(rcon and all(call.startswith("rcon LAMO_SET=lamo_b ") for call in rcon), rcon)
        self.assertIn("rcon LAMO_SET=lamo_b tp lamo_b 900.5 77 101.5 0 5", rcon)

    def test_status_and_health_ask_the_sets_client(self):
        out = self.checkout.mc("--set", "lamo_b", "status")
        self.assertIn("== client (cage on this host)", out)
        self.assertIn("client/linux/run.sh health --name lamo_b --port 8767 --token-file /t/lamo b.token", self.checkout.recorded())
        self.assertNotIn("== guard", out)

    def test_a_set_without_its_file_stops_before_anything_runs(self):
        result = self.checkout.mc_result("--set", "lamo_c", "status")
        self.assertEqual(result.returncode, 2)
        self.assertIn("run/sets/lamo_c.env", result.stderr)
        self.assertEqual(self.checkout.recorded(), [])

    def test_a_set_name_with_a_path_in_it_is_refused(self):
        result = self.checkout.mc_result("--set", "../site", "status")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(self.checkout.recorded(), [])

    def test_lamo_set_in_the_environment_picks_the_set_as_the_flag_does(self):
        out = self.checkout.mc_result("status", lamo_set="lamo_b").stdout
        self.assertIn(f"SERVER_DIR={self.checkout.server_dir}/server", self.checkout.recorded())
        self.assertIn("client/linux/run.sh health --name lamo_b --port 8767 --token-file /t/lamo b.token", self.checkout.recorded())
        self.assertIn("100.1.2.3:25566", out)
        self.assertNotIn("SERVER_DIR=/the/default/set/server", self.checkout.recorded())

    def test_the_flag_wins_over_lamo_set_in_the_environment(self):
        self.checkout.mc_result("--set", "lamo", "status", lamo_set="lamo_b")
        self.assertIn("SERVER_DIR=/the/default/set/server", self.checkout.recorded())
        self.assertIn("client/linux/run.sh health --name lamo --port 8766", self.checkout.recorded())

    def test_restart_client_stops_and_starts_the_sets_client_on_this_host(self):
        (self.checkout.calls.parent / "started").touch()
        result = self.checkout.mc_result("restart-client", lamo_set="lamo_b")
        self.assertEqual(result.returncode, 0, result.stderr)
        restart = self.checkout.recorded()
        self.assertIn("client/linux/run.sh stop --name lamo_b --port 8767 --token-file /t/lamo b.token", restart)
        self.assertIn("client/linux/run.sh start --name lamo_b --port 8767 --token-file /t/lamo b.token --node 129 --server 100.1.2.3:25566", restart)
        self.assertFalse([call for call in restart if call.startswith(("launchctl", "pkill", "ssh"))])

    def test_the_default_set_by_name_is_run_site_env(self):
        self.checkout.mc("--set", "lamo", "status")
        self.assertIn("SERVER_DIR=/the/default/set/server", self.checkout.recorded())
        self.assertIn("client/linux/run.sh health --name lamo --port 8766", self.checkout.recorded())


class LinuxClientTests(unittest.TestCase):
    """On a Linux host without MC_CLIENT_SSH the client is this checkout's client/linux/run.sh, with the token file of the settings."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name), "MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=$SERVER_DIR\nMC_CLIENT_TOKEN_FILE=/t/token\n")
        self.checkout.uname("Linux")
        executable(self.checkout.root / "client" / "linux" / "run.sh", FAKE_CLIENT_RUN_SH)

    def test_status_asks_the_local_launcher_and_has_no_guard_section(self):
        out = self.checkout.mc("status")
        self.assertIn("== client (cage on this host)", out)
        self.assertIn("client/linux/run.sh health --name lamo --port 8766 --token-file /t/token", self.checkout.recorded())
        self.assertNotIn("== guard", out)
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith(("launchctl", "ssh"))])


class LaunchdClientTests(unittest.TestCase):
    """Without MC_CLIENT_SSH the client stays a LaunchAgent on this Mac."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name), "MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=$SERVER_DIR\n")

    def test_status_reads_launchd_and_the_guard(self):
        out = self.checkout.mc("status")
        self.assertIn("== client (launchd)", out)
        self.assertIn("== guard", out)
        self.assertTrue([call for call in self.checkout.recorded() if call.startswith("launchctl print")])

    def test_up_builds_the_plists_before_it_starts_the_server(self):
        executable(self.checkout.bin / "python3", "#!/bin/sh\nexit 1\n")
        result = self.checkout.mc_result("up")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.checkout.recorded(), [f"launchctl print gui/{os.getuid()}/dev.lamo.mc.client"])

    def test_stop_client_boots_out_only_the_client_and_does_not_stop_the_server(self):
        self.checkout.mc("stop-client")
        self.assertIn(f"launchctl bootout gui/{os.getuid()}/dev.lamo.mc.client", self.checkout.recorded())
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith(("pkill", "run.sh", "ssh"))])

    def test_restart_default_client_keeps_kickstart_path(self):
        result = self.checkout.mc_result("restart-client")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.checkout.recorded(), [f"launchctl kickstart -k gui/{os.getuid()}/dev.lamo.mc.client"])

    def test_start_refuses_bound_bridge_without_loading_a_client(self):
        executable(self.checkout.bin / "python3", "#!/bin/sh\nexit 0\n")
        executable(self.checkout.bin / "lsof", RECORDING_SCRIPT + "echo 12345\n")
        executable(self.checkout.bin / "launchctl", RECORDING_SCRIPT + "exit 1\n")
        result = self.checkout.mc_result("start-client")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("BridgePortInUse", result.stderr)
        self.assertIn("12345", result.stderr)
        self.assertFalse([c for c in self.checkout.recorded() if "bootstrap" in c or "kickstart" in c])


class MacClientHostTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name), "MC_SERVER_DIR=$SERVER_DIR\n")
        self.checkout.uname("Linux")
        sets = self.checkout.root / "run/sets"
        sets.mkdir()
        (sets / "lamo_c.env").write_text(
            'MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh mac"\nMC_CLIENT_DIR="/a path/client"\n'
            'MC_PLAYER=lamo_c\nMC_CLIENT_PORT=8771\nMC_SERVER_DIR=' + str(self.checkout.server_dir) + '\n')

    def test_start_and_stop_client_use_the_remote_sets_mac_commands_only(self):
        for verb in ("start-client", "stop-client"):
            result = self.checkout.mc_result("--set", "lamo_c", verb)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f"ssh mac cd /a\\ path/client && bash tools/mc.sh --set lamo_c {verb}", self.checkout.recorded())
        self.assertFalse([call for call in self.checkout.recorded() if call.startswith(("run.sh", "launchctl", "pkill"))])

    def test_status_checks_hp_bridge_and_not_the_linux_launcher(self):
        self.checkout.mc("--set", "lamo_c", "status")
        self.assertTrue(any(c.startswith("curl ") and "127.0.0.1:8771/health" in c for c in self.checkout.recorded()))
        self.assertFalse([call for call in self.checkout.recorded() if "client/linux/run.sh" in call])

    def test_local_named_mac_stop_is_scoped_to_its_launchd_label(self):
        self.checkout.uname("Darwin")
        (self.checkout.root / "run/sets/lamo_c.env").write_text("MC_PLAYER=lamo_c\n")
        result = self.checkout.mc_result("--set", "lamo_c", "stop-client")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.checkout.recorded(), [
            f"launchctl print gui/{os.getuid()}/dev.lamo.mc.lamo_c.client",
            f"launchctl bootout gui/{os.getuid()}/dev.lamo.mc.lamo_c.client"])


    def test_status_detects_missing_hp_tunnel_even_when_mac_is_healthy(self):
        executable(self.checkout.bin / "ssh", RECORDING_SCRIPT + "echo '{\"ok\":true}'\n")
        executable(self.checkout.bin / "curl", RECORDING_SCRIPT + "exit 7\n")
        result = self.checkout.mc_result("--set", "lamo_c", "status")
        self.assertIn("unreachable", result.stdout)
        self.assertTrue(any(c.startswith("curl ") and "127.0.0.1:8771/health" in c for c in self.checkout.recorded()))
        self.assertFalse(any("client-health" in c for c in self.checkout.recorded()))

if __name__ == "__main__":
    unittest.main()
