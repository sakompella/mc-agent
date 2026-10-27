"""One command makes a server directory from git plus run/site.env. These tests run the real server/setup_server.py,
server/run.sh setup and tools/mc.sh sync-server against temporary directories, with fake curl, uname, sha256 tools, gradlew,
and ssh. No Java starts, no network, and nothing in this checkout's server/ is written."""

import contextlib
import importlib.util
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SITE = {"MC_SERVER_HOST": "127.0.0.1", "MC_SERVER_PORT": "25566", "MC_RCON_PORT": "25576", "MC_RCON_PASSWORD": "s3cret-for-tests"}
BLUEMAP_SHA256 = re.search(r"^BLUEMAP_SHA256=(\w+)", (REPO / "server" / "run.sh").read_text(), re.M).group(1)
PINNED_SHA256 = re.search(r"^PAPER_SHA256=(\w+)", (REPO / "server" / "run.sh").read_text(), re.M).group(1)

COREPROTECT_SHA256 = "a2acef7c06ef201355cef07d591a6055dfed358ad768faaaaaf4e276865ecc97"

spec = importlib.util.spec_from_file_location("setup_server", REPO / "server" / "setup_server.py")
setup_server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup_server)


def executable(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)


class SetupServerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name) / "new" / "server"

    def test_secrets_come_from_the_values_and_a_missing_one_stops_setup(self):
        setup_server.setup(self.dir, SITE)
        self.assertIn(f"rcon.password={SITE['MC_RCON_PASSWORD']}", (self.dir / "server.properties").read_text())
        self.assertEqual(stat.S_IMODE((self.dir / "server.properties").stat().st_mode), 0o600)
        without_password = {k: v for k, v in SITE.items() if k != "MC_RCON_PASSWORD"}
        with self.assertRaisesRegex(SystemExit, "MC_RCON_PASSWORD"):
            setup_server.setup(self.dir / "other", without_password)
        self.assertFalse((self.dir / "other").exists())

    def test_every_key_the_template_needs_is_in_the_site_env_example(self):
        needed = set(re.findall(r"\$\{(\w+)\}", (REPO / "server" / "server.properties.template").read_text()))
        example = (REPO / "run" / "site.env.example").read_text()
        self.assertEqual(needed, {key for key in needed if re.search(rf"^{key}=", example, re.M)})

    def test_a_second_run_changes_nothing_even_after_paper_expands_server_properties(self):
        self.assertIn("server.properties", setup_server.setup(self.dir, SITE))
        with (self.dir / "server.properties").open("a") as expanded:
            expanded.write("difficulty=easy\nmax-tick-time=60000\n")
        self.assertEqual(setup_server.setup(self.dir, SITE), [])
        (self.dir / "server.properties").chmod(0o644)
        self.assertEqual(setup_server.setup(self.dir, {**SITE, "MC_SERVER_PORT": "25570"}), ["server.properties", "plugins/BlueMap/webserver.conf"])
        self.assertEqual(stat.S_IMODE((self.dir / "server.properties").stat().st_mode), 0o600)

    def test_values_java_properties_would_read_back_differently_are_escaped_and_stay_stable(self):
        for password in ("a:b", "k=v", "#hash", "bang!", "back\\slash", " leading", r"fd7a:115c::1\x"):
            with self.subTest(password=password):
                site = {**SITE, "MC_RCON_PASSWORD": password}
                server = self.dir / re.sub(r"\W", "_", password)
                setup_server.setup(server, site)
                stored = re.search(r"^rcon.password=(.*)$", (server / "server.properties").read_text(), re.M).group(1)
                self.assertEqual(re.sub(r"\\(.)", r"\1", stored), password)  # what java.util.Properties.load makes of it
                self.assertEqual(setup_server.setup(server, site), [])

    def test_tracked_config_lands_in_the_server_directory(self):
        setup_server.setup(self.dir, SITE)
        tracked_for = {
            "spigot.yml": "spigot.yml",
            "eula.txt": "eula.txt",
            "config/paper-global.yml": "config/paper-global.yml",
            "plugins/spark/config.json": "plugin-config/spark/config.json",
            "plugins/bStats/config.yml": "plugin-config/bStats/config.yml",
            "plugins/CoreProtect/config.yml": "plugin-config/CoreProtect/config.yml",
        }
        for installed, tracked in tracked_for.items():
            self.assertEqual((self.dir / installed).read_bytes(), (REPO / "server" / tracked).read_bytes(), installed)

    def test_whitelist_gets_the_tracked_names_and_keeps_entries_added_later(self):
        self.dir.mkdir(parents=True)
        added_over_rcon = {"uuid": setup_server.offline_uuid("tb_alpha"), "name": "tb_alpha"}
        (self.dir / "whitelist.json").write_text(json.dumps([added_over_rcon]))
        setup_server.setup(self.dir, SITE)
        entries = json.loads((self.dir / "whitelist.json").read_text())
        self.assertEqual(entries[0], added_over_rcon)
        self.assertEqual({e["name"] for e in entries}, {"tb_alpha", *(REPO / "server" / "whitelist.txt").read_text().split()})

    def test_whitelist_holds_a_named_sets_player(self):
        setup_server.setup(self.dir, {**SITE, "MC_PLAYER": "lamo_b"})
        entries = json.loads((self.dir / "whitelist.json").read_text())
        self.assertIn({"uuid": setup_server.offline_uuid("lamo_b"), "name": "lamo_b"}, entries)

    def test_bluemap_uses_each_sets_address_and_port_and_is_idempotent(self):
        for host, game_port, map_port in (("127.0.0.1", "25565", "8100"), ("100.64.0.7", "25566", "8101")):
            site = {**SITE, "MC_SERVER_HOST": host, "MC_SERVER_PORT": game_port}
            target = self.dir / game_port
            setup_server.setup(target, site)
            conf = (target / "plugins/BlueMap/webserver.conf").read_text()
            self.assertIn(f'ip: "{host}"', conf)
            self.assertIn(f"port: {map_port}", conf)
            self.assertFalse((target / "plugins/BlueMap/webserver.conf.template").exists())
            self.assertEqual(setup_server.setup(target, site), [])
            setup_server.setup(target, {**site, "MC_BLUEMAP_PORT": "8200"})
            self.assertIn("port: 8200", (target / "plugins/BlueMap/webserver.conf").read_text())

    def test_bluemap_lists_a_map_only_once_its_world_folder_exists_and_drops_it_if_the_folder_is_gone(self):
        task = self.dir / "plugins/BlueMap/maps/task.conf"
        (self.dir / "world").mkdir(parents=True)
        setup_server.setup(self.dir, SITE)
        self.assertTrue((self.dir / "plugins/BlueMap/maps/arena.conf").exists())
        self.assertFalse(task.exists())
        (self.dir / "bench_task").mkdir()
        self.assertEqual(setup_server.setup(self.dir, SITE), ["plugins/BlueMap/maps/task.conf"])
        self.assertEqual(task.read_bytes(), (REPO / "server/plugin-config/BlueMap/maps/task.conf").read_bytes())
        (self.dir / "bench_task").rmdir()
        self.assertEqual(setup_server.setup(self.dir, SITE), ["plugins/BlueMap/maps/task.conf"])
        self.assertFalse(task.exists())
        self.assertEqual(setup_server.setup(self.dir, SITE), [])

    def test_bluemap_refuses_public_lan_and_wildcard_listeners(self):
        for host in ("0.0.0.0", "::", "192.168.1.2", "8.8.8.8"):
            with self.subTest(host=host), self.assertRaisesRegex(SystemExit, "loopback or tailnet"):
                setup_server.setup(self.dir, {**SITE, "MC_SERVER_HOST": host})
        self.assertFalse(self.dir.exists())

    def test_offline_uuid_is_the_one_an_offline_mode_server_gave_lamo(self):
        self.assertEqual(setup_server.offline_uuid("lamo"), "08e4f26f-39ff-30f5-96cd-61e3fc6a3949")


