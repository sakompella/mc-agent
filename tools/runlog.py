"""The index of run directories: `logs/runs/index.jsonl`, one line per run, keyed by `run_id`.

The controller agent (`agent-ts/src/manifest.ts` at tag `controller-agent-final`) wrote `manifest.json` in its run
directories and appended each run's line when the run ended, and the evaluator added `result.json` and called `reindex`,
which puts the result summary on the line. Programming agent runs keep their own records and are not indexed here. The
archive tool marks packed runs with `archived`. Writers replace a known line and append a new one, so nobody
rewrites the lines of other runs.

    python tools/runlog.py reindex logs/runs/<run-id>
"""

from __future__ import annotations

import fcntl
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RUNS_DIR = ROOT / "logs" / "runs"
INDEX_NAME = "index.jsonl"
RESULT_KEYS = (
    "verdict",
    "reached_target",
    "time_to_reach_s",
    "min_distance",
    "final_distance",
    "lava_entries",
    "deaths",
    "run_s",
    "agent_outcome",
    "decisions_per_s",
    "applied",
    "refusals",
    "stale_drops",
    "latency_p50_ms",
    "latency_p95_ms",
)


def dir_bytes(path: Path) -> int:
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def entry_from_manifest(manifest: dict, bytes_: int | None = None) -> dict:
    """The index line of a manifest, the line the controller agent's `indexEntry` built; the fixtures in `tools/fixtures/` pin it."""
    model = manifest.get("model") or {}
    thinking = (model.get("request_fields") or {}).get("thinking") or {}
    git = manifest.get("git") or {}
    context = manifest.get("context") or {}
    size = manifest.get("size") or {}
    return {
        "run_id": manifest["run_id"],
        "source": manifest.get("source", "run"),
        "started_at": manifest["started_at"],
        "ended_at": manifest["ended_at"],
        "status": manifest["status"],
        "harness": manifest["harness"],
        "label": manifest["label"],
        "model": model.get("id"),
        "thinking": "+".join(
            part for part in (thinking.get("type"), thinking.get("display")) if part
        ),
        "prompt": (manifest.get("prompt") or {}).get("variant"),
        "objective": manifest["objective"],
        "outcome": manifest["outcome"],
        "steps": manifest["steps"],
        "scenario": context.get("scenario"),
        "family": context.get("family"),
        "seed": context.get("seed"),
        "git_commit": git.get("commit"),
        "git_dirty": git.get("dirty"),
        "bytes": bytes_ if bytes_ is not None else size.get("bytes"),
    }


def result_summary(result: dict) -> dict:
    """The few numbers of a liveeval result row that are worth a line in the index. The whole row is in `result.json`."""
    summary = {key: result[key] for key in RESULT_KEYS if key in result}
    server = result.get("server") or {}
    summary["server_status"] = server.get("status")
    summary["disagreements"] = len(result.get("disagreements") or [])
    return summary


def read_index(path: Path) -> list[dict]:
    return (
        [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
        if path.exists()
        else []
    )


def upsert_index(path: Path, entry: dict) -> None:
    """Append the line of a new run, or replace the line of a known one (its other fields survive). A replace goes through a rename."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with (path.parent / f".{path.name}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        lines = read_index(path)
        at = next(
            (i for i, line in enumerate(lines) if line["run_id"] == entry["run_id"]),
            None,
        )
        if at is None:
            with path.open("a") as out:
                out.write(json.dumps({**entry, "result": entry.get("result")}) + "\n")
            return
        lines[at] = {"result": None, **lines[at], **entry}
        tmp = path.with_suffix(".jsonl.tmp")
        tmp.write_text("".join(json.dumps(line) + "\n" for line in lines))
        os.replace(tmp, path)


def reindex(run_dir: Path | str) -> dict:
    """Rebuild the line of one run from its `manifest.json` and `result.json`. Returns the line."""
    run_dir = Path(run_dir)
    manifest = json.loads((run_dir / "manifest.json").read_text())
    entry = entry_from_manifest(manifest, dir_bytes(run_dir))
    result_file = run_dir / "result.json"
    if result_file.exists():
        entry["result"] = result_summary(json.loads(result_file.read_text()))
    upsert_index(run_dir.parent / INDEX_NAME, entry)
    return entry


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "reindex":
        sys.exit(__doc__)
    print(json.dumps(reindex(sys.argv[2])))
