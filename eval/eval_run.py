#!/usr/bin/env python3
"""Resumable runner. Local Clef runs only in the M5 sandbox; HTTP is optional."""

import argparse
import hashlib
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from adapters import (
    D1_MODELS,
    DECISION_MODELS,
    D1SystemOne,
    ACTION_CHOICES,
    AXES_VARIANTS,
    JevSystemOne,
    VARIANTS,
    normalize_answers,
    questions_for,
    visible_input,
)


CLEF_CLOUD_LABELS = {
    "@cf/cloudflare/clef-flash": "clef_cloud_flash",
    "@cf/cloudflare/clef": "clef_cloud_27b",
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--backend",
        choices=[
            "local",
            "clef_cloud",
            "djev",
            "openjev",
            "d1",
            "pplx",
            "jev",
            "haiku",
            "decisions",
            "luna_emulated",
            "qwen_logits",
            "decider_vision_logits",
            "scene_probe",
        ],
        default="local",
    )
    parser.add_argument("--model-id", choices=list(D1_MODELS), default="LiquidAI/d1-3B")
    parser.add_argument(
        "--revision",
        "--model-revision",
        dest="model_revision",
        help="Hugging Face commit SHA or ref, resolved to a pinned SHA",
    )
    parser.add_argument(
        "--probe-dir",
        type=Path,
        default=Path("eval/models/scene-probe-v1"),
        help="Scene probe heads written by eval/train_scene_probe.py (scene_probe backend)",
    )
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--variants",
        nargs="+",
        choices=[*VARIANTS, "noul_probe", *ACTION_CHOICES, *AXES_VARIANTS],
        default=list(VARIANTS),
    )
    parser.add_argument(
        "--no-image",
        action="store_true",
        help="Visual ablation (local, d1, or openjev); use base variant",
    )
    parser.add_argument("--limit", type=int)
    parser.add_argument(
        "--concurrency",
        type=int,
        default=1,
        help="Requests in flight at once (HTTP backends). Pair with EVAL_REQUESTS_PER_MINUTE=0 for no pacing",
    )
    args = parser.parse_args()
    if args.no_image and (
        args.backend
        not in ("local", "d1", "openjev", "clef_cloud", "pplx", "jev", "haiku", "decisions", "luna_emulated", "qwen_logits", "decider_vision_logits")
        or args.variants != ["base"]
    ):
        parser.error(
            "--no-image requires an HTTP, local, d1 or logit backend and --variants base"
        )
    local_backends = ("local", "d1", "qwen_logits", "decider_vision_logits", "scene_probe")
    if args.concurrency < 1 or (args.concurrency > 1 and args.backend in local_backends):
        parser.error("--concurrency is a positive integer, and above 1 only for HTTP backends")
    if args.backend in ("local", "d1"):
        if "sandbox/clef-minecraft-bench" not in str(Path.cwd().resolve()):
            parser.error("Local model is restricted to the M5 sandbox")
    result_backend = {
        "d1": lambda: D1_MODELS[args.model_id][0],
        "clef_cloud": lambda: CLEF_CLOUD_LABELS[
            os.environ.get("CF_CLEF_MODEL", "@cf/cloudflare/clef-flash")
        ],
        "decisions": lambda: JevSystemOne("decisions").label,
    }.get(args.backend, lambda: args.backend)()
    if args.backend in ("qwen_logits", "decider_vision_logits") and os.environ.get("DECISIONS_OPTION_ORDER") == "reversed":
        result_backend += "_reversed"
    cases = [json.loads(line) for line in args.manifest.read_text().splitlines()]
    if args.limit:
        cases = cases[: args.limit]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    done = (
        {
            (
                (r["backend"], r["variant"], r["id"])
                if args.backend == "d1"
                else (r["id"], r["variant"])
            ): r
            for r in map(json.loads, args.output.read_text().splitlines())
        }
        if args.output.exists()
        else {}
    )
    if args.backend == "local":
        sys.path.insert(0, str(Path.cwd()))
        from PIL import Image
        from minecraft_control.clef_runtime import (
            ClefController,
            MODEL_REPO,
            MODEL_REVISION,
        )

        controller = ClefController()
        print(f"Loaded model in {controller.load_s:.2f}s", flush=True)
    elif args.backend == "d1":
        controller = D1SystemOne(args.model_id, args.model_revision)
        print(
            f"Loaded {controller.model_repo}@{controller.model_revision} in {controller.load_s:.2f}s",
            flush=True,
        )
    elif args.backend == "qwen_logits":
        from local_choice_logits import ChoiceLogitSystemOne

        controller = ChoiceLogitSystemOne(args.model_revision)
        print(f"Loaded {controller.model_repo}@{controller.model_revision} in {controller.load_s:.2f}s", flush=True)
    elif args.backend == "decider_vision_logits":
        from local_choice_logits import SlotLogitSystemOne

        controller = SlotLogitSystemOne(args.model_revision)
        print(f"Loaded {controller.model_repo}@{controller.model_revision} in {controller.load_s:.2f}s", flush=True)
    elif args.backend == "scene_probe":
        from scene_probe import SceneProbeSystemOne

        controller = SceneProbeSystemOne(args.probe_dir)
        print(f"Loaded the scene probe {controller.probe.sha256[:12]} in {controller.load_s:.2f}s", flush=True)
    else:
        controller = JevSystemOne(args.backend)
    pending = []
    for variant in args.variants:
        for case in cases:
            result_variant = variant + ("_no_image" if args.no_image else "")
            if variant == "noul_probe" and case["category"] != "perception":
                continue
            image_path = args.manifest.parent / case["image"]
            visible = visible_input(case, variant)
            fingerprint = hashlib.sha256(
                (b"" if args.no_image else image_path.read_bytes())
                + json.dumps(visible, sort_keys=True).encode()
            ).hexdigest()
            key = (
                (result_backend, result_variant, case["id"])
                if args.backend == "d1"
                else (case["id"], result_variant)
            )
            previous = done.get(key)
            if previous:
                if (
                    previous.get("input_sha256") != fingerprint
                    or previous["backend"] != result_backend
                ):
                    raise ValueError(
                        "Existing results have different inputs or backend; choose a new output file"
                    )
                if args.backend in ("d1", "qwen_logits", "decider_vision_logits") and (
                    previous.get("model_repo") != controller.model_repo
                    or previous.get("model_revision") != controller.model_revision
                ):
                    raise ValueError(
                        "Existing results have a different model revision; choose a new output file"
                    )
                continue
            pending.append((variant, result_variant, case, image_path, fingerprint))

    def decide(variant, result_variant, case, image_path, fingerprint):
        if args.backend == "local":
            visible = visible_input(case, variant)
            with Image.open(image_path) as image:
                decision = controller.decide(
                    image=None if args.no_image else image,
                    objective=visible["state"]["objective"],
                    questions=visible["questions"],
                )
            answers = normalize_answers(decision.answers, questions_for(case, variant))
            latency = decision.latency_s
            usage = {"input_tokens": decision.input_tokens}
        else:
            answers, latency, usage = controller.decide(
                case,
                None if args.no_image else image_path.read_bytes(),
                variant,
            )
        record = {
            "id": case["id"],
            "backend": result_backend,
            "variant": result_variant,
            "answers": answers,
            "latency_s": latency,
            "usage": usage,
            "input_sha256": fingerprint,
        }
        if args.concurrency > 1:
            record["concurrency"] = args.concurrency
        if args.backend == "local":
            record["model_repo"] = MODEL_REPO
            record["model_revision"] = MODEL_REVISION
        elif args.backend in ("d1", "qwen_logits", "decider_vision_logits"):
            record["model_repo"] = controller.model_repo
            record["model_revision"] = controller.model_revision
        elif args.backend == "scene_probe":
            record["probe_sha256"] = controller.probe.sha256
            record["encoder_revision"] = controller.encoder.revision
        return record

    with args.output.open("a") as output:

        def write(record):
            output.write(json.dumps(record) + "\n")
            output.flush()
            print(f"{record['variant']} {record['id']} {record['latency_s']:.3f}s", flush=True)

        if args.concurrency == 1:
            for task in pending:
                write(decide(*task))
            return
        # Requests run in parallel; records are written in completion order, which resume does not care about.
        with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            futures = [pool.submit(decide, *task) for task in pending]
            failure = None
            for future in as_completed(futures):
                try:
                    write(future.result())
                except Exception as error:
                    if failure is None:
                        failure = error
                        for other in futures:
                            other.cancel()
            if failure is not None:
                raise failure

if __name__ == "__main__":
    main()
