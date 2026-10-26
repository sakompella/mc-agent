"""client/linux/run.sh: what it refuses before it touches anything, and that stop ends everything a set started.
Runs a copy of the launcher in a temporary checkout. No nix, no cage, no game."""

import fcntl
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
import site_env  # noqa: E402

LINUX = Path(__file__).resolve().parents[1] / "client" / "linux"


class Checkout:
    def __init__(self, directory: Path):
        self.root = directory / "checkout"
        (self.root / "client" / "linux").mkdir(parents=True)
        for script in ("run.sh", "in_cage.sh"):
            shutil.copy(LINUX / script, self.root / "client" / "linux" / script)
        (self.root / "client" / "player_name.txt").write_text("lamo\n")
        self.env = {**os.environ, "LAMO": str(directory / "lamo")}

    def run(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["bash", str(self.root / "client" / "linux" / "run.sh"), *args], env=self.env, capture_output=True, text=True)

    def set_dir(self, name: str) -> Path:
        return self.root / "run" / "client" / name


def session_is_empty(sid: int) -> bool:
    return subprocess.run(["pgrep", "-s", str(sid)], capture_output=True).returncode != 0


def start_session(checkout: Checkout, name: str, *, in_set: bool = True) -> subprocess.Popen:
    """A session leader with a child, as cage is with the game under it. in_set: its environment names the set's directory, as cage's does."""
    set_dir = checkout.set_dir(name)
    set_dir.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "XDG_RUNTIME_DIR": str(set_dir) if in_set else "/run/user/other"}
    leader = subprocess.Popen(["bash", "-c", "sleep 60 & sleep 60"], env=env, start_new_session=True)
    threading.Thread(target=leader.wait, daemon=True).start()  # reap it, as init reaps cage once run.sh has exited
    (set_dir / "run.pid").write_text(f"{leader.pid}\n")
    time.sleep(0.2)
    return leader


def end_session(sid: int) -> None:
    subprocess.run(["pkill", "-KILL", "-s", str(sid)])


