"""The models the spatial probe asks, each through the route the agent uses: the Decider on OpenRouter's alpha decisions
route (ADR-0019, as in agent-ts/src/policy/decider.ts) and Claude through the endpoint (agent-ts/src/endpoint.ts). Every model gets the
same picture and the same question text. Keys are read when a call is made and never logged.
"""

from __future__ import annotations

import base64
import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS_FILE = Path.home() / ".prime/agent/models.json"
ENDPOINT_URL = "http://model-endpoint.example"
DECIDER_URL = "https://openrouter.ai/api/alpha/decisions"
DECIDER_MODEL = "perplexity/pplx-decider-v1.1-27b"
DECIDER_PRICE_PER_MTOK = 0.02  # input only, used when a reply reports no cost
USER_AGENT = "clef-minecraft-eval/1.0"
TIMEOUT_S = 180
RETRY_STATUSES = (429, 500, 502, 503, 504, 529)
RETRIES = 3

INTRO = "This is a first-person screenshot from Minecraft, and you are the player. Answer each question about the 3D scene from the picture alone."


@dataclass(frozen=True)
class AskedQuestion:
    id: str
    text: str
    choices: tuple[tuple[str, str], ...]  # (id, description)


@dataclass(frozen=True)
class Reply:
    answers: dict[str, str | None]  # None: no valid choice given
    latency_ms: int
    input_tokens: int
    output_tokens: int
    cost_usd: float | None  # None: a route with no list price known


class CallFailed(Exception):
    """The model gave no usable reply after the retries."""


def text_prompt(questions: Sequence[AskedQuestion]) -> str:
    lines = [INTRO, ""]
    for q in questions:
        lines.append(f"{q.id}: {q.text}")
        lines += [f"  {cid}: {text}" for cid, text in q.choices]
    shape = ", ".join(f'"{q.id}": "<option id>"' for q in questions)
    lines += [
        "",
        f"Reply with only a JSON object that gives one option id for each question id: {{{shape}}}.",
    ]
    return "\n".join(lines)


def env_value(name: str, env_file: Path = ROOT / ".env") -> str:
    """A key from the environment, else from the repo's dotenv file. Never printed."""
    if os.environ.get(name):
        return os.environ[name]
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            if (
                m := re.match(r"\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$", line)
            ) and m.group(1) == name:
                return m.group(2).strip("'\"")
    raise CallFailed(f"{name} is not set in the environment or in {env_file}")


def endpoint_key() -> str:
    if os.environ.get("MODEL_API_KEY"):
        return os.environ["MODEL_API_KEY"]
    key = json.loads(MODELS_FILE.read_text())["providers"]["claude"].get("apiKey")
    if not key:
        raise CallFailed(f"no apiKey for claude in {MODELS_FILE}")
    return key


def endpoint_price(model_id: str) -> dict | None:
    """The list price per million tokens the owner's models file gives, for a list-equivalent cost of the calls."""
    try:
        models = json.loads(MODELS_FILE.read_text())["providers"]["claude"][
            "models"
        ]
    except (OSError, KeyError, ValueError):
        return None
    return next((m.get("cost") for m in models if m["id"] == model_id), None)


def _post(url: str, body: dict, headers: dict[str, str], secret: str) -> dict:
    data = json.dumps(body).encode()
    for attempt in range(RETRIES + 1):
        try:
            request = urllib.request.Request(url, data=data, headers=headers)
            with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            text = (
                error.read()
                .decode(errors="replace")
                .replace(secret, "[redacted]")[:300]
            )
            if (
                error.code not in RETRY_STATUSES
                or attempt == RETRIES
                or "quota_exceeded" in text
            ):
                raise CallFailed(f"HTTP {error.code}: {text}") from None
        except (TimeoutError, urllib.error.URLError) as error:
            if attempt == RETRIES:
                raise CallFailed(f"transport: {error}") from None
        time.sleep(5 * 2**attempt)
    raise AssertionError("unreachable")


def parse_choices(
    text: str, questions: Sequence[AskedQuestion]
) -> dict[str, str | None]:
    """The last JSON object in a reply, keeping only valid option ids."""
    found = None
    for match in re.finditer(r"\{[^{}]*\}", text):
        try:
            found = json.loads(match.group(0))
        except ValueError:
            continue
    found = found if isinstance(found, dict) else {}
    return {
        q.id: (found.get(q.id) if found.get(q.id) in dict(q.choices) else None)
        for q in questions
    }


