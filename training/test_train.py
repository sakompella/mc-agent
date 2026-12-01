"""Offline checks for dataset masks, forward validation and cookbook artifacts."""

import asyncio
import json
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock, patch

import tinker
import torch
from tinker_cookbook.renderers import TrainOnWhat
from tinker_cookbook.utils import ml_log

import train


def ready(value):
    future = asyncio.get_running_loop().create_future()
    future.set_result(value)
    return future


def datum(weights):
    return tinker.Datum(
        model_input=tinker.ModelInput.from_ints([10] * len(weights)),
        loss_fn_inputs={
            "weights": tinker.TensorData(data=weights, dtype="float32"),
            "target_tokens": tinker.TensorData(data=[11] * len(weights), dtype="int64"),
        },
    )


class OfflineTrainingTest(unittest.IsolatedAsyncioTestCase):
    async def test_forward_validation_weights_tokens_not_batches(self):
        dataset = train.Conversations(
            [datum([0, 1]), datum([1, 1, 1]), datum([1, 0])], 2
        )
        losses = iter([[-99, -2], [-4, -4, -4], [-6, -99]])
        submitted = []

        async def finish(outputs):
            self.assertEqual(len(submitted), 2)
            return SimpleNamespace(loss_fn_outputs=outputs)

        def forward(data, loss_fn):
            submitted.append(data)
            return finish(
                [
                    {"logprobs": tinker.TensorData(data=next(losses), dtype="float32")}
                    for _ in data
                ]
            )

        client = SimpleNamespace(forward=forward)
        metrics = await train.ForwardValidation(dataset)(
            cast(tinker.TrainingClient, client)
        )
        self.assertAlmostEqual(metrics["validation_mean_nll"], 4.0)

    async def test_cookbook_logs_every_step_and_final_paths_without_sampling(self):
        # Exercise the pinned cookbook loop, logger and checkpoint manager, not a copy.
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            dataset = train.Conversations([datum([0, 1, 1])] * 3, 1)
            stack.enter_context(
                patch.object(
                    train.ConversationsBuilder, "__call__", return_value=(dataset, None)
                )
            )
            config = train.build_config(
                train.Run(
                    file_path="train.jsonl",
                    validation_file_path="validation.jsonl",
                    log_path=tmp,
                )
            )
            events = []

            def forward(data, loss_fn):
                events.append("validation")
                return ready(
                    SimpleNamespace(
                        loss_fn_outputs=[
                            {
                                "logprobs": tinker.TensorData(
                                    data=[-9, -2, -2], dtype="float32"
                                )
                            }
                            for _ in data
                        ]
                    )
                )

            def backward(data, loss_fn):
                events.append("train")
                return ready(
                    SimpleNamespace(
                        loss_fn_outputs=[
                            {
                                "logprobs": tinker.TensorData(
                                    data=[-9, -3, -3], dtype="float32"
                                )
                            }
                            for _ in data
                        ]
                    )
                )

            def optimize(params):
                events.append("optimize")
                return ready(SimpleNamespace(metrics={}))

            def save(name, ttl_seconds):
                self.assertIsNone(ttl_seconds)
                return ready(SimpleNamespace(path=f"tinker://offline/{name}"))

            client = SimpleNamespace(
                forward=forward,
                forward_backward=backward,
                optim_step=optimize,
                save_state=save,
                save_weights_for_sampler=save,
            )
            service = SimpleNamespace(
                create_lora_training_client=AsyncMock(return_value=client)
            )
            service_mock = stack.enter_context(
                patch.object(train.tinker, "ServiceClient")
            )
            service_mock.return_value.__enter__.return_value = service
            stack.enter_context(
                patch.object(train.train, "fetch_model_pricing", return_value=None)
            )
            stack.enter_context(
                patch.object(train.train, "get_tokenizer", return_value=object())
            )
            stack.enter_context(
                patch.object(
                    train.train, "colorize_example", return_value="offline datum"
                )
            )
            stack.enter_context(
                patch.object(train.train, "compute_bpb", return_value=0.0)
            )
            stack.enter_context(patch.object(ml_log, "code_state", return_value=""))
            # Keep the real JSON logger but avoid replacing unittest's root handlers.
            stack.enter_context(patch.object(ml_log, "configure_logging_module"))
            await train.train.main(config)
            rows = [
                json.loads(line)
                for line in (Path(tmp) / "metrics.jsonl").read_text().splitlines()
            ]
            self.assertEqual([row["step"] for row in rows], [0, 1, 2])
            for row in rows:
                self.assertEqual(row["train_mean_nll"], 3.0)
                self.assertEqual(row["validation_mean_nll"], 2.0)
            self.assertEqual(events, (["validation"] * 3 + ["train", "optimize"]) * 3)
            checkpoints = [
                json.loads(line)
                for line in (Path(tmp) / "checkpoints.jsonl").read_text().splitlines()
            ]
            self.assertEqual(checkpoints[-1]["name"], "final")
            self.assertEqual(checkpoints[-1]["state_path"], "tinker://offline/final")
            self.assertEqual(checkpoints[-1]["sampler_path"], "tinker://offline/final")
            service.create_training_client_from_state = AsyncMock(return_value=client)
            await train.validate_final(config)
            final = json.loads((Path(tmp) / "final_validation.jsonl").read_text())
            self.assertEqual(final["optimizer_step"], 3)
            self.assertEqual(final["validation_mean_nll"], 2.0)
            self.assertEqual(final["state_path"], checkpoints[-1]["state_path"])
            self.assertEqual(events[-3:], ["validation"] * 3)
            service.create_training_client_from_state.assert_awaited_once_with(
                "tinker://offline/final"
            )
            first_events = events.copy()
            await train.validate_final(config)
            self.assertEqual(events, first_events)
            self.assertEqual(
                len((Path(tmp) / "final_validation.jsonl").read_text().splitlines()), 1
            )
            service.create_training_client_from_state.assert_awaited_once()
            # Reusing the final checkpoint path after more updates needs a new score.
            ml_log.JsonLogger(tmp).log_metrics({"train_mean_nll": 3.0}, step=3)
            await train.validate_final(config)
            final_rows = [
                json.loads(line)
                for line in (Path(tmp) / "final_validation.jsonl")
                .read_text()
                .splitlines()
            ]
            self.assertEqual([row["optimizer_step"] for row in final_rows], [3, 4])


