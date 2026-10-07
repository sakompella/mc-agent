"""Stdlib client for the clef-bridge Minecraft HTTP API."""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Literal

DEFAULT_URL = "http://127.0.0.1:8766"

class BridgeError(RuntimeError):
    """An HTTP, transport, or response error from clef-bridge."""

@dataclass(frozen=True)
class FrameMetadata:
    content_type: str
    width: int | None
    height: int | None
    latency_seconds: float
    frame_id: int
    captured_at_ms: int
    age_ms: int
    readback_ms: float
    encode_ms: float
    headers: dict[str, str]
    x_headers: dict[str, str]

@dataclass(frozen=True)
class FrameResult:
    data: bytes
    metadata: FrameMetadata

class BridgeClient:
    def __init__(self, url: str = DEFAULT_URL, *, token: str | None = None, timeout: float = 10.0):
        if timeout <= 0:
            raise ValueError("timeout must be positive")
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def _request(self, path: str, *, method: str = "GET", body: dict[str, Any] | None = None) -> tuple[bytes, Any]:
        headers = {"Accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(self.url + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read()
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as exc:
            detail = getattr(exc, "reason", str(exc))
            if isinstance(exc, urllib.error.HTTPError):
                try:
                    detail = exc.read().decode("utf-8", errors="replace")
                except OSError:
                    pass
            raise BridgeError(f"{method} {path} failed: {detail}") from exc
        if not raw:
            return raw, None
        try:
            return raw, json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError):
            return raw, None

    def _json(self, path: str, body: dict[str, Any] | None = None) -> Any:
        _, result = self._request(path, method="POST" if body is not None else "GET", body=body)
        return result

    def health(self) -> Any:
        return self._json("/health")

    def frame(self, format: Literal["jpeg", "png"] = "jpeg", width: int = 640, height: int = 360, quality: int = 85) -> FrameResult:
        if format not in ("jpeg", "png"):
            raise ValueError("format must be 'jpeg' or 'png'")
        if width <= 0 or height <= 0 or not 1 <= quality <= 100:
            raise ValueError("width/height must be positive and quality must be 1..100")
        query = urllib.parse.urlencode({"format": format, "width": width, "height": height, "quality": quality})
        headers = {"Accept": f"image/{format}"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(f"{self.url}/frame?{query}", headers=headers)
        started = time.perf_counter()
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                data = response.read()
                h = {k.lower(): v for k, v in response.headers.items()}
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as exc:
            raise BridgeError(f"GET /frame failed: {getattr(exc, 'reason', str(exc))}") from exc
        try:
            meta = FrameMetadata(
                content_type=h.get("content-type", ""),
                width=_int_header(h.get("x-frame-width")),
                height=_int_header(h.get("x-frame-height")),
                latency_seconds=time.perf_counter() - started,
                frame_id=_required_header(h, "x-frame-id", int),
                captured_at_ms=_required_header(h, "x-captured-at-ms", int),
                age_ms=_required_header(h, "x-age-ms", int),
                readback_ms=_required_header(h, "x-readback-ms", float),
                encode_ms=_required_header(h, "x-encode-ms", float),
                headers=h,
                x_headers={k: v for k, v in h.items() if k.startswith("x-")},
            )
        except (KeyError, ValueError) as exc:
            raise BridgeError(f"GET /frame returned invalid timing metadata: {exc}") from exc
        return FrameResult(data, meta)

    def input(self, *, hold: list[str] | None = None, release: list[str] | None = None, tap: list[str] | None = None, release_all: bool = False, look: dict[str, float] | None = None) -> Any:
        payload: dict[str, Any] = {}
        if hold is not None: payload["hold"] = hold
        if release is not None: payload["release"] = release
        if tap is not None: payload["tap"] = tap
        if release_all: payload["release_all"] = True
        if look is not None:
            if set(look) - {"yaw_deg", "pitch_deg"}: raise ValueError("look accepts yaw_deg and/or pitch_deg")
            payload["look"] = look
        return self._json("/input", payload)

    def stats(self) -> Any:
        return self._json("/stats")

    def reset_stats(self) -> Any:
        return self._json("/stats/reset", {})

def _int_header(value: str | None) -> int | None:
    try: return int(value) if value is not None else None
    except ValueError: return None


def _required_header(headers: dict[str, str], name: str, parser: type[int] | type[float]) -> int | float:
    value = headers[name]
    try:
        return parser(value)
    except ValueError as exc:
        raise ValueError(f"{name}={value!r}") from exc
