"""Offline checks for serving parity and the sampled parse check, with Tinker mocked."""

import argparse
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from tinker_cookbook.renderers import TrainOnWhat
from tinker_cookbook.renderers.tml_v0 import TmlV0Renderer
from tinker_cookbook.tokenizer_utils import get_tokenizer
from tml_renderers.tinker import token_spans_to_tinker_model_input

import check
import train
from test_train import CONVERSATION

RENDERER = train.inkling(0.9)
SPECIAL = RENDERER.tokenizer.encode_special
TEXT = RENDERER.tokenizer.encode_ordinary


def reply(
    author, content_type, body, end=("end_message", "content_model_end_sampling")
):
    return (
        [SPECIAL("message_model")]
        + TEXT(author)
        + [SPECIAL(content_type)]
        + TEXT(body)
        + [SPECIAL(token) for token in end]
    )


def tool_call(author, name=None, args='{"command":"ls"}'):
    body = f'{{"name":"{name or author.strip()}","args":{args}}}'
    return reply(author, "content_invoke_tool_json", body)


REPLIES = {
    "valid call": (tool_call("bash"), "stop", None),
    "valid text": (reply("", "content_text", "On it."), "stop", None),
    "bad json": (tool_call("bash", args='{"command":"ls"'), "stop", "tool_json"),
    "spaced author": (tool_call(" bash"), "stop", "tool_author"),
    "wrong author": (tool_call("read", name="bash"), "stop", "tool_author"),
    "undeclared": (tool_call("grep"), "stop", "tool_author"),
    "end_message": (
        [SPECIAL("message_model"), SPECIAL("end_message")]
        + reply("", "content_text", "x"),
        "stop",
        "unknown_content_type",
    ),
    "text call": (
        reply("bash", "content_invoke_tool_text", "ls"),
        "stop",
        "unconvertible",
    ),
    "cut off": (tool_call("bash")[:-4], "length", "truncated"),
}


def options(examples, **overrides):
    return argparse.Namespace(
        **{
            **vars(check.parse_args([examples])),
            "sample": "tinker://run/sampler_weights/final",
            **overrides,
        }
    )


class FakeSampler:
    """Answers each prompt with the next scripted replies, recording what was asked."""

    def __init__(self, replies):
        self.replies = iter(replies)
        self.asked = []

    async def sample_async(self, prompt, num_samples, sampling_params):
        self.asked.append((prompt, sampling_params))
        sequences = [next(self.replies) for _ in range(num_samples)]
        return SimpleNamespace(
            sequences=[SimpleNamespace(tokens=t, stop_reason=s) for t, s in sequences]
        )


