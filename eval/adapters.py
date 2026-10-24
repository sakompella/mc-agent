"""Backend requests contain pixels and visible-task text, never labels or provenance."""

from __future__ import annotations
import base64
import io
import json
import math
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

D1_MODELS = {
    "LiquidAI/d1-3B": ("d1-3b", "bfloat16"),
    "LiquidAI/d1-omni-600M": ("d1-omni-600m", "float16"),
}

VARIANTS = ("base", "compact", "explicit")

# The controller agent's instinct question as at tag controller-agent-final (agent-ts/src/policy/classifier.ts MOVEMENT_QUESTIONS
# and policy.ts MOVEMENT_CHOICE_CRITERIA), copied in the agent's order. The agent also sends the screen, what is held
# and the last outcomes; the eval sends the objective only, as base does.
INSTINCT_QUESTION = "Which one short control best follows the instruction in this picture?"
INSTINCT_CHOICES = {
    "forward-short": "Walk straight ahead for a short step",
    "forward-medium": "Walk straight ahead for a longer step; the way is clearly open",
    "back-short": "Step back away from what is ahead",
    "strafe-left-short": "Sidestep left without turning the camera",
    "strafe-right-short": "Sidestep right without turning the camera",
    "look-left-small": "Turn the camera a little to the left",
    "look-right-small": "Turn the camera a little to the right",
    "stop": "Stay in place",
    "not-movement": "This is not a movement situation: a menu, an item or a block needs handling, not walking",
    "ask-main": "The picture is unclear, or the instruction no longer fits it, for example the thing it names is not in the picture any more. Ask the main model",
}
JUMP_FORWARD = ("jump-forward", "Walk straight ahead while jumping, to climb up a step or rise through water")


def _with_jump_after_forward_medium(choices):
    return {
        key: text
        for item in choices.items()
        for key, text in ([item, JUMP_FORWARD] if item[0] == "forward-medium" else [item])
    }


# Prompt variants that replace the action question with the instinct question. instinct_v1 adds jump-forward.
INSTINCT_VARIANTS = {
    "instinct_v0": INSTINCT_CHOICES,
    "instinct_v1": _with_jump_after_forward_medium(INSTINCT_CHOICES),
}

# Issue #29: jump as a question of its own, in the same request as the movement question (TypeSafe's fan-out
# pattern, docs.typesafe.ai/patterns/fan-out). jump_noul asks it as a Noul, jump_choice as a two-option Choice.
# The movement question is instinct_v0's: it has no jump-forward. The wording comes from JUMP_FORWARD and was
# fixed before any result of these variants was seen.
JUMP_QUESTION = (
    "Does the instruction in this picture need walking straight ahead while jumping, "
    "to climb up a step or rise through water?"
)
JUMP_CHOICES = {
    "jump": "Yes: walk straight ahead while jumping, to climb up a step or rise through water",
    "no-jump": "No: no jump is needed",
}
# instinct_v1 with forward-short and forward-medium (the same drive in cruise) as one option.
MERGED_FORWARD = ("forward", "Walk straight ahead")


def _with_one_forward(choices):
    merged = {}
    for key, text in choices.items():
        if key == "forward-short":
            merged[MERGED_FORWARD[0]] = MERGED_FORWARD[1]
        elif key != "forward-medium":
            merged[key] = text
    return merged


# The action question's choices, by variant. jump_noul and jump_choice use instinct_v0's.
ACTION_CHOICES = {
    **INSTINCT_VARIANTS,
    "instinct_v1_merged": _with_one_forward(INSTINCT_VARIANTS["instinct_v1"]),
    "jump_noul": INSTINCT_CHOICES,
    "jump_choice": INSTINCT_CHOICES,
}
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


