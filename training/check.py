"""Checks a distillation export (`examples.jsonl` of `bun tools/src/distill-export.ts`) against native Inkling serving.

Without `--sample`, renders every example as `train.py` trains on it, in Inkling's tokenizer. Prints the token distribution, the
examples over the window, those whose count differs from the exporter's, the trained tokens beside the sum of the examples' `meta.trained`,
and the trainable assistant messages whose rendering differs from native serving's: the training prefix must be the prompt serving renders
for the same request, and the trained tokens must parse back, with serving's parser, into the message the teacher sent. Exits 1 if any
example is over the window or differs from serving, or if the trained tokens differ from `meta.trained`: pass `--mask-thinking` exactly
when the export (or `synthetic.py`) had it.

With `--sample MODEL`, samples a checkpoint (`tinker://` sampler path) or base model through Tinker on held-out prompts whose teacher
answered with a tool call, as inkling-proxy serves them, and parses each reply with serving's parser. Exits 1 on any tool-call JSON
syntax error, invalid tool author name, unknown content type or other parse error; replies cut off at `--max-tokens` are reported
but not failed. Needs TINKER_API_KEY.
"""

import argparse
import asyncio
import json
import random
import statistics
import sys
from collections import Counter
from dataclasses import dataclass

import tinker
from tinker import EncodedTextChunk
from tml_renderers import chat, parse_errors
from tml_renderers.tinker import token_spans_to_tinker_model_input

import train

USD_PER_MTOK = 0.75
FAILURES = (
    "tool_json",
    "tool_author",
    "unknown_content_type",
    "unconvertible",
    "parse_error",
)


def serving_messages(request: dict) -> chat.MessageList:
    return chat.MessageList.from_anthropic_messages(
        request["messages"], system=request.get("system"), tools=request.get("tools")
    )


def block_key(block: dict) -> tuple:
    if block["type"] == "tool_use":
        return ("tool_use", block["name"], json.dumps(block["input"], sort_keys=True))
    return (block["type"], block.get("text", block.get("thinking")))


def parity(messages: list[dict], effort: float) -> list[str]:
    """Where training's rendering of each trainable assistant message differs from native serving's."""
    renderer = train.inkling(effort)
    stop = set(renderer.stop() or [])
    tokens = train.render_example(messages, effort)[0].to_ints()
    problems = []
    for index, message in enumerate(messages):
        if message["role"] != "assistant" or not message.get("trainable", True):
            continue
        spans, parser = renderer.render_for_completion(
            serving_messages(train.anthropic_request(messages[:index]))
        )
        prompt = token_spans_to_tinker_model_input(spans).to_ints()
        if tokens[: len(prompt)] != prompt:
            problems.append(f"message {index}: prefix differs from the serving prompt")
            continue
        rest = tokens[len(prompt) :]
        ends = [at for at, token in enumerate(rest) if token in stop]
        if not ends:
            problems.append(f"message {index}: no end-of-turn token")
            continue
        try:
            parsed = parser.parse_tokens(rest[: ends[0] + 1]).messages
        except ValueError as error:
            problems.append(f"message {index}: serving cannot parse it: {error}")
            continue
        replies = chat.MessageList(
            [m for m in parsed if not isinstance(m.content, chat.ModelEndSampling)]
        ).to_anthropic_messages()["messages"]
        got = [block_key(b) for reply in replies for b in reply["content"]]
        if got != [block_key(b) for b in train.assistant_blocks(message)]:
            problems.append(f"message {index}: parses back as {got}")
    return problems


def render_check(args: argparse.Namespace) -> int:
    sizes: list[int] = []
    trained = 0
    exported = 0
    over: list[int] = []
    differ = 0
    unlike: dict[int, list[str]] = {}
    kinds: dict[str, list[int]] = {}

    with open(args.examples) as lines:
        for number, line in enumerate(lines):
            example = json.loads(line)
            model_input, weights = train.render_example(
                example["messages"], args.effort, args.mask_thinking
            )
            size = sum(
                len(chunk.tokens)
                for chunk in model_input.chunks
                if isinstance(chunk, EncodedTextChunk)
            )
            sizes.append(size)
            kinds.setdefault(example["meta"]["kind"], []).append(size)
            trained += int((weights > 0).sum())
            exported += example["meta"]["trained"]
            differ += size != example["meta"]["tokens"]
            if size > args.window:
                over.append(number)
            if problems := parity(example["messages"], args.effort):
                unlike[number] = problems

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
        "trainedByExporter": exported,
        "overWindow": over,
        "countDiffersFromExporter": differ,
        "differsFromServing": unlike,
        "costUsd": {
            "epoch1": total / 1e6 * USD_PER_MTOK,
            "epoch2": 2 * total / 1e6 * USD_PER_MTOK,
        },
    }
    print(json.dumps(report, indent=2))
    return 1 if over or unlike or trained != exported else 0


@dataclass(frozen=True)
class Prompt:
    example: int
    message: int
    request: dict


