#!/usr/bin/env python3
"""Resumable runner. Local Clef runs only in the M5 sandbox; HTTP is optional."""

import argparse
import hashlib
import json
import sys
from pathlib import Path
from adapters import JevSystemOne, VARIANTS, normalize_answers, visible_input


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--backend", choices=["local", "clef_cloud", "djev", "openjev"], default="local"
    )
    parser.add_argument("--manifest", type=Path, default=Path("eval/manifest.jsonl"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--variants",
        nargs="+",
        choices=[*VARIANTS, "noul_probe"],
        default=list(VARIANTS),
    )
    parser.add_argument(
        "--no-image",
        action="store_true",
        help="Visual ablation (local or openjev); use base variant",
    )
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    if args.no_image and (
        args.backend not in ("local", "openjev") or args.variants != ["base"]
    ):
        parser.error("--no-image requires local or openjev backend and --variants base")
    cases = [json.loads(line) for line in args.manifest.read_text().splitlines()]
    if args.limit:
        cases = cases[: args.limit]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    done = (
        {
            (r["id"], r["variant"]): r
            for r in map(json.loads, args.output.read_text().splitlines())
        }
        if args.output.exists()
        else {}
    )
    if args.backend == "local":
        if "sandbox/clef-minecraft-bench" not in str(Path.cwd().resolve()):
            parser.error("Local model is restricted to the M5 sandbox")
        sys.path.insert(0, str(Path.cwd()))
        from PIL import Image
        from minecraft_control.clef_runtime import (
            ClefController,
            MODEL_REPO,
            MODEL_REVISION,
        )

        controller = ClefController()
        print(f"Loaded model in {controller.load_s:.2f}s", flush=True)
    else:
        controller = JevSystemOne(args.backend)
    with args.output.open("a") as output:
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
                previous = done.get((case["id"], result_variant))
                if previous:
                    if (
                        previous.get("input_sha256") != fingerprint
                        or previous["backend"] != args.backend
                    ):
                        raise ValueError(
                            "Existing results have different inputs or backend; choose a new output file"
                        )
                    continue
                if args.backend == "local":
                    visible = visible_input(case, variant)
                    with Image.open(image_path) as image:
                        decision = controller.decide(
                            image=None if args.no_image else image,
                            objective=visible["state"]["objective"],
                            questions=visible["questions"],
                        )
                    answers = normalize_answers(decision.answers, case["questions"])
                    latency = decision.latency_s
                    usage = {"input_tokens": decision.input_tokens}
                else:
                    answers, latency, usage = controller.decide(
                        case, None if args.no_image else image_path.read_bytes(), variant
                    )
                record = {
                    "id": case["id"],
                    "backend": args.backend,
                    "variant": result_variant,
                    "answers": answers,
                    "latency_s": latency,
                    "usage": usage,
                    "input_sha256": fingerprint,
                }
                if args.backend == "local":
                    record["model_repo"] = MODEL_REPO
                    record["model_revision"] = MODEL_REVISION
                output.write(json.dumps(record) + "\n")
                output.flush()
                print(f"{variant} {case['id']} {latency:.3f}s", flush=True)


if __name__ == "__main__":
    main()