class ParityTest(unittest.TestCase):
    def test_training_parses_back_as_serving_reads_it(self):
        for effort in (0.6, 0.9):
            self.assertEqual(check.parity(CONVERSATION, effort), [])

    def test_cookbook_framing_differs_from_serving(self):
        cookbook = TmlV0Renderer(get_tokenizer(train.MODEL))

        def render(messages, effort, mask_thinking=False):
            return cookbook.build_supervised_example(
                messages, TrainOnWhat.CUSTOMIZED, effort=effort
            )

        with patch.object(train, "render_example", render):
            self.assertEqual(
                check.parity(CONVERSATION, 0.9),
                [
                    "message 3: prefix differs from the serving prompt",
                    "message 8: prefix differs from the serving prompt",
                ],
            )

    def test_render_check_reports_serving_parity(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "examples.jsonl"
            reports = []
            for mask in (False, True):
                model_input, weights = train.render_example(CONVERSATION, 0.9, mask)
                meta = {
                    "kind": "segment",
                    "tokens": model_input.length,
                    "trained": int((weights > 0).sum()),
                }
                source.write_text(
                    json.dumps({"messages": CONVERSATION, "meta": meta}) + "\n"
                )
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    code = check.render_check(options(str(source), mask_thinking=mask))
                self.assertEqual(code, 0)
                reports.append(json.loads(out.getvalue()))
                with contextlib.redirect_stdout(io.StringIO()):
                    code = check.render_check(
                        options(str(source), mask_thinking=not mask)
                    )
                self.assertEqual(code, 1)
            self.assertEqual(reports[0]["differsFromServing"], {})
            self.assertEqual(reports[0]["countDiffersFromExporter"], 0)
            self.assertLess(reports[1]["trainedTokens"], reports[0]["trainedTokens"])


class SampledParseCheckTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.examples = str(Path(self.tmp.name) / "validation.jsonl")
        Path(self.examples).write_text(json.dumps({"messages": CONVERSATION}) + "\n")

    def tearDown(self):
        self.tmp.cleanup()

    def test_prompts_are_the_requests_before_trained_tool_calls(self):
        prompts = check.tool_call_prompts(self.examples, 64, 0)
        self.assertEqual([p.message for p in prompts], [3, 8])
        self.assertEqual(prompts[0].request, train.anthropic_request(CONVERSATION[:3]))
        self.assertEqual(len(check.tool_call_prompts(self.examples, 1, 0)), 1)

    async def test_each_failure_kind_is_named(self):
        sampler = FakeSampler([(tokens, stop) for tokens, stop, _ in REPLIES.values()])
        prompts = check.tool_call_prompts(self.examples, 64, 0)[:1] * len(REPLIES)
        report = await check.sample_check(sampler, prompts, options(self.examples))
        expected = [kind for _, _, kind in REPLIES.values()]
        self.assertEqual(report["truncated"], expected.count("truncated"))
        self.assertEqual(
            report["failures"], {kind: expected.count(kind) for kind in check.FAILURES}
        )
        self.assertEqual(
            [failed["kind"] for failed in report["failed"]],
            [kind for kind in expected if kind not in (None, "truncated")],
        )
        spans, _ = RENDERER.render_for_completion(
            check.serving_messages(prompts[0].request)
        )
        prompt, params = sampler.asked[0]
        self.assertEqual(
            prompt.to_ints(), token_spans_to_tinker_model_input(spans).to_ints()
        )
        self.assertEqual(params.stop, RENDERER.stop())
        self.assertEqual(params.max_tokens, 8192)

    async def test_checkpoint_path_reaches_tinker_and_sets_the_exit_code(self):
        cases = [
            (
                "tinker://run/sampler_weights/final",
                "model_path",
                [REPLIES["valid call"]] * 2,
                0,
            ),
            (
                train.MODEL,
                "base_model",
                [REPLIES["valid text"], REPLIES["undeclared"]],
                1,
            ),
        ]
        for model, source, replies, code in cases:
            sampler = FakeSampler([(tokens, stop) for tokens, stop, _ in replies])
            service = SimpleNamespace(
                create_sampling_client=AsyncMock(return_value=sampler)
            )
            with (
                patch.object(check.tinker, "ServiceClient") as client,
                contextlib.redirect_stdout(io.StringIO()) as out,
            ):
                client.return_value.__enter__.return_value = service
                self.assertEqual(
                    await check.sampled_parse_check(
                        options(self.examples, sample=model)
                    ),
                    code,
                )
            service.create_sampling_client.assert_awaited_once_with(**{source: model})
            self.assertEqual(json.loads(out.getvalue())["samples"], 2)

    async def test_no_prompts_fails(self):
        Path(self.examples).write_text(
            json.dumps({"messages": CONVERSATION[:3]}) + "\n"
        )
        service = SimpleNamespace(
            create_sampling_client=AsyncMock(return_value=FakeSampler([]))
        )
        with (
            patch.object(check.tinker, "ServiceClient") as client,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            client.return_value.__enter__.return_value = service
            self.assertEqual(await check.sampled_parse_check(options(self.examples)), 1)


if __name__ == "__main__":
    unittest.main()