class DatasetTest(unittest.TestCase):
    def test_renderer_mask_and_unit_weights_are_preserved(self):
        model_input = tinker.ModelInput.from_ints([10, 11, 12, 13, 14])
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "data.jsonl"
            source.write_text(
                json.dumps(
                    {
                        "messages": [
                            {"role": "user", "content": "prompt", "trainable": False},
                            {
                                "role": "assistant",
                                "content": [{"type": "text", "text": "answer"}],
                                "trainable": True,
                            },
                        ]
                    }
                )
                + "\n"
            )
            with (
                patch.object(train, "get_tokenizer"),
                patch.object(train, "TmlV0Renderer") as renderer,
            ):
                renderer.return_value.build_supervised_example.return_value = (
                    model_input,
                    torch.tensor([0.0, 0.0, 1.0, 1.0, 1.0]),
                )
                dataset, test = train.ConversationsBuilder(file_path=str(source))()
                self.assertIsNone(test)
                self.assertEqual(
                    dataset.get_batch(0)[0].loss_fn_inputs["weights"].data, [0, 1, 1, 1]
                )
                self.assertEqual(
                    renderer.return_value.build_supervised_example.call_args.args[1],
                    TrainOnWhat.CUSTOMIZED,
                )
                self.assertEqual(
                    renderer.return_value.build_supervised_example.call_args.kwargs[
                        "effort"
                    ],
                    0.9,
                )
                with self.assertRaisesRegex(ValueError, "above"):
                    train.ConversationsBuilder(file_path=str(source), max_length=4)()
            source.write_text(
                json.dumps(
                    {
                        "messages": [
                            {"role": "user", "content": "bad", "trainable": True}
                        ]
                    }
                )
                + "\n"
            )
            with (
                patch.object(train, "get_tokenizer"),
                patch.object(train, "TmlV0Renderer"),
                self.assertRaisesRegex(ValueError, "only assistant"),
            ):
                train.ConversationsBuilder(file_path=str(source))()

    def test_optional_validation_and_configurable_cadence(self):
        config = train.build_config(train.Run(file_path="train.jsonl", log_path="logs"))
        self.assertEqual(config.evaluator_builders, [])
        config = train.build_config(
            train.Run(
                file_path="train.jsonl",
                log_path="logs",
                validation_file_path="validation.jsonl",
                eval_every=2,
            )
        )
        self.assertEqual(config.eval_every, 2)
        self.assertEqual(len(config.evaluator_builders), 1)
        with self.assertRaisesRegex(ValueError, "eval_every"):
            train.build_config(
                train.Run(
                    file_path="train.jsonl",
                    log_path="logs",
                    validation_file_path="validation.jsonl",
                    eval_every=0,
                )
            )


if __name__ == "__main__":
    unittest.main()
