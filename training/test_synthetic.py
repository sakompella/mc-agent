"""Offline checks of the synthetic pack: deterministic output, the exporter's conversation shape, renderer validation and programs that type-check."""

import json
import random
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import synthetic
from scenes import TOPICS
from scenes.common import compass, heading, wrap

STAMP = re.compile(r"^\[\d\d:\d\d:\d\d UTC, \d+:\d\d:\d\d elapsed\] ")
TOOLS = {
    tool["function"]["name"]: tool["function"]["parameters"] for tool in synthetic.TOOLS
}
TYPES = {"string": str, "number": (int, float), "boolean": bool, "array": list}
PER_TOPIC = max(len(scenes) for scenes in TOPICS.values())
TSRS = synthetic.REPO / "sandbox" / "node_modules" / ".bin" / "tsrs"


def programs(examples: list[dict]) -> dict[str, str]:
    """Every distinct program the examples write, by a file name of its own."""
    sources = {}
    for example in examples:
        for message in example["messages"]:
            for call in message.get("tool_calls") or []:
                args = json.loads(call["function"]["arguments"])
                if call["function"]["name"] == "write" and args["path"].endswith(".ts"):
                    sources.setdefault(args["content"], f"p{len(sources)}.ts")
    return {name: source for source, name in sources.items()}


def parts(content: str | list[dict]) -> tuple[str, str]:
    """The thinking and the text of an assistant message's content, a string or a list of parts."""
    if isinstance(content, str):
        return "", content
    return (
        "".join(part["thinking"] for part in content if part["type"] == "thinking"),
        "".join(part["text"] for part in content if part["type"] == "text"),
    )


class SyntheticTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.examples = synthetic.generate(PER_TOPIC, 0, thinking=True)

    def test_output_is_deterministic_for_a_seed(self):
        again = synthetic.generate(PER_TOPIC, 0, thinking=True)
        self.assertEqual(json.dumps(self.examples), json.dumps(again))
        self.assertNotEqual(
            json.dumps(self.examples),
            json.dumps(synthetic.generate(PER_TOPIC, 1, thinking=True)),
        )

    def test_a_command_that_failed_is_marked_as_the_exporter_marks_it(self):
        results = [
            message
            for example in self.examples
            for message in example["messages"]
            if message["role"] == "tool"
        ]
        failed = [m for m in results if m["content"].startswith("exit code 1.")]
        self.assertTrue(failed)
        self.assertEqual([m for m in results if m.get("is_error")], failed)

    def test_the_system_prompt_is_the_one_a_run_sends(self):
        source = """import { systemPrompt } from "./src/main-loop/prompts.ts";
const member = (player) => ({ player });
console.log(JSON.stringify([systemPrompt("lamo_b"), systemPrompt("lamo_b", { roster: ["lamo_b", "lamo_c", "lamo_d"].map(member) })]));"""
        sent = subprocess.run(
            ["bun", "-e", source],
            cwd=synthetic.REPO / "sandbox",
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(
            json.loads(sent.stdout),
            [
                synthetic.system_prompt("lamo_b", ()),
                synthetic.system_prompt("lamo_b", ("lamo_c", "lamo_d")),
            ],
        )

    def test_every_topic_and_scene_is_covered(self):
        self.assertEqual(
            set(TOPICS),
            {
                "relaxed-sight",
                "crafting-gui",
                "jump-pillar",
                "aim-math",
                "failure-codes",
                "chat-whisper",
            },
        )
        made = {
            (example["meta"]["kind"], example["meta"]["scene"])
            for example in self.examples
        }
        for topic, scenes in TOPICS.items():
            names = {build(random.Random(0)).name for build in scenes}
            self.assertEqual(
                {scene for kind, scene in made if kind == f"synthetic/{topic}"}, names
            )
        self.assertEqual(
            len({example["meta"]["run"] for example in self.examples}),
            len(self.examples),
        )

    def test_conversations_have_the_exporter_shape(self):
        for example in self.examples:
            messages = example["messages"]
            with self.subTest(run=example["meta"]["run"]):
                self.assertEqual(
                    [message["role"] for message in messages[:3]],
                    ["system", "tool_declare", "user"],
                )
                self.assertEqual(json.loads(messages[1]["content"]), synthetic.TOOLS)
                self.assertRegex(messages[2]["content"], STAMP.pattern + "Objective: ")
                self.assertEqual(messages[-1]["role"], "assistant")
                pending: dict[str, str] = {}
                for message in messages[2:]:
                    self.assertEqual(
                        bool(message.get("trainable")), message["role"] == "assistant"
                    )
                    if message["role"] == "user":
                        self.assertRegex(message["content"], STAMP)
                        self.assertEqual(pending, {})
                    elif message["role"] == "assistant":
                        self.assertEqual(pending, {})
                        pending = {
                            call["id"]: call["function"]["name"]
                            for call in message.get("tool_calls") or []
                        }
                        thinking, text = parts(message["content"])
                        self.assertTrue(thinking.strip())
                        self.assertTrue(text.strip() or pending)
                    else:
                        self.assertEqual(
                            pending.pop(message["tool_call_id"]), message["name"]
                        )

    def test_tool_calls_fit_the_declared_schemas(self):
        for example in self.examples:
            for message in example["messages"]:
                for call in message.get("tool_calls") or []:
                    schema = TOOLS[call["function"]["name"]]
                    args = json.loads(call["function"]["arguments"])
                    self.assertLessEqual(set(schema["required"]), set(args))
                    for key, value in args.items():
                        self.assertIsInstance(
                            value, TYPES[schema["properties"][key]["type"]]
                        )

    def test_the_docs_hold_every_anchor(self):
        self.assertEqual(synthetic.stale_anchors(synthetic.REPO), [])
        with tempfile.TemporaryDirectory() as tmp:
            stale = synthetic.stale_anchors(Path(tmp))
        self.assertTrue(any(line.startswith("mcsdk/README.md: ") for line in stale))

    def test_every_example_renders_with_weights_on_assistant_turns_only(self):
        for thinking in (True, False):
            for example in synthetic.generate(PER_TOPIC, 3, thinking):
                with self.subTest(run=example["meta"]["run"], thinking=thinking):
                    rendered = synthetic.validate(example["messages"], 0.9, 65_536)
                    self.assertGreater(rendered.trained, 0)
                    self.assertLess(rendered.trained, rendered.tokens)

    def test_validation_refuses_broken_examples(self):
        messages = self.examples[0]["messages"]
        tool_trained = [
            dict(message, trainable=True) if message["role"] == "tool" else message
            for message in messages
        ]
        untrained = [
            {key: value for key, value in message.items() if key != "trainable"}
            for message in messages
        ]
        for broken, window in (
            (tool_trained, 65_536),
            (untrained, 65_536),
            (messages, 100),
        ):
            with self.assertRaises(synthetic.Invalid):
                synthetic.validate(broken, 0.9, window)

    def test_angle_words_match_the_sdk(self):
        self.assertEqual(
            [compass(yaw) for yaw in (0, 22.5, -22.5, 90, 157.5, -157.5, -90, -180)],
            [
                "south",
                "south-west",
                "south",
                "west",
                "north",
                "north-east",
                "east",
                "north",
            ],
        )
        self.assertEqual(
            [heading(yaw) for yaw in (0, 22.5, -22.5, 90, -135, 180)],
            ["ahead", "ahead-right", "ahead-left", "right", "behind-left", "behind"],
        )
        self.assertEqual(
            [wrap(yaw) for yaw in (200, 180, -180, 45)], [-160, -180, -180, 45]
        )

    def test_cli_writes_what_check_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "synthetic.jsonl"
            done = subprocess.run(
                [sys.executable, "synthetic.py", "--out", str(out), "--per-topic", "2"],
                cwd=Path(synthetic.__file__).parent,
                capture_output=True,
                check=False,
                text=True,
            )
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("12 examples, 0 invalid", done.stdout)
            lines = [json.loads(line) for line in out.read_text().splitlines()]
        self.assertEqual(len(lines), 12)
        for example in lines:
            self.assertEqual(
                synthetic.validate(example["messages"], 0.9, 65_536).tokens,
                example["meta"]["tokens"],
            )

    @unittest.skipUnless(
        TSRS.exists() and (synthetic.REPO / "mcsdk" / "node_modules").exists(),
        "needs `bun install` in sandbox/ and mcsdk/",
    )
    def test_programs_type_check_against_mcsdk(self):
        sources = programs(self.examples)
        self.assertGreater(len(sources), 20)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "node_modules" / "@types").mkdir(parents=True)
            (root / "node_modules" / "mcsdk").symlink_to(synthetic.REPO / "mcsdk")
            for types in ("bun", "node"):
                (root / "node_modules" / "@types" / types).symlink_to(
                    synthetic.REPO / "sandbox" / "node_modules" / "@types" / types
                )
            config = json.loads(
                (
                    synthetic.REPO / "sandbox" / "code-template" / "tsconfig.json"
                ).read_text()
            )
            config["compilerOptions"].pop("typeRoots")
            (root / "tsconfig.json").write_text(
                json.dumps(config | {"include": ["*.ts"]})
            )
            for name, source in sources.items():
                (root / name).write_text(source)
            done = subprocess.run(
                [str(TSRS), "--noEmit", "-p", "."],
                cwd=root,
                capture_output=True,
                check=False,
                text=True,
            )
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)


if __name__ == "__main__":
    unittest.main()