# One small question per control axis in the same request, in place of the flat action question (2026-10-18, the
# user's idea; TypeSafe's fan-out pattern as for jump_noul). eval/axes_report.py combines the answers in code. The
# option texts are the agent's own criteria words (INSTINCT_CHOICES, JUMP_FORWARD, MERGED_FORWARD), one axis at a time.
# Wording fixed before any result of the variant was seen. The question ids are the axes; an option id `none` (`no-jump`
# on the jump axis) means "this axis does not act".
AXIS_QUESTIONS = {
    "walk": (
        "Which way should the player walk to follow the instruction in this picture?",
        {
            "forward": MERGED_FORWARD[1],
            "back": INSTINCT_CHOICES["back-short"],
            "none": "Do not walk forward or back",
        },
    ),
    "strafe": (
        "Should the player sidestep to follow the instruction in this picture?",
        {
            "left": INSTINCT_CHOICES["strafe-left-short"],
            "right": INSTINCT_CHOICES["strafe-right-short"],
            "none": "Do not sidestep",
        },
    ),
    "jump": (
        "Should the player jump to follow the instruction in this picture?",
        {"jump": "Jump, to climb up a step or rise through water", "no-jump": "Do not jump"},
    ),
    "turn": (
        "Should the player turn the camera to follow the instruction in this picture?",
        {
            "left": INSTINCT_CHOICES["look-left-small"],
            "right": INSTINCT_CHOICES["look-right-small"],
            "none": "Keep the camera facing the same way",
        },
    ),
    "handback": (
        "Is this a movement situation that fits the instruction?",
        {
            "not-movement": INSTINCT_CHOICES["not-movement"],
            "ask-main": INSTINCT_CHOICES["ask-main"],
            "none": "Yes: the game world is on screen and the instruction fits the picture",
        },
    ),
}
AXES_VARIANTS = ("instinct_axes",)


def axis_questions():
    """The axis questions in the manifest's question shape, without labels, in the order they are asked."""
    return [
        {"id": axis, "text": text, "choices": [{"id": k, "description": v} for k, v in choices.items()]}
        for axis, (text, choices) in AXIS_QUESTIONS.items()
    ]


def instinct_action_question(variant):
    """The action question of an instinct variant, in the manifest's question shape but without labels."""
    return {
        "id": "action",
        "text": INSTINCT_QUESTION,
        "choices": [{"id": k, "description": v} for k, v in ACTION_CHOICES[variant].items()],
    }


def jump_question(variant):
    """The jump question of jump_noul (a Noul over yes/no) or jump_choice."""
    if variant == "jump_noul":
        yes_no = [{"id": "yes", "description": "Yes"}, {"id": "no", "description": "No"}]
        return {"id": "jump", "type": "noul", "text": JUMP_QUESTION, "choices": yes_no}
    return {
        "id": "jump",
        "text": JUMP_QUESTION,
        "choices": [{"id": k, "description": v} for k, v in JUMP_CHOICES.items()],
    }


def questions_for(case, variant):
    """The case's questions as the variant asks them: instinct variants swap the action question, the
    jump variants add the jump question after it, and instinct_axes swaps it for the axis questions."""
    if variant not in (*ACTION_CHOICES, *AXES_VARIANTS):
        return case["questions"]
    questions = []
    for q in case["questions"]:
        if q["id"] != "action":
            questions.append(q)
        elif variant in AXES_VARIANTS:
            questions.extend(axis_questions())
        else:
            questions.append(instinct_action_question(variant))
            if variant.startswith("jump_"):
                questions.append(jump_question(variant))
    return questions


def visible_input(case, variant="base"):
    if variant not in (*VARIANTS, "noul_probe", *ACTION_CHOICES, *AXES_VARIANTS):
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
    for q in questions_for(case, variant):
        binary = {c["id"] for c in q["choices"]} == {"yes", "no"}
        if (variant == "noul_probe" and binary) or q.get("type") == "noul":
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
        # Jev reports probabilities rounded to two decimals, so a sum can be off by up to half a cent per option.
        if abs(sum(probs.values()) - 1) > max(0.002, 0.005 * len(ids) + 1e-9):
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


def scaledown_request(request):
    """ScaleDown refuses `image_url` parts. Its state is text plus at most one base64 `document`."""
    images = request.get("images", [])
    if len(images) > 1:
        raise ValueError("ScaleDown reads one document per request")
    state = {"text": "Objective: " + request["state"]["objective"]}
    if images:
        state["document"] = images[0].split(",", 1)[1]
        state["document_mime_type"] = "image/png"
    return {"model": request["model"], "state": state, "questions": request["questions"]}


