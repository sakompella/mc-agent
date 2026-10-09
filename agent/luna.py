"""GPT-6 Luna executes: the same three-word reply as Haiku, through the OpenAI Responses API."""

from __future__ import annotations

import base64
import json

from agent import haiku
from agent.bridge import Frame
from agent.sonnet import MODELS_FILE, Action, Endpoint, Verdict, media_type

RESPONSES_URL = "http://model-endpoint.example/v1/responses"
LUNA_MODEL = "gpt-6-luna"
EFFORTS = ("none", "low")  # gpt-6-luna rejects "minimal" (supported: none, low, medium, high, xhigh, max)
MAX_OUTPUT_TOKENS = 32


def responses_key() -> str:
    return json.loads(MODELS_FILE.read_text())["providers"]["gpt"]["apiKey"]


def image_part(image: bytes) -> dict:
    return {"type": "input_image", "image_url": f"data:{media_type(image)};base64,{base64.b64encode(image).decode()}"}


def luna_request(system: str, frame: Frame, text: str, effort: str) -> dict:
    return {
        "model": LUNA_MODEL,
        "instructions": system,
        "reasoning": {"effort": effort},
        "max_output_tokens": MAX_OUTPUT_TOKENS,
        "stream": False,
        "input": [{"role": "user", "content": [image_part(frame.png), {"type": "input_text", "text": text}]}],
    }


def parse_response(body: dict) -> tuple[str, dict]:
    """The reply text and a flat usage dict (input_tokens, output_tokens, reasoning_tokens)."""
    if body.get("status") not in (None, "completed"):
        raise ValueError(f"response {body.get('status')}: {body.get('incomplete_details') or body.get('error')}")
    text = "".join(
        part.get("text", "")
        for item in body.get("output", [])
        if item.get("type") == "message"
        for part in item.get("content", [])
        if part.get("type") == "output_text"
    )
    usage = body.get("usage") or {}
    reasoning = (usage.get("output_tokens_details") or {}).get("reasoning_tokens", 0)
    return text, {
        "input_tokens": usage.get("input_tokens", 0),
        "output_tokens": usage.get("output_tokens", 0),
        "reasoning_tokens": reasoning,
    }


class ResponsesEndpoint(Endpoint):
    """Same reused client and headers as Endpoint, with the Responses key, posting to /v1/responses."""

    def text(self, request: dict) -> tuple[str, dict]:
        reply = self.http.post(RESPONSES_URL, json=request)
        reply.raise_for_status()
        return parse_response(reply.json())


class Luna:
    """Luna picks the next control from the screenshot, with the Haiku prompt and parser."""

    def __init__(self, endpoint: ResponsesEndpoint, effort: str = "low"):
        if effort not in EFFORTS:
            raise ValueError(f"effort must be one of {EFFORTS}")
        self.endpoint, self.effort = endpoint, effort

    def decide(self, objective: str, frame: Frame, memory: list[Action], guidance: str | None = None) -> Verdict:
        text, usage = self.endpoint.text(luna_request(haiku.SYSTEM, frame, haiku.executor_text(objective, memory, guidance), self.effort))
        letter = haiku.parse_reply(text)
        return Verdict(haiku.act_on([letter], 0.0), usage, {"letter": letter, "reply": text[:40]})
