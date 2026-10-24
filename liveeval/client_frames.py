"""The hidden client's own screen during an agent run, kept for the user (run-viewer/), never for the agent.

A `Recording` asks the set's bridge for its newest frame about once a second, at the source size as a JPEG at `QUALITY`, and keeps each new
frame in the evaluator's run directory: `client-frames/<captured-at ms>.jpg`, and one line in `client-frames/index.jsonl` per frame kept,
oldest first: `at` (the client's capture time, ms since the epoch), `file`, `frame` and `screen` (the bridge's frame and screen ids),
`bytes`, and `encode_ms` (the bridge's scale and encode time). A frame the bridge already gave is not kept twice. The evaluator's run
directory is never mounted for the agent (#77). The bridge has two encoder slots and answers 429 when both are busy; `summary()` counts those.
"""

from __future__ import annotations

import http.client
import json
import threading
import time
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

DIR = "client-frames"
INTERVAL_S = 1.0
QUALITY = 70
REQUEST_TIMEOUT_S = 5.0  # so stop() is never held up by a bridge that stopped answering


class Recording:
    """Records from construction until `stop()`."""

    def __init__(self, run_dir: Path, bridge_url: str, token: str, interval_s: float = INTERVAL_S):
        self.dir = run_dir / DIR
        self.dir.mkdir()
        self._bridge = urlsplit(bridge_url)
        self._token = token
        self._interval_s = interval_s
        self._stopped = threading.Event()
        self._counts: Counter[str] = Counter()
        self._cpu_s = 0.0
        self._thread = threading.Thread(target=self._record, name="client-frames", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stopped.set()
        self._thread.join()

    def summary(self) -> dict:
        """Frames kept and their bytes, polls the bridge answered 429 (`busy`), polls that failed otherwise, and the poller's CPU seconds."""
        return {"frames": self._counts["frames"], "bytes": self._counts["bytes"], "busy": self._counts["busy"], "failed": self._counts["failed"], "cpu_s": round(self._cpu_s, 3)}

    def _record(self) -> None:
        connection = http.client.HTTPConnection(self._bridge.hostname, self._bridge.port, timeout=REQUEST_TIMEOUT_S)
        headers = {"Authorization": f"Bearer {self._token}"}
        last_frame = None
        due = time.monotonic()
        with (self.dir / "index.jsonl").open("a") as index:
            while not self._stopped.is_set():
                try:
                    connection.request("GET", f"/frame?format=jpeg&size=source&quality={QUALITY}", headers=headers)
                    response = connection.getresponse()
                    body = response.read()
                except (OSError, http.client.HTTPException):
                    connection.close()
                    self._counts["failed"] += 1
                else:
                    if response.status == 200 and response.headers["X-Frame-Id"] != last_frame:
                        last_frame = response.headers["X-Frame-Id"]
                        at = int(response.headers["X-Captured-At-Ms"])
                        name = f"{at}.jpg"
                        (self.dir / name).write_bytes(body)
                        line = {"at": at, "file": name, "frame": int(last_frame), "screen": int(response.headers["X-Screen-Id"]), "bytes": len(body), "encode_ms": float(response.headers["X-Encode-Ms"])}
                        index.write(json.dumps(line) + "\n")
                        index.flush()
                        self._counts.update(frames=1, bytes=len(body))
                    elif response.status == 429:
                        self._counts["busy"] += 1
                    elif response.status != 200:
                        self._counts["failed"] += 1
                due = max(due + self._interval_s, time.monotonic())
                self._stopped.wait(max(0.0, due - time.monotonic()))
        connection.close()
        self._cpu_s = time.thread_time()
