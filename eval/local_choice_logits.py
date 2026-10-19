"""Qwen3-VL-2B-Instruct as a decision backend that reads choice logits, never generated text.

Each question is asked on its own, so one answer never conditions another. The image and objective form a shared
prefix that is run once per frame; each question is a suffix run on that prefix's cache, and the cache is cut back
to the prefix before the next one. The options are lettered A, B, C...; the answer is the softmax over the logits of
every option's letter at the answer position (temperature 1, no top-k, no renormalisation of a partial list).
Calibration is fitted later on held-out cases (eval/local_policy_report.py), not here.

The model sees what visible_input gives it (pixels, objective, question wording), never labels or provenance.
"""

from __future__ import annotations

import io
import math
import os
import resource
import time

from adapters import normalize_answers, pinned_revision, questions_for, visible_input

MODEL_REPO = "Qwen/Qwen3-VL-2B-Instruct"
LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
# Splits the chat-formatted prompt into the shared prefix (image, objective) and the per-question suffix.
QUESTION_BREAK = "\u241e"


def lettered_options(question):
    """(letter, choice id, description) for a visible_input choice question, in the order it lists them."""
    if question["type"] != "choice":
        raise ValueError(f"only choice questions are read from logits, not {question['type']}")
    criteria = question["criteria"]
    if len(criteria) > len(LETTERS):
        raise ValueError("more options than letters")
    return [(letter, cid, text) for letter, (cid, text) in zip(LETTERS, criteria.items())]


def prompt_text(visible, question_id):
    """The user turn's text for one question: objective, a break, then the question and its lettered options."""
    question = visible["questions"][question_id]
    options = [f"{letter}. {cid}: {text}" for letter, cid, text in lettered_options(question)]
    return "\n".join(
        [
            "Objective: " + visible["state"]["objective"],
            QUESTION_BREAK + question["instructions"],
            *options,
            "Answer with the letter of one option.",
        ]
    )


def reverse_options_if_asked(visible):
    """DECISIONS_OPTION_ORDER=reversed lists every question's options last to first, as the HTTP decisions backend
    does, to test whether a model prefers a letter position. The answers are keyed by choice id either way."""
    if os.environ.get("DECISIONS_OPTION_ORDER") != "reversed":
        return visible
    return {
        **visible,
        "questions": {
            qid: {**q, "criteria": dict(reversed(list(q["criteria"].items())))} for qid, q in visible["questions"].items()
        },
    }


def softmax(logits):
    """Stable softmax over a {choice id: logit} map that covers every option."""
    top = max(logits.values())
    weights = {k: math.exp(v - top) for k, v in logits.items()}
    total = sum(weights.values())
    return {k: w / total for k, w in weights.items()}


def slot_prompt(visible):
    """decider-2b-vision's own prompt format (decider/prompt.py, multi-question form): a context, then per question
    "Question k: ...", lettered "(A) ..." options and "Answer k: (", whose next-token logits are the answer. No answer
    letter is ever inserted, so no slot sees an earlier answer."""
    text = "Context:\n" + "Objective: " + visible["state"]["objective"]
    multi = len(visible["questions"]) > 1
    for k, question in enumerate(visible["questions"].values(), start=1):
        number = f" {k}" if multi else ""
        text += f"\n\nQuestion{number}: {question['instructions']}\nOptions:"
        text += "".join(f"\n({letter}) {cid}: {desc}" for letter, cid, desc in lettered_options(question))
        text += f"\nAnswer{number}: ("
    return text


