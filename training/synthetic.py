"""Writes a synthetic training pack of SDK idioms and game mechanics for Inkling, as cookbook conversations in the exporter's `examples.jsonl` form.

Each topic in `scenes/` builds short runs from what the docs in this repository say: relaxed-sight entity reads (ADR-0052), crafting GUI clicks, jump-pillar
placement, aim math, failure codes and chat against whispers. Every scene names the doc phrases it rests on, and the generator stops if one is gone from its doc.
Every example is rendered as `train.py` trains on it, by native serving's renderer: it must fit the window, carry weight on assistant messages only, and `check.parity`
must find each trainable message rendered as serving renders its prompt and parsed back into the message it came from. Output is deterministic for a seed.
"""

import argparse
import json
import random
import re
import statistics
import sys
from dataclasses import dataclass
from pathlib import Path

from scenes import TOPICS
from scenes.common import PLAYERS, Clock, Scene, run_started

REPO = Path(__file__).resolve().parent.parent
TOOLS = json.loads(
    (Path(__file__).resolve().parent / "scenes" / "tools.json").read_text()
)

ANCHORS = (
    (
        "sandbox/src/main-loop/prompts.ts",
        "You act in the game by writing and running TypeScript.",
    ),
)


def system_prompt(player: str, team: tuple[str, ...]) -> str:
    """The main loop's system prompt (`systemPrompt` in `sandbox/src/main-loop/prompts.ts`) for a run with no wiki and no library."""
    silence = (
        "No one answers questions or gives directions during the run, and no one reads your replies; only your tool calls act."
        if not team
        else f"No one outside your team answers questions or gives directions during the run, and no one reads your replies; only your tool calls act. You are one of {len(team) + 1} players on one team; your teammates are named in /work/docs/HARNESS.md, and they read what you say in the game's chat."
    )
    return "\n\n".join(
        [
            f"You are a player in Minecraft, named {player}. You act in the game by writing and running TypeScript. You act in a sandbox you own with no internet access.",
            f"{silence} The run ends at its time limit or when the objective is met. Start experimenting right away. Each of your turns can take a while to come back, so make each one count: write complete programs that run for minutes, handle what can go wrong (mobs, low health, getting stuck, a full inventory) and report back with mcsdk.core.notify, rather than taking many small steps. You are able to use subagents with the task tool as you need, to parallelize work and to minimize what ends up in your context window.",
            "Your workspace is /work, and what you write there stays for the whole run. Your programs go in /work/code and run with `bun run`. `tsc` checks their types. /work/code starts with example programs. /work/docs starts with the SDK's README.md, which lists them at its top.",
            "If the objective is out of reach, get as far toward it as you can.",
            'To act in the game, use `import { mcsdk } from "mcsdk"`. Its source and doc comments are at /node_modules/mcsdk.',
            "Messages arrive while you work. Each starts with the UTC time it happened and the play time elapsed. /work/docs/HARNESS.md says how turns, bash commands and messages work.",
            "If something in the SDK or the harness gets in your way, report it with `papercut` (`papercut -h` shows how).",
        ]
    )


def failed(result: str) -> bool:
    """Whether the main loop's bash tool marks `result` as an error: its command exited other than 0."""
    return re.match(r"exit code (?!0\b)", result) is not None


def conversation(scene: Scene, rng: random.Random, thinking: bool) -> list[dict]:
    """The scene as the cookbook messages of one example: the opening, the run's first message, then each step, every assistant message trainable."""
    clock = Clock(rng)
    player = scene.player or rng.choice(
        [name for name in PLAYERS if name not in scene.team]
    )
    messages: list[dict] = [
        {"role": "system", "content": system_prompt(player, scene.team)},
        {"role": "tool_declare", "content": json.dumps(TOOLS)},
        {"role": "user", "content": run_started(clock, scene.objective, scene.seconds)},
    ]
    for number, step in enumerate(scene.steps):
        if len(step.calls) != len(step.results):
            raise ValueError(
                f"{scene.topic}/{scene.name} step {number}: {len(step.calls)} calls, {len(step.results)} results"
            )
        if step.before is not None:
            messages.append(
                {"role": "user", "content": clock.stamp(step.before, (5, 40))}
            )
        parts = (
            [{"type": "thinking", "thinking": step.thinking}] if thinking else []
        ) + ([{"type": "text", "text": step.text}] if step.text else [])
        assistant: dict = {
            "role": "assistant",
            "content": parts if thinking else step.text,
            "trainable": True,
        }
        ids = [f"call_{number}_{index}" for index in range(len(step.calls))]
        if step.calls:
            assistant["tool_calls"] = [
                {
                    "type": "function",
                    "id": id_,
                    "function": {"name": call.tool, "arguments": json.dumps(call.args)},
                }
                for id_, call in zip(ids, step.calls)
            ]
        messages.append(assistant)
        for id_, call, result in zip(ids, step.calls, step.results):
            answer = {
                "role": "tool",
                "content": clock.timed(result),
                "tool_call_id": id_,
                "name": call.tool,
            }
            messages.append(answer | {"is_error": True} if failed(result) else answer)
        clock.stamp("", (3, 15))
    return messages


