"""Thin wrapper around the Clef MLX runtime bundled with mlx-community/clef-flash-4bit.

Every decision goes through the repository's own `clef_mlx.ClefMLX.systemone()`, which runs the
Qwen3.5 backbone once (prefill only) and then the joint schema head. Nothing here generates text.
"""

from __future__ import annotations

import importlib
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from huggingface_hub import snapshot_download
from PIL import Image

MODEL_REPO = "mlx-community/clef-flash-4bit"
MODEL_REVISION = "140bf7e037f5fa95a96535feca112f46c15927cf"
MODEL_NAME = "clef-flash"


def model_path(repo: str = MODEL_REPO, revision: str = MODEL_REVISION) -> Path:
    """Local snapshot of the model repo (downloads on first use)."""
    return Path(snapshot_download(repo, revision=revision))


def import_clef_mlx(path: Path):
    """Import the clef_mlx.py that ships inside the model snapshot."""
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))
    return importlib.import_module("clef_mlx")


@dataclass(frozen=True)
class Decision:
    answers: dict[str, dict[str, Any]]  # SystemOne answers, keyed by question id
    input_tokens: int
    latency_s: float

    @property
    def choices(self) -> dict[str, str]:
        return {qid: a["choice"] for qid, a in self.answers.items() if a["type"] == "choice"}


@dataclass(frozen=True)
class StageTimes:
    """Wall time per stage of one decision. Each stage is forced with mx.eval before timing."""

    encode_s: float  # tokenization + image preprocessing (CPU)
    vision_s: float  # vision tower + merging image features into the token embeddings (GPU)
    prefill_s: float  # Qwen3.5 language-model prefill over all tokens (GPU)
    head_s: float  # joint schema head (GPU)
    input_tokens: int
    image_tokens: int
    image_grid_thw: list[list[int]]


class ClefController:
    def __init__(self, path: Path | None = None):
        self.path = path or model_path()
        self.clef_mlx = import_clef_mlx(self.path)
        started = time.perf_counter()
        self.model = self.clef_mlx.load(self.path)
        self.load_s = time.perf_counter() - started

    @staticmethod
    def request(
        *, image: Image.Image | None, objective: str, questions: dict, media_kwargs: dict | None = None
    ) -> dict[str, Any]:
        request: dict[str, Any] = {
            "model": MODEL_NAME,
            "state": {"objective": objective},
            "questions": questions,
        }
        if image is not None:
            request["images"] = [image.convert("RGB")]
        if media_kwargs:
            request["media_kwargs"] = media_kwargs
        return request

    def decide(
        self, *, image: Image.Image | None, objective: str, questions: dict, media_kwargs: dict | None = None
    ) -> Decision:
        request = self.request(image=image, objective=objective, questions=questions, media_kwargs=media_kwargs)
        started = time.perf_counter()
        response = self.model.systemone(request)
        latency = time.perf_counter() - started
        return Decision(response["answers"], response["usage"]["input_tokens"], latency)

    def profile_stages(
        self, *, image: Image.Image | None, objective: str, questions: dict, media_kwargs: dict | None = None
    ) -> StageTimes:
        """Re-run ClefMLX.logits() step by step to see where the time goes."""
        import mlx.core as mx

        request = self.request(image=image, objective=objective, questions=questions, media_kwargs=media_kwargs)
        m = self.model
        t0 = time.perf_counter()
        enc = self.clef_mlx.encode_record(m.tokenizer, request, processor=m.processor)
        ids = mx.array(enc.input_ids)
        if enc.media:
            mx.eval(list(enc.media.values()))
        t1 = time.perf_counter()
        # Same two calls as ClefMLX._hidden, split so the vision tower can be timed on its own.
        media = enc.media or {}
        feats = m.backbone.get_input_embeddings(
            ids[None],
            pixel_values=media.get("pixel_values"),
            image_grid_thw=media.get("image_grid_thw"),
            video_grid_thw=media.get("video_grid_thw"),
        )
        mx.eval([a for a in (feats.inputs_embeds, feats.position_ids) if a is not None])
        t2 = time.perf_counter()
        hidden = m._text_model(ids[None], inputs_embeds=feats.inputs_embeds, position_ids=feats.position_ids)[0]
        mx.eval(hidden)
        t3 = time.perf_counter()
        logits = m.head(hidden, ids, enc, m._lexical)
        mx.eval(logits)
        t4 = time.perf_counter()
        grids = enc.media["image_grid_thw"].tolist() if enc.media else []
        merge = m.processor.image_processor.merge_size ** 2
        image_tokens = sum(t * h * w for t, h, w in grids) // merge
        return StageTimes(t1 - t0, t2 - t1, t3 - t2, t4 - t3, len(enc.input_ids), image_tokens, grids)
