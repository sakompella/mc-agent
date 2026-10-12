"""Instance setup must keep the approved six-chunk distances."""
import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("client_setup", ROOT / "client/setup_instances.py")
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class ClientSetupTest(unittest.TestCase):
    def test_each_instance_uses_six_chunk_distances(self):
        with tempfile.TemporaryDirectory() as directory:
            client = Path(directory)
            bridge = client / "lamo.jar"
            bridge.write_bytes(b"fixture")
            with patch.object(setup, "CLIENT", client), patch.object(setup, "BRIDGE_JAR", bridge), patch.object(setup, "MRPACK", client / "absent.mrpack"), patch.object(setup, "fetch", return_value=bridge):
                for name, (port, keys) in setup.INSTANCES.items():
                    setup.build(name, port, keys)
                    options = dict(line.split(":", 1) for line in (client / name / "options.txt").read_text().splitlines())
                    self.assertEqual(options["renderDistance"], "6")
                    self.assertEqual(options["simulationDistance"], "6")


if __name__ == "__main__":
    unittest.main()
