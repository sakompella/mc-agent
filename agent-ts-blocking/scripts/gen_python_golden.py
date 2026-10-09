"""Writes the Python side of the parity tests: what `agent/sonnet.py` sends and how it parses replies.

    cd <repo root> && uv run --with httpx --with python-dotenv python agent-ts-blocking/scripts/gen_python_golden.py

Output is `test/fixtures/python-golden.json`: what Python builds from the prompt files in `agent/prompts/`. Rerun it
whenever the prompt or the Python request code changes, and the TS tests then check against the new Python.
"""

import base64
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
FIXTURES = REPO / "agent-ts-blocking" / "test" / "fixtures"
sys.path.insert(0, str(REPO))

from agent import sonnet  # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(40))

MEMORIES = [
    [],
    [sonnet.Action("turn_left", 15, "Gold is to the left, lava ahead.")],
    [
        sonnet.Action("forward", 500, "step on stone"),
        sonnet.Action("stop", None, "look around"),
        sonnet.Action("strafe_left", 250, "x" * 200),
        sonnet.Action("turn_right", 90, "turn \u00e9\u00e8 \"quoted\""),
        sonnet.Action("jump_forward", 1000, "jump"),
    ],
]

REPLIES = [
    '{"control": "forward", "duration_ms": 500, "reason": "walk"}',
    '{"control": "turn_left", "turn_deg": 15, "reason": "align"}',
    '```json\n{"control": "turn_right", "turn_deg": 45, "reason": "fenced"}\n```',
    '```\n{"control": "stop", "reason": "plain fence"}\n```',
    '  {"control": "stop"}  ',
    '{"control": "done", "reason": "there"}',
    '{"control": "close_menu", "reason": "menu"}',
    '{"control": "respawn", "reason": "dead"}',
    '{"control": "forward", "reason": "no amount"}',
    '{"control": "forward", "duration_ms": 300, "reason": "bad amount"}',
    '{"control": "forward", "duration_ms": "500", "reason": "string amount"}',
    '{"control": "forward", "duration_ms": 500.0, "reason": "float amount"}',
    '{"control": "forward", "duration_ms": true, "reason": "bool amount"}',
    '{"control": "turn_left", "turn_deg": 30, "reason": "bad turn"}',
    '{"control": "turn_left", "duration_ms": 500, "reason": "wrong amount key"}',
    '{"control": "fly", "reason": "unknown"}',
    '{"control": 5, "reason": "number"}',
    '{"control": ["forward"], "reason": "list"}',
    '{"control": null, "reason": "null"}',
    '{"duration_ms": 500, "reason": "no control"}',
    '{"control": "stop", "reason": null}',
    '{"control": "stop", "reason": 7}',
    '{"control": "stop", "reason": true}',
    '{"control": "stop", "reason": "' + "y" * 300 + '"}',
    "forward 500",
    "",
    "[]",
    '"stop"',
    "42",
    "null",
    '{"control": "stop"',
    "I will move forward.",
]


def reply_row(text: str) -> dict:
    action = sonnet.parse_action(text)
    return {"text": text, "control": action.control, "amount": action.amount, "reason": action.reason}


def main() -> None:
    requests = []
    for objective in ("walk to the gold block", "reach the {recent} tower"):
        for memory in MEMORIES:
            body = sonnet.build_request(objective, PNG, memory)
            requests.append(
                {
                    "objective": objective,
                    "png_base64": base64.b64encode(PNG).decode(),
                    "memory": [{"control": a.control, "amount": a.amount, "reason": a.reason} for a in memory],
                    "body": body,
                }
            )
    golden = {"requests": requests, "replies": [reply_row(t) for t in REPLIES]}
    (FIXTURES / "python-golden.json").write_text(json.dumps(golden, indent=1, ensure_ascii=False) + "\n")
    print(f"{len(requests)} requests, {len(REPLIES)} replies")


main()
