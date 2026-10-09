"""Backend requests contain pixels and visible-task text, never labels or provenance."""

from __future__ import annotations
import base64
import io
import json
import math
import os
import time
import urllib.error
import urllib.request

D1_MODELS = {
    "LiquidAI/d1-3B": ("d1-3b", "bfloat16"),
    "LiquidAI/d1-omni-600M": ("d1-omni-600m", "float16"),
}

VARIANTS = ("base", "compact", "explicit")
EXPLICIT_ACTIONS = {
    "forward": "Walk straight ahead without jumping or turning",
    "forward_left": "Walk forward and turn the camera left toward a target on the left",
    "forward_right": "Walk forward and turn the camera right toward a target on the right",
    "strafe_left": "Move sideways left; keep the camera facing the same direction",
    "strafe_right": "Move sideways right; keep the camera facing the same direction",
    "jump_forward": "Jump and move straight forward to climb a one-block step",
    "backward": "Walk backward away from what is ahead",
    "stop": "Stay in place; do not move closer to anything",
    "close_menu": "Close the visible inventory or menu",
}


def visible_input(case, variant="base"):
    if variant not in (*VARIANTS, "noul_probe"):
        raise ValueError(variant)
    objective = case["objective"]
    if variant == "compact":
        objective = "Minecraft goal: " + objective
    elif variant == "explicit":
        objective = (
            "You control the player shown in this screenshot. "
            + objective
            + " Choose only the next short control, not a complete plan."
        )
    questions = {}
    for q in case["questions"]:
        binary = {c["id"] for c in q["choices"]} == {"yes", "no"}
        if variant == "noul_probe" and binary:
            questions[q["id"]] = {"type": "noul", "instructions": q["text"]}
            continue
        criteria = {c["id"]: c["description"] for c in q["choices"]}
        if q["id"] == "action" and variant == "compact":
            criteria = {k: k.replace("_", " ") for k in criteria}
        elif q["id"] == "action" and variant == "explicit":
            criteria = dict(EXPLICIT_ACTIONS)
        questions[q["id"]] = {
            "type": "choice",
            "instructions": q["text"],
            "criteria": criteria,
        }
    return {"state": {"objective": objective}, "questions": questions}


def systemone_request(case, image, variant="base", model=None):
    request = visible_input(case, variant)
    if image is not None:
        request["images"] = [
            "data:image/png;base64," + base64.b64encode(image).decode()
        ]
    # A fixed sampling seed is not the construction seed.
    request["seed"] = 42
    if model:
        request["model"] = model
    return request


def normalize_answers(answers, questions):
    normalized = {}
    for q in questions:
        answer = answers[q["id"]]
        ids = [c["id"] for c in q["choices"]]
        if answer.get("type") == "noul":
            p = float(answer["noul"])
            probs = {"yes": p, "no": 1 - p}
        else:
            probs = {k: float(v) for k, v in answer["probabilities"].items()}
        if set(probs) != set(ids):
            raise ValueError(f"Choice mismatch for {q['id']}: {probs}")
        if any(not math.isfinite(p) or p < 0 or p > 1 for p in probs.values()):
            raise ValueError("Invalid probability")
        if abs(sum(probs.values()) - 1) > 0.002:
            raise ValueError(f"Probabilities do not sum to one: {probs}")
        total = sum(probs.values())
        probs = {k: v / total for k, v in probs.items()}
        normalized[q["id"]] = {
            "type": "choice",
            "choice": max(ids, key=lambda k: probs[k]),
            "probabilities": probs,
            "confidence": max(probs.values()),
        }
    return normalized


def pplx_request(request):
    """Perplexity Decisions puts images inside an array `state`, after the text."""
    state = ["Objective: " + request["state"]["objective"]]
    state += [{"type": "image_url", "image_url": {"url": url}} for url in request.get("images", [])]
    return {"model": request["model"], "state": state, "questions": request["questions"]}


