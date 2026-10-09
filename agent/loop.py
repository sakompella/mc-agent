"""The agent loop: newest frame -> fixed questions -> policy -> one short pulse."""

from __future__ import annotations

import argparse
import json
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from agent.backends import BACKENDS, DEFAULT_ENV_FILE, make_backend
from agent.bridge import Bridge, Frame
from agent.policy import PULSES, Control, choose
from agent.schema import Perception, eval_case

LOG_DIR = Path(__file__).resolve().parent.parent / "logs" / "agent"
DEFAULT_MAX_AGE_MS = 1000
NEW_FRAME_POLL_S = 0.02


@dataclass(frozen=True)
class Decision:
    """What one frame produced. A failed decision carries STOP and its error."""

    control: Control
    answers: dict | None
    latency_ms: float
    usage: dict | None
    error: str | None


def decide(backend, case: dict, frame: Frame) -> Decision:
    started = time.perf_counter()
    try:
        answers, _, usage = backend.decide(case, frame.png, "base")
        control = choose(Perception.from_answers(answers))
        return Decision(control, answers, (time.perf_counter() - started) * 1000, usage, None)
    except Exception as error:  # a failed decision must still end in STOP, not a crash
        elapsed = (time.perf_counter() - started) * 1000
        return Decision(Control.STOP, None, elapsed, None, f"{type(error).__name__}: {error}"[:300])


def answers_for_log(answers: dict | None) -> dict | None:
    return answers and {
        qid: {"choice": a["choice"], "probabilities": {k: round(v, 3) for k, v in a["probabilities"].items()}}
        for qid, a in answers.items()
    }


def run(backend, bridge: Bridge, objective: str, seconds: float, max_age_ms: float, log_path: Path) -> None:
    case = eval_case(objective)
    last_frame_id = None
    deadline = time.monotonic() + seconds
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a") as log:
        while time.monotonic() < deadline:
            frame = bridge.newest_frame()
            if frame is None or frame.id == last_frame_id:
                time.sleep(NEW_FRAME_POLL_S)
                continue
            last_frame_id = frame.id
            decision = decide(backend, case, frame)
            age_ms = frame.age_ms(time.monotonic())
            stale = frame.is_stale(time.monotonic(), max_age_ms)
            error = decision.error
            if not stale:
                try:
                    bridge.send_input(PULSES[decision.control].request())
                except Exception as send_error:
                    error = error or f"send {type(send_error).__name__}: {send_error}"[:300]
            log.write(
                json.dumps(
                    {
                        "t": datetime.now().isoformat(timespec="milliseconds"),
                        "frame_id": frame.id,
                        "frame_age_ms": round(age_ms),
                        "dropped_stale": stale,
                        "answers": answers_for_log(decision.answers),
                        "control": decision.control,
                        "latency_ms": round(decision.latency_ms),
                        "usage": decision.usage,
                        "error": error,
                    }
                )
                + "\n"
            )
            log.flush()
    bridge.send_input({"release_all": True})


def main() -> None:
    parser = argparse.ArgumentParser(description="Screenshot-only Minecraft agent loop.")
    parser.add_argument("objective", nargs="?", default="walk to the gold block")
    parser.add_argument("--backend", choices=BACKENDS, default="pplx")
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--max-age-ms", type=float, default=DEFAULT_MAX_AGE_MS)
    parser.add_argument("--env-file", type=Path, default=DEFAULT_ENV_FILE)
    parser.add_argument("--log", type=Path, help="JSONL path, default logs/agent/<time>-<backend>.jsonl")
    args = parser.parse_args()
    log_path = args.log or LOG_DIR / f"{datetime.now():%Y%m%d-%H%M%S}-{args.backend}.jsonl"
    run(make_backend(args.backend, args.env_file), Bridge(), args.objective, args.seconds, args.max_age_ms, log_path)
    print(f"log: {log_path}")


if __name__ == "__main__":
    main()