class ChoiceLogitSystemOne:
    """Pinned Qwen3-VL on CPU, float32. decide() matches JevSystemOne.decide: (answers, latency_s, usage)."""

    def __init__(self, revision=None):
        import torch
        from transformers import AutoModelForImageTextToText, AutoProcessor

        self.torch = torch
        self.model_repo = MODEL_REPO
        self.model_revision = pinned_revision(MODEL_REPO, revision)
        started = time.perf_counter()
        self.processor = AutoProcessor.from_pretrained(MODEL_REPO, revision=self.model_revision)
        self.model = AutoModelForImageTextToText.from_pretrained(
            MODEL_REPO, revision=self.model_revision, dtype=torch.float32
        ).eval()
        self.load_s = time.perf_counter() - started
        tokenizer = self.processor.tokenizer
        self.letter_tokens = {}
        for letter in LETTERS:
            ids = tokenizer.encode(letter, add_special_tokens=False)
            if len(ids) != 1:
                raise ValueError(f"option letter {letter!r} is {len(ids)} tokens, not one")
            self.letter_tokens[letter] = ids[0]
        if len(set(self.letter_tokens.values())) != len(LETTERS):
            raise ValueError("two option letters share a token")

    def split_prompt(self, visible, question_id, with_image):
        content = [{"type": "image"}] if with_image else []
        content.append({"type": "text", "text": prompt_text(visible, question_id)})
        text = self.processor.apply_chat_template(
            [{"role": "user", "content": content}], tokenize=False, add_generation_prompt=True
        )
        prefix, suffix = text.split(QUESTION_BREAK)
        return prefix, suffix

    def decide(self, case, image, variant):
        from PIL import Image

        torch = self.torch
        visible = reverse_options_if_asked(visible_input(case, variant))
        started = time.perf_counter()
        decoded = None
        if image is not None:
            with Image.open(io.BytesIO(image)) as opened:
                decoded = opened.convert("RGB")
        prompts = {qid: self.split_prompt(visible, qid, decoded is not None) for qid in visible["questions"]}
        prefixes = {prefix for prefix, _ in prompts.values()}
        if len(prefixes) != 1:
            raise ValueError("questions of one frame must share the image and objective prefix")
        prefix = prefixes.pop()
        answers, raw_logits, timing = {}, {}, {}
        # The prefix pass sets the multimodal rope offset for this frame's suffixes; one left from an earlier frame
        # would shift a text-only frame's positions.
        self.model.model.rope_deltas = None
        with torch.inference_mode():
            inputs = self.processor(
                text=[prefix], images=[decoded] if decoded is not None else None, return_tensors="pt"
            )
            prefix_length = inputs["input_ids"].shape[1]
            cache = self.model(**inputs, use_cache=True).past_key_values
            timing["prefix_s"] = time.perf_counter() - started
            suffix_tokens = {}
            for qid, (_, suffix) in prompts.items():
                asked = time.perf_counter()
                ids = self.processor.tokenizer(suffix, add_special_tokens=False, return_tensors="pt")["input_ids"]
                length = ids.shape[1]
                output = self.model(
                    input_ids=ids,
                    past_key_values=cache,
                    cache_position=torch.arange(prefix_length, prefix_length + length),
                    use_cache=True,
                )
                cache.crop(-length)
                if cache.get_seq_length() != prefix_length:
                    raise RuntimeError("the cache was not cut back to the prefix")
                final = output.logits[0, -1]
                options = lettered_options(visible["questions"][qid])
                logits = {cid: float(final[self.letter_tokens[letter]]) for letter, cid, _ in options}
                raw_logits[qid] = logits
                answers[qid] = {"type": "choice", "probabilities": softmax(logits)}
                suffix_tokens[qid] = length
                timing[qid + "_s"] = time.perf_counter() - asked
        latency = time.perf_counter() - started
        usage = {
            "input_tokens": prefix_length + sum(suffix_tokens.values()),
            "prefix_tokens": prefix_length,
            "suffix_tokens": suffix_tokens,
            "image_grid_thw": inputs["image_grid_thw"].tolist() if "image_grid_thw" in inputs else None,
            "raw_logits": raw_logits,
            "letter_tokens": {letter: self.letter_tokens[letter] for letter in LETTERS[: max(map(len, raw_logits.values()))]},
            "timing_s": timing,
            "load_s": self.load_s,
            "torch_threads": torch.get_num_threads(),
            "process_peak_rss_bytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024,
            "host_cpu": os.uname().machine,
        }
        return normalize_answers(answers, questions_for(case, variant)), latency, usage