class JevSystemOne:
    """Shared DJev and Cloudflare HTTP transport. No credentials means no call."""

    def __init__(self, backend):
        if backend == "clef_cloud":
            account = os.environ["CF_ACCOUNT_ID"]
            key = os.environ["CF_API_TOKEN"]
            model = os.environ.get("CF_CLEF_MODEL", "@cf/cloudflare/clef-flash")
            self.url = f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/{model}"
            self.model = None
            self.interval = 60 / float(os.environ.get("EVAL_REQUESTS_PER_MINUTE", "20"))
        elif backend == "djev":
            self.url = os.environ["DJEV_BASE_URL"].rstrip("/") + "/v1/systemone"
            key = os.environ.get("DJEV_API_KEY", "")
            self.model = os.environ.get("DJEV_MODEL")
            self.interval = 60 / float(os.environ.get("EVAL_REQUESTS_PER_MINUTE", "60"))
        elif backend == "openjev":
            self.url = (
                os.environ.get("OPENJEV_BASE_URL", "https://api.codiv.ai").rstrip("/")
                + "/v1/systemone"
            )
            key = os.environ["OPENJEV_API_KEY"]
            self.model = os.environ.get("OPENJEV_MODEL", "openjev-latest")
            self.headers_extra = {"User-Agent": "clef-minecraft-eval/1.0"}
            self.interval = 60 / float(os.environ.get("EVAL_REQUESTS_PER_MINUTE", "60"))
        elif backend == "pplx":
            self.url = "https://openrouter.ai/api/alpha/decisions"
            key = os.environ["OPENROUTER_API_KEY"]
            self.model = os.environ.get("PPLX_MODEL", "perplexity/pplx-decider-v1.1-27b")
            self.headers_extra = {"User-Agent": "clef-minecraft-eval/1.0"}
            self.interval = 60 / float(os.environ.get("EVAL_REQUESTS_PER_MINUTE", "60"))
        else:
            raise ValueError(backend)
        self.backend = backend
        self.headers = {
            "Content-Type": "application/json",
            **getattr(self, "headers_extra", {}),
        }
        if key:
            self.headers["Authorization"] = "Bearer " + key
        self.next_at = 0.0

    def refresh_token_source(self):
        """Reread the Cloudflare CLI's OAuth token after it expires; False if unchanged."""
        path = os.environ.get("CF_TOKEN_FILE")
        if not path:
            return False
        with open(path) as f:
            token = json.load(f)["oauth_token"]
        if self.headers.get("Authorization") == "Bearer " + token:
            return False
        self.headers["Authorization"] = "Bearer " + token
        return True

    def decide(self, case, image, variant):
        time.sleep(max(0, self.next_at - time.monotonic()))
        request = systemone_request(case, image, variant, self.model)
        # Cloudflare model selection belongs in the URL, not request body.
        if "api.cloudflare.com/" in self.url:
            request.pop("seed", None)
        if self.backend == "pplx":
            request = pplx_request(request)
        started = time.perf_counter()
        for attempt in range(4):
            try:
                req = urllib.request.Request(
                    self.url, data=json.dumps(request).encode(), headers=self.headers
                )
                with urllib.request.urlopen(req, timeout=180) as response:
                    result = json.load(response)
                break
            except urllib.error.HTTPError as error:
                if error.code == 401 and self.refresh_token_source():
                    continue
                if error.code not in (413, 429, 502, 503, 504) or attempt == 3:
                    raise
                if error.code == 429:
                    if b"quota_exceeded" in error.read():
                        raise
                    self.interval *= 2
                time.sleep(float(error.headers.get("Retry-After", 2**attempt * 5)))
            except (TimeoutError, urllib.error.URLError):
                if attempt == 3:
                    raise
        self.next_at = time.monotonic() + self.interval
        if "success" in result and not result["success"]:
            raise RuntimeError(result)
        result = result.get("result", result)
        usage = result.get("usage", {})
        if self.backend == "pplx":
            usage = {**usage, "resolved_model": result.get("model")}
        return (
            normalize_answers(result["answers"], case["questions"]),
            time.perf_counter() - started,
            usage,
        )


class D1SystemOne:
    """MPS-only local decisions with a pinned Hugging Face revision."""

    def __init__(self, model_id="LiquidAI/d1-3B", revision=None):
        import resource
        import sys
        import torch
        from huggingface_hub import HfApi
        from transformers import AutoModel

        self.backend, dtype = D1_MODELS[model_id]
        if not torch.backends.mps.is_available():
            raise RuntimeError("d1 requires an available MPS device")
        if (
            revision
            and len(revision) == 40
            and all(c in "0123456789abcdef" for c in revision)
        ):
            self.model_revision = revision
        else:
            self.model_revision = (
                HfApi().model_info(model_id, revision=revision or "main").sha
            )
        self.model_repo = model_id
        self.torch = torch
        self.resource = resource
        self.rss_scale = 1 if sys.platform == "darwin" else 1024
        started = time.perf_counter()
        self.model = (
            AutoModel.from_pretrained(
                model_id,
                revision=self.model_revision,
                trust_remote_code=True,
                dtype=getattr(torch, dtype),
            )
            .to("mps")
            .eval()
        )
        torch.mps.synchronize()
        self.load_s = time.perf_counter() - started

    def decide(self, case, image, variant):
        from PIL import Image

        visible = visible_input(case, variant)
        images = None
        if image is not None:
            with Image.open(io.BytesIO(image)) as decoded:
                images = [decoded.convert("RGB")]
        with self.torch.inference_mode():
            self.torch.mps.synchronize()
            started = time.perf_counter()
            result = self.model.system_one(
                visible["state"], visible["questions"], images=images
            )
            self.torch.mps.synchronize()
            latency = time.perf_counter() - started
        usage = {
            **result.get("usage", {}),
            "process_peak_rss_bytes": self.resource.getrusage(
                self.resource.RUSAGE_SELF
            ).ru_maxrss
            * self.rss_scale,
            "mps_allocated_bytes": self.torch.mps.current_allocated_memory(),
            "mps_driver_bytes": self.torch.mps.driver_allocated_memory(),
        }
        return normalize_answers(result["answers"], case["questions"]), latency, usage