def assets_request(request):
    """TypeSafe's documented image shape (docs.typesafe.ai/images): the state names a reference string,
    and the top-level `assets` map holds the bytes. The reference is fixed so the body is reproducible."""
    state = dict(request["state"])
    assets = {}
    for n, url in enumerate(request.get("images", [])):
        reference = f"screenshot-{n}-7f3c9a1e"
        state["screenshot" if n == 0 else f"screenshot_{n}"] = reference
        assets[reference] = {"type": "image", "format": "png", "data_base64": url.split(",", 1)[1]}
    body = {"model": request["model"], "state": state, "questions": request["questions"]}
    if assets:
        body["assets"] = assets
    return body


# OpenRouter Decisions models: result label, request shape, extra headers. OpenRouter documents one image
# shape for every model, an `image_url` part in a `state` array (openrouter.ai/docs/guides/community/
# multimodal-decisions.md). DECISIONS_REQUEST_SHAPE=assets sends TypeSafe's native shape instead.
DECISION_MODELS = {
    "typesafe/jev-1.14": ("jev_1_14", pplx_request, {"TypeSafe-Danger-Zone-Images": "true"}),
    "typesafe/jev-1.13": ("jev_1_13", pplx_request, {"TypeSafe-Danger-Zone-Images": "true"}),
    "scaledown/classify-1": ("classify_1", scaledown_request, {}),
    "cloudflare/clef": ("or_clef", pplx_request, {}),
    "cloudflare/clef-flash": ("or_clef_flash", pplx_request, {}),
    "cloudflare/clef-omni": ("or_clef_omni", pplx_request, {}),
    "perplexity/pplx-decider-v1.1-27b": ("pplx", pplx_request, {}),
    "perplexity/pplx-decider-v1.2": ("pplx_v1_2", pplx_request, {}),
    "perplexity/pplx-decider-v1.2-20261016": ("pplx_v1_2", pplx_request, {}),
    "perplexity/pplx-decider-flash-v1.2": ("pplx_flash_v1_2", pplx_request, {}),
    "openai/gpt-6-luna-decisions": ("luna_decisions", pplx_request, {}),
    "inception/mercury-decide": ("mercury_decide", pplx_request, {}),
    "inception/mercury-decide:free": ("mercury_decide_free", pplx_request, {}),
    "liquid/d1-ultra": ("liquid_d1_ultra", pplx_request, {}),
    "respan/span-02": ("span_02", pplx_request, {}),
}


def questions_text(request):
    """The state and question block the Haiku request uses, so both chat-model arms read the same words."""
    state = json.dumps(request["state"], separators=(",", ":"), ensure_ascii=False)
    return "\n\n".join(
        [f"State:\n{state}"]
        + [
            "\n".join(
                [f"Question {qid}: {q['instructions']}"]
                + [f"- {choice}: {meaning}" for choice, meaning in q["criteria"].items()]
            )
            for qid, q in request["questions"].items()
        ]
    )


HAIKU_SYSTEM = (
    "You are a fast decision service for an agent playing Minecraft. You judge one screenshot. "
    "Answer every question with one of its allowed values, as one JSON object."
)


def haiku_request(request):
    """The body `haikuRequest` in agent-ts/src/policy/haiku-mock.ts sent at tag controller-agent-final: structured output, thinking off."""
    questions = request["questions"]
    if any(q["type"] != "choice" for q in questions.values()):
        raise ValueError("the Haiku backend answers choice questions only")
    images = [
        {
            "type": "image",
            "source": {"type": "base64", "media_type": "image/png", "data": url.split(",", 1)[1]},
        }
        for url in request.get("images", [])
    ]
    schema = {
        "type": "object",
        "properties": {
            qid: {"type": "string", "enum": list(q["criteria"])} for qid, q in questions.items()
        },
        "required": list(questions),
        "additionalProperties": False,
    }
    return {
        "model": request["model"],
        "max_tokens": 128,
        "system": HAIKU_SYSTEM,
        "thinking": {"type": "disabled"},
        "output_config": {"format": {"type": "json_schema", "schema": schema}},
        "messages": [
            {"role": "user", "content": [*images, {"type": "text", "text": questions_text(request)}]}
        ],
    }


