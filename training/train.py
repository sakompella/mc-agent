"""Supervised fine-tuning of Inkling on a distillation export through Tinker.

    uv run python train.py file_path=OUT/train.jsonl log_path=CHECKPOINT_DIR [validation_file_path=OUT/validation.jsonl] [num_epochs=1] [batch_size=8] [mask_thinking=True]

Examples are read with `json`, not the cookbook's `FromConversationFileBuilder`: their messages mix string and list content, which its Arrow table cannot hold.
Each is read as native serving reads its Anthropic request (`native_conversation`) and trains on the assistant messages marked `trainable`;
`mask_thinking` keeps their thinking in the history at weight 0. Checkpoints go to `log_path`, outside the repository.
"""

import asyncio
import json
import logging
import random
from pathlib import Path

import chz
import tinker
import torch
from tinker import EncodedTextChunk
from tinker_cookbook import checkpoint_utils
from tinker_cookbook.eval.evaluators import TrainingClientEvaluator
from tinker_cookbook.supervised import train
from tinker_cookbook.supervised.common import (
    compute_mean_nll,
    datum_from_model_input_weights,
)
from tinker_cookbook.supervised.types import SupervisedDataset, SupervisedDatasetBuilder
from tinker_cookbook.utils import ml_log
from tml_renderers import chat, renderers
from tml_renderers.tinker import training_example_to_tinker_model_input_and_weights

logger = logging.getLogger(__name__)

MODEL = "thinkingmachines/Inkling-2-Mini"
UNTRAINED = chat.TrainingMetadata(0.0, False)
_renderers: dict[float, renderers.Inkling2] = {}


def inkling(effort: float) -> renderers.Inkling2:
    """The renderer native serving builds for `effort` (inkling-proxy `Server.renderer`)."""
    if not 0.0 <= effort < 1.0:
        raise ValueError(f"effort must be in [0, 1), got {effort}")
    if effort not in _renderers:
        _renderers[effort] = renderers.Inkling2(effort)
    return _renderers[effort]


def anthropic_request(messages: list[dict]) -> dict:
    """The Anthropic Messages request the main loop sends for a cookbook conversation.

    The leading system message is `system`, `tool_declare` is `tools`, assistant parts and
    calls are thinking, text and `tool_use` blocks, and each run of tool results is one user
    message of `tool_result` blocks, as pi-ai sends them.
    """
    request: dict = {"messages": []}
    body: list[dict] = request["messages"]
    for message in messages:
        role, content = message["role"], message.get("content")
        if role == "system" and not body and "system" not in request:
            request["system"] = content
        elif role == "system":
            body.append({"role": "system", "content": content})
        elif role == "tool_declare":
            request["tools"] = [
                {
                    "name": tool["function"]["name"],
                    "description": tool["function"].get("description", ""),
                    "input_schema": tool["function"].get("parameters", {}),
                }
                for tool in json.loads(message["content"])
            ]
        elif role == "user":
            body.append({"role": "user", "content": content})
        elif role == "assistant":
            body.append({"role": "assistant", "content": assistant_blocks(message)})
        elif role == "tool":
            result = {
                "type": "tool_result",
                "tool_use_id": message["tool_call_id"],
                "content": content,
                "is_error": message.get("is_error", False),
            }
            previous = body[-1] if body else None
            if previous is not None and previous.get("tool_results"):
                previous["content"].append(result)
            else:
                body.append({"role": "user", "content": [result], "tool_results": True})
        else:
            raise ValueError(f"unsupported role: {role!r}")
    for message in body:
        message.pop("tool_results", None)
    return request


def assistant_blocks(message: dict) -> list[dict]:
    content = message.get("content")
    parts = [{"type": "text", "text": content}] if isinstance(content, str) else content
    blocks = []
    for part in parts or []:
        if part["type"] == "thinking":
            blocks.append(
                {"type": "thinking", "thinking": part["thinking"], "signature": ""}
            )
        elif part["type"] == "text" and part["text"]:
            blocks.append({"type": "text", "text": part["text"]})
        elif part["type"] != "text":
            raise ValueError(f"unsupported assistant part: {part['type']!r}")
    for call in message.get("tool_calls") or []:
        arguments = call["function"].get("arguments") or "{}"
        blocks.append(
            {
                "type": "tool_use",
                "id": call["id"],
                "name": call["function"]["name"],
                "input": json.loads(arguments)
                if isinstance(arguments, str)
                else arguments,
            }
        )
    return blocks


