"""Decision backends. The HTTP transport is `eval.adapters.JevSystemOne`; this only supplies credentials."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from dotenv import load_dotenv

REPO = Path(__file__).resolve().parent.parent
DEFAULT_ENV_FILE = Path.home() / "repos/projects/mc-agent-tampering/.env"
CLOUDFLARE_TOKEN_FILE = Path.home() / "Library/Preferences/cloudflare/config/default.json"
DEFAULT_TIMEOUT_S = 2.0
BACKENDS = ("pplx", "clef_cloud", "openjev")


def _cloudflare_env() -> None:
    """Take the account id and OAuth token from the logged-in `cf` CLI."""
    whoami = subprocess.run(["bunx", "cf", "auth", "whoami"], capture_output=True, text=True, check=True, cwd="/tmp")
    os.environ["CF_ACCOUNT_ID"] = json.loads(whoami.stdout)["accounts"][0]["id"]
    os.environ["CF_API_TOKEN"] = json.loads(CLOUDFLARE_TOKEN_FILE.read_text())["oauth_token"]
    os.environ["CF_TOKEN_FILE"] = str(CLOUDFLARE_TOKEN_FILE)


class DecisionTimeout(Exception):
    pass


class Decider:
    """One decision per call with a hard client timeout and no retries: a late answer is stale anyway.

    Request and answer shapes come from `eval.adapters`; `transport` only supplies the URL and headers.
    """

    def __init__(self, transport, timeout_s: float):
        self.transport, self.timeout_s = transport, timeout_s

    def decide(self, case: dict, png: bytes, variant: str):
        from eval import adapters

        t = self.transport
        request = adapters.systemone_request(case, png, variant, t.model)
        if "api.cloudflare.com/" in t.url:
            request.pop("seed", None)
        if t.backend == "pplx":
            request = adapters.pplx_request(request)
        started = time.perf_counter()
        try:
            result = self._post(request)
        except urllib.error.HTTPError as error:
            if error.code != 401 or not t.refresh_token_source():
                raise
            result = self._post(request)
        except (TimeoutError, socket.timeout) as error:
            raise DecisionTimeout(f"no answer within {self.timeout_s} s") from error
        except urllib.error.URLError as error:
            if isinstance(error.reason, (TimeoutError, socket.timeout)):
                raise DecisionTimeout(f"no answer within {self.timeout_s} s") from error
            raise
        if "success" in result and not result["success"]:
            raise RuntimeError(result)
        result = result.get("result", result)
        answers = adapters.normalize_answers(result["answers"], case["questions"])
        return answers, time.perf_counter() - started, result.get("usage", {})

    def _post(self, request: dict) -> dict:
        http = urllib.request.Request(
            self.transport.url, data=json.dumps(request).encode(), headers=self.transport.headers
        )
        with urllib.request.urlopen(http, timeout=self.timeout_s) as response:
            return json.load(response)


def make_backend(name: str, env_file: Path = DEFAULT_ENV_FILE, timeout_s: float = DEFAULT_TIMEOUT_S) -> Decider:
    if name not in BACKENDS:
        raise ValueError(f"backend must be one of {BACKENDS}")
    load_dotenv(env_file)
    if name == "clef_cloud":
        _cloudflare_env()
    sys.path.insert(0, str(REPO))
    from eval.adapters import JevSystemOne

    return Decider(JevSystemOne(name), timeout_s)
