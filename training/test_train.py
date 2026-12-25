"""Offline checks for dataset masks, forward validation and cookbook artifacts."""

import asyncio
import json
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock, patch

import tinker
import torch
from tinker_cookbook.renderers.tml_v0 import TmlV0Renderer
from tinker_cookbook.tokenizer_utils import get_tokenizer
from tinker_cookbook.utils import ml_log
from tml_renderers import chat
from tml_renderers.tinker import token_spans_to_tinker_model_input

import tokens
import train

TOOLS = [
    {
        "name": name,
        "description": f"Run {name}",
        "input_schema": {
            "type": "object",
            "properties": {"command": {"type": "string"}},
            "required": ["command"],
        },
    }
    for name in ("bash", "read")
]


def call(id, name, arguments):
    return {
        "type": "function",
        "id": id,
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }


# One conversation as the exporter writes it and as pi-ai sends it (`bun tools/src/serving-request.ts`).
SERVED: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parent / "fixtures" / "serving-request.json").read_text()
)

# An exported conversation, and below it the Anthropic request the main loop sends for it.
CONVERSATION: list[Any] = [
    {"role": "system", "content": "You play Minecraft.", "trainable": False},
    {
        "role": "tool_declare",
        "content": json.dumps(
            [
                {
                    "type": "function",
                    "function": {
                        "name": tool["name"],
                        "description": tool["description"],
                        "parameters": tool["input_schema"],
                    },
                }
                for tool in TOOLS
            ]
        ),
        "trainable": False,
    },
    {"role": "user", "content": "Make a crafting table.", "trainable": False},
    {
        "role": "assistant",
        "content": [
            {"type": "thinking", "thinking": "Look first."},
            {"type": "text", "text": "Checking."},
        ],
        "tool_calls": [
            call("toolu_1", "bash", {"command": "ls"}),
            call("toolu_2", "read", {"command": "a.ts"}),
        ],
        "trainable": True,
    },
    {"role": "tool", "content": "a.ts", "tool_call_id": "toolu_1", "name": "bash"},
    {"role": "tool", "content": "", "tool_call_id": "toolu_2", "name": "read"},
    {"role": "assistant", "content": "I'm done.", "trainable": False},
    {"role": "user", "content": "Keep working.", "trainable": False},
    {
        "role": "assistant",
        "content": [{"type": "thinking", "thinking": "Fine."}],
        "tool_calls": [call("toolu_3", "bash", {"command": "bun x.ts", "timeout": 5})],
        "trainable": True,
    },
]
REQUEST: dict[str, Any] = {
    "system": "You play Minecraft.",
    "tools": TOOLS,
    "messages": [
        {"role": "user", "content": "Make a crafting table."},
        {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "Look first.", "signature": "inkling"},
                {"type": "text", "text": "Checking."},
                {
                    "type": "tool_use",
                    "id": "toolu_1",
                    "name": "bash",
                    "input": {"command": "ls"},
                },
                {
                    "type": "tool_use",
                    "id": "toolu_2",
                    "name": "read",
                    "input": {"command": "a.ts"},
                },
            ],
        },
        {
            "role": "user",
            "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": "a.ts"},
                {"type": "tool_result", "tool_use_id": "toolu_2", "content": ""},
            ],
        },
        {"role": "assistant", "content": [{"type": "text", "text": "I'm done."}]},
        {"role": "user", "content": "Keep working."},
        {
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "Fine.", "signature": "inkling"},
                {
                    "type": "tool_use",
                    "id": "toolu_3",
                    "name": "bash",
                    "input": {"command": "bun x.ts", "timeout": 5},
                },
            ],
        },
        {"role": "user", "content": "Go on."},
    ],
}


def decode(ids, effort=0.9):
    tokenizer = train.inkling(effort).tokenizer
    return "".join(
        f"<{tokenizer.decode_special(i)}>"
        if tokenizer.is_special_token(i)
        else tokenizer.decode([i])
        for i in ids
    )


def trained(model_input, weights):
    return [i for i, w in zip(model_input.to_ints(), weights.tolist()) if w > 0]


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
            with patch.object(train, "render_example") as render:
                render.return_value = (
                    model_input,
                    torch.tensor([0.0, 0.0, 1.0, 1.0, 1.0]),
                )
                dataset, test = train.ConversationsBuilder(file_path=str(source))()
                self.assertIsNone(test)
                self.assertEqual(
                    dataset.get_batch(0)[0].loss_fn_inputs["weights"].data, [0, 1, 1, 1]
                )
                self.assertEqual(render.call_args.args[1:], (0.9, False))
                train.ConversationsBuilder(file_path=str(source), mask_thinking=True)()
                self.assertEqual(render.call_args.args[1:], (0.9, True))
                with self.assertRaisesRegex(ValueError, "above"):
                    train.ConversationsBuilder(file_path=str(source), max_length=4)()
                source.write_text(source.read_text() * 2)
                render.side_effect = [
                    (model_input, torch.tensor([1.0, 0.0, 0.0, 0.0, 0.0])),
                    (model_input, torch.tensor([0.0, 0.0, 1.0, 1.0, 1.0])),
                ]
                with self.assertLogs(train.logger, "WARNING") as logs:
                    dataset, _ = train.ConversationsBuilder(file_path=str(source))()
                self.assertEqual(len(dataset.datums), 1)
                self.assertIn("skipped 1 examples", logs.output[0])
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
            with self.assertRaisesRegex(ValueError, "only assistant"):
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
        config = train.build_config(
            train.Run(
                file_path="train.jsonl",
                log_path="logs",
                validation_file_path="validation.jsonl",
                mask_thinking=True,
            )
        )
        builder = cast(train.ConversationsBuilder, config.dataset_builder)
        evaluator = cast(train.ForwardValidationBuilder, config.evaluator_builders[0])
        self.assertTrue(builder.mask_thinking)
        self.assertTrue(evaluator.dataset_builder.mask_thinking)
        with self.assertRaisesRegex(ValueError, "eval_every"):
            train.build_config(
                train.Run(
                    file_path="train.jsonl",
                    log_path="logs",
                    validation_file_path="validation.jsonl",
                    eval_every=0,
                )
            )


