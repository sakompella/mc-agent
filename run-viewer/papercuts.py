"""The papercut list: each run's reports (sandbox/README.md, "The papercut command") joined with the decisions made on them.

A report is `Report`, named by a hash of its stamp. A decision is `Decision`, one line of the decision log; the log is append-only and the
latest line for a report is its decision. The log lives outside every run's directory, so the agent never sees it (ADR-0042).
"""

import hashlib
import json
import os
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, TypedDict

import records

Verdict = Literal["fixed", "rejected", "not-a-bug", "waiting"]
VERDICTS: tuple[Verdict, ...] = ("fixed", "rejected", "not-a-bug", "waiting")
FIELDS = ("summary", "expected", "happened", "reproduce")
STAMP_KEYS = ("run", "execution", "span", "sdk", "at")  # runs from before 2026-10-25 kept the stamp's fields beside the report's


class Decision(TypedDict):
    report: str
    decision: Verdict
    reason: str
    evidence: str
    commit: str | None
    at: str


class Report(TypedDict):
    id: str
    run: str
    at: int
    offsetS: float
    summary: str
    expected: str
    happened: str
    reproduce: str | None


class Item(Report):
    decision: Decision | None


def report_id(stamp: dict) -> str:
    return hashlib.sha256(json.dumps(stamp, sort_keys=True, separators=(",", ":")).encode()).hexdigest()[:12]


def read_reports(run_dir: Path) -> list[Report]:
    lines = records.read_jsonl(run_dir / "records" / "papercut.jsonl")
    started_at = records.ms(records.read_json(run_dir / "records" / "manifest.json")["startedAt"]) if lines else 0
    reports: list[Report] = []
    for line in lines:
        stamp = line.get("stamp") or {key: line.get(key) for key in STAMP_KEYS}
        body = line.get("report") or line
        at = records.ms(stamp["at"])
        reports.append(
            {
                "id": report_id(stamp),
                "run": run_dir.name,
                "at": at,
                "offsetS": max(0.0, (at - started_at) / 1000),
                "summary": body["summary"],
                "expected": body["expected"],
                "happened": body["happened"],
                "reproduce": body.get("reproduce"),
            }
        )
    return reports


def _parse(entry: object, known: set[str], now: datetime) -> Decision:
    """A decision from a request body: a known report, a verdict, a reason and evidence, and a commit exactly when it is fixed."""
    if not isinstance(entry, dict):
        raise ValueError("a decision is an object")
    given = {name: entry.get(name) for name in ("report", "decision", "reason", "evidence", "commit")}
    if given["commit"] is None:
        given["commit"] = ""
    if not all(isinstance(value, str) for value in given.values()):
        raise ValueError("report, decision, reason, evidence and commit are text")
    text = {name: str(value).strip() for name, value in given.items()}
    if text["report"] not in known:
        raise ValueError(f"no report {text['report']!r}")
    verdict = next((v for v in VERDICTS if v == text["decision"]), None)
    if verdict is None:
        raise ValueError(f"decision is one of {', '.join(VERDICTS)}")
    for name in ("reason", "evidence"):
        if not text[name]:
            raise ValueError(f"{name} is needed")
    if (verdict == "fixed") != bool(text["commit"]):
        raise ValueError("a fixed report names its commit, and no other decision does")
    return {
        "report": text["report"],
        "decision": verdict,
        "reason": text["reason"],
        "evidence": text["evidence"],
        "commit": text["commit"] or None,
        "at": now.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }


class Decisions:
    """The decision log at `path`."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()

    def latest(self) -> dict[str, Decision]:
        return {line["report"]: line for line in records.read_jsonl(self.path)}

    def append(self, entry: object, known: set[str], now: datetime | None = None) -> Decision:
        """Validates `entry` against the report ids in `known` and adds it as a line. Raises ValueError, writing nothing, if it is not a decision."""
        decision = _parse(entry, known, now or datetime.now(UTC))
        line = (json.dumps(decision) + "\n").encode()
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            descriptor = os.open(self.path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
            try:
                os.write(descriptor, line)
            finally:
                os.close(descriptor)
        return decision


def items(runs_root: Path, decisions: Decisions, run: str | None = None) -> list[Item]:
    """Every report of the runs under `runs_root` (just `run`'s when given) with its decision, newest first."""
    decided = decisions.latest()
    reports = [report for d in runs_root.iterdir() if records.is_run(d) and run in (None, d.name) for report in read_reports(d)]
    return [{**report, "decision": decided.get(report["id"])} for report in sorted(reports, key=lambda r: r["at"], reverse=True)]
