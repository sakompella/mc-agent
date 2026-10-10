"""Moves the old logs into the run index, and old SQLite stores into run directories as text.

    python tools/logs_backfill.py stores [--limit N] [--delete] [STORE ...]   # export, verify, optionally delete the .sqlite
    python tools/logs_backfill.py logs                                         # index the step logs and result files in logs/agent

A store becomes `logs/runs/legacy-<dir>-<stem>/` with `store.jsonl` (one line per row of every table), `frames/` (the base64
images of the rows as files) and `manifest.json`. `agent-ts/scripts/export_store.ts` writes and verifies the export byte for
byte. This tool then checks it again with its own code (sqlite3 against `store.jsonl` and the image files) before it
deletes anything. Without `--delete` the store stays. A store whose episode has no outcome yet is left alone: it may be resumed.
The step logs in `logs/agent/` are not touched. They are only indexed.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import sqlite3
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import runlog  # noqa: E402

ROOT = runlog.ROOT
LOGS = ROOT / "logs"
STORE_DIRS = ("agent-ts", "agent-ts-blocking")
EXPORTER = ROOT / "agent-ts" / "scripts" / "export_store.ts"
STEP_LOG = re.compile(r"^(\d{8})-(\d{6})-([a-z]+)-(.+)\.jsonl$")
SIDECARS = ("positions", "server")
JSON_COLUMNS = ("record", "content")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def tables_of(db: sqlite3.Connection) -> list[str]:
    return [
        name
        for (name,) in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid"
        )
    ]


def rows_of(db: sqlite3.Connection, table: str) -> list[dict]:
    db.row_factory = sqlite3.Row
    try:
        return [
            dict(row) for row in db.execute(f'SELECT * FROM "{table}" ORDER BY rowid')
        ]
    finally:
        db.row_factory = None


def restore_images(value, run_dir: Path):
    if isinstance(value, dict):
        if set(value) == {"$image"}:
            ref = value["$image"]
            data = (run_dir / ref["file"]).read_bytes()
            if sha256(data) != ref["sha256"] or len(data) != ref["bytes"]:
                raise ValueError(f"{ref['file']} does not match its hash")
            return base64.b64encode(data).decode()
        return {key: restore_images(item, run_dir) for key, item in value.items()}
    if isinstance(value, list):
        return [restore_images(item, run_dir) for item in value]
    return value


def verify_export(db_path: Path, run_dir: Path) -> list[str]:
    """Compares `store.jsonl` and the image files to the database, row by row. Returns the problems, none when they match.

    JSON values are compared as parsed values. The TypeScript exporter has already compared the encoded text byte for byte.
    """
    problems: list[str] = []
    exported: dict[str, list[dict]] = {}
    for line in (run_dir / "store.jsonl").read_text().splitlines():
        row = json.loads(line)
        exported.setdefault(row["table"], []).append(row)
    db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        tables = tables_of(db)
        extra = set(exported) - set(tables)
        if extra:
            problems.append(f"tables not in the database: {sorted(extra)}")
        for table in tables:
            stored, lines = rows_of(db, table), exported.get(table, [])
            if len(stored) != len(lines):
                problems.append(f"{table}: {len(stored)} rows, {len(lines)} exported")
                continue
            for i, (row, line) in enumerate(zip(stored, lines)):
                rebuilt = dict(line["columns"])
                try:
                    for column, value in line["json"].items():
                        rebuilt[column] = json.dumps(restore_images(value, run_dir))
                    rebuilt.update(line["raw_json"])
                except (ValueError, OSError) as error:
                    problems.append(f"{table} row {i}: {error}")
                    continue
                for column, cell in row.items():
                    if column in JSON_COLUMNS and isinstance(cell, str):
                        ok = column in rebuilt and json.loads(
                            rebuilt[column]
                        ) == json.loads(cell)
                    else:
                        ok = rebuilt.get(column, object()) == cell and type(
                            rebuilt.get(column)
                        ) is type(cell)
                    if not ok:
                        problems.append(f"{table} row {i}: column {column} differs")
                if set(rebuilt) != set(row):
                    problems.append(f"{table} row {i}: columns differ")
    finally:
        db.close()
    return problems[:20]


def apply_sets(base: dict, deltas: list[list]) -> dict:
    """The episode document after its revisions. Only `s` (set a path) is applied: enough for the objective, outcome and step count."""
    doc = json.loads(json.dumps(base))
    for ops in deltas:
        for op in ops:
            if op[0] != "s":
                continue
            *parents, last = op[1]
            target = doc
            for key in parents:
                target = target[key]
            target[last] = op[2]
    return doc


def episode_facts(db_path: Path) -> dict:
    """What the store says about its episode: objective, step log path, times, outcome, steps, model, and which format wrote it."""
    db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:

        def revisions(kind: str, rev: str) -> list[dict]:
            return [
                json.loads(text)
                for (text,) in db.execute(
                    "SELECT content FROM document_revisions WHERE kind = ? AND document_id = (SELECT id FROM documents WHERE kind = ?) ORDER BY seq",
                    (rev, f'"{kind}"'),
                )
            ]

        base = revisions("clef.episode", "base")
        deltas = revisions("clef.episode", "delta")
        agent = revisions("pi.agent", "base")
    finally:
        db.close()
    episode = apply_sets(base[0], deltas) if base else {}
    model = (agent[0].get("model") if agent else None) or {}
    return {
        "objective": episode.get("objective"),
        "log_path": episode.get("logPath"),
        "started_ms": episode.get("startedAtMs"),
        "outcome": episode.get("outcome"),
        "steps": episode.get("step"),
        "model_id": model.get("modelId"),
        "thinking": agent[0].get("thinkingLevel") if agent else None,
        "format": "async-v0.1"
        if "lines" in (base[0] if base else {})
        else "tool-transcript",
    }


def local_iso(ms: float) -> str:
    return datetime.fromtimestamp(ms / 1000).isoformat(timespec="milliseconds")


def label_of_log(path: str | None) -> tuple[str | None, str | None]:
    """(scenario, label) from the stem of a step log such as `20261009-062343-gold-ts-sonnet.jsonl`."""
    match = STEP_LOG.match(Path(path).name) if path else None
    return (match.group(3), match.group(4)) if match else (None, None)


def run_id_of_store(db_path: Path) -> str:
    return f"legacy-{db_path.parent.name}-{db_path.stem}"


def store_files(db_path: Path) -> list[Path]:
    return [
        p
        for p in (db_path, Path(f"{db_path}-wal"), Path(f"{db_path}-shm"))
        if p.exists()
    ]


def migrate_store(db_path: Path, runs_dir: Path, delete: bool) -> dict:
    """Exports one store, checks it twice, writes the manifest and the index line, and deletes the store when asked. Returns a report."""
    facts = episode_facts(db_path)
    run_id = run_id_of_store(db_path)
    run_dir = runs_dir / run_id
    if facts["outcome"] is None and facts["format"] == "async-v0.1":
        return {
            "run_id": run_id,
            "skipped": "episode has no outcome, it may be resumed",
        }
    exported = subprocess.run(
        ["bun", str(EXPORTER), str(db_path), str(run_dir)],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    try:
        ts_report = json.loads(exported.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        return {
            "run_id": run_id,
            "failed": f"exporter: {exported.stderr.strip()[-300:]}",
        }
    problems = list(ts_report["problems"]) + verify_export(db_path, run_dir)
    scenario, label = label_of_log(facts["log_path"])
    step_log = Path(facts["log_path"]).name if facts["log_path"] else None
    started = facts["started_ms"]
    manifest = {
        "schema": 1,
        "source": "legacy",
        "kind": "store",
        "run_id": run_id,
        "harness": "agent-ts-blocking"
        if db_path.parent.name == "agent-ts-blocking"
        else "agent-ts-tools"
        if facts["format"] == "tool-transcript"
        else "agent-ts",
        "label": label or facts["format"],
        "objective": facts["objective"] or "",
        "status": "finished",
        "started_at": local_iso(started)
        if started
        else datetime.fromtimestamp(db_path.stat().st_mtime).isoformat(
            timespec="milliseconds"
        ),
        "ended_at": datetime.fromtimestamp(db_path.stat().st_mtime).isoformat(
            timespec="milliseconds"
        ),
        "outcome": facts["outcome"],
        "steps": facts["steps"],
        "git": None,
        "model": {
            "id": facts["model_id"],
            "request_fields": {"thinking": {"type": facts["thinking"]}},
        },
        "prompt": {"variant": facts["format"]},
        "context": {"scenario": scenario, "label": label},
        "step_log": f"agent/{step_log}"
        if step_log and (LOGS / "agent" / step_log).exists()
        else None,
        "original_store": f"{db_path.parent.name}/{db_path.name}",
        "store_deleted": False,
        "store_export": {
            "verified": not problems,
            "rows": ts_report["rows"],
            "tables": {name: t["rows"] for name, t in ts_report["tables"].items()},
            "images": ts_report["images"],
            "store_bytes": ts_report["store_bytes"],
            "store_jsonl_sha256": ts_report["store_jsonl_sha256"],
            "problems": problems,
        },
    }
    if not problems and delete:
        (run_dir / "manifest.json").write_text(
            json.dumps({**manifest, "store_deleted": True}, indent=2) + "\n"
        )
        for path in store_files(db_path):
            path.unlink()
        manifest["store_deleted"] = True
    (run_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    entry = {**runlog_entry(manifest, run_dir), "format": facts["format"]}
    runlog.upsert_index(runs_dir / runlog.INDEX_NAME, entry)
    return {
        "run_id": run_id,
        "ok": not problems,
        "problems": problems,
        "deleted": manifest["store_deleted"],
        "rows": ts_report["rows"],
        "images": ts_report["images"],
        "store_bytes": ts_report["store_bytes"],
        "run_bytes": runlog.dir_bytes(run_dir),
    }


def runlog_entry(manifest: dict, run_dir: Path) -> dict:
    entry = runlog.entry_from_manifest(manifest, runlog.dir_bytes(run_dir))
    entry["kind"] = "store"
    entry["step_log"] = manifest.get("step_log")
    entry["original_store"] = manifest.get("original_store")
    return entry


def all_stores() -> list[Path]:
    return sorted(p for name in STORE_DIRS for p in (LOGS / name).glob("*.sqlite"))


def group_step_logs(directory: Path) -> tuple[dict[str, list[Path]], list[Path]]:
    """Step logs by stem (with their positions and server sidecars), and the other `.jsonl` files (result tables and the like)."""
    runs: dict[str, list[Path]] = {}
    others: list[Path] = []
    for path in sorted(directory.glob("*.jsonl")):
        stem = path.name.removesuffix(".jsonl")
        for sidecar in SIDECARS:
            stem = stem.removesuffix(f".{sidecar}")
        if STEP_LOG.match(f"{stem}.jsonl"):
            runs.setdefault(stem, []).append(path)
        else:
            others.append(path)
    return runs, others


def infer_harness(label: str) -> str:
    if label.startswith(("ts-blocking", "blocking")):
        return "agent-ts-blocking"
    if label.startswith(("ts-async", "ts-sonnet", "async", "low")):
        return "agent-ts"
    return "python"


def index_step_logs(runs_dir: Path) -> int:
    """One index line per step log in logs/agent/ (kind `steps`) and per result file (kind `results`). The files stay where they are."""
    directory = LOGS / "agent"
    runs, others = group_step_logs(directory)
    store_by_log = {}
    for manifest_file in sorted(runs_dir.glob("legacy-*/manifest.json")):
        manifest = json.loads(manifest_file.read_text())
        runlog.upsert_index(
            runs_dir / runlog.INDEX_NAME,
            {
                **runlog_entry(manifest, manifest_file.parent),
                "format": manifest["prompt"]["variant"],
            },
        )
        if manifest.get("step_log"):
            store_by_log[Path(manifest["step_log"]).stem] = manifest["run_id"]
    count = 0
    for stem, files in runs.items():
        match = STEP_LOG.match(f"{stem}.jsonl")
        date, clock, scenario, label = match.groups()
        step_file = directory / f"{stem}.jsonl"
        started = datetime.strptime(date + clock, "%Y%m%d%H%M%S").isoformat(
            timespec="milliseconds"
        )
        steps = (
            sum(1 for line in step_file.read_text().splitlines() if line.strip())
            if step_file.exists()
            else None
        )
        entry = {
            "run_id": f"legacy-agent-{stem}",
            "source": "legacy",
            "kind": "steps",
            "started_at": started,
            "ended_at": None,
            "status": "finished",
            "harness": infer_harness(label),
            "harness_inferred": True,
            "label": label,
            "scenario": scenario,
            "steps": steps,
            "files": [f"agent/{f.name}" for f in files],
            "bytes": sum(f.stat().st_size for f in files),
            "store_run": store_by_log.get(stem),
        }
        runlog.upsert_index(runs_dir / runlog.INDEX_NAME, entry)
        count += 1
    for path in others:
        entry = {
            "run_id": f"legacy-agent-{path.stem}",
            "source": "legacy",
            "kind": "results",
            "started_at": datetime.fromtimestamp(path.stat().st_mtime).isoformat(
                timespec="milliseconds"
            ),
            "ended_at": None,
            "status": "finished",
            "label": path.stem,
            "files": [f"agent/{path.name}"],
            "bytes": path.stat().st_size,
        }
        runlog.upsert_index(runs_dir / runlog.INDEX_NAME, entry)
        count += 1
    return count


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="command", required=True)
    stores = sub.add_parser("stores")
    stores.add_argument("paths", nargs="*", type=Path)
    stores.add_argument("--limit", type=int)
    stores.add_argument(
        "--delete",
        action="store_true",
        help="delete each store after both checks passed",
    )
    sub.add_parser("logs")
    parser.add_argument("--runs-dir", type=Path, default=runlog.RUNS_DIR)
    args = parser.parse_args()
    if args.command == "logs":
        print(f"indexed {index_step_logs(args.runs_dir)} step logs and result files")
        return
    todo = [p.resolve() for p in args.paths] or all_stores()
    todo = [p for p in todo if p.exists()][: args.limit]
    failed = 0
    for path in todo:
        report = migrate_store(path, args.runs_dir, args.delete)
        failed += not report.get("ok", False) and "skipped" not in report
        print(json.dumps(report))
    print(f"{len(todo)} stores, {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