def native_conversation(
    messages: list[dict], mask_thinking: bool = False
) -> chat.MessageList:
    """Read a cookbook conversation as native serving reads its request, with training weights.

    The messages come from `chat.MessageList.from_anthropic_messages`, the reader of
    inkling-proxy, so tool-call author names and message framing are serving's own. An
    assistant message not marked `trainable` gets weight 0, and so does the thinking of
    every assistant message when `mask_thinking` is set: it stays in the rendered history.
    """
    if any(m.get("trainable") and m["role"] != "assistant" for m in messages):
        raise ValueError("only assistant messages may be trainable")
    request = anthropic_request(messages)
    native = chat.MessageList.from_anthropic_messages(
        request["messages"], system=request.get("system"), tools=request.get("tools")
    ).messages
    trained = [m.get("trainable", True) for m in messages if m["role"] == "assistant"]
    turns: list[int] = []
    for part in native:
        if part.author.kind == chat.AuthorKind.Model and turn_of(part) not in turns:
            turns.append(turn_of(part))
    if len(turns) != len(trained):
        raise ValueError(
            f"{len(trained)} assistant messages read as {len(turns)} model turns"
        )
    untrained = {turn for turn, keep in zip(turns, trained, strict=True) if not keep}
    weighted = []
    for part in native:
        metadata = part.message_metadata
        if (
            metadata is not None
            and part.author.kind == chat.AuthorKind.Model
            and (
                turn_of(part) in untrained
                or (mask_thinking and isinstance(part.content, chat.Thinking))
            )
        ):
            part = part.copy(
                message_metadata=metadata.copy(training_metadata=UNTRAINED)
            )
        weighted.append(part)
    return chat.MessageList(weighted)


def turn_of(message: chat.Message) -> int:
    metadata = message.message_metadata
    product = metadata.product_metadata if metadata is not None else None
    if product is None or product.turn_id is None:
        raise ValueError("the Anthropic reader set no turn id")
    return product.turn_id


def render_example(
    messages: list[dict], effort: float = 0.9, mask_thinking: bool = False
) -> tuple[tinker.ModelInput, torch.Tensor]:
    """A supervised example rendered by serving's renderer, with unshifted per-token weights."""
    examples = inkling(effort).render_for_sft(
        native_conversation(messages, mask_thinking)
    )
    if len(examples) != 1:
        raise ValueError(f"rendered {len(examples)} examples, expected 1")
    model_input, weights = training_example_to_tinker_model_input_and_weights(
        examples[0]
    )
    return model_input, torch.tensor(weights, dtype=torch.float32)


class Conversations(SupervisedDataset):
    def __init__(self, datums: list[tinker.Datum], batch_size: int):
        self.datums = datums
        self.batch_size = batch_size
        self.order = list(range(len(datums)))

    def get_batch(self, index: int) -> list[tinker.Datum]:
        return [
            self.datums[i]
            for i in self.order[index * self.batch_size : (index + 1) * self.batch_size]
        ]

    def __len__(self) -> int:
        return (len(self.datums) + self.batch_size - 1) // self.batch_size

    def set_epoch(self, seed: int = 0) -> None:
        self.order = list(range(len(self.datums)))
        random.Random(seed).shuffle(self.order)


@chz.chz
class ConversationsBuilder(SupervisedDatasetBuilder):
    file_path: str
    batch_size: int = 8
    effort: float = 0.9
    mask_thinking: bool = False
    max_length: int = 65_536

    def __call__(self) -> tuple[SupervisedDataset, SupervisedDataset | None]:
        if self.batch_size < 1:
            raise ValueError("batch_size must be positive")
        datums = []
        skipped = 0
        with open(self.file_path) as lines:
            for line in lines:
                model_input, weights = render_example(
                    json.loads(line)["messages"], self.effort, self.mask_thinking
                )
                size = sum(
                    len(chunk.tokens)
                    for chunk in model_input.chunks
                    if isinstance(chunk, EncodedTextChunk)
                )
                if size > self.max_length:
                    raise ValueError(
                        f"example {len(datums) + skipped + 1} has {size} tokens, above {self.max_length}"
                    )
                datum = datum_from_model_input_weights(
                    model_input, weights, self.max_length, reduction="none"
                )
                if sum(datum.loss_fn_inputs["weights"].data) == 0:
                    skipped += 1
                    continue
                datums.append(datum)
        if skipped:
            logger.warning(
                "%s: skipped %d examples with no trainable targets",
                self.file_path,
                skipped,
            )
        if not datums:
            raise ValueError(f"empty dataset: {self.file_path}")
        # Returning a test dataset would install the cookbook's sampling evaluator.
        return Conversations(datums, self.batch_size), None


