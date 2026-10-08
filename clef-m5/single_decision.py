"""Phase 1: one visual Minecraft decision through the bundled Clef runtime."""

import argparse
import time

from PIL import Image

from minecraft_control.clef_runtime import ClefController
from minecraft_control.schema import bundled_questions


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", default="eval/images/01_straight_path.png")
    parser.add_argument("--objective", default="Move along the visible path without colliding with obstacles.")
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()

    clef = ClefController()
    image = Image.open(args.image)
    print(f"model load {clef.load_s:.1f} s; image {args.image} {image.size[0]}x{image.size[1]}")
    for attempt in range(args.repeats):
        decision = clef.decide(image=image, objective=args.objective, questions=bundled_questions())
        answer = decision.answers["action"]
        label = "first (includes Metal warmup)" if attempt == 0 else "warm"
        print(f"\n[{label}] {decision.latency_s * 1000:.0f} ms, input_tokens={decision.input_tokens}")
        print(f"  choice={answer['choice']} confidence={answer['confidence']}")
        for option, p in sorted(answer["probabilities"].items(), key=lambda kv: -kv[1]):
            print(f"    {option:<14} {p:.4f}")
    stages = clef.profile_stages(image=image, objective=args.objective, questions=bundled_questions())
    print(f"\nstages: encode {stages.encode_s * 1000:.0f} ms, vision {stages.vision_s * 1000:.0f} ms, "
          f"prefill {stages.prefill_s * 1000:.0f} ms, "
          f"head {stages.head_s * 1000:.0f} ms; image_tokens={stages.image_tokens} grid={stages.image_grid_thw}")


if __name__ == "__main__":
    main()
