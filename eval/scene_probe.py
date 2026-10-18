"""A DINOv2 ViT-S/14 scene probe: frozen image features and one linear softmax head per scene question.

It answers only the scene questions it has a head for (HEADS) and refuses any other question, so it never makes up a
movement answer. eval/train_scene_probe.py fits the heads; this module holds what training and the eval backend share.

Features: the image is resized to 448x252 (640x360 keeps its aspect ratio, both sides multiples of the 14-pixel patch,
nothing cropped), normalised with the ImageNet mean and std, and encoded; the feature is the final CLS token
concatenated with the mean of the patch tokens (768 numbers).
"""

from __future__ import annotations

import hashlib
import io
import json
import time
from pathlib import Path

import numpy as np

from adapters import normalize_answers, pinned_revision, questions_for, visible_input

ENCODER_REPO = "facebook/dinov2-small"
INPUT_SIZE = (448, 252)
IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)
# Choice ids per head, in the order of the head's logits.
HEADS = {"hostile_visible": ("yes", "no"), "hazard": ("lava", "cliff", "water", "none")}


def softmax_rows(logits):
    shifted = logits - logits.max(axis=-1, keepdims=True)
    weights = np.exp(shifted)
    return weights / weights.sum(axis=-1, keepdims=True)


def fit_softmax(features, labels, n_classes, l2=1.0):
    """Multinomial logistic regression: summed cross-entropy plus l2/2 * |W|^2 (bias not penalised), by L-BFGS.
    Every class keeps a row, even one absent from `labels`, so all heads have the same outputs."""
    from scipy.optimize import minimize

    n, d = features.shape
    onehot = np.eye(n_classes)[labels]

    def loss(flat):
        weights, bias = flat[: d * n_classes].reshape(d, n_classes), flat[d * n_classes :]
        logits = features @ weights + bias
        shifted = logits - logits.max(axis=1, keepdims=True)
        log_probs = shifted - np.log(np.exp(shifted).sum(axis=1, keepdims=True))
        residual = np.exp(log_probs) - onehot
        value = -(onehot * log_probs).sum() + 0.5 * l2 * (weights**2).sum()
        gradient = np.concatenate([(features.T @ residual + l2 * weights).ravel(), residual.sum(axis=0)])
        return value, gradient

    result = minimize(loss, np.zeros(d * n_classes + n_classes), jac=True, method="L-BFGS-B")
    return result.x[: d * n_classes].reshape(d, n_classes), result.x[d * n_classes :]


def fit_temperature(logits, labels):
    """The temperature that minimises the negative log-likelihood of held-out logits (Guo et al. 2017)."""
    from scipy.optimize import minimize_scalar

    def nll(log_t):
        probs = softmax_rows(logits / np.exp(log_t))
        return -np.log(probs[np.arange(len(labels)), labels] + 1e-12).sum()

    return float(np.exp(minimize_scalar(nll, bounds=(-4, 4), method="bounded").x))


def standardize(features):
    mean = features.mean(axis=0)
    std = features.std(axis=0) + 1e-6
    return mean, std


class DinoEncoder:
    """The frozen encoder at a pinned revision, on CPU."""

    def __init__(self, revision=None):
        import torch
        from transformers import AutoModel

        self.torch = torch
        self.revision = pinned_revision(ENCODER_REPO, revision)
        started = time.perf_counter()
        self.model = AutoModel.from_pretrained(ENCODER_REPO, revision=self.revision, dtype=torch.float32).eval()
        self.load_s = time.perf_counter() - started

    def features(self, image_bytes):
        from PIL import Image

        torch = self.torch
        with Image.open(io.BytesIO(image_bytes)) as opened:
            resized = opened.convert("RGB").resize(INPUT_SIZE, Image.Resampling.BICUBIC)
        pixels = (np.asarray(resized, dtype=np.float32) / 255 - IMAGENET_MEAN) / IMAGENET_STD
        batch = torch.from_numpy(pixels.transpose(2, 0, 1)[None].astype(np.float32))
        with torch.inference_mode():
            hidden = self.model(pixel_values=batch).last_hidden_state[0]
        return torch.cat([hidden[0], hidden[1:].mean(dim=0)]).numpy()


class SceneProbe:
    """Heads loaded from a model directory. `heads_for(image_sha256)` gives the cross-validation fold that held that
    image out, so no image is answered by heads trained on it; an image in no fold gets the heads fitted on all data."""

    def __init__(self, model_dir):
        model_dir = Path(model_dir)
        self.meta = json.loads((model_dir / "probe.json").read_text())
        arrays = np.load(model_dir / "probe.npz")
        self.folds = {
            name: {key.split("/", 1)[1]: arrays[key] for key in arrays.files if key.split("/", 1)[0] == name}
            for name in {key.split("/", 1)[0] for key in arrays.files}
        }
        self.held_out = {sha: fold["name"] for fold in self.meta["folds"] for sha in fold["held_out_images"]}
        self.sha256 = hashlib.sha256((model_dir / "probe.npz").read_bytes()).hexdigest()

    def heads_for(self, image_sha256):
        return self.held_out.get(image_sha256, "all")

    def answer(self, fold_name, features):
        fold = self.folds[fold_name]
        x = (features - fold["mean"]) / fold["std"]
        return {
            head: dict(zip(choices, softmax_rows((x @ fold[head + "_w"] + fold[head + "_b"]) / fold[head + "_t"])))
            for head, choices in HEADS.items()
        }


class SceneProbeSystemOne:
    """The eval backend. decide() matches JevSystemOne.decide: (answers, latency_s, usage)."""

    def __init__(self, model_dir):
        self.probe = SceneProbe(model_dir)
        self.encoder = DinoEncoder(self.probe.meta["encoder_revision"])
        self.load_s = self.encoder.load_s

    def decide(self, case, image, variant):
        if image is None:
            raise ValueError("the scene probe has no answer without an image")
        asked = set(visible_input(case, variant)["questions"])
        if not asked <= set(HEADS):
            raise ValueError(f"the scene probe answers only {sorted(HEADS)}, not {sorted(asked - set(HEADS))}")
        started = time.perf_counter()
        features = self.encoder.features(image)
        fold = self.probe.heads_for(hashlib.sha256(image).hexdigest())
        probabilities = self.probe.answer(fold, features)
        latency = time.perf_counter() - started
        answers = {qid: {"type": "choice", "probabilities": {k: float(v) for k, v in probabilities[qid].items()}} for qid in asked}
        usage = {"fold": fold, "load_s": self.load_s, "torch_threads": self.encoder.torch.get_num_threads()}
        return normalize_answers(answers, questions_for(case, variant)), latency, usage