@unittest.skipUnless(sys.platform == "linux", "the launcher is for Linux hosts")
class ArgumentTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name))

    def test_start_refuses_bad_sets_and_creates_nothing(self):
        bad = {
            "name too short": ["--name", "ab", "--world", "w"],
            "name with a dash": ["--name", "lamo-a", "--world", "w"],
            "name too long": ["--name", "a" * 17, "--world", "w"],
            "port below 1024": ["--port", "80", "--world", "w"],
            "port not a number": ["--port", "http", "--world", "w"],
            "node is not a render node": ["--node", "0", "--world", "w"],
            "node just below 128": ["--node", "127", "--world", "w"],
            "server and world": ["--server", "h:1", "--world", "w"],
            "server without a port": ["--server", "host", "--world", "w"],
            "neither server nor world": [],
            **{f"bad resolution {value}": ["--world", "w", "--resolution", value] for value in ("0x480", "854x0", "-1x720", "1280X720", "1x2x3", "720", " 854x480")},
            "unknown option": ["--bogus", "x", "--world", "w"],
            "option without a value": ["--world"],
        }
        for label, args in bad.items():
            with self.subTest(label):
                result = self.checkout.run("start", *args)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertFalse((self.checkout.root / "run").exists())

    def test_a_set_without_a_name_is_the_player_in_player_name_txt(self):
        leader = start_session(self.checkout, "lamo")
        self.addCleanup(end_session, leader.pid)
        self.assertEqual(self.checkout.run("status").stdout.strip(), f"running pid {leader.pid}")
        self.assertEqual(self.checkout.run("status", "--name", "lamo_a").stdout.strip(), "stopped")

    def test_start_on_a_running_set_succeeds_and_changes_nothing(self):
        leader = start_session(self.checkout, "lamo_a")
        self.addCleanup(end_session, leader.pid)
        result = self.checkout.run("start", "--name", "lamo_a", "--world", "w")
        self.assertEqual((result.returncode, result.stdout.strip()), (0, f"already running ({leader.pid})"))
        self.assertIsNone(leader.poll())

    def test_a_second_start_of_the_same_set_is_refused_while_the_first_one_starts(self):
        set_dir = self.checkout.set_dir("lamo_a")
        set_dir.mkdir(parents=True)
        with open(set_dir / "start.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = self.checkout.run("start", "--name", "lamo_a", "--world", "w")
        self.assertEqual(result.returncode, 2)
        self.assertIn("another start of lamo_a is running", result.stderr)

    def test_health_without_the_tools_says_to_run_setup(self):
        result = self.checkout.run("health")
        self.assertEqual(result.returncode, 2)
        self.assertIn("run: ", result.stderr)
        self.assertIn(" setup", result.stderr)

    @unittest.skipUnless(Path("/dev/dri/renderD128").is_char_device(), "start requires a render node")
    def test_cage_start_failure_keeps_stdout_and_stderr_in_the_log(self):
        root = self.checkout.root
        tools = Path(self.checkout.env["LAMO"]) / "gcroots/lamo-client/tools/bin"
        tools.mkdir(parents=True)
        fake_bin = root / "bin"
        fake_bin.mkdir()
        for path, body in (
            (fake_bin / "nix", "exit 0"),
            (tools / "cage", "echo Starting cage\necho Cage failed >&2\nexit 1"),
            (root / "client/setup_instances.py", ""),
        ):
            path.write_text("#!/bin/sh\n" + body + "\n")
            path.chmod(0o755)
        (tools / "python3").symlink_to(sys.executable)
        mod = root / "mod/build/libs/lamo-0.1.0.jar"
        mod.parent.mkdir(parents=True)
        mod.touch()
        self.checkout.env["PATH"] = f"{fake_bin}:{os.environ['PATH']}"
        result = self.checkout.run("start", "--world", "w")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("cage.log", result.stderr)
        self.assertFalse((self.checkout.set_dir("lamo") / "run.pid").exists())
        console = (self.checkout.set_dir("lamo") / "cage.log").read_text()
        self.assertIn("Starting cage", console)
        self.assertIn("Cage failed", console)

    def test_cage_uses_the_requested_resolution_and_runs_the_game(self):
        tools = self.checkout.root / "fake-tools"
        (tools / "bin").mkdir(parents=True)
        calls = self.checkout.root / "calls"
        for command in ("wlr-randr", "xdotool"):
            executable = tools / "bin" / command
            executable.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n')
            executable.chmod(0o755)
        log = self.checkout.root / "game.log"
        result = subprocess.run(
            ["bash", str(self.checkout.root / "client/linux/in_cage.sh"), str(log), "echo", "game started"],
            env=self.checkout.env | {"LAMO_TOOLS": str(tools), "LAMO_CLIENT_RESOLUTION": "1920x1080", "CALLS": str(calls)}, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--output HEADLESS-1 --custom-mode 1920x1080", calls.read_text())
        self.assertEqual(log.read_text().strip(), "game started")

    def test_a_relative_token_file_is_made_absolute(self):
        script = self.checkout.root / "client" / "linux" / "run.sh"
        result = subprocess.run(
            ["bash", "-c", f'source <(sed -n "/^parse_set()/,/^}}/p" {script}); ROOT=/r; parse_set --token-file rel/token; echo "$TOKEN_FILE"'],
            env=self.checkout.env, cwd="/tmp", capture_output=True, text=True,
        )
        self.assertEqual(result.stdout.strip(), "/tmp/rel/token", result.stderr)

    def test_the_default_token_path_is_inside_the_set_directory_from_a_symlinked_checkout(self):
        link = self.checkout.root.parent / "link"
        link.symlink_to(self.checkout.root)
        script = self.checkout.root / "client" / "linux" / "run.sh"
        result = subprocess.run(
            ["bash", "-c", f'source <(sed -n "/^parse_set()/,/^}}/p" {script}); ROOT={link}; parse_set --name lamo_a; echo "$SET_DIR"; echo "$TOKEN_FILE"'],
            env=self.checkout.env, capture_output=True, text=True,
        )
        set_dir, token_file = result.stdout.split()
        self.assertEqual(token_file, f"{set_dir}/bridge-token", result.stderr)


SET_B_ENV = """MC_SERVER_HOST=100.1.2.3
MC_SERVER_PORT=25566
MC_PLAYER=lamo_b
MC_CLIENT_PORT=8767
MC_CLIENT_NODE=129
MC_CLIENT_TOKEN_FILE=/t/lamo_b.token
"""


@unittest.skipUnless(sys.platform == "linux", "the launcher is for Linux hosts")
class SetOptionTests(unittest.TestCase):
    """--set NAME: the set's player, port, node, token file and server from its settings file."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name))
        (self.checkout.root / "run" / "sets").mkdir(parents=True)
        (self.checkout.root / "run" / "sets" / "lamo_b.env").write_text(SET_B_ENV)
        (self.checkout.root / "run" / "site.env").write_text("MC_SERVER_HOST=100.9.9.9\n")

    def parsed(self, *args: str, lamo_set: str | None = None) -> subprocess.CompletedProcess:
        script = self.checkout.root / "client" / "linux" / "run.sh"
        functions = f'source <(sed -n "/^die()/p; /^load_set()/,/^}}/p; /^parse_set()/,/^}}/p" {script})'
        env = {k: v for k, v in self.checkout.env.items() if k != "LAMO_SET"} | ({"LAMO_SET": lamo_set} if lamo_set else {})
        return subprocess.run(
            ["bash", "-c", f'{functions}; ROOT={self.checkout.root}; parse_set "$@"; echo "$NAME $PORT $NODE $TOKEN_FILE $SERVER $WORLD"; echo "$RESOLUTION" >&2', "parse", *args],
            env=env, capture_output=True, text=True,
        )

    def test_resolution_defaults_to_854x480_and_the_flag_overrides_the_set(self):
        self.assertEqual(self.parsed().stderr.strip(), "854x480")
        settings = self.checkout.root / "run" / "sets" / "lamo_b.env"
        settings.write_text(SET_B_ENV + "MC_CLIENT_RESOLUTION=1280x720\n")
        self.assertEqual(self.parsed("--set", "lamo_b").stderr.strip(), "1280x720")
        for args in (("--set", "lamo_b", "--resolution", "1920x1080"), ("--resolution", "1920x1080", "--set", "lamo_b")):
            result = self.parsed(*args)
            self.assertEqual((result.returncode, result.stderr.strip()), (0, "1920x1080"))

    def test_a_set_gives_its_player_port_node_token_and_server(self):
        self.assertEqual(self.parsed("--set", "lamo_b").stdout.split(), ["lamo_b", "8767", "129", "/t/lamo_b.token", "100.1.2.3:25566"])

    def test_lamo_set_in_the_environment_picks_the_set_as_the_flag_does(self):
        self.assertEqual(self.parsed(lamo_set="lamo_b").stdout.split(), ["lamo_b", "8767", "129", "/t/lamo_b.token", "100.1.2.3:25566"])

    def test_the_flag_wins_over_lamo_set_in_the_environment(self):
        self.assertEqual(self.parsed("--set", "lamo", lamo_set="lamo_b").stdout.split()[:3], ["lamo", "8766", "128"])

    def test_options_override_the_set_wherever_they_stand_and_a_world_replaces_its_server(self):
        for args in (["--set", "lamo_b", "--port", "9000", "--world", "w"], ["--port", "9000", "--world", "w", "--set", "lamo_b"]):
            with self.subTest(args):
                self.assertEqual(self.parsed(*args).stdout.split()[1:], ["9000", "129", "/t/lamo_b.token", "w"])

    def test_the_default_set_is_run_site_env_with_the_launchers_defaults(self):
        name, port, node, token, server = self.parsed("--set", "lamo").stdout.split()
        self.assertEqual((name, port, node, server), ("lamo", "8766", "128", "100.9.9.9:25565"))
        self.assertEqual(token, str(self.checkout.root / "run" / "bridge-token"))

    def test_the_launcher_and_the_readers_take_the_default_sets_token_from_the_same_file(self):
        for site_env_text in ("MC_SERVER_HOST=100.9.9.9\n", f"MC_CLIENT_TOKEN_FILE={self.checkout.root}/elsewhere\n"):
            with self.subTest(site_env_text):
                (self.checkout.root / "run" / "site.env").write_text(site_env_text)
                launcher_token = self.parsed("--set", "lamo").stdout.split()[3]
                with mock.patch.object(site_env, "SITE_ENV", self.checkout.root / "run" / "site.env"), mock.patch.object(site_env, "ROOT", self.checkout.root):
                    reader_token = site_env.named("lamo").bridge_token_file
                self.assertEqual(launcher_token, str(reader_token))

    def test_a_set_without_a_file_or_with_a_path_for_a_name_is_refused(self):
        for name in ("lamo_c", "../sets/lamo_b"):
            with self.subTest(name):
                result = self.checkout.run("status", "--set", name)
                self.assertEqual(result.returncode, 2, result.stderr)

    def test_status_of_a_set_follows_its_players_directory(self):
        leader = start_session(self.checkout, "lamo_b")
        self.addCleanup(end_session, leader.pid)
        self.assertEqual(self.checkout.run("status", "--set", "lamo_b").stdout.strip(), f"running pid {leader.pid}")
        self.assertEqual(self.checkout.run("status").stdout.strip(), "stopped")


@unittest.skipUnless(sys.platform == "linux", "the launcher is for Linux hosts")
class StopTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Checkout(Path(directory.name))

    def start_fake_set(self, name: str, *, in_set: bool = True) -> subprocess.Popen:
        leader = start_session(self.checkout, name, in_set=in_set)
        self.addCleanup(end_session, leader.pid)
        return leader

    def test_status_follows_the_pid_file(self):
        leader = self.start_fake_set("lamo_a")
        self.assertEqual(self.checkout.run("status", "--name", "lamo_a").stdout.strip(), f"running pid {leader.pid}")
        self.checkout.run("stop", "--name", "lamo_a")
        self.assertEqual(self.checkout.run("status", "--name", "lamo_a").returncode, 1)

    def test_stop_ends_the_whole_session_and_removes_the_pid_file(self):
        leader = self.start_fake_set("lamo_a")
        result = self.checkout.run("stop", "--name", "lamo_a")
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "stopped"))
        self.assertTrue(session_is_empty(leader.pid))
        self.assertFalse((self.checkout.set_dir("lamo_a") / "run.pid").exists())

    def test_stop_leaves_other_sets_running(self):
        _, b = self.start_fake_set("lamo_a"), self.start_fake_set("lamo_b")
        self.checkout.run("stop", "--name", "lamo_a")
        self.assertIsNone(b.poll())
        self.assertFalse(session_is_empty(b.pid))

    def test_stop_with_a_stale_pid_file_leaves_the_unrelated_session_alone(self):
        stranger = self.start_fake_set("lamo_a", in_set=False)
        result = self.checkout.run("stop", "--name", "lamo_a")
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "not running"))
        self.assertIsNone(stranger.poll())
        self.assertFalse(session_is_empty(stranger.pid))
        self.assertFalse((self.checkout.set_dir("lamo_a") / "run.pid").exists())

    def test_status_and_start_do_not_take_a_stranger_for_the_set(self):
        self.start_fake_set("lamo_a", in_set=False)
        self.assertEqual(self.checkout.run("status", "--name", "lamo_a").stdout.strip(), "stopped")
        self.assertNotIn("already running", self.checkout.run("start", "--name", "lamo_a", "--world", "w").stdout)

    def test_stop_ends_the_members_left_after_cage_died(self):
        leader = self.start_fake_set("lamo_a")
        leader.kill()
        leader.wait()
        time.sleep(0.2)
        self.assertFalse(session_is_empty(leader.pid))
        self.assertIn("still has processes", self.checkout.run("status", "--name", "lamo_a").stdout)
        self.assertEqual(self.checkout.run("start", "--name", "lamo_a", "--world", "w").returncode, 2)
        result = self.checkout.run("stop", "--name", "lamo_a")
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "stopped"))
        self.assertTrue(session_is_empty(leader.pid))

    def test_status_and_stop_of_a_set_that_never_started_print_no_errors(self):
        status = self.checkout.run("status", "--name", "lamo_a")
        self.assertEqual((status.returncode, status.stdout.strip(), status.stderr), (1, "stopped", ""))
        stop = self.checkout.run("stop", "--name", "lamo_a")
        self.assertEqual((stop.returncode, stop.stdout.strip(), stop.stderr), (0, "not running", ""))

    def test_stop_without_a_running_set_is_fine(self):
        result = self.checkout.run("stop", "--name", "lamo_a")
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "not running"))


if __name__ == "__main__":
    unittest.main()