class RunShCase(unittest.TestCase):
    """server/run.sh on a stand-in for each OS and a fake curl: the branch decides which sha256 tool checks the jar."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tmp = Path(directory.name)
        self.calls = self.tmp / "calls.log"
        self.calls.touch()
        self.bin = self.tmp / "bin"
        executable(self.bin / "curl", '#!/bin/sh\necho "curl $*" >> "$CALLS"\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo jar > "$2"; shift; done\n')
        # nix ... build --out-link LINK REF: LINK/bin holds the programs in tools/, so no real Nix build runs
        self.tools = self.tmp / "tools"
        self.tools.mkdir()
        (self.tools / "python3").symlink_to(sys.executable)
        executable(self.bin / "nix", f'#!/bin/sh\necho "nix $*" >> "$CALLS"\nwhile [ $# -gt 0 ]; do [ "$1" = --out-link ] && link=$2; shift; done\nmkdir -p "$link" && ln -sfn {shlex.quote(str(self.tools))} "$link/bin"\n')

    def fake_os(self, name: str, jar_sha256: str = PINNED_SHA256) -> None:
        executable(self.bin / "uname", f"#!/bin/sh\necho {name}\n")
        for tool in ("sha256sum", "shasum"):
            coreprotect_sha = COREPROTECT_SHA256 if jar_sha256 == PINNED_SHA256 else jar_sha256
            executable(self.bin / tool, f'#!/bin/sh\necho "{tool}" >> "$CALLS"\ncase "$*" in *CoreProtect*) echo "{coreprotect_sha}  $*" ;; *bluemap*) echo "{BLUEMAP_SHA256 if jar_sha256 == PINNED_SHA256 else jar_sha256}  $*" ;; *) echo "{jar_sha256}  $*" ;; esac\n')

    def env(self, **extra: str) -> dict[str, str]:
        return {**os.environ, **SITE, "PATH": f"{self.bin}:{os.environ['PATH']}", "CALLS": str(self.calls), "SERVER_DIR": str(self.tmp / "server"), **extra}


class RunShSetupTests(RunShCase):
    def setup(self, directory: Path | None = None) -> subprocess.CompletedProcess:
        env = self.env(SERVER_DIR=str(directory or self.tmp / "server"))
        return subprocess.run(["bash", str(REPO / "server" / "run.sh"), "setup"], env=env, capture_output=True, text=True)

    def test_linux_branch_checks_the_jar_with_sha256sum(self):
        self.fake_os("Linux")
        done = self.setup()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual({call for call in self.calls.read_text().split() if call.startswith("sha")}, {"sha256sum"})
        self.assertTrue((self.tmp / "server" / "paper-1.21.11-132.jar").exists())
        self.assertTrue((self.tmp / "server/plugins/CoreProtect-CE-24.1.jar").exists())
        self.assertIn("level-seed=424242", (self.tmp / "server" / "server.properties").read_text())

    def test_linux_with_nix_renders_the_config_with_python_from_the_pinned_nixpkgs(self):
        self.fake_os("Linux")
        self.assertEqual(self.setup().returncode, 0)
        pinned = re.search(r"^NIXPKGS=(\S+)", (REPO / "server" / "run.sh").read_text(), re.M).group(1)
        self.assertIn(f"build --out-link .nix/python3 {pinned}#python3", self.calls.read_text())
        self.assertTrue((self.tmp / "server" / ".nix" / "python3").is_dir())

    def test_linux_without_nix_renders_the_config_with_python3_from_path(self):
        self.fake_os("Linux")
        (self.bin / "nix").unlink()
        system = self.tmp / "system"  # a PATH without the real nix this machine may have
        system.mkdir()
        for tool in ("dirname", "mkdir", "cut", "rm", "mv"):
            (system / tool).symlink_to(shutil.which(tool))
        (system / "python3").symlink_to(sys.executable)
        done = subprocess.run([shutil.which("bash"), str(REPO / "server" / "run.sh"), "setup"], env=self.env(PATH=f"{self.bin}:{system}"), capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("level-seed=424242", (self.tmp / "server" / "server.properties").read_text())
        self.assertNotIn("nix", self.calls.read_text())

    def test_mac_branch_checks_the_jar_with_shasum(self):
        self.fake_os("Darwin")
        self.assertEqual(self.setup().returncode, 0)
        self.assertEqual({call for call in self.calls.read_text().split() if call.startswith("sha")}, {"shasum"})

    def test_a_jar_with_the_wrong_hash_is_refused_and_removed(self):
        self.fake_os("Linux", jar_sha256="0" * 64)
        done = self.setup()
        self.assertEqual(done.returncode, 3)
        self.assertFalse(list((self.tmp / "server").glob("*.jar")))

    def test_coreprotect_wrong_hash_is_refused_without_replacing_installed_jar(self):
        self.fake_os("Linux")
        self.assertEqual(self.setup().returncode, 0)
        jar = self.tmp / "server/plugins/CoreProtect-CE-24.1.jar"
        jar.write_bytes(b"previous")
        for tool in ("sha256sum", "shasum"):
            executable(self.bin / tool, f'#!/bin/sh\ncase "$*" in *CoreProtect*) echo bad ;; *) echo "{PINNED_SHA256}" ;; esac\n')
        done = self.setup()
        self.assertEqual(done.returncode, 3)
        self.assertIn("CoreProtect sha256 mismatch", done.stderr)
        self.assertEqual(jar.read_bytes(), b"previous")
        self.assertFalse(jar.with_suffix(".jar.new").exists())

    def test_bluemap_wrong_hash_keeps_the_installed_jar(self):
        self.fake_os("Linux")
        self.assertEqual(self.setup().returncode, 0)
        jar = self.tmp / "server/plugins/bluemap-5.16-paper.jar"
        jar.write_bytes(b"previous")
        for tool in ("sha256sum", "shasum"):
            executable(self.bin / tool, f'#!/bin/sh\ncase "$*" in *bluemap*) echo bad ;; *CoreProtect*) echo "{COREPROTECT_SHA256}" ;; *) echo "{PINNED_SHA256}" ;; esac\n')
        done = self.setup()
        self.assertEqual(done.returncode, 3)
        self.assertIn("bluemap sha256 mismatch", done.stderr)
        self.assertEqual(jar.read_bytes(), b"previous")
        self.assertFalse(jar.with_suffix(".jar.new").exists())

    def test_setup_twice_downloads_the_jar_once(self):
        self.fake_os("Linux")
        self.setup()
        self.setup()
        self.assertEqual(len([c for c in self.calls.read_text().splitlines() if c.startswith("curl")]), 3)


class RunShStartTests(RunShCase):
    """server/run.sh start with a fake java in JAVA_HOME, so no Minecraft server runs."""

    def setUp(self):
        super().setUp()
        self.fake_os("Linux")
        self.java_args = self.tmp / "java-args"
        executable(self.tmp / "jdk" / "bin" / "java", f'#!/bin/sh\nprintf "%s\\n" "$@" > {self.java_args}\nexec sleep 300\n')

    def start(self, after_exit=lambda caller_pgid: None, java_home: bool = True, fresh: bool = False) -> subprocess.CompletedProcess:
        """run.sh start as the last command of a caller with its own process group; after_exit gets that group's id."""
        env = self.env(JAVA_HOME=str(self.tmp / "jdk")) if java_home else {k: v for k, v in self.env().items() if k != "JAVA_HOME"}
        caller = subprocess.Popen(["bash", str(REPO / "server" / "run.sh"), "start", *(["--fresh"] if fresh else [])], env=env, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, err = caller.communicate()
        after_exit(caller.pid)
        return subprocess.CompletedProcess(caller.args, caller.returncode, out, err)

    @staticmethod
    def kill_group(pgid: int) -> None:
        with contextlib.suppress(ProcessLookupError):  # nothing is left in the group when the server has detached
            os.killpg(pgid, signal.SIGKILL)

    def wait_for(self, path: Path) -> bool:
        for _ in range(100):
            if path.exists():
                return True
            time.sleep(0.05)
        return False

    def stop_server(self):
        pidfile = self.tmp / "server" / "run.pid"
        if pidfile.exists():
            with contextlib.suppress(ProcessLookupError):
                os.kill(int(pidfile.read_text()), signal.SIGKILL)

    def test_map_reset_archives_sqlite_and_sidecars_but_restart_keeps_them(self):
        for fresh, existing_world in ((False, True), (True, True), (False, False)):
            with self.subTest(fresh=fresh, existing_world=existing_world):
                server = self.tmp / "server"
                shutil.rmtree(server, ignore_errors=True)
                coreprotect = server / "plugins/CoreProtect"
                coreprotect.mkdir(parents=True)
                original = {name: name.encode() for name in ("database.db", "database.db-wal", "database.db-shm")}
                for name, data in original.items():
                    (coreprotect / name).write_bytes(data)
                if existing_world:
                    (server / "world").mkdir()
                    (server / "world/level.dat").touch()
                try:
                    started = self.start(fresh=fresh)
                    self.assertEqual(started.returncode, 0, started.stderr)
                    archived = list((coreprotect / "archive").glob("*"))
                    reset = fresh or not existing_world
                    self.assertEqual(len(archived), int(reset))
                    location = archived[0] if reset else coreprotect
                    self.assertEqual({name: (location / name).read_bytes() for name in original}, original)
                    self.assertEqual((coreprotect / "database.db").exists(), not reset)
                finally:
                    self.stop_server()

    def test_java_runs_without_jline_so_end_of_file_on_stdin_does_not_loop_the_prompt(self):
        self.addCleanup(self.stop_server)
        self.assertEqual(self.start().returncode, 0)
        self.assertTrue(self.wait_for(self.java_args))
        args = self.java_args.read_text().split()
        self.assertIn("-Dterminal.jline=false", args)
        self.assertEqual(args[args.index("-jar") + 1], "paper-1.21.11-132.jar")

    def test_the_server_survives_its_caller_killing_the_caller_s_process_group_right_after_start(self):
        self.addCleanup(self.stop_server)
        started = self.start(after_exit=self.kill_group)
        self.assertEqual(started.returncode, 0, started.stderr)
        self.assertTrue(self.wait_for(self.java_args))
        os.kill(int((self.tmp / "server" / "run.pid").read_text()), 0)

    def test_without_java_home_linux_runs_java_from_the_pinned_nixpkgs(self):
        self.addCleanup(self.stop_server)
        (self.tools / "java").symlink_to(self.tmp / "jdk" / "bin" / "java")
        started = self.start(java_home=False)
        self.assertEqual(started.returncode, 0, started.stderr)
        self.assertTrue(self.wait_for(self.java_args))
        self.assertIn("build --out-link .nix/jdk21_headless", self.calls.read_text())

    def test_a_server_that_dies_at_launch_fails_start_and_leaves_no_pid_file(self):
        executable(self.tmp / "jdk" / "bin" / "java", "#!/bin/sh\necho Starting JVM\necho Unrecognized option >&2\nexit 1\n")
        started = self.start()
        self.assertEqual(started.returncode, 1)
        self.assertIn("console-paper.log", started.stderr)
        self.assertFalse((self.tmp / "server" / "run.pid").exists())
        console = (self.tmp / "server" / "logs" / "console-paper.log").read_text()
        self.assertIn("Starting JVM", console)
        self.assertIn("Unrecognized option", console)


class RunShStopTests(unittest.TestCase):
    def test_stop_sends_sigterm_to_the_pid_in_the_server_directory_and_waits_for_it(self):
        with tempfile.TemporaryDirectory() as directory:
            server = Path(directory)
            # a stand-in for Paper: it records SIGTERM, as a save-and-stop handler would, and it is nobody's child, so it is gone once it exits
            script = f'trap "touch {server}/got-sigterm; exit 0" TERM; touch {server}/ready; while :; do sleep 0.1; done'
            subprocess.run(["sh", "-c", f"(sh -c '{script}' </dev/null >/dev/null 2>&1 & echo $! > {server}/run.pid)"], check=True)
            for _ in range(100):
                if (server / "ready").exists():
                    break
                time.sleep(0.05)
            done = subprocess.run(["bash", str(REPO / "server" / "run.sh"), "stop"], env={**os.environ, "SERVER_DIR": directory}, capture_output=True, text=True)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertTrue((server / "got-sigterm").exists())
            self.assertFalse((server / "run.pid").exists())


class SyncServerTests(unittest.TestCase):
    """tools/mc.sh sync-server in a temporary git checkout (real scripts, fake gradlew and curl), for the local setup and, through a
    fake ssh that runs the command in a stand-in server home directory, for the remote setup."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        tmp = Path(directory.name)
        self.root, self.home, self.bin, self.calls = tmp / "checkout", tmp / "serverhome", tmp / "bin", tmp / "calls.log"
        self.calls.touch()
        self.home.mkdir()
        tracked = subprocess.run(["git", "ls-files", "-z", "server"], cwd=REPO, capture_output=True, text=True, check=True).stdout.split("\0")
        for name in filter(None, tracked):  # only tracked files: a real checkout's server/ also holds a world, logs and server.properties
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(REPO / name, self.root / name)
        for name in ("tools/site_env.py", "tools/rcon.py", "tools/mc.sh"):
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(REPO / name, self.root / name)
        (self.root / "client").mkdir()
        (self.root / "client" / "player_name.txt").write_text("lamo\n")
        executable(self.root / "server-plugin" / "lamo-telemetry" / "gradlew", "#!/bin/sh\nmkdir -p build/libs && echo plugin-jar > build/libs/lamo-telemetry.jar\n")
        subprocess.run("git init -q && git add -A", cwd=self.root, shell=True, check=True)
        executable(self.bin / "curl", '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo jar > "$2"; shift; done\n')
        for tool in ("sha256sum", "shasum"):  # the pinned jar's hash for the jar, the real tool for the plugin
            real = shutil.which(tool)
            executable(self.bin / tool, f'#!/bin/sh\ncase "$*" in *paper-1.21.11*) echo "{PINNED_SHA256}  $*" ;; *CoreProtect*) echo "{COREPROTECT_SHA256}  $*" ;; *bluemap*) echo "{BLUEMAP_SHA256}  $*" ;; *) exec {real or "false"} "$@" ;; esac\n')
        executable(self.bin / "ssh", f'#!/bin/sh\necho "ssh $*" >> "$CALLS"\nshift\ncd "{self.home}" && exec bash -c "$*"\n')

    def mc(self, *args: str, site_env: str = "") -> subprocess.CompletedProcess:
        (self.root / "run").mkdir(exist_ok=True)
        (self.root / "run" / "site.env").write_text(site_env)
        env = {k: v for k, v in os.environ.items() if not k.startswith("MC_")}
        env |= {"PATH": f"{self.bin}:{os.environ['PATH']}", "CALLS": str(self.calls), "HOME": str(self.root.parent)}
        return subprocess.run(["bash", str(self.root / "tools" / "mc.sh"), *args], env=env, capture_output=True, text=True)

    def local_site_env(self, server_dir: Path) -> str:
        return "".join(f"{k}={v}\n" for k, v in SITE.items()) + f"MC_SERVER_DIR={server_dir}\n"

    def test_local_sync_server_builds_the_given_directory(self):
        target = self.root.parent / "scratch dir" / "server"
        done = self.mc("sync-server", str(target), site_env=self.local_site_env(self.root))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual((target / "plugins" / "lamo-telemetry.jar").read_text(), "plugin-jar\n")
        self.assertEqual((target / "plugins" / "LamoTelemetry" / "player_name.txt").read_text(), "lamo\n")
        self.assertIn("rcon.port=25576", (target / "server.properties").read_text())
        self.assertFalse((self.root / "server" / "server.properties").exists())

    def test_local_sync_server_defaults_to_the_server_directory_of_mc_server_dir(self):
        elsewhere = self.root.parent / "elsewhere"
        self.assertEqual(self.mc("sync-server", site_env=self.local_site_env(elsewhere)).returncode, 0)
        self.assertTrue((elsewhere / "server" / "server.properties").exists())

    def test_run_sh_setup_takes_ports_and_password_from_the_environment_over_site_env(self):
        (self.root / "run").mkdir()
        (self.root / "run" / "site.env").write_text("".join(f"{k}={v}\n" for k, v in SITE.items()))
        second = self.root.parent / "second"
        override = {"MC_SERVER_PORT": "25666", "MC_RCON_PORT": "25676", "MC_RCON_PASSWORD": "other-secret"}
        env = {k: v for k, v in os.environ.items() if not k.startswith("MC_")} | override | {"PATH": f"{self.bin}:{os.environ['PATH']}", "SERVER_DIR": str(second)}
        done = subprocess.run(["bash", str(self.root / "server" / "run.sh"), "setup"], env=env, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        written = (second / "server.properties").read_text()
        for line in ("server-port=25666", "rcon.port=25676", "rcon.password=other-secret", f"server-ip={SITE['MC_SERVER_HOST']}"):
            self.assertIn(line, written)

    def test_ssh_sync_server_refuses_a_directory_the_server_does_not_run(self):
        site_env = "".join(f"{k}={v}\n" for k, v in SITE.items()) + 'MC_SERVER_SSH="ssh user@host"\nMC_SERVER_DIR=mc-server\n'
        done = self.mc("sync-server", "/tmp/elsewhere", site_env=site_env)
        self.assertEqual(done.returncode, 2)
        self.assertIn("over ssh the server directory is mc-server/server", done.stderr)
        self.assertEqual(self.calls.read_text(), "")

    def test_ssh_sync_server_copies_the_tracked_files_and_runs_setup_there(self):
        site_env = "".join(f"{k}={v}\n" for k, v in SITE.items()) + 'MC_SERVER_SSH="ssh user@host"\nMC_SERVER_DIR=mc-server\n'
        done = self.mc("sync-server", site_env=site_env)
        self.assertEqual(done.returncode, 0, done.stderr)
        server = self.home / "mc-server"
        self.assertTrue(os.access(server / "server" / "run.sh", os.X_OK))
        self.assertTrue((server / "tools" / "site_env.py").exists())
        self.assertTrue((server / "server/plugins/CoreProtect-CE-24.1.jar").exists())
        self.assertEqual(stat.S_IMODE((server / "run" / "site.env").stat().st_mode), 0o600)
        self.assertEqual(set(re.findall(r"^(\w+)=", (server / "run" / "site.env").read_text(), re.M)), set(SITE))
        self.assertIn(f"rcon.password={SITE['MC_RCON_PASSWORD']}", (server / "server" / "server.properties").read_text())
        self.assertEqual((server / "server" / "plugins" / "lamo-telemetry.jar").read_text(), "plugin-jar\n")
        self.assertFalse((self.home / ".config").exists())

    def test_sync_server_of_a_named_set_builds_its_server_from_its_own_file(self):
        set_dir = self.root.parent / "server-b"
        (self.root / "run" / "sets").mkdir(parents=True)
        set_site = {**SITE, "MC_SERVER_PORT": "25666", "MC_RCON_PORT": "25676", "MC_RCON_PASSWORD": "set-b-secret"}
        (self.root / "run" / "sets" / "lamo_b.env").write_text("".join(f"{k}={v}\n" for k, v in set_site.items()) + f"MC_SERVER_DIR={set_dir}\nMC_PLAYER=lamo_b\n")
        done = self.mc("--set", "lamo_b", "sync-server", site_env=self.local_site_env(self.root))
        self.assertEqual(done.returncode, 0, done.stderr)
        written = (set_dir / "server" / "server.properties").read_text()
        for line in ("server-port=25666", "rcon.port=25676", "rcon.password=set-b-secret"):
            self.assertIn(line, written)
        self.assertIn("lamo_b", {entry["name"] for entry in json.loads((set_dir / "server" / "whitelist.json").read_text())})
        self.assertEqual((set_dir / "server" / "plugins" / "LamoTelemetry" / "player_name.txt").read_text(), "lamo_b\n")
        self.assertFalse((self.root / "server" / "server.properties").exists())

if __name__ == "__main__":
    unittest.main()
