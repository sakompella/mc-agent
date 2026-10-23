"""`python -m liveeval --set NAME ...` runs any liveeval command on set NAME (bench/site_env.py). The flag comes first and becomes LAMO_SET
before liveeval.run is imported, because that import reads the set's settings: its RCON, player, bridge, telemetry and arena lock."""

import os
import sys

if sys.argv[1:2] == ["--set"]:
    if len(sys.argv) < 3:
        raise SystemExit("--set needs a set name")
    os.environ["LAMO_SET"] = sys.argv[2]
    del sys.argv[1:3]

from liveeval.run import main  # noqa: E402

main()
