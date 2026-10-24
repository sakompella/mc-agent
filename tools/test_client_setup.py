"""Instance setup must keep the approved six-chunk distances and the FOV the evaluator's camera assumes."""
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("client_setup", ROOT / "client/setup_instances.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
scene_spec = importlib.util.spec_from_file_location("liveeval_scene", ROOT / "liveeval/scene.py")
scene = importlib.util.module_from_spec(scene_spec)
sys.modules[scene_spec.name] = scene  # dataclasses look their module up here
scene_spec.loader.exec_module(scene)


def read_options(path: Path) -> dict[str, str]:
    return dict(line.split(":", 1) for line in path.read_text().splitlines())


def fov_degrees(options: dict[str, str]) -> float:
    return 70 + 40 * float(options["fov"])  # options.txt stores (fov - 70) / 40


class ClientSetupTest(unittest.TestCase):
    def test_every_instance_installs_spark(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bridge = root / "lamo.jar"
            bridge.write_bytes(b"bridge")
            cache = root / "cache"
            cache.mkdir()
            for mod in setup.MODS.values():
                (cache / mod["file"]).write_bytes(mod["file"].encode())
            with patch.object(setup, "CLIENT", root), patch.object(setup, "BRIDGE_JAR", bridge), patch.object(setup, "MRPACK", root / "absent"), patch.object(setup, "fetch", side_effect=lambda mod: cache / mod["file"]):
                for name, (port, keys) in setup.INSTANCES.items():
                    setup.build(name, port, keys)
                    for key in ("spark", "fabric-api"):
                        self.assertEqual((root / name / "mods" / setup.MODS[key]["file"]).read_bytes(), setup.MODS[key]["file"].encode())

    def test_each_instance_uses_six_chunk_distances(self):
        with tempfile.TemporaryDirectory() as directory:
            client = Path(directory)
            bridge = client / "lamo.jar"
            bridge.write_bytes(b"fixture")
            with patch.object(setup, "CLIENT", client), patch.object(setup, "BRIDGE_JAR", bridge), patch.object(setup, "MRPACK", client / "absent.mrpack"), patch.object(setup, "fetch", return_value=bridge):
                for name, (port, keys) in setup.INSTANCES.items():
                    setup.build(name, port, keys)
                    options = read_options(client / name / "options.txt")
                    self.assertEqual(options["renderDistance"], "6")
                    self.assertEqual(options["simulationDistance"], "6")
                    self.assertEqual(fov_degrees(options), scene.VERTICAL_FOV)

    def test_each_instance_uses_the_bridge_token_file_and_loopback_allowlist(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            client = root / "client"
            bridge = root / "lamo.jar"
            bridge.write_bytes(b"fixture")
            with patch.object(setup, "ROOT", root), patch.object(setup, "CLIENT", client), patch.object(setup, "BRIDGE_JAR", bridge), patch.object(setup, "MRPACK", root / "absent.mrpack"):
                for name, (port, _) in setup.INSTANCES.items():
                    with self.subTest(instance=name):
                        setup.build(name, port, [])
                        config = json.loads((client / name / "config/lamo.json").read_text())
                        self.assertEqual(config["port"], port)
                        self.assertEqual(config["token_file"], str(root / "run/bridge-token"))
                        self.assertEqual(config["allow"], ["127.0.0.0/8", "::1"])
                        self.assertNotIn("token", config)
            self.assertFalse((root / "run/bridge-token").exists())

    def test_one_instance_builds_elsewhere_with_its_own_port_and_token_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bridge = root / "lamo.jar"
            bridge.write_bytes(b"fixture")
            dest, token = root / "set" / "instance", root / "set" / "bridge-token"
            with patch.object(setup, "ROOT", root), patch.object(setup, "CLIENT", root / "client"), patch.object(setup, "BRIDGE_JAR", bridge), patch.object(setup, "fetch", return_value=bridge), patch("builtins.print"):
                setup.main(["--instance", "sodium-min", "--dest", str(dest), "--port", "8801", "--token-file", str(token)])
            config = json.loads((dest / "config/lamo.json").read_text())
            self.assertEqual((config["port"], config["token_file"]), (8801, str(token)))
            self.assertEqual([p.name for p in (dest / "mods").iterdir()], ["lamo.jar"])
            self.assertTrue((dest / "options.txt").exists())
            self.assertFalse((root / "client").exists())

    def test_placement_options_need_an_instance(self):
        with patch.object(setup, "build") as build:
            for argv in (["--dest", "/tmp/x"], ["--port", "8801"], ["--port", "0"], ["--token-file", "/tmp/t"]):
                with self.assertRaises(SystemExit), patch("sys.stderr"):
                    setup.main(argv)
            build.assert_not_called()

    def test_help_and_unknown_arguments_build_nothing(self):
        with patch.object(setup, "build") as build:
            for argv in (["--help"], ["--bogus"], ["sodium-min"]):
                with self.assertRaises(SystemExit), patch("sys.stdout"), patch("sys.stderr"):
                    setup.main(argv)
            build.assert_not_called()

    def test_no_arguments_builds_every_instance(self):
        with patch.object(setup, "build") as build, patch("builtins.print"):
            setup.main([])
        self.assertEqual([c.args[0] for c in build.call_args_list], list(setup.INSTANCES))

    def test_tracked_instance_options_use_the_evaluator_fov(self):
        for name in ("sodium-full", "vulkan-min"):  # sodium-min's options.txt is not tracked
            path = ROOT / "client" / name / "options.txt"
            self.assertEqual(fov_degrees(read_options(path)), scene.VERTICAL_FOV, path)


if __name__ == "__main__":
    unittest.main()
