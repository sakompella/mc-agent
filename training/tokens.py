"""Inkling token counts for the distillation exporter (`bun tools/src/distill-export.ts`), over stdin and stdout.

Each input line is a JSON request, and each answers with one JSON line:
- `{"op": "messages", "messages": [...]}`: `{"base": B, "counts": [...]}`, the tokens of each cookbook message alone and of an empty prompt. TMLv0
  frames each message on its own, so a prompt's tokens are `B` plus the counts of its messages.
- `{"op": "example", "messages": [...]}`: `{"tokens": N, "weighted": W}`, the supervised example as Tinker trains on it, on the messages marked `trainable` (`TrainOnWhat.CUSTOMIZED`).
"""

import argparse
import json
import sys

from tinker_cookbook.renderers import TrainOnWhat
from tinker_cookbook.renderers.tml_v0 import TmlV0Renderer
from tinker_cookbook.tokenizer_utils import get_tokenizer


def length(model_input) -> int:
    return sum(len(chunk.tokens) for chunk in model_input.chunks)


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
    base = length(renderer.build_generation_prompt([], effort=args.effort))

    for line in sys.stdin:
        request = json.loads(line)
        messages = request["messages"]

        if request["op"] == "messages":
            answer = {
                "base": base,
                "counts": [
                    length(
                        renderer.build_generation_prompt([message], effort=args.effort)
                    )
                    - base
                    for message in messages
                ],
            }
        else:
            model_input, weights = renderer.build_supervised_example(
                messages, TrainOnWhat.CUSTOMIZED, effort=args.effort
            )
            answer = {
                "tokens": length(model_input),
                "weighted": int((weights > 0).sum()),
            }

        sys.stdout.write(json.dumps(answer) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
