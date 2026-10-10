"""Sonnet is the whole brain: it sees the screenshot and picks the next control. No questions, no policy table."""

from __future__ import annotations

import base64
import json
import os
import re
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import httpx

from agent.bridge import Bridge, Frame

ENDPOINT_URL = "http://model-endpoint.example/v1/messages"
MODELS_FILE = Path.home() / ".prime/agent/models.json"
MODEL = "claude-sonnet-5-5"
CALL_LIMIT_S = 8.0
SETTLE_S = 0.15
NEW_FRAME_POLL_S = 0.02
MEMORY_STEPS = 5
MAX_STEPS = 200
NOTES_CHARS = 400

PULSE_MS = (250, 500, 1000)
TURN_DEG = (15, 45, 90)
HELD_KEYS = {
    "forward": ("forward",),
    "jump_forward": ("forward", "jump"),
    "strafe_left": ("left",),
    "strafe_right": ("right",),
    "back_off": ("back",),
}
TURNS = {"turn_left": -1, "turn_right": 1}
NO_AMOUNT = ("stop", "close_menu", "respawn", "done")
CONTROLS = (*HELD_KEYS, *TURNS, *NO_AMOUNT)

PROMPTS_DIR = Path(__file__).resolve().parent.parent / "prompts"
PROMPT_NAMES = ("v01", "general", "general_notes")
DEFAULT_PROMPT = "v01"
NO_RECENT = "(none yet)"
PLACEHOLDER = re.compile(r"\{(objective|recent|notes)\}")


@dataclass(frozen=True)
class Prompt:
    """Two files in prompts/: the system text as is, and the per-step user text with {placeholders}. See prompts/README.md."""

    name: str
    system: str
    step: str

    def render_step(self, **values: str) -> str:
        """One pass, so a placeholder inside a value is left alone."""
        return PLACEHOLDER.sub(lambda m: values[m[1]], self.step)


def load_prompt(name: str = DEFAULT_PROMPT) -> Prompt:
    suffix = "" if name == "v01" else f"_{name}"
    read = lambda stem: (PROMPTS_DIR / f"{stem}{suffix}.md").read_text().rstrip("\n")
    return Prompt(name, read("system"), read("step"))


@dataclass(frozen=True)
class Action:
    control: str
    amount: int | None  # duration_ms for held keys, degrees for turns
    reason: str
    notes: str = ""  # the agent's own running memory, only asked for by the *_notes prompts

    def request(self) -> dict:
        """The bridge request. A pulse replaces whatever was held; held keys expire after hold_ms."""
        body: dict = {"release_all": True}
        if self.control in HELD_KEYS:
            body |= {"hold": list(HELD_KEYS[self.control]), "hold_ms": self.amount}
        elif self.control in TURNS:
            body["look"] = {"yaw_deg": TURNS[self.control] * self.amount}
        elif self.control == "close_menu":
            body["tap"] = ["close_screen"]
        elif self.control == "respawn":
            body["tap"] = ["respawn"]
        return body

    @property
    def wait_s(self) -> float:
        return self.amount / 1000 if self.control in HELD_KEYS else 0.0


def stop(reason: str) -> Action:
    return Action("stop", None, reason[:200])


def parse_action(text: str) -> Action:
    """Anything invalid becomes stop."""
    try:
        raw = json.loads(text.strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip())
        control, reason, notes = raw["control"], str(raw.get("reason", ""))[:200], str(raw.get("notes") or "")[:NOTES_CHARS]
        if control in HELD_KEYS and raw.get("duration_ms") in PULSE_MS:
            return Action(control, raw["duration_ms"], reason, notes)
        if control in TURNS and raw.get("turn_deg") in TURN_DEG:
            return Action(control, raw["turn_deg"], reason, notes)
        if control in NO_AMOUNT:
            return Action(control, None, reason, notes)
        return stop(f"invalid action: {text}")
    except (ValueError, KeyError, TypeError, AttributeError):
        return stop(f"unparsable reply: {text}")


def api_key() -> str:
    return os.environ.get("MODEL_API_KEY") or json.loads(MODELS_FILE.read_text())["providers"]["claude"]["apiKey"]


def media_type(image: bytes) -> str:
    return "image/png" if image.startswith(b"\x89PNG") else "image/jpeg"


def image_block(image: bytes) -> dict:
    data = base64.b64encode(image).decode()
    return {"type": "image", "source": {"type": "base64", "media_type": media_type(image), "data": data}}


