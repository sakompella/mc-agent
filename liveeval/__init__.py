"""The live evaluator. Its modules import the set's settings reader and RCON client (tools/site_env.py, tools/rcon.py) by name."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