@dataclass(frozen=True)
class Claude:
    """A Claude model through the endpoint. `effort` None means thinking disabled, as the agent runs Haiku."""

    name: str
    model_id: str
    effort: str | None
    max_tokens: int

    def ask(self, png: bytes, questions: Sequence[AskedQuestion]) -> Reply:
        key = endpoint_key()
        thinking = (
            {"thinking": {"type": "disabled"}}
            if self.effort is None
            else {
                "thinking": {"type": "adaptive"},
                "output_config": {"effort": self.effort},
            }
        )
        image = {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/png",
                "data": base64.b64encode(png).decode(),
            },
        }
        body = {
            "model": self.model_id,
            "max_tokens": self.max_tokens,
            **thinking,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        image,
                        {"type": "text", "text": text_prompt(questions)},
                    ],
                }
            ],
        }
        headers = {
            "x-api-key": key,
            "Authorization": f"Bearer {key}",
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        started = time.perf_counter()
        reply = _post(f"{ENDPOINT_URL}/v1/messages", body, headers, key)
        latency = round((time.perf_counter() - started) * 1000)
        text = "".join(
            b.get("text", "")
            for b in reply.get("content", [])
            if b.get("type") == "text"
        )
        usage = reply.get("usage", {})
        tokens_in = (
            usage.get("input_tokens", 0)
            + usage.get("cache_read_input_tokens", 0)
            + usage.get("cache_creation_input_tokens", 0)
        )
        tokens_out = usage.get("output_tokens", 0)
        price = endpoint_price(self.model_id)
        cost = (
            None
            if price is None
            else (tokens_in * price["input"] + tokens_out * price["output"]) / 1e6
        )
        return Reply(
            parse_choices(text, questions), latency, tokens_in, tokens_out, cost
        )


@dataclass(frozen=True)
class Decider:
    """Perplexity Decider: every question is a `choice` question in one request, and the top probability is the answer."""

    name: str = "decider"

    def ask(self, png: bytes, questions: Sequence[AskedQuestion]) -> Reply:
        key = env_value("OPENROUTER_API_KEY")
        body = {
            "model": DECIDER_MODEL,
            "state": [
                INTRO,
                {
                    "type": "image_url",
                    "image_url": {
                        "url": "data:image/png;base64," + base64.b64encode(png).decode()
                    },
                },
            ],
            "questions": {
                q.id: {
                    "type": "choice",
                    "instructions": q.text,
                    "criteria": dict(q.choices),
                }
                for q in questions
            },
        }
        headers = {
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        }
        started = time.perf_counter()
        reply = _post(DECIDER_URL, body, headers, key)
        latency = round((time.perf_counter() - started) * 1000)
        if reply.get("success") is False:
            raise CallFailed("the Decider reported a failure")
        result = reply.get("result", reply)
        usage = result.get("usage") or {}
        tokens_in = usage.get("input_tokens") or usage.get("prompt_tokens") or 0
        tokens_out = usage.get("output_tokens") or usage.get("completion_tokens") or 0
        cost = usage.get("cost", result.get("cost"))
        answers = {}
        for q in questions:
            probabilities = (result.get("answers") or {}).get(q.id, {}).get(
                "probabilities"
            ) or {}
            scored = {
                c: float(p) for c, p in probabilities.items() if c in dict(q.choices)
            }
            answers[q.id] = max(scored, key=scored.__getitem__) if scored else None
        return Reply(
            answers,
            latency,
            tokens_in,
            tokens_out,
            float(cost)
            if cost is not None
            else tokens_in * DECIDER_PRICE_PER_MTOK / 1e6,
        )


MODELS = {
    m.name: m
    for m in (
        Decider(),
        Claude("haiku-5.5", "claude-haiku-5-5", None, 400),
        Claude("sonnet-5.5-medium", "claude-sonnet-5-5", "medium", 8000),
        Claude("sonnet-5.5-high", "claude-sonnet-5-5", "high", 8000),
        Claude("opus-5.5-medium", "claude-opus-5-5", "medium", 8000),
    )
}
