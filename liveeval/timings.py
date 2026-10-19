"""Where the time went: p50, p95 and max of every timing span of one or more run directories.

    python -m liveeval timings logs/runs/<run-id> [more run dirs] [--decisions]

Two files of a run directory feed it. `timings.jsonl` (agent-ts `src/trace.ts`) holds a span per frame fetch, model request and input
post. `events.jsonl` already times each decision and each input, so the decide, apply and frame-age spans are computed from its events
here, not written twice. Every time is on the agent's clock, in ms. See agent-ts/README.md "Timing traces" for what each span covers.
"""

from __future__ import annotations

import argparse
import json
from collections import defaultdict
from collections.abc import Iterator
from pathlib import Path

from liveeval import stats

# The spans liveeval's compare report shows besides each model service and each decision path: the frame fetch and the input.
MAIN = ("frame", "input wait for tick", "apply", "apply ack")


def _lines(path: Path) -> Iterator[dict]:
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        try:
            yield json.loads(line)
        except json.JSONDecodeError:
            continue  # a line cut short by a crash


def trace_samples(run_dir: Path) -> dict[str, list[float]]:
    """The durations of `timings.jsonl`, by span name. A model request is named by its service, and each part of a span has its own name."""
    out: dict[str, list[float]] = defaultdict(list)
    for span in _lines(run_dir / "timings.jsonl"):
        kind = span.get("span")
        if kind == "frame":
            out["frame"].append(span["ms"])
            for part in ("headers_ms", "body_ms", "reads_ms"):
                if span.get(part) is not None:
                    out[f"frame {part.removesuffix('_ms')}"].append(span[part])
            bridge = span.get("bridge") or {}
            for name, ms in bridge.items():
                out[f"frame bridge {name}"].append(ms)
            if "serve" in bridge and span.get("body_ms") is not None:
                out["frame net"].append(span["body_ms"] - bridge["serve"])
        elif kind == "model":
            name = f"model {span['service']}"
            out[name].append(span["ms"])
            for part in ("queue_ms", "headers_ms", "first_byte_ms", "first_token_ms"):
                if span.get(part) is not None:
                    out[f"{name} {part.removesuffix('_ms').replace('_', ' ')}"].append(span[part])
        elif kind == "input":
            out[f"input {span['kind']}"].append(span["ms"])
            for name, ms in (span.get("bridge") or {}).items():
                out[f"input bridge {name}"].append(ms)
        elif kind == "tick":
            out["input wait for tick"].append(span["ms"])
    return out


def decision_path(basis: dict) -> str:
    """The path of a decision, with movement's look-in on cruise (agent-ts `isReview`) named apart."""
    return "movement-review" if basis["path"] == "movement" and basis.get("actionMode") == "cruise" else basis["path"]


def decisions(run_dir: Path) -> list[dict]:
    """One row per decision of `events.jsonl`: its path, the frame's age when it started (arrival minus the age bound, as admit.ts takes
    capture time), and how long until the first event that answers it (returned, failed, a hand-back, ...). A boot restarts the clock."""
    rows: dict[tuple[int, str], dict] = {}
    boot = 0
    for line in _lines(run_dir / "events.jsonl"):
        event = line.get("event")
        if event is None:
            continue
        if event["kind"] == "boot":
            boot += 1
        decision = event.get("decision")
        if decision is None:
            continue
        key = (boot, decision)
        if event["kind"] == "decision-started":
            seen = event["observation"]
            rows[key] = {"decision": decision, "boot": boot, "path": decision_path(event["basis"]), "at": event["at"], "frame": seen["image"]["sha256"], "frame_age_ms": event["at"] - (seen["receivedAt"] - seen["captureAgeUpperMs"]), "decide_ms": None, "answer": None}
        elif key in rows and rows[key]["answer"] is None:
            rows[key] |= {"decide_ms": event["at"] - rows[key]["at"], "answer": event["kind"]}
    return list(rows.values())


