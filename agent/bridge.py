"""Client for the hidden client's bridge: newest frame in, bounded input out."""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

BRIDGE_URL = "http://127.0.0.1:8766"
TOKEN_FILE = Path(__file__).resolve().parent.parent / "run" / "bridge-token"
FRAME_QUERY = "format=png&width=640&height=360"


def frame_query(width: int = 640, height: int = 360, fmt: str = "png", quality: int = 80) -> str:
    return f"format={fmt}&width={width}&height={height}" + (f"&quality={quality}" if fmt == "jpeg" else "")


@dataclass(frozen=True)
class Frame:
    id: int
    png: bytes
    age_ms_at_fetch: float  # X-Age-Ms: how old the frame was when the bridge answered
    fetched_at: float  # monotonic seconds when the response arrived

    def age_ms(self, now: float) -> float:
        return self.age_ms_at_fetch + (now - self.fetched_at) * 1000

    def is_stale(self, now: float, limit_ms: float) -> bool:
        return self.age_ms(now) > limit_ms

    @staticmethod
    def from_response(headers, body: bytes, now: float) -> Frame:
        return Frame(int(headers["X-Frame-Id"]), body, float(headers["X-Age-Ms"]), now)


class Bridge:
    def __init__(self, url: str = BRIDGE_URL, token_file: Path = TOKEN_FILE, query: str = FRAME_QUERY):
        self.url = url
        self.query = query
        self.auth = {"Authorization": "Bearer " + token_file.read_text().strip()}

    def newest_frame(self) -> Frame | None:
        """None while the bridge has no frame yet (503) or is busy (429)."""
        request = urllib.request.Request(f"{self.url}/frame?{self.query}", headers=self.auth)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return Frame.from_response(response.headers, response.read(), time.monotonic())
        except urllib.error.HTTPError as error:
            if error.code in (429, 503):
                return None
            raise

    def send_input(self, body: dict) -> None:
        request = urllib.request.Request(
            f"{self.url}/input",
            data=json.dumps(body).encode(),
            headers={**self.auth, "Content-Type": "application/json"},
        )
        urllib.request.urlopen(request, timeout=5).close()