def haiku_votes(replies, questions):
    """Each reply names one choice per question; probabilities are vote shares, as `tally` in haiku-mock.ts.
    With one sample the distribution is one-hot."""
    picks = []
    for reply in replies:
        if reply.get("stop_reason") == "refusal":
            raise ValueError("the model refused to answer")
        text = "".join(b.get("text", "") for b in reply.get("content", []) if b.get("type") == "text")
        values = json.loads(text)
        for qid, q in questions.items():
            if values.get(qid) not in q["criteria"]:
                raise ValueError(f"no allowed value for {qid}: {values.get(qid)!r}")
        picks.append(values)
    return {
        qid: {
            "type": "choice",
            "probabilities": {
                choice: sum(p[qid] == choice for p in picks) / len(picks) for choice in q["criteria"]
            },
        }
        for qid, q in questions.items()
    }


LUNA_SYSTEM = (
    "You are a decision service for an agent playing Minecraft. You do not write text: you read the state, "
    "including the screenshot, and answer every question with a probability for each of its options. "
    "Each probability is your estimate that the option is the correct answer. "
    "The probabilities of one question sum to 1."
)


def luna_request(request, reasoning_effort="none"):
    """Plain gpt-6-luna on an OpenAI-compatible chat API, standing in for GPT-6 Luna Decisions.
    the endpoint returns no logprobs, so the model states a distribution per question under a strict schema."""
    questions = request["questions"]
    if any(q["type"] != "choice" for q in questions.values()):
        raise ValueError("the Luna emulation answers choice questions only")
    schema = {
        "type": "object",
        "properties": {
            qid: {
                "type": "object",
                "properties": {choice: {"type": "number"} for choice in q["criteria"]},
                "required": list(q["criteria"]),
                "additionalProperties": False,
            }
            for qid, q in questions.items()
        },
        "required": list(questions),
        "additionalProperties": False,
    }
    images = [{"type": "image_url", "image_url": {"url": url}} for url in request.get("images", [])]
    return {
        "model": request["model"],
        "reasoning_effort": reasoning_effort,
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": "decisions", "strict": True, "schema": schema},
        },
        "messages": [
            {"role": "system", "content": LUNA_SYSTEM},
            {"role": "user", "content": [*images, {"type": "text", "text": questions_text(request)}]},
        ],
    }


def luna_distributions(reply, questions):
    """Stated probabilities, clipped at zero and renormalized. Returns the answers and each raw sum."""
    values = json.loads(reply["choices"][0]["message"]["content"])
    answers, raw_sums = {}, {}
    for qid, q in questions.items():
        stated = {c: max(0.0, float(values[qid][c])) for c in q["criteria"]}
        total = sum(stated.values())
        if not math.isfinite(total) or total <= 0:
            raise ValueError(f"no usable distribution for {qid}: {values[qid]!r}")
        raw_sums[qid] = total
        answers[qid] = {"type": "choice", "probabilities": {c: p / total for c, p in stated.items()}}
    return answers, raw_sums


def pinned_revision(repo, revision=None):
    """A Hugging Face commit SHA as given, or the SHA a ref (default main) resolves to now."""
    if revision and len(revision) == 40 and all(c in "0123456789abcdef" for c in revision):
        return revision
    from huggingface_hub import HfApi

    return HfApi().model_info(repo, revision=revision or "main").sha


def pacing_interval(default_per_minute):
    """Seconds between requests from EVAL_REQUESTS_PER_MINUTE; 0 turns pacing off."""
    per_minute = float(os.environ.get("EVAL_REQUESTS_PER_MINUTE", default_per_minute))
    if per_minute < 0:
        raise ValueError("EVAL_REQUESTS_PER_MINUTE is zero (no pacing) or positive")
    return 60 / per_minute if per_minute else 0.0