def build_request(objective: str, png: bytes, memory: list[Action], prompt: Prompt | None = None) -> dict:
    """Only the screenshot, the objective and the agent's own recent actions go in."""
    prompt = prompt or load_prompt()
    recent = "\n".join(f"{i}. {a.control} {a.amount or ''} - {a.reason}" for i, a in enumerate(memory, 1))
    notes = memory[-1].notes if memory else ""
    text = prompt.render_step(objective=objective, recent=recent or NO_RECENT, notes=notes or NO_RECENT)
    return {
        "model": MODEL,
        "max_tokens": 1024,
        "system": prompt.system,
        "thinking": {"type": "adaptive"},
        "output_config": {"effort": "medium"},
        "messages": [{"role": "user", "content": [image_block(png), {"type": "text", "text": text}]}],
    }


@dataclass(frozen=True)
class Verdict:
    """What a brain returns for one frame. `extra` goes into the log line."""

    action: Action
    usage: dict
    extra: dict = field(default_factory=dict)


class Endpoint:
    """One reused httpx.Client for every call to the endpoint. Safe to share between threads."""

    def __init__(self, key: str, timeout_s: float = CALL_LIMIT_S):
        headers = {"x-api-key": key, "Authorization": f"Bearer {key}", "anthropic-version": "2023-06-01"}
        self.http = httpx.Client(headers=headers, timeout=timeout_s)

    def text(self, request: dict) -> tuple[str, dict]:
        reply = self.http.post(ENDPOINT_URL, json=request)
        reply.raise_for_status()
        body = reply.json()
        text = "".join(block.get("text", "") for block in body["content"] if block["type"] == "text")
        return text, body.get("usage", {})


class Sonnet:
    """Sonnet is the whole brain."""

    def __init__(self, endpoint: Endpoint, prompt: Prompt | None = None):
        self.endpoint = endpoint
        self.prompt = prompt or load_prompt()

    def decide(self, objective: str, frame: Frame, memory: list[Action]) -> Verdict:
        text, usage = self.endpoint.text(build_request(objective, frame.png, memory, self.prompt))
        action = parse_action(text)
        return Verdict(action, usage, {"notes": action.notes} if action.notes else {})


def run(
    brain,
    bridge: Bridge,
    objective: str,
    seconds: float,
    log_path: Path,
    max_steps: int = MAX_STEPS,
    overlap: float = 1.0,
) -> str:
    """Returns why it ended: "reached", "time" or "steps".

    `brain.decide(objective, frame, memory)` returns a Verdict. `overlap` is the share of a pulse to wait before the next
    frame is fetched: 1.0 waits the whole pulse, lower values let the next request run while the pulse is still going."""
    memory: list[Action] = []
    last_frame_id = None
    steps = 0
    outcome = "time"
    deadline = time.monotonic() + seconds
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a") as log:
        while time.monotonic() < deadline and outcome == "time":
            if steps >= max_steps:
                outcome = "steps"
                break
            frame = bridge.newest_frame()
            if frame is None or frame.id == last_frame_id:
                time.sleep(NEW_FRAME_POLL_S)
                continue
            steps += 1
            last_frame_id = frame.id
            frame_age_ms = round(frame.age_ms(time.monotonic()))
            started = time.perf_counter()
            action, usage, extra, error, timed_out = stop(""), None, {}, None, False
            try:
                verdict = brain.decide(objective, frame, memory)
                action, usage, extra = verdict.action, verdict.usage, verdict.extra
            except httpx.TimeoutException as e:
                error, timed_out = f"timeout: {type(e).__name__}", True
            except Exception as e:  # a failed call must end in stop, not a crash
                error = f"{type(e).__name__}: {e}"[:300]
            latency_s = time.perf_counter() - started
            dropped = latency_s > CALL_LIMIT_S
            if error or not dropped:
                try:
                    bridge.send_input(stop("").request() if error else action.request())
                except Exception as e:
                    error = error or f"send {type(e).__name__}: {e}"[:300]
            if not error and not dropped:
                memory = [*memory, action][-MEMORY_STEPS:]
                outcome = "reached" if action.control == "done" else outcome
            log.write(
                json.dumps(
                    {
                        "t": datetime.now().isoformat(timespec="milliseconds"),
                        "frame_id": frame.id,
                        "frame_age_ms": frame_age_ms,
                        "dropped_stale": dropped,
                        "timeout": timed_out,
                        "control": action.control,
                        "amount": action.amount,
                        "reason": action.reason,
                        "latency_ms": round(latency_s * 1000),
                        "usage": usage,
                        "error": error,
                        "frame_bytes": len(frame.png),
                        **extra,
                    }
                )
                + "\n"
            )
            log.flush()
            if not dropped and not error:
                time.sleep(action.wait_s * overlap + SETTLE_S)  # let the pulse finish so the next frame shows its result
    bridge.send_input({"release_all": True})
    return outcome
