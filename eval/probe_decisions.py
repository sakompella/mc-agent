#!/usr/bin/env python3
"""One cheap OpenRouter Decisions call per model: text only, then with one eval screenshot.
Prints status, latency, input tokens and cost, or the error body. Reads OPENROUTER_API_KEY; never prints it."""

import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

QUESTION = {"q": {"type": "choice", "instructions": "What is shown?", "criteria": {"game": "A video game scene", "text": "Only text"}}}


def call(model, state, headers):
    body = {"model": model, "state": state, "questions": QUESTION}
    req = urllib.request.Request(
        "https://openrouter.ai/api/alpha/decisions",
        data=json.dumps(body).encode(),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + os.environ["OPENROUTER_API_KEY"],
            "User-Agent": "clef-minecraft-eval/1.0",
            **headers,
        },
    )
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=120) as response:
            result = json.load(response)
        return {"status": 200, "seconds": round(time.perf_counter() - started, 2), "usage": result.get("usage"),
                "resolved_model": result.get("model"), "provider": result.get("provider"), "answer": result["answers"]["q"]}
    except urllib.error.HTTPError as error:
        return {"status": error.code, "error": error.read().decode(errors="replace")[:1500]}


def main():
    image = Path(sys.argv[1]).read_bytes()
    url = "data:image/png;base64," + base64.b64encode(image).decode()
    for model in sys.argv[2:]:
        headers = {"TypeSafe-Danger-Zone-Images": "true"} if model.startswith("typesafe/") else {}
        text = call(model, "A screenshot from a game.", headers)
        pictured = call(model, ["A screenshot.", {"type": "image_url", "image_url": {"url": url}}], headers) if text["status"] == 200 else None
        print(json.dumps({"model": model, "text": text, "image": pictured}), flush=True)


if __name__ == "__main__":
    main()
