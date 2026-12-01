"""Supervised fine-tuning of Inkling on a distillation export through Tinker.

    uv run python train.py file_path=OUT/train.jsonl log_path=CHECKPOINT_DIR [validation_file_path=OUT/validation.jsonl] [num_epochs=1] [batch_size=8]

Examples are read with `json`, not the cookbook's `FromConversationFileBuilder`: their messages mix string and list content, which its Arrow table cannot hold.
Each trains on the messages marked `trainable` (`TrainOnWhat.CUSTOMIZED`). Checkpoints go to `log_path`, outside the repository.
"""

import asyncio
import json
import logging
import random
from pathlib import Path

import chz
import tinker
from tinker import EncodedTextChunk
from tinker_cookbook import checkpoint_utils
from tinker_cookbook.eval.evaluators import TrainingClientEvaluator
from tinker_cookbook.renderers import TrainOnWhat
from tinker_cookbook.renderers.tml_v0 import TmlV0Renderer
from tinker_cookbook.supervised import train
from tinker_cookbook.supervised.common import (
    compute_mean_nll,
    datum_from_model_input_weights,
)
from tinker_cookbook.supervised.types import SupervisedDataset, SupervisedDatasetBuilder
from tinker_cookbook.tokenizer_utils import get_tokenizer
from tinker_cookbook.utils import ml_log

logger = logging.getLogger(__name__)

MODEL = "thinkingmachines/Inkling-2-Mini"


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
    max_length: int = 65_536

    def __call__(self) -> tuple[SupervisedDataset, SupervisedDataset | None]:
        if self.batch_size < 1:
            raise ValueError("batch_size must be positive")
        renderer = TmlV0Renderer(get_tokenizer(MODEL))
        datums = []
        with open(self.file_path) as lines:
            for line in lines:
                messages = json.loads(line)["messages"]
                if any(
                    m.get("trainable") and m["role"] != "assistant" for m in messages
                ):
                    raise ValueError("only assistant messages may be trainable")
                model_input, weights = renderer.build_supervised_example(
                    messages, TrainOnWhat.CUSTOMIZED, effort=self.effort
                )
                size = sum(
                    len(chunk.tokens)
                    for chunk in model_input.chunks
                    if isinstance(chunk, EncodedTextChunk)
                )
                if size > self.max_length:
                    raise ValueError(
                        f"example {len(datums) + 1} has {size} tokens, above {self.max_length}"
                    )
                datum = datum_from_model_input_weights(
                    model_input, weights, self.max_length, reduction="none"
                )
                if sum(datum.loss_fn_inputs["weights"].data) == 0:
                    raise ValueError(
                        f"example {len(datums) + 1} has no trainable targets"
                    )
                datums.append(datum)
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
                )
            )
        )
    return train.Config(
        log_path=run.log_path,
        model_name=run.base_model,
        recipe_name="lamo_distill",
        renderer_name="tml_v0",
        dataset_builder=ConversationsBuilder(
            file_path=run.file_path, batch_size=run.batch_size, effort=run.effort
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
