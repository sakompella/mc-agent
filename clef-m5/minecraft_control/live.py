"""Client for the Clef Bridge on the M4 (see clef-minecraft/bridge/README.md).

GET /frame returns the newest rendered frame. POST /input queues key holds, taps and a look delta.
Every request needs `Authorization: Bearer <token>`.
"""

from __future__ import annotations

import io
import json
import os
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image

PROJECT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_TOKEN_FILE = PROJECT_DIR / ".bridge-token"
BRIDGE_URL_FILE = PROJECT_DIR / ".bridge-url"


def default_url() -> str:
    """The bridge URL comes from $CLEF_BRIDGE_URL or the untracked .bridge-url file."""
    url = os.environ.get("CLEF_BRIDGE_URL") or (BRIDGE_URL_FILE.read_text().strip() if BRIDGE_URL_FILE.exists() else "")
    if not url:
        raise SystemExit("set CLEF_BRIDGE_URL or write the bridge URL to .bridge-url")
    return url
YAW_STEP_DEG = 15.0  # view turn per decision for forward_left / forward_right

MOVEMENT_KEYS: dict[str, tuple[str, ...]] = {
    "forward": ("forward",),
    "forward_left": ("forward",),
    "forward_right": ("forward",),
    "strafe_left": ("left",),
    "strafe_right": ("right",),
    "jump_forward": ("forward",),
    "backward": ("back",),
    "stop": (),
    "close_menu": (),
}


def action_to_input(action: str, yaw_step_deg: float = YAW_STEP_DEG) -> dict:
    """Bridge /input body for one Clef action.

    release_all runs first, so the previous decision's keys end where this one starts.
    The new keys stay down until the next decision (one decision interval).
    """
    body: dict = {"release_all": True, "hold": list(MOVEMENT_KEYS[action])}
    if action == "forward_left":
        body["look"] = {"yaw_deg": -yaw_step_deg, "pitch_deg": 0.0}
    elif action == "forward_right":
        body["look"] = {"yaw_deg": yaw_step_deg, "pitch_deg": 0.0}
    elif action == "jump_forward":
        body["tap"] = ["jump"]
    elif action == "close_menu":
        body["tap"] = ["close_screen"]
    return body


def read_token(path: Path = DEFAULT_TOKEN_FILE) -> str:
    return path.read_text().strip()


@dataclass
class FrameResult:
    image: Image.Image
    fetch_s: float
    headers: dict[str, str] = field(default_factory=dict)


class Bridge:
    def __init__(self, url: str | None = None, token: str | None = None, timeout_s: float = 10.0):
        self.url = (url or default_url()).rstrip("/")
        self.token = token if token is not None else read_token()
        self.timeout_s = timeout_s

    def _request(self, path: str, body: dict | None = None) -> urllib.request.Request:
        data = None if body is None else json.dumps(body).encode()
        headers = {"Authorization": f"Bearer {self.token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        return urllib.request.Request(self.url + path, data, headers)

    def health(self) -> dict:
        with urllib.request.urlopen(self._request("/health"), timeout=self.timeout_s) as response:
            return json.loads(response.read())

    def frame(self, width: int = 640, height: int = 360, fmt: str = "jpeg") -> FrameResult:
        started = time.perf_counter()
        path = f"/frame?format={fmt}&width={width}&height={height}"
        with urllib.request.urlopen(self._request(path), timeout=self.timeout_s) as response:
            raw = response.read()
            headers = {k.title(): v for k, v in response.headers.items() if k.lower().startswith("x-")}
        image = Image.open(io.BytesIO(raw)).convert("RGB")
        return FrameResult(image, time.perf_counter() - started, headers)

    def send_input(self, body: dict) -> None:
        with urllib.request.urlopen(self._request("/input", body), timeout=self.timeout_s) as response:
            response.read()

    def act(self, action: str, yaw_step_deg: float = YAW_STEP_DEG) -> None:
        self.send_input(action_to_input(action, yaw_step_deg))

    def release_all(self) -> None:
        self.send_input({"release_all": True})