DECIDER_VISION_REPO = "Mapika/decider-2b-vision"
IMAGE_PLACEHOLDER = "<|vision_start|><|image_pad|><|vision_end|>"


class SlotLogitSystemOne:
    """Mapika/decider-2b-vision (Qwen3.5-2B VL) in its trained format: every question of a frame in one forward pass,
    letter logits at each answer slot, softmax over every option's letter. Its card trains up to ten options (A-J); an
    eleven-option question reads K as well, outside what it was trained on. CPU, float32."""

    def __init__(self, revision=None):
        import torch
        from transformers import AutoModelForImageTextToText, AutoProcessor

        self.torch = torch
        self.model_repo = DECIDER_VISION_REPO
        self.model_revision = pinned_revision(DECIDER_VISION_REPO, revision)
        started = time.perf_counter()
        self.processor = AutoProcessor.from_pretrained(DECIDER_VISION_REPO, revision=self.model_revision)
        self.model = AutoModelForImageTextToText.from_pretrained(
            DECIDER_VISION_REPO, revision=self.model_revision, dtype=torch.float32
        ).eval()
        self.load_s = time.perf_counter() - started
        tokenizer = self.processor.tokenizer
        self.letter_tokens = {}
        for letter in LETTERS:
            ids = tokenizer.encode(letter, add_special_tokens=False)
            if len(ids) != 1:
                raise ValueError(f"option letter {letter!r} is {len(ids)} tokens, not one")
            self.letter_tokens[letter] = ids[0]
        # An answer slot is the " (" after "Answer k:", found as decider/vision.py finds it.
        self.slot_token = tokenizer.encode(" (", add_special_tokens=False)[-1]
        self.colon = tokenizer.encode(":", add_special_tokens=False)[-1]
        self.answer_token = tokenizer.encode("Answer", add_special_tokens=False)[0]

    def decide(self, case, image, variant):
        from PIL import Image

        torch = self.torch
        visible = reverse_options_if_asked(visible_input(case, variant))
        started = time.perf_counter()
        decoded = None
        if image is not None:
            with Image.open(io.BytesIO(image)) as opened:
                decoded = opened.convert("RGB")
        text = (IMAGE_PLACEHOLDER if decoded is not None else "") + slot_prompt(visible)
        with torch.inference_mode():
            inputs = self.processor(
                text=[text], images=[decoded] if decoded is not None else None, return_tensors="pt"
            )
            row = inputs["input_ids"][0].tolist()
            slots = [
                i
                for i in range(2, len(row))
                if row[i] == self.slot_token and row[i - 1] == self.colon and self.answer_token in row[max(0, i - 5) : i]
            ]
            if len(slots) != len(visible["questions"]):
                raise ValueError(f"found {len(slots)} answer slots for {len(visible['questions'])} questions")
            logits = self.model(**inputs).logits[0]
        answers, raw_logits = {}, {}
        for slot, (qid, question) in zip(slots, visible["questions"].items()):
            values = {cid: float(logits[slot, self.letter_tokens[letter]]) for letter, cid, _ in lettered_options(question)}
            raw_logits[qid] = values
            answers[qid] = {"type": "choice", "probabilities": softmax(values)}
        latency = time.perf_counter() - started
        usage = {
            "input_tokens": len(row),
            "answer_slots": slots,
            "image_grid_thw": inputs["image_grid_thw"].tolist() if "image_grid_thw" in inputs else None,
            "raw_logits": raw_logits,
            "load_s": self.load_s,
            "torch_threads": torch.get_num_threads(),
            "process_peak_rss_bytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024,
        }
        return normalize_answers(answers, questions_for(case, variant)), latency, usage
