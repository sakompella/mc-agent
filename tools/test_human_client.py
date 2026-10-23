"""The human launcher uses a separate visible instance and no bridge."""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

CLIENT = Path(__file__).resolve().parents[1] / "client"
sys.path.insert(0, str(CLIENT))
import human
import make_launch_cmd as launch


class HumanClientTest(unittest.TestCase):
    def test_prepare_keeps_human_options_and_rejects_bridge(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, instance = root / "source", root / "instance"
            source.mkdir()
            (source / "mods.json").write_text(json.dumps({"sodium": {
                "file": "sodium.jar", "sha512": hashlib.sha512(b"sodium").hexdigest(),
            }}))
            (source / "options.template.txt").write_text((CLIENT / "options.template.txt").read_text())
            (instance / "mods").mkdir(parents=True)
            (instance / "mods/sodium.jar").write_bytes(b"sodium")
            with patch.object(launch, "CLIENT", source):
                human.prepare(instance)
                options = dict(line.split(":", 1) for line in (instance / "options.txt").read_text().splitlines())
                self.assertEqual(options["fov"], "0.5")
                self.assertEqual(options["renderDistance"], "6")
                (instance / "options.txt").write_text("human changes")
                human.prepare(instance)
                self.assertEqual((instance / "options.txt").read_text(), "human changes")
                (instance / "mods/lamo.jar").write_bytes(b"bridge")
                with self.assertRaisesRegex(RuntimeError, "only Sodium"):
                    human.prepare(instance)

    def test_command_overrides_name_directory_server_and_log(self):
        version = {
            "libraries": [], "logging": {"client": {"file": {"id": "log.xml"}}},
            "assetIndex": {"id": "assets"}, "mainClass": "main",
            "arguments": {"jvm": [], "game": [
                "--username", "${auth_player_name}", "--gameDir", "${game_directory}",
                "--quickPlayMultiplayer", "${quickPlayMultiplayer}",
            ]},
        }
        with patch.object(launch, "load", return_value=version):
            command = launch.build("/human/instance", "server:25565", username="human_a", gc_log=Path("/human/gc.log"))
        self.assertEqual(command[command.index("--username") + 1], "human_a")
        self.assertEqual(command[command.index("--gameDir") + 1], "/human/instance")
        self.assertEqual(command[command.index("--quickPlayMultiplayer") + 1], "server:25565")
        self.assertTrue(any("file=/human/gc.log:" in arg for arg in command))
        self.assertFalse(any("lamo.hidden" in arg or "/run/" in arg for arg in command))
