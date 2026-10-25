"""One-off: write `run.json` for early-game runs from before the run record, from their `result.json` and the agent's records, marked
`backfilled`. It leaves every existing file as it is and skips a run its files cannot fill, with the reason.

    python -m liveeval backfill-run-records [--runs DIR]

A backfilled record starts at its run id's local time and ends when `result.json` was written. A run with no `result.json` failed or was
cut off before a score; why is not recorded, so it gets no record.
"""

from __future__ import annotations

import argparse
import json
from datetime import UTC, datetime
from pathlib import Path

from liveeval import programming_agent, run, run_record

SCORE = ("task", "objective", "scenario", "family", "seed", "scene_digest", "set", "label", "player", "run_id", "seconds", "run_s", "paused_s", "unresumed_wait", "end", "done", "time_to_done_s", "milestones", "deaths", "region", "left_region", "left_region_s")
AGENT = ("agent_cmd", "agent_args", "agent_run_dir", "mind_turns", "model_calls", "cost_usd", "inputs_applied", "inputs_refused", "repl_evaluations", "jobs", "papercuts")


def backfilled(run_dir: Path) -> run_record.Scored | str:
    """The record of the run, or why it gets none."""
    if (run_dir / run_record.FILE).exists():
        return "has a run record"
    if not (run_dir / run_record.RESULT).exists():
        return "no result.json"
    result = json.loads((run_dir / run_record.RESULT).read_text())
    if result.get("family") != "early_game":
        return "not an early-game run"
    human = result.get("mode") == "human"
    if missing := [key for key in SCORE + (() if human else AGENT) if key not in result]:
        return f"result.json lacks {', '.join(missing)}"
    if human:
        agent = run_record.agent_record("human", result["label"], [], [], None, None)
    else:
        agent_dir = Path(result["agent_run_dir"])
        if not (agent_dir / run_record.AGENT_FILES["agent_manifest"]).exists():
            return f"no agent manifest in {agent_dir}"
        if not (agent_dir / run_record.AGENT_FILES["trace"]).exists():
            return f"no trace in {agent_dir}"
        agent = run_record.agent_record(result.get("agent", programming_agent.LABEL), result["label"], result["agent_cmd"], result["agent_args"], result.get("source_frame_size"), agent_dir)
        result["tokens"] = programming_agent.trace_use(programming_agent.json_lines(agent_dir / run_record.AGENT_FILES["trace"]))["tokens"]
    started_at = datetime.strptime(run_dir.name[:15], "%Y%m%d-%H%M%S").astimezone(UTC)
    ended_at = datetime.fromtimestamp((run_dir / run_record.RESULT).stat().st_mtime, UTC)
    return run_record.scored(result | {"run_dir": str(run_dir)}, agent, run_record.utc(started_at), run_record.utc(ended_at), None, backfilled=True)


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval backfill-run-records")
    parser.add_argument("--runs", type=Path, default=run.RUNS_DIR, help=f"the runs directory (default {run.RUNS_DIR})")
    args = parser.parse_args(argv)
    written = skipped = 0
    for run_dir in sorted(path for path in args.runs.iterdir() if path.is_dir()):
        record = backfilled(run_dir)
        if isinstance(record, str):
            skipped += 1
            print(f"skip   {run_dir.name}: {record}")
        else:
            run_record.write(run_dir, record)
            written += 1
            print(f"wrote  {run_dir.name}")
    print(f"{written} written, {skipped} skipped")