class NativeRenderingTest(unittest.TestCase):
    def test_training_renders_what_serving_renders_for_the_request(self):
        for effort in (0.6, 0.9):
            model_input, _ = train.render_example(CONVERSATION, effort)
            spans, _ = train.inkling(effort).render_for_completion(
                chat.MessageList.from_anthropic_messages(
                    REQUEST["messages"],
                    system=REQUEST["system"],
                    tools=REQUEST["tools"],
                )
            )
            serving = token_spans_to_tinker_model_input(spans).to_ints()
            ids = model_input.to_ints()
            self.assertEqual(ids, serving[: len(ids)])
            self.assertEqual(
                decode(serving[len(ids) :], effort),
                "<message_user><content_text>Go on.<end_message>",
            )
            self.assertTrue(
                decode(ids, effort).startswith("<message_system>tool_declare")
            )

    def test_training_renders_what_pi_ai_sends_for_the_same_messages(self):
        for effort in (0.6, 0.9):
            sent = SERVED["request"]
            model_input, _ = train.render_example(SERVED["messages"], effort)
            spans, _ = train.inkling(effort).render_for_completion(
                chat.MessageList.from_anthropic_messages(
                    sent["messages"], system=sent["system"], tools=sent["tools"]
                )
            )
            serving = token_spans_to_tinker_model_input(spans).to_ints()
            ids = model_input.to_ints()
            self.assertEqual(
                decode(ids, effort), decode(serving[: len(ids)], effort)
            )
            self.assertIn("exit code 1.", decode(ids, effort))

    def test_trained_tokens_carry_tool_author_names_and_turn_ends(self):
        self.assertEqual(
            decode(trained(*train.render_example(CONVERSATION))),
            "<message_model><content_thinking>Look first.<end_message>"
            "<message_model><content_text>Checking.<end_message>"
            '<message_model>bash<content_invoke_tool_json>{"name":"bash","args":{"command":"ls"}}<end_message>'
            '<message_model>read<content_invoke_tool_json>{"name":"read","args":{"command":"a.ts"}}<end_message>'
            "<content_model_end_sampling>"
            "<message_model><content_thinking>Fine.<end_message>"
            '<message_model>bash<content_invoke_tool_json>{"name":"bash","args":{"command":"bun x.ts","timeout":5}}<end_message>'
            "<content_model_end_sampling>",
        )

    def test_mask_thinking_zeroes_thinking_and_keeps_it_in_history(self):
        plain, weights = train.render_example(CONVERSATION)
        masked, masked_weights = train.render_example(CONVERSATION, mask_thinking=True)
        self.assertEqual(masked.to_ints(), plain.to_ints())
        self.assertIn("Look first.", decode(masked.to_ints()))
        self.assertTrue(bool((masked_weights <= weights).all()))
        dropped = [
            i
            for i, w, m in zip(
                plain.to_ints(), weights.tolist(), masked_weights.tolist()
            )
            if w > 0 and m == 0
        ]
        self.assertEqual(
            decode(dropped),
            "<message_model><content_thinking>Look first.<end_message>"
            "<message_model><content_thinking>Fine.<end_message>",
        )
        self.assertNotIn("I'm done.", decode(trained(masked, masked_weights)))
        self.assertIn("<message_model>bash", decode(trained(masked, masked_weights)))

    def test_exporter_counts_add_up_to_the_native_render(self):
        renderer = TmlV0Renderer(get_tokenizer(train.MODEL))
        for effort in (0.6, 0.9):
            for messages in (CONVERSATION, SERVED["messages"][:-1]):
                answer = tokens.counts(renderer, messages, effort)
                model_input, _ = train.render_example(messages, effort)
                self.assertEqual(
                    answer["base"] + sum(answer["counts"]), model_input.length
                )

    def test_refuses_what_serving_cannot_read(self):
        with self.assertRaisesRegex(ValueError, "effort"):
            train.render_example(CONVERSATION, 1.0)
        with self.assertRaisesRegex(ValueError, "unsupported role"):
            train.render_example([{"role": "developer", "content": "x"}])


if __name__ == "__main__":
    unittest.main()