def event_samples(run_dir: Path) -> dict[str, list[float]]:
    """Decide and frame age per path, and for every input the agent issued: when the mod applied it and when the agent learned so."""
    out: dict[str, list[float]] = defaultdict(list)
    for row in decisions(run_dir):
        out[f"frame age at decide {row['path']}"].append(row["frame_age_ms"])
        if row["decide_ms"] is not None:
            out[f"decide {row['path']}"].append(row["decide_ms"])
    seen: set[tuple[int, str]] = set()
    boot = 0
    for line in _lines(run_dir / "events.jsonl"):
        event = line.get("event")
        if event is None:
            continue
        boot += event["kind"] == "boot"
        state = event.get("state") or {}
        if event["kind"] != "action" or state.get("kind") != "running" or (boot, event["action"]) in seen:
            continue
        seen.add((boot, event["action"]))
        issued = state["action"].get("issuedAt")
        if issued is not None:
            out["apply"].append(state["appliedAt"] - issued)
            out["apply ack"].append(state["appliedLocal"] - issued)
    return out


def samples(run_dir: Path) -> dict[str, list[float]]:
    return trace_samples(run_dir) | event_samples(run_dir)


def summarize(values: dict[str, list[float]]) -> dict[str, dict]:
    return {name: {"n": len(v), "p50": round(stats.quantile(v, 0.5), 1), "p95": round(stats.quantile(v, 0.95), 1), "max": round(max(v), 1)} for name, v in sorted(values.items()) if v}


def main_spans(run_dir: Path) -> dict[str, dict]:
    """The summary of the spans the compare report shows, for a liveeval result: the frame fetch, each model service, decide and apply."""
    return {name: row for name, row in summarize(samples(run_dir)).items() if name in MAIN or (name.startswith(("model ", "decide ")) and name.count(" ") == 1)}


def table(summary: dict[str, dict]) -> str:
    width = max((len(name) for name in summary), default=4)
    lines = [f"{'span':<{width}}  {'n':>6}  {'p50 ms':>9}  {'p95 ms':>9}  {'max ms':>9}"]
    lines += [f"{name:<{width}}  {row['n']:>6}  {row['p50']:>9.1f}  {row['p95']:>9.1f}  {row['max']:>9.1f}" for name, row in summary.items()]
    return "\n".join(lines)


def shown(ms: float | None) -> str:
    return "-" if ms is None else f"{ms:.0f}"


def decision_table(run_dir: Path) -> str:
    """Every decision with its frame age, its decide time and the model requests made on its frame while it ran."""
    calls: dict[str, list[dict]] = defaultdict(list)
    for span in _lines(run_dir / "timings.jsonl"):
        if span.get("span") == "model" and span.get("frame"):
            calls[span["frame"]].append(span)
    lines = ["decision  path             frame age  decide  answer              model requests (service ms: queue/headers/first byte)"]
    for row in decisions(run_dir):
        end = row["at"] + (row["decide_ms"] or 0)
        mine = [c for c in calls[row["frame"]] if row["at"] - 1 <= c["at"] <= end + 1]
        made = "; ".join(f"{c['service']} {c['ms']:.0f}: {shown(c['queue_ms'])}/{shown(c['headers_ms'])}/{shown(c['first_byte_ms'])}" for c in mine)
        lines.append(f"{row['decision']:<8}  {row['path']:<15}  {row['frame_age_ms']:>9.0f}  {shown(row['decide_ms']):>6}  {row['answer'] or '-':<18}  {made}")
    return "\n".join(lines)


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval timings", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("run_dirs", nargs="+", type=Path)
    parser.add_argument("--decisions", action="store_true", help="also list every decision with its frame age, decide time and model requests")
    args = parser.parse_args(argv)
    for run_dir in args.run_dirs:
        print(f"# {run_dir}\n\n{table(summarize(samples(run_dir)))}\n")
        if args.decisions:
            print(f"{decision_table(run_dir)}\n")
