"""A set's client screen, live, for the user's page (README.md, "Live"). Never recorded, never shown to the agent.

A `Feed` polls one set's bridge for its newest frame as a JPEG while at least one browser watches, and hands each new frame to every
watcher. One poller per set however many pages watch, so the stream holds at most one of the bridge's two encoder slots and the agent's
observe keeps the other. It asks for the next frame one capture period after the last request, so it rarely encodes a frame twice.
"""

from __future__ import annotations

import http.client
import threading
import time
from collections.abc import Callable, Generator
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

QUALITY = 70
MIN_GAP_S = 1 / 30  # the clients' maxFps
REPEAT_GAP_S = 0.005  # after the bridge gave the frame it already gave; doubles while it keeps doing so
FAILED_GAP_S = 0.25  # after a 429, a 503 or a bridge that did not answer
REQUEST_TIMEOUT_S = 5.0


@dataclass(frozen=True)
class Bridge:
    url: str
    token_file: Path


@dataclass(frozen=True)
class Frame:
    id: int
    captured_at_ms: int
    jpeg: bytes


class Feed:
    def __init__(self, bridge: Bridge):
        self._bridge = bridge
        self._changed = threading.Condition()
        self._watchers = 0
        self._polling = False
        self._frame: Frame | None = None

    def watch(self) -> Generator[bytes]:
        """Each new frame's JPEG, from the newest one on, until closed."""
        with self._changed:
            self._watchers += 1
            if not self._polling:
                self._polling = True
                threading.Thread(target=self._poll, name="live-feed", daemon=True).start()
        try:
            last = None
            while True:
                with self._changed:
                    while self._frame is None or self._frame is last:
                        self._changed.wait()
                    last = self._frame
                yield last.jpeg
        finally:
            with self._changed:
                self._watchers -= 1

    def _poll(self) -> None:
        connection = http.client.HTTPConnection(urlsplit(self._bridge.url).netloc, timeout=REQUEST_TIMEOUT_S)
        period_s, repeats = 0.0, 0
        while True:
            with self._changed:
                if not self._watchers:
                    self._polling, self._frame = False, None
                    break
                last = self._frame
            sent = time.monotonic()
            try:
                headers = {"Authorization": f"Bearer {self._bridge.token_file.read_text().strip()}"}
                connection.request("GET", f"/frame?format=jpeg&size=source&quality={QUALITY}", headers=headers)
                response = connection.getresponse()
                body = response.read()
            except (OSError, http.client.HTTPException):
                connection.close()
                time.sleep(FAILED_GAP_S)
                continue
            if response.status != 200:
                time.sleep(FAILED_GAP_S)
                continue
            frame = Frame(int(response.headers["X-Frame-Id"]), int(response.headers["X-Captured-At-Ms"]), body)
            if last is not None and frame.id == last.id:
                repeats += 1
                time.sleep(min(REPEAT_GAP_S * 2 ** (repeats - 1), FAILED_GAP_S))
                continue
            if last is not None:
                period_s = (frame.captured_at_ms - last.captured_at_ms) / 1000 / (frame.id - last.id)
            repeats = 0
            with self._changed:
                self._frame = frame
                self._changed.notify_all()
            time.sleep(max(0.0, sent + max(MIN_GAP_S, period_s) - time.monotonic()))
        connection.close()


class Feeds:
    """One `Feed` per set, made the first time a page asks for the set."""

    def __init__(self, bridges: Callable[[], dict[str, Bridge]]):
        self._bridges = bridges
        self._feeds: dict[str, Feed] = {}
        self._lock = threading.Lock()

    def names(self) -> list[str]:
        return list(self._bridges())

    def get(self, name: str) -> Feed | None:
        with self._lock:
            if name not in self._feeds and (bridge := self._bridges().get(name)) is not None:
                self._feeds[name] = Feed(bridge)
            return self._feeds.get(name)
