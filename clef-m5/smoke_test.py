"""Phase 0: prove the bundled Clef MLX runtime and its joint decision head work (text only)."""

import json
import time

import mlx.core as mx

from minecraft_control.clef_runtime import ClefController

REQUEST = {
    "model": "clef-flash",
    "state": "There is a wall directly in front of the player.",
    "questions": {
        "movement": {
            "type": "choice",
            "instructions": "Choose the most appropriate immediate movement.",
            "criteria": {
                "forward": "Continue moving forward",
                "left": "Turn or move left",
                "right": "Turn or move right",
                "stop": "Stop moving",
            },
        }
    },
}


def count_backbone_calls(model) -> list[int]:
    """Wrap the Qwen3.5 text model so we can show one prefill pass per decision, no decode loop."""
    calls = [0]
    text_model = model._text_model

    def counted(*args, **kwargs):
        calls[0] += 1
        return text_model(*args, **kwargs)

    model._text_model = counted
    return calls


def main() -> None:
    clef = ClefController()
    print(f"loaded {clef.path.name} in {clef.load_s:.1f} s; device={mx.default_device()} metal={mx.metal.is_available()}")
    calls = count_backbone_calls(clef.model)
    for attempt in range(3):
        started = time.perf_counter()
        response = clef.model.systemone(REQUEST)
        latency_ms = (time.perf_counter() - started) * 1000
        answer = response["answers"]["movement"]
        print(f"call {attempt}: {latency_ms:.0f} ms, choice={answer['choice']}, probs={answer['probabilities']}")
    total = sum(answer["probabilities"].values())
    print(json.dumps(response, indent=2))
    print(f"backbone forward calls for 3 decisions: {calls[0]}; output_tokens={response['usage']['output_tokens']}; prob sum={total:.4f}")
    assert calls[0] == 3, "expected exactly one backbone pass per decision"
    assert abs(total - 1) < 1e-3


if __name__ == "__main__":
    main()