class JevSystemOne:
    """Shared DJev and Cloudflare HTTP transport. No credentials means no call."""

    def __init__(self, backend):
        if backend == "clef_cloud":
            account = os.environ["CF_ACCOUNT_ID"]
            key = os.environ["CF_API_TOKEN"]
            model = os.environ.get("CF_CLEF_MODEL", "@cf/cloudflare/clef-flash")
            self.url = f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/{model}"
            self.model = None
            self.interval = pacing_interval("20")
        elif backend == "djev":
            self.url = os.environ["DJEV_BASE_URL"].rstrip("/") + "/v1/systemone"
            key = os.environ.get("DJEV_API_KEY", "")
            self.model = os.environ.get("DJEV_MODEL")
            self.interval = pacing_interval("60")
        elif backend == "openjev":
            self.url = (
                os.environ.get("OPENJEV_BASE_URL", "https://api.codiv.ai").rstrip("/")
                + "/v1/systemone"
            )
            key = os.environ["OPENJEV_API_KEY"]
            self.model = os.environ.get("OPENJEV_MODEL", "openjev-latest")
            self.headers_extra = {"User-Agent": "clef-minecraft-eval/1.0"}
            self.interval = pacing_interval("60")
        elif backend == "pplx":
            self.url = "https://openrouter.ai/api/alpha/decisions"
            key = os.environ["OPENROUTER_API_KEY"]
            self.model = os.environ.get("PPLX_MODEL", "perplexity/pplx-decider-v1.2-20261016")
            self.headers_extra = {"User-Agent": "clef-minecraft-eval/1.0"}
            self.interval = pacing_interval("60")
        elif backend == "jev":
            # TypeSafe Jev through OpenRouter. The image shape is the one the Decider takes there;
            # it is unconfirmed for Jev, so check that input tokens rise with the image before a full run.
            self.url = "https://openrouter.ai/api/alpha/decisions"
            key = os.environ["OPENROUTER_API_KEY"]
            self.model = os.environ.get("JEV_MODEL", "typesafe/jev-1.14")
            self.headers_extra = {
                "User-Agent": "clef-minecraft-eval/1.0",
                "TypeSafe-Danger-Zone-Images": "true",
            }
            self.interval = pacing_interval("60")
        elif backend == "decisions":
            # Any OpenRouter Decisions model; DECISION_MODELS sets its label, request shape and headers.
            self.url = "https://openrouter.ai/api/alpha/decisions"
            key = os.environ["OPENROUTER_API_KEY"]
            self.model = os.environ["DECISIONS_MODEL"]
            self.label, self.shape, headers = DECISION_MODELS[self.model]
            if os.environ.get("DECISIONS_REQUEST_SHAPE") == "assets":
                self.shape = assets_request
                self.label += "_assets"
            # Option-order diagnostic: TypeSafe says Jev 1.13 leans toward the first Choice option.
            self.reverse_options = os.environ.get("DECISIONS_OPTION_ORDER") == "reversed"
            if self.reverse_options:
                self.label += "_reversed"
            self.headers_extra = {"User-Agent": "clef-minecraft-eval/1.0", **headers}
            self.interval = pacing_interval("60")
        elif backend == "luna_emulated":
            # An OpenAI-compatible chat API, paced slowly by default.
            self.url = os.environ["OPENAI_BASE_URL"].rstrip("/") + "/chat/completions"
            key = os.environ["OPENAI_API_KEY"]
            self.model = os.environ.get("LUNA_MODEL", "gpt-6-luna")
            self.reasoning_effort = os.environ.get("LUNA_REASONING_EFFORT", "none")
            self.interval = pacing_interval("20")
        elif backend == "haiku":
            # The Anthropic Messages API.
            self.url = os.environ["ANTHROPIC_BASE_URL"].rstrip("/") + "/v1/messages"
            key = os.environ["ANTHROPIC_API_KEY"]
            self.model = os.environ.get("HAIKU_MODEL", "claude-haiku-5-5")
            self.samples = int(os.environ.get("HAIKU_SAMPLES", "1"))
            if self.samples < 1:
                raise ValueError("HAIKU_SAMPLES is a positive integer")
            self.headers_extra = {"x-api-key": key, "anthropic-version": "2023-06-01"}
            self.interval = pacing_interval("20")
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

    def post(self, request):
        """One paced request with retries. Returns the body and the seconds since the first attempt."""
        time.sleep(max(0, self.next_at - time.monotonic()))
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
                if error.code not in (413, 429, 502, 503, 504, 529) or attempt == 3:
                    raise
                if error.code == 429:
                    if b"quota_exceeded" in error.read():
                        raise
                    self.interval *= 2
                wait = float(error.headers.get("Retry-After", 2**attempt * 5))
                # A run that would sleep for hours is better stopped and resumed by case id later.
                if wait > float(os.environ.get("EVAL_MAX_RETRY_WAIT_S", "900")):
                    raise
                print(f"HTTP {error.code}, retrying in {wait:.0f}s, interval {self.interval:.1f}s", file=sys.stderr, flush=True)
                time.sleep(wait)
            except (TimeoutError, ssl.SSLError, urllib.error.URLError):
                if attempt == 3:
                    raise
        self.next_at = time.monotonic() + self.interval
        return result, time.perf_counter() - started

    def decide(self, case, image, variant):
        request = systemone_request(case, image, variant, self.model)
        if self.backend == "haiku":
            body = haiku_request(request)
            sent = [self.post(body) for _ in range(self.samples)]
            replies = [reply for reply, _ in sent]
            usage = {
                "input_tokens": sum(
                    r["usage"].get(k) or 0
                    for r in replies
                    for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
                ),
                "output_tokens": sum(r["usage"].get("output_tokens") or 0 for r in replies),
                "samples": self.samples,
                "resolved_model": replies[0].get("model"),
                "route": urllib.parse.urlsplit(self.url).netloc,
                "api": "anthropic-messages",
            }
            # haiku-mock.ts sends its samples in parallel, so the slowest one stands for the decision.
            latency = max(seconds for _, seconds in sent)
            answers = haiku_votes(replies, request["questions"])
            return normalize_answers(answers, questions_for(case, variant)), latency, usage
        if self.backend == "luna_emulated":
            reply, latency = self.post(luna_request(request, self.reasoning_effort))
            answers, raw_sums = luna_distributions(reply, request["questions"])
            usage = {
                "input_tokens": reply["usage"].get("prompt_tokens") or 0,
                "output_tokens": reply["usage"].get("completion_tokens") or 0,
                "reasoning_tokens": (reply["usage"].get("completion_tokens_details") or {}).get("reasoning_tokens"),
                "stated_probability_sums": raw_sums,
                "reasoning_effort": self.reasoning_effort,
                "resolved_model": reply.get("model"),
                "route": urllib.parse.urlsplit(self.url).netloc,
                "api": "openai-chat-completions",
            }
            return normalize_answers(answers, questions_for(case, variant)), latency, usage
        # Cloudflare model selection belongs in the URL, not request body.
        if "api.cloudflare.com/" in self.url:
            request.pop("seed", None)
        if self.backend in ("pplx", "jev"):
            request = pplx_request(request)
        elif self.backend == "decisions":
            if self.reverse_options:
                request = {
                    **request,
                    "questions": {
                        qid: {**q, "criteria": dict(reversed(list(q["criteria"].items())))}
                        for qid, q in request["questions"].items()
                    },
                }
            request = self.shape(request)
        result, latency = self.post(request)
        if "success" in result and not result["success"]:
            raise RuntimeError(result)
        result = result.get("result", result)
        usage = result.get("usage", {})
        if self.backend in ("pplx", "jev", "decisions"):
            usage = {**usage, "resolved_model": result.get("model"), "provider": result.get("provider")}
        if self.backend == "decisions":
            usage["request_shape"] = self.shape.__name__
        return normalize_answers(result["answers"], questions_for(case, variant)), latency, usage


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
        return normalize_answers(result["answers"], questions_for(case, variant)), latency, usage