class ForwardValidation(TrainingClientEvaluator):
    """Score all held-out batches on the training client, without sampling."""

    def __init__(self, dataset: SupervisedDataset):
        self.dataset = dataset

    async def __call__(
        self, training_client: tinker.TrainingClient
    ) -> dict[str, float]:
        total_nll = 0.0
        total_weight = 0.0
        batches = [self.dataset.get_batch(index) for index in range(len(self.dataset))]
        futures = [
            training_client.forward(data, loss_fn="cross_entropy") for data in batches
        ]
        for data, future in zip(batches, futures, strict=True):
            result = await future
            weights = [datum.loss_fn_inputs["weights"] for datum in data]
            batch_weight = sum(sum(weight.data) for weight in weights)
            total_nll += (
                compute_mean_nll(
                    [output["logprobs"] for output in result.loss_fn_outputs], weights
                )
                * batch_weight
            )
            total_weight += batch_weight
        return {"validation_mean_nll": total_nll / total_weight}


@chz.chz
class ForwardValidationBuilder:
    dataset_builder: ConversationsBuilder

    def __call__(self) -> ForwardValidation:
        dataset, _ = self.dataset_builder()
        return ForwardValidation(dataset)


@chz.chz
class Run:
    file_path: str
    log_path: str
    validation_file_path: str | None = None
    eval_every: int = 1
    final_validation: bool = True
    base_model: str = f"{MODEL}:peft:65536:free"
    num_epochs: int = 1
    batch_size: int = 8
    learning_rate: float = 1e-4
    lora_rank: int = 32
    effort: float = 0.9
    mask_thinking: bool = False


def build_config(run: Run) -> train.Config:
    if run.num_epochs < 1:
        raise ValueError("num_epochs must be positive")
    if run.validation_file_path is not None and run.eval_every < 1:
        raise ValueError("eval_every must be positive when validation is supplied")
    evaluators = []
    if run.validation_file_path is not None:
        evaluators.append(
            ForwardValidationBuilder(
                dataset_builder=ConversationsBuilder(
                    file_path=run.validation_file_path,
                    batch_size=run.batch_size,
                    effort=run.effort,
                    mask_thinking=run.mask_thinking,
                )
            )
        )
    return train.Config(
        log_path=run.log_path,
        model_name=run.base_model,
        recipe_name="lamo_distill",
        # Recorded in config.json only: examples render with Inkling2 (`render_example`), not the cookbook's renderer.
        renderer_name="tml_v0",
        dataset_builder=ConversationsBuilder(
            file_path=run.file_path,
            batch_size=run.batch_size,
            effort=run.effort,
            mask_thinking=run.mask_thinking,
        ),
        learning_rate=run.learning_rate,
        num_epochs=run.num_epochs,
        lora_rank=run.lora_rank,
        evaluator_builders=evaluators,
        eval_every=run.eval_every,
        # Tinker executes each client's requests in submission order, including evals.
        submit_ahead=1,
    )


async def validate_final(config: train.Config) -> None:
    checkpoint = checkpoint_utils.get_last_checkpoint(config.log_path)
    if checkpoint is None or checkpoint.name != "final":
        raise ValueError("final validation requires a completed final checkpoint")
    # The training metric row at step N describes the update producing weights N+1.
    store = ml_log.JsonLogger(config.log_path).store
    optimizer_step = int(store.read_metrics()[-1]["step"]) + 1
    output_path = Path(config.log_path) / "final_validation.jsonl"
    if output_path.exists():
        records = [json.loads(line) for line in output_path.read_text().splitlines()]
        if any(
            record["state_path"] == checkpoint.state_path
            and record["optimizer_step"] == optimizer_step
            for record in records
        ):
            logger.info(
                "Final checkpoint already validated at update %s", optimizer_step
            )
            return
    with tinker.ServiceClient() as service_client:
        client = await service_client.create_training_client_from_state(
            checkpoint.state_path
        )
        metrics = await config.evaluator_builders[0]()(client)
    record = {
        "optimizer_step": optimizer_step,
        "state_path": checkpoint.state_path,
        "sampler_path": checkpoint.sampler_path,
        **metrics,
    }
    with output_path.open("a") as output:
        output.write(json.dumps(record) + "\n")
    logger.info("Final validation: %s", record)


async def run_training(run: Run) -> None:
    config = build_config(run)
    await train.main(config)
    if run.validation_file_path is not None and run.final_validation:
        await validate_final(config)


def main(run: Run) -> None:
    asyncio.run(run_training(run))


if __name__ == "__main__":
    chz.nested_entrypoint(main)
