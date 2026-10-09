"""Decision backends. The HTTP transport is `eval.adapters.JevSystemOne`; this only supplies credentials."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from dotenv import load_dotenv

REPO = Path(__file__).resolve().parent.parent
DEFAULT_ENV_FILE = Path.home() / "repos/projects/mc-agent-tampering/.env"
CLOUDFLARE_TOKEN_FILE = Path.home() / "Library/Preferences/cloudflare/config/default.json"
BACKENDS = ("pplx", "clef_cloud", "openjev")


def _cloudflare_env() -> None:
    """Take the account id and OAuth token from the logged-in `cf` CLI."""
    whoami = subprocess.run(["bunx", "cf", "auth", "whoami"], capture_output=True, text=True, check=True, cwd="/tmp")
    os.environ["CF_ACCOUNT_ID"] = json.loads(whoami.stdout)["accounts"][0]["id"]
    os.environ["CF_API_TOKEN"] = json.loads(CLOUDFLARE_TOKEN_FILE.read_text())["oauth_token"]
    os.environ["CF_TOKEN_FILE"] = str(CLOUDFLARE_TOKEN_FILE)


def make_backend(name: str, env_file: Path = DEFAULT_ENV_FILE):
    """A backend with a `decide(case, png, variant)` method. Not rate limited here."""
    if name not in BACKENDS:
        raise ValueError(f"backend must be one of {BACKENDS}")
    load_dotenv(env_file)
    if name == "clef_cloud":
        _cloudflare_env()
    os.environ["EVAL_REQUESTS_PER_MINUTE"] = "6000"  # the agent loop paces itself
    sys.path.insert(0, str(REPO))
    from eval.adapters import JevSystemOne

    return JevSystemOne(name)