def generate(per_topic: int, seed: int, thinking: bool) -> list[dict]:
    """`per_topic` examples of each topic, cycling through its scenes, each from its own seeded generator."""
    examples = []
    for topic, scenes in TOPICS.items():
        for index in range(per_topic):
            rng = random.Random(f"{seed}/{topic}/{index}")
            scene = scenes[index % len(scenes)](rng)
            examples.append(
                {
                    "messages": conversation(scene, rng, thinking),
                    "meta": {
                        "run": f"synthetic/{topic}/{index}",
                        "kind": f"synthetic/{topic}",
                        "scene": scene.name,
                    },
                }
            )
    return examples


def stale_anchors(repo: Path) -> list[str]:
    """The doc phrases scenes rest on that their docs no longer hold."""
    anchors = {
        anchor
        for scenes in TOPICS.values()
        for build in scenes
        for anchor in build(random.Random(0)).anchors
    } | set(ANCHORS)
    texts: dict[str, str] = {}
    stale = []
    for doc, phrase in sorted(anchors):
        path = repo / doc
        texts.setdefault(doc, path.read_text() if path.exists() else "")
        if phrase not in texts[doc]:
            stale.append(f"{doc}: {phrase}")
    return stale


def check_anchors(repo: Path) -> None:
    stale = stale_anchors(repo)
    if stale:
        sys.exit(
            "doc phrases the scenes rest on are gone; update the scenes:\n"
            + "\n".join(stale)
        )


@dataclass(frozen=True)
class Rendered:
    tokens: int
    trained: int


class Invalid(ValueError):
    pass


def validate(
    messages: list[dict], effort: float, window: int, mask_thinking: bool = False
) -> Rendered:
    """Renders an example as training does and checks it: within the window, unit weights, and each trainable assistant message identical to what native serving renders and parses.

    `trained` counts the tokens `train.py` trains with `mask_thinking`, as `check.py` compares them.
    """
    # The documentation check can run without the renderer or training environment.
    import check
    import train

    if any(
        message.get("trainable") and message["role"] != "assistant"
        for message in messages
    ):
        raise Invalid("a message other than an assistant one is trainable")
    if not any(message.get("trainable") for message in messages):
        raise Invalid("no trainable message")
    try:
        model_input, weights = train.render_example(messages, effort, mask_thinking)
    except ValueError as error:
        raise Invalid(str(error)) from error
    tokens = model_input.to_ints()
    if len(tokens) > window:
        raise Invalid(f"{len(tokens)} tokens, above the window of {window}")
    values = weights.tolist()
    if len(values) != len(tokens) or any(value not in (0.0, 1.0) for value in values):
        raise Invalid("weights are not one 0 or 1 per token")
    if problems := check.parity(messages, effort):
        raise Invalid("; ".join(problems))
    return Rendered(len(tokens), int(sum(values)))


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--out", required=True, help="the JSONL to write")
    parser.add_argument("--per-topic", type=int, default=24)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument(
        "--targets",
        choices=("thinking", "actions"),
        default="actions",
        help="assistant targets with the reasoning in the thinking channel, or only words and tool calls, as the exporter's --thinking",
    )
    parser.add_argument(
        "--mask-thinking",
        action="store_true",
        help="count thinking as untrained in meta.trained, as train.py's mask_thinking=True weighs it",
    )
    parser.add_argument("--effort", type=float, default=0.9)
    parser.add_argument("--window", type=int, default=65_536)
    parser.add_argument(
        "--repo",
        type=Path,
        default=REPO,
        help="the checkout whose docs the scenes rest on",
    )
    args = parser.parse_args()
    check_anchors(args.repo)

    examples = generate(args.per_topic, args.seed, args.targets == "thinking")
    failed = 0
    sizes: dict[str, list[Rendered]] = {}
    for example in examples:
        try:
            rendered = validate(
                example["messages"], args.effort, args.window, args.mask_thinking
            )
        except Invalid as error:
            failed += 1
            print(f"{example['meta']['run']}: {error}", file=sys.stderr)
            continue
        example["meta"] |= {"tokens": rendered.tokens, "trained": rendered.trained}
        sizes.setdefault(example["meta"]["kind"], []).append(rendered)
    for kind, rendered in sizes.items():
        counts = [item.tokens for item in rendered]
        print(
            f"{kind}: {len(rendered)} examples, tokens median {statistics.median(counts):.0f} max {max(counts)}, trained {sum(item.trained for item in rendered)}"
        )
    print(f"{len(examples)} examples, {failed} invalid")
    if failed:
        sys.exit(1)
    with open(args.out, "w") as out:
        for example in examples:
            out.write(json.dumps(example) + "\n")


if __name__ == "__main__":
    main()
