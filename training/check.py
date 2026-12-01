"""Renders every example of a distillation export (`examples.jsonl` of `bun tools/src/distill-export.ts`) as Tinker trains on it, in Inkling's tokenizer.

Prints the token distribution, the examples over the window, and those whose count differs from the exporter's. Exits 1 if any example is over the window.
"""

import argparse
import json
import statistics
import sys

from tinker import EncodedTextChunk
from tinker_cookbook.renderers import TrainOnWhat
from tinker_cookbook.renderers.tml_v0 import TmlV0Renderer
from tinker_cookbook.tokenizer_utils import get_tokenizer

USD_PER_MTOK = 0.75


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("examples")
    parser.add_argument("--model", default="thinkingmachines/Inkling-2-Mini")
    parser.add_argument("--effort", type=float, default=0.9)
    parser.add_argument("--window", type=int, default=65_536)
    args = parser.parse_args()
    renderer = TmlV0Renderer(get_tokenizer(args.model))
    sizes: list[int] = []
    trained = 0
    over: list[int] = []
    differ = 0
    kinds: dict[str, list[int]] = {}

    with open(args.examples) as lines:
        for number, line in enumerate(lines):
            example = json.loads(line)
            model_input, weights = renderer.build_supervised_example(
                example["messages"], TrainOnWhat.CUSTOMIZED, effort=args.effort
            )
            size = sum(
                len(chunk.tokens)
                for chunk in model_input.chunks
                if isinstance(chunk, EncodedTextChunk)
            )
            sizes.append(size)
            kinds.setdefault(example["meta"]["kind"], []).append(size)
            trained += int((weights > 0).sum())
            differ += size != example["meta"]["tokens"]
            if size > args.window:
                over.append(number)

    def spread(values: list[int]) -> dict[str, float]:
        ordered = sorted(values)
        return {
            "examples": len(ordered),
            "tokens": sum(ordered),
            "mean": round(statistics.mean(ordered)),
            "p10": ordered[len(ordered) // 10],
            "p50": ordered[len(ordered) // 2],
            "p90": ordered[min(len(ordered) - 1, len(ordered) * 9 // 10)],
            "p95": ordered[min(len(ordered) - 1, len(ordered) * 95 // 100)],
            "max": ordered[-1],
        }

    total = sum(sizes)
    report = {
        "all": spread(sizes),
        "byKind": {kind: spread(values) for kind, values in kinds.items()},
        "trainedTokens": trained,
        "overWindow": over,
        "countDiffersFromExporter": differ,
        "costUsd": {
            "epoch1": total / 1e6 * USD_PER_MTOK,
            "epoch2": 2 * total / 1e6 * USD_PER_MTOK,
        },
    }
    print(json.dumps(report, indent=2))
    sys.exit(1 if over else 0)


if __name__ == "__main__":
    main()
