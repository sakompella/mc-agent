"""The agent loop: newest frame -> fixed questions -> policy -> one short pulse."""

from __future__ import annotations

import argparse
import json
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from agent import haiku, luna, sonnet
from agent.backends import BACKENDS, DEFAULT_ENV_FILE, DEFAULT_TIMEOUT_S, DecisionTimeout, make_backend
from agent.bridge import Bridge, Frame, frame_query
from agent.policy import PULSES, Approach, Control, GaveUp, State, choose
from agent.schema import Perception, eval_case

LOG_DIR = Path(__file__).resolve().parent.parent / "logs" / "agent"
DEFAULT_MAX_AGE_MS = 1000
NEW_FRAME_POLL_S = 0.02
ARRIVALS_TO_STOP = 2  # consecutive "arrived" answers


@dataclass(frozen=True)
class Decision:
    """What one frame produced. A failed decision keeps the old state and carries STOP and its error."""

    state: State
    control: Control
    arrived: bool
    answers: dict | None
    latency_ms: float
    usage: dict | None
    error: str | None
    timed_out: bool = False


def decide(backend, case: dict, frame: Frame, state: State) -> Decision:
    started = time.perf_counter()
    try:
        answers, _, usage = backend.decide(case, frame.png, "base")
        perception = Perception.from_answers(answers)
        new_state, control = choose(state, perception)
        return Decision(
            new_state, control, perception.arrived, answers, (time.perf_counter() - started) * 1000, usage, None
        )
    except Exception as error:  # a failed decision must still end in STOP, not a crash
        elapsed = (time.perf_counter() - started) * 1000
        message = f"{type(error).__name__}: {error}"[:300]
        return Decision(state, Control.STOP, False, None, elapsed, None, message, isinstance(error, DecisionTimeout))


def answers_for_log(answers: dict | None) -> dict | None:
    return answers and {
        qid: {"choice": a["choice"], "probabilities": {k: round(v, 3) for k, v in a["probabilities"].items()}}
        for qid, a in answers.items()
    }


