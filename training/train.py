"""Supervised fine-tuning of Inkling on a distillation export through Tinker.

    uv run python train.py file_path=OUT/examples.jsonl log_path=CHECKPOINT_DIR [num_epochs=2] [batch_size=8] [effort=0.9]

Examples are read with `json`, not the cookbook's `FromConversationFileBuilder`: their messages mix string and list content, which its Arrow table cannot hold.
Each trains on the messages marked `trainable` (`TrainOnWhat.CUSTOMIZED`). Checkpoints go to `log_path`, outside the repository.
"""

import asyncio
import json
import random

import chz
import tinker
from tinker import EncodedTextChunk
from tinker_cookbook.renderers import TrainOnWhat
from tinker_cookbook.renderers.tml_v0 import TmlV0Renderer
from tinker_cookbook.supervised import train
from tinker_cookbook.supervised.common import datum_from_model_input_weights
from tinker_cookbook.supervised.types import SupervisedDataset, SupervisedDatasetBuilder
from tinker_cookbook.tokenizer_utils import get_tokenizer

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
        renderer = TmlV0Renderer(get_tokenizer(MODEL))
        datums = []
        with open(self.file_path) as lines:
            for line in lines:
                messages = json.loads(line)["messages"]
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
                datums.append(
                    datum_from_model_input_weights(
                        model_input, weights, self.max_length, reduction="none"
                    )
                )
        return Conversations(datums, self.batch_size), None


@chz.chz
class Run:
    file_path: str
    log_path: str
    base_model: str = f"{MODEL}:peft:65536:free"
    num_epochs: int = 1
    batch_size: int = 8
    learning_rate: float = 1e-4
    lora_rank: int = 32
    effort: float = 0.9


def main(run: Run) -> None:
    config = train.Config(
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
    )
    asyncio.run(train.main(config))


if __name__ == "__main__":
    chz.nested_entrypoint(main)
