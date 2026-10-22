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