def tool_call_prompts(path: str, limit: int, seed: int) -> list[Prompt]:
    """The requests before each trainable assistant message with a tool call, `limit` of them in a seeded sample."""
    prompts = []
    with open(path) as lines:
        for number, line in enumerate(lines):
            messages = json.loads(line)["messages"]
            for index, message in enumerate(messages):
                if (
                    message["role"] == "assistant"
                    and message.get("trainable", True)
                    and message.get("tool_calls")
                ):
                    request = train.anthropic_request(messages[:index])
                    prompts.append(Prompt(number, index, request))
    if len(prompts) > limit:
        prompts = random.Random(seed).sample(prompts, limit)
    return prompts


def failure(parser, tokens: list[int], stop_reason: str, tools: set[str]) -> str | None:
    """The kind of failure of one sampled reply as inkling-proxy parses it, `truncated` for one cut at max_tokens, or None."""
    try:
        parsed = parser.parse_tokens(tokens).messages
    except parse_errors.ParseError as error:
        if stop_reason == "length":
            return "truncated"
        if isinstance(
            error.kind, parse_errors.JsonSyntaxError | parse_errors.JsonIncompleteError
        ):
            return "tool_json"
        if isinstance(error.kind, parse_errors.UnknownContentTypeError):
            return "unknown_content_type"
        if "tool-call author name" in str(error):
            return "tool_author"
        return "parse_error"
    replies = [m for m in parsed if not isinstance(m.content, chat.ModelEndSampling)]
    calls = [m.content for m in replies if isinstance(m.content, chat.InvokeTool)]
    if any(call.text is None and call.name not in tools for call in calls):
        return "tool_author"
    try:
        chat.MessageList(replies).to_anthropic_messages()
    except ValueError:
        return "unconvertible"
    return None


async def sample_check(
    sampler, prompts: list[Prompt], args: argparse.Namespace
) -> dict:
    renderer = train.inkling(args.effort)
    tokenizer = renderer.tokenizer
    gate = asyncio.Semaphore(args.concurrency)

    async def one(prompt: Prompt) -> list[tuple[Prompt, str | None, str]]:
        spans, _ = renderer.render_for_completion(serving_messages(prompt.request))
        model_input = token_spans_to_tinker_model_input(spans)
        params = tinker.SamplingParams(
            max_tokens=max(1, min(args.max_tokens, args.window - model_input.length)),
            stop=renderer.stop(),
            temperature=args.temperature,
            seed=args.seed,
        )
        tools = {tool["name"] for tool in prompt.request.get("tools") or []}
        async with gate:
            response = await sampler.sample_async(
                prompt=model_input, num_samples=args.samples, sampling_params=params
            )
        results = []
        for sequence in response.sequences:
            tokens = list(sequence.tokens)
            _, parser = renderer.render_for_completion(serving_messages(prompt.request))
            kind = failure(parser, tokens, str(sequence.stop_reason), tools)
            results.append((prompt, kind, tokenizer.decode(tokens)))
        return results

    outcomes = [r for rs in await asyncio.gather(*map(one, prompts)) for r in rs]
    counts = Counter(kind for _, kind, _ in outcomes if kind is not None)
    return {
        "prompts": len(prompts),
        "samples": len(outcomes),
        "truncated": counts.pop("truncated", 0),
        "failures": {kind: counts.get(kind, 0) for kind in FAILURES},
        "failed": [
            {"example": p.example, "message": p.message, "kind": kind, "reply": text}
            for p, kind, text in outcomes
            if kind not in (None, "truncated")
        ][: args.show],
    }


async def sampled_parse_check(args: argparse.Namespace) -> int:
    prompts = tool_call_prompts(args.examples, args.limit, args.seed)
    source = "model_path" if args.sample.startswith("tinker://") else "base_model"
    with tinker.ServiceClient() as service:
        sampler = await service.create_sampling_client(**{source: args.sample})
        report = await sample_check(sampler, prompts, args)
    report["model"] = args.sample
    print(json.dumps(report, indent=2))
    return 1 if not prompts or any(report["failures"].values()) else 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("examples")
    parser.add_argument("--effort", type=float, default=0.9)
    parser.add_argument("--window", type=int, default=65_536)
    parser.add_argument("--mask-thinking", action="store_true")
    parser.add_argument(
        "--sample", metavar="MODEL", help="tinker:// sampler path or base model"
    )
    parser.add_argument("--limit", type=int, default=64, help="held-out prompts")
    parser.add_argument("--samples", type=int, default=1, help="replies per prompt")
    parser.add_argument("--max-tokens", type=int, default=8192)
    parser.add_argument("--temperature", type=float, default=1.0)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--concurrency", type=int, default=16)
    parser.add_argument("--show", type=int, default=10, help="failed replies shown")
    return parser.parse_args(argv)


def main() -> None:
    args = parse_args()
    if args.sample is None:
        sys.exit(render_check(args))
    sys.exit(asyncio.run(sampled_parse_check(args)))


if __name__ == "__main__":
    main()