def run(backend, bridge: Bridge, objective: str, seconds: float, max_age_ms: float, log_path: Path) -> str:
    """Returns why it ended: "reached", "gave_up" or "time"."""
    case = eval_case(objective)
    state: State = Approach()
    arrivals = 0
    last_frame_id = None
    outcome = "time"
    deadline = time.monotonic() + seconds
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a") as log:
        while time.monotonic() < deadline and outcome == "time":
            frame = bridge.newest_frame()
            if frame is None or frame.id == last_frame_id:
                time.sleep(NEW_FRAME_POLL_S)
                continue
            last_frame_id = frame.id
            decision = decide(backend, case, frame, state)
            age_ms = frame.age_ms(time.monotonic())
            stale = frame.is_stale(time.monotonic(), max_age_ms)
            error = decision.error
            if not stale or decision.error:  # a failed decision always releases the keys
                try:
                    bridge.send_input(PULSES[decision.control].request())
                except Exception as send_error:
                    error = error or f"send {type(send_error).__name__}: {send_error}"[:300]
            if not stale and not decision.error:
                state = decision.state
                arrivals = arrivals + 1 if decision.arrived else 0
                if arrivals >= ARRIVALS_TO_STOP:
                    outcome = "reached"
                elif isinstance(state, GaveUp):
                    outcome = "gave_up"
            log.write(
                json.dumps(
                    {
                        "t": datetime.now().isoformat(timespec="milliseconds"),
                        "frame_id": frame.id,
                        "frame_age_ms": round(age_ms),
                        "dropped_stale": stale,
                        "timeout": decision.timed_out,
                        "answers": answers_for_log(decision.answers),
                        "state": type(state).__name__,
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
    return outcome


BRAINS = ("sonnet", "haiku", "luna", "vote", "planner")
EXECUTORS = ("haiku", "luna")


def make_executor(name: str, endpoint: sonnet.Endpoint, effort: str):
    return luna.Luna(luna.ResponsesEndpoint(luna.responses_key()), effort) if name == "luna" else haiku.Haiku(endpoint)


def make_brain(name: str, endpoint: sonnet.Endpoint, samples: int, threshold: float, executor: str = "haiku", effort: str = "low", prompt: str = sonnet.DEFAULT_PROMPT):
    return {
        "sonnet": lambda: sonnet.Sonnet(endpoint, sonnet.load_prompt(prompt)),
        "haiku": lambda: haiku.Haiku(endpoint),
        "luna": lambda: make_executor("luna", endpoint, effort),
        "vote": lambda: haiku.Haiku(endpoint, samples, threshold),
        "planner": lambda: haiku.Planned(endpoint, executor=make_executor(executor, endpoint, effort)),
    }[name]()


def parse_frame_spec(spec: str) -> str:
    """"320x180" or "320x180:jpeg:70" becomes the bridge's frame query."""
    size, _, rest = spec.partition(":")
    width, height = map(int, size.split("x"))
    fmt, _, quality = rest.partition(":")
    return frame_query(width, height, fmt or "png", int(quality or 80))


def main() -> None:
    parser = argparse.ArgumentParser(description="Screenshot-only Minecraft agent loop.")
    parser.add_argument("--max-steps", type=int, default=sonnet.MAX_STEPS)
    parser.add_argument("objective", nargs="?", default="walk to the gold block")
    parser.add_argument("--backend", choices=(*BRAINS, *BACKENDS), default="sonnet", help="sonnet, haiku, vote and planner are LLM brains; the rest are Jev-mode deciders")
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--max-age-ms", type=float, default=DEFAULT_MAX_AGE_MS)
    parser.add_argument("--timeout-s", type=float, default=DEFAULT_TIMEOUT_S, help="per decision request")
    parser.add_argument("--env-file", type=Path, default=DEFAULT_ENV_FILE)
    parser.add_argument("--samples", type=int, default=5, help="vote: parallel samples per frame")
    parser.add_argument("--threshold", type=float, default=0.6, help="vote: least vote share to act on")
    parser.add_argument("--effort", choices=luna.EFFORTS, default="low", help="luna: reasoning effort")
    parser.add_argument("--executor", choices=EXECUTORS, default="haiku", help="planner: which model acts on each frame")
    parser.add_argument("--prompt", choices=sonnet.PROMPT_NAMES, default=sonnet.DEFAULT_PROMPT, help="sonnet: which agent/prompts/ variant")
    parser.add_argument("--frame", default="640x360", help="WIDTHxHEIGHT, add :jpeg or :jpeg:QUALITY for JPEG")
    parser.add_argument("--overlap", type=float, default=1.0, help="share of a pulse to wait before fetching the next frame")
    parser.add_argument("--log", type=Path, help="JSONL path, default logs/agent/<time>-<backend>.jsonl")
    args = parser.parse_args()
    log_path = args.log or LOG_DIR / f"{datetime.now():%Y%m%d-%H%M%S}-{args.backend}.jsonl"
    if args.backend in BRAINS:
        brain = make_brain(args.backend, sonnet.Endpoint(sonnet.api_key()), args.samples, args.threshold, args.executor, args.effort, args.prompt)
        bridge = Bridge(query=parse_frame_spec(args.frame))
        outcome = sonnet.run(brain, bridge, args.objective, args.seconds, log_path, args.max_steps, args.overlap)
        print(f"log: {log_path}")
        print(f"outcome: {outcome}")
        return
    backend = make_backend(args.backend, args.env_file, args.timeout_s)
    outcome = run(backend, Bridge(), args.objective, args.seconds, args.max_age_ms, log_path)
    print(f"log: {log_path}")
    print(f"outcome: {outcome}")


if __name__ == "__main__":
    main()
