"""Inkling token counts for the distillation exporter (`bun tools/src/distill-export.ts`), over stdin and stdout.

Each input line is a JSON request, and each answers with one JSON line:
- `{"messages": [...]}`: `{"base": B, "counts": [...]}`, the tokens of each cookbook message alone and of an empty prompt. TMLv0
  frames each message on its own, so a prompt's tokens are `B` plus the counts of its messages, in any order: also as `train.py`
  renders them, with the tool declaration ahead of the system prompt as native serving reads the request.
"""

import argparse
import json
import sys

from tinker_cookbook.renderers.base import Message
from tinker_cookbook.renderers.tml_v0 import TmlV0Renderer
from tinker_cookbook.tokenizer_utils import get_tokenizer


def length(model_input) -> int:
    return sum(len(chunk.tokens) for chunk in model_input.chunks)


def counts(renderer: TmlV0Renderer, messages: list[Message], effort: float) -> dict:
    base = length(renderer.build_generation_prompt([], effort=effort))
    return {
        "base": base,
        "counts": [
            length(renderer.build_generation_prompt([message], effort=effort)) - base
            for message in messages
        ],
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--model", default="thinkingmachines/Inkling-2-Mini")
    parser.add_argument(
        "--effort",
        type=float,
        default=0.9,
        help="thinking effort the examples are rendered at (the cookbook's dataset builders use 0.9)",
    )
    args = parser.parse_args()
    renderer = TmlV0Renderer(get_tokenizer(args.model))

    for line in sys.stdin:
        answer = counts(renderer, json.loads(line)["messages"], args.effort)
        sys.stdout.write(json.dumps(answer) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
