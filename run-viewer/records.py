"""Reads a programming-agent run from its records into one timeline (docs/LOGS.md, "Programming agent runs").

A run is `Run`: what it was, the evaluator's score if `liveeval` scored it, and `moments`, everything that happened, sorted by `at`
(milliseconds since the epoch). The page derives what to show at a time by scanning the moments up to it. Everything here only reads.
"""

import base64
import hashlib
import json
import sqlite3
from datetime import datetime
from functools import cache
from pathlib import Path
from typing import Any, Literal, NotRequired, TypedDict

import tracks

PNG_BASE64 = b"iVBORw0K"  # a blob is a PNG frame when its text is base64 that starts with the PNG signature


class Milestone(TypedDict):
    name: str
    at: int


class Evaluator(TypedDict):
    """The evaluator's result: privileged, never shown to the agent."""

    task: str
    set: str | None
    end: str
    done: bool
    timeToDoneS: float | None
    runS: float
    pausedS: float
    deaths: int | None
    leftRegionS: float | None
    milestones: list[Milestone]
    region: list[int] | None
    track: tracks.Track | None


class User(TypedDict):
    """A user message, or an event the runtime delivers as one (chat, a job's end)."""

    kind: Literal["user"]
    at: int
    text: str


class Words(TypedDict):
    kind: Literal["words"]
    at: int
    text: str
    thinking: str


class Eval(TypedDict):
    """A `repl_eval` call: `at` when the model asked for it, `end` when its report came back. `result` is the report's text if it was not JSON."""

    kind: Literal["eval"]
    at: int
    end: int
    code: str
    takeControl: bool
    ok: bool
    result: Any
    logs: NotRequired[list]
    error: NotRequired[Any]
    elapsedMs: NotRequired[int | None]


class Tool(TypedDict):
    kind: Literal["tool"]
    at: int
    end: int
    name: str
    args: dict
    ok: bool
    result: str


class Look(TypedDict):
    """An image the agent's model was shown: by `view_image`, or sent with a model call from code (`via` its name)."""

    kind: Literal["look"]
    at: int
    image: str
    via: str
    label: str


class Llm(TypedDict):
    kind: Literal["llm"]
    at: int
    end: int
    name: str
    alias: str | None
    status: str
    cost: float
    tokens: dict
    prompt: str | None
    answer: str | None
    images: list[str]


class Job(TypedDict):
    kind: Literal["job"]
    at: int
    end: int | None
    job: str
    program: str | None
    state: str | None
    endReason: str | None
    source: str | None
    stdout: str | None
    stderr: str | None
    log: str | None


class Frame(TypedDict):
    """A frame the broker observed. The model saw it only if a look names the same image."""

    kind: Literal["frame"]
    at: int
    image: str


class Client(TypedDict):
    """A frame of the client's own screen that the evaluator recorded (`liveeval/client_frames.py`). Privileged: the agent never saw it."""

    kind: Literal["client"]
    at: int
    image: str


class Turn(TypedDict):
    kind: Literal["turn"]
    at: int
    end: int
    model: str | None
    tokens: dict
    cost: float
    error: Any


class Log(TypedDict):
    kind: Literal["log"]
    at: int
    execution: str | None
    event: str
    level: str
    fields: dict


Moment = User | Words | Eval | Tool | Look | Llm | Job | Frame | Client | Turn | Log


class Run(TypedDict):
    id: str
    startedAt: int
    endedAt: int | None
    status: str
    objective: str | None
    model: str | None
    set: str | None
    frameSize: dict | None
    evaluator: Evaluator | None
    moments: list[Moment]


class RunSummary(TypedDict):
    id: str
    startedAt: int
    status: str
    task: str | None
    objective: str | None
    set: str | None
    frameSize: dict | None
    done: bool | None
    timeToDoneS: float | None
    end: str | None


def ms(iso: str) -> int:
    return int(datetime.fromisoformat(iso).timestamp() * 1000)


def _json(path: Path) -> Any:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None


def _jsonl(path: Path) -> list[dict]:
    try:
        text = path.read_text()
    except FileNotFoundError:
        return []
    return [json.loads(line) for line in text.splitlines() if line.strip()]  # a live writer can leave a half line; it is never mid-file


def is_run(run_dir: Path) -> bool:
    return (run_dir / "records" / "manifest.json").is_file()


def summarize(run_dir: Path, eval_dir: Path) -> RunSummary:
    manifest = _json(run_dir / "records" / "manifest.json")
    result = _json(eval_dir / "result.json") or {}
    return {
        "id": run_dir.name,
        "startedAt": ms(manifest["startedAt"]),
        "status": manifest["status"],
        "task": result.get("task"),
        "objective": manifest.get("objective"),
        "set": result.get("set") or manifest.get("set", {}).get("player"),
        "frameSize": result.get("source_frame_size"),
        "done": result.get("done"),
        "timeToDoneS": result.get("time_to_done_s"),
        "end": result.get("end"),
    }


def list_runs(runs_root: Path, evals_root: Path) -> list[RunSummary]:
    runs = [summarize(d, evals_root / d.name) for d in runs_root.iterdir() if is_run(d)]
    return sorted(runs, key=lambda run: run["startedAt"], reverse=True)


def evaluator(result: dict | None, started_at: int, track: tracks.Track | None) -> Evaluator | None:
    """Milestone times are seconds of play from the run's start; a run paused for a model rate limit (`pausedS`) places later ones early."""
    if result is None:
        return None
    milestones: list[Milestone] = [{"name": name, "at": started_at + round(seconds * 1000)} for name, seconds in result.get("milestones", {}).items()]
    return {
        "task": result["task"],
        "set": result.get("set"),
        "end": result["end"],
        "done": result["done"],
        "timeToDoneS": result.get("time_to_done_s"),
        "runS": result["run_s"],
        "pausedS": result.get("paused_s", 0),
        "deaths": result.get("deaths"),
        "leftRegionS": result.get("left_region_s"),
        "milestones": sorted(milestones, key=lambda milestone: milestone["at"]),
        "region": result.get("region"),
        "track": track,
    }


def _text_of(content: str | list[dict]) -> str:
    return content if isinstance(content, str) else "\n".join(part["text"] for part in content if part["type"] == "text")


def blob_name(base64_text: str) -> str:
    return hashlib.sha256(base64_text.encode()).hexdigest()


def _tool_moment(call: dict, result: dict) -> Moment:
    text = _text_of(result["content"])
    at, end = call["at"], result["timestamp"]
    if call["name"] == "repl_eval":
        args = call["arguments"]
        moment: Eval = {
            "kind": "eval",
            "at": at,
            "end": end,
            "code": args.get("code", ""),
            "takeControl": bool(args.get("takeControl")),
            "ok": not result["isError"],
            "result": text,
        }
        try:
            report = json.loads(text)
        except json.JSONDecodeError:
            return moment
        if isinstance(report, dict) and "ok" in report:
            moment["ok"], moment["result"], moment["error"] = bool(report["ok"]), report.get("result"), report.get("error")
            moment["logs"], moment["elapsedMs"] = report.get("logs") or [], report.get("elapsedMs")
        return moment
    images = [part for part in result["content"] if part["type"] == "image"]
    if call["name"] == "view_image" and images:
        return {"kind": "look", "at": end, "image": blob_name(images[0]["data"]), "via": "view_image", "label": text}
    return {"kind": "tool", "at": at, "end": end, "name": call["name"], "args": call["arguments"], "ok": not result["isError"], "result": text}


def read_session(path: Path) -> list[Moment]:
    """The main conversation: user messages and events, the model's words and thinking, and each tool call joined to its result."""
    if not path.exists():
        return []
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        rows = db.execute(
            "SELECT record FROM entries WHERE conversation_id = (SELECT min(id) FROM conversations WHERE owner_conversation_id IS NULL) ORDER BY id"
        ).fetchall()
    finally:
        db.close()
    moments: list[Moment] = []
    calls: dict[str, dict] = {}
    for (record,) in rows:
        entry = json.loads(record)
        for message in entry["model"]:
            role = message["role"]
            if role == "user":
                moments.append({"kind": "user", "at": message["timestamp"], "text": _text_of(message["content"])})
            elif role == "assistant":
                done = message["timestamp"] + message.get("durationMs", 0)
                parts = message["content"]
                text = "\n\n".join(part["text"] for part in parts if part["type"] == "text" and part["text"].strip())
                thinking = "\n\n".join(part["thinking"].strip() for part in parts if part["type"] == "thinking" and part["thinking"].strip())
                if text or thinking:
                    moments.append({"kind": "words", "at": done, "text": text, "thinking": thinking})
                for part in parts:
                    if part["type"] == "toolCall":
                        calls[part["id"]] = {"name": part["name"], "arguments": part["arguments"], "at": done}
            elif role == "toolResult" and message["toolCallId"] in calls:
                moments.append(_tool_moment(calls.pop(message["toolCallId"]), message))
    return moments


def _blob_text(blobs: Path, name: str | None) -> str | None:
    if name is None:
        return None
    try:
        return (blobs / name).read_text(errors="replace")
    except FileNotFoundError:
        return None


def read_trace(path: Path, blobs: Path) -> list[Moment]:
    """The main loop's turns and the model calls agent code made, with the images those calls sent."""
    moments: list[Moment] = []
    for span in _jsonl(path):
        attrs = span["attrs"]
        if span["kind"] == "log":
            moments.append(
                {
                    "kind": "log",
                    "at": ms(span["start"]),
                    "execution": span.get("execution"),
                    "event": span["name"],
                    "level": attrs.get("level", "info"),
                    "fields": {key: value for key, value in attrs.items() if key != "level"},
                }
            )
        elif span["kind"] == "turn":
            moments.append(
                {
                    "kind": "turn",
                    "at": ms(span["start"]),
                    "end": ms(span["end"]),
                    "model": attrs.get("model"),
                    "tokens": attrs.get("tokens") or {},
                    "cost": attrs.get("cost") or 0,
                    "error": attrs.get("error"),
                }
            )
        elif span["kind"] == "model-call":
            images = attrs.get("imageBlobs", attrs.get("frameBlobs", []))  # runs before 2026-10-23 named them frameBlobs
            at = ms(span["start"])
            moments.append(
                {
                    "kind": "llm",
                    "at": at,
                    "end": ms(span["end"]),
                    "name": span["name"],
                    "alias": attrs.get("alias"),
                    "status": span["status"],
                    "cost": attrs.get("cost") or 0,
                    "tokens": attrs.get("tokens") or {},
                    "prompt": _blob_text(blobs, attrs.get("requestBlob")),
                    "answer": _blob_text(blobs, attrs.get("answerBlob")),
                    "images": images,
                }
            )
            moments.extend(
                {"kind": "look", "at": at, "image": image, "via": span["name"], "label": f"{span['name']} image {i + 1} of {len(images)}"}
                for i, image in enumerate(images)
            )
    return moments


def _job_moment(job: dict, blobs: Path) -> Job:
    def stream(name: str) -> str | None:
        return _blob_text(blobs, (job.get(name) or {}).get("sha256"))

    return {
        "kind": "job",
        "at": ms(job["startedAt"]),
        "end": ms(job["endedAt"]) if job.get("endedAt") else None,
        "job": job["job"],
        "program": job.get("program"),
        "state": job.get("state"),
        "endReason": job.get("endReason"),
        "source": _blob_text(blobs, job.get("sourceHash")),
        "stdout": stream("stdout"),
        "stderr": stream("stderr"),
        "log": stream("log"),
    }


def read_jobs(jobs: Path, blobs: Path) -> list[Moment]:
    return [_job_moment(json.loads(path.read_text()), blobs) for path in sorted(jobs.glob("*.json"))] if jobs.is_dir() else []


@cache
def _is_frame(path: Path) -> bool:
    """Blobs are named by their content's hash, so the answer for a path never changes."""
    with path.open("rb") as blob:
        return blob.read(len(PNG_BASE64)) == PNG_BASE64


def read_frames(blobs: Path) -> list[Moment]:
    """Every frame the broker observed, at the time its blob was last written: the broker writes one per observation, and a frame seen again moves later."""
    if not blobs.is_dir():
        return []
    frames = [(path.stat().st_mtime_ns // 1_000_000, path.name) for path in blobs.iterdir() if _is_frame(path)]
    return [{"kind": "frame", "at": at, "image": name} for at, name in sorted(frames)]


def read_client_frames(client_frames: Path) -> list[Moment]:
    return [{"kind": "client", "at": line["at"], "image": line["file"]} for line in _jsonl(client_frames / "index.jsonl")]


def read_run(run_dir: Path, eval_dir: Path) -> Run:
    records = run_dir / "records"
    manifest = _json(records / "manifest.json")
    result = _json(eval_dir / "result.json")
    started_at = ms(manifest["startedAt"])
    blobs = records / "blobs"
    moments = [
        *read_session(records / "session.sqlite"),
        *read_trace(run_dir / "control" / "trace.jsonl", blobs),
        *read_jobs(records / "jobs", blobs),
        *read_frames(blobs),
        *read_client_frames(eval_dir / "client-frames"),
    ]
    main = manifest.get("models", {}).get(manifest.get("mainModel"), {})
    return {
        "id": run_dir.name,
        "startedAt": started_at,
        "endedAt": ms(manifest["endedAt"]) if manifest.get("endedAt") else None,
        "status": manifest["status"],
        "objective": manifest.get("objective"),
        "model": main.get("model"),
        "set": (result or {}).get("set") or manifest.get("set", {}).get("player"),
        "frameSize": (result or {}).get("source_frame_size"),
        "evaluator": evaluator(result, started_at, tracks.track(eval_dir)),
        "moments": sorted(moments, key=lambda moment: moment["at"]),
    }


def version(run_dir: Path, eval_dir: Path) -> str:
    """Changes whenever a file the run is read from changes, so a live run can be polled cheaply."""
    paths = [run_dir / "records" / name for name in ("manifest.json", "session.sqlite", "session.sqlite-wal", "jobs", "blobs")]
    paths += [run_dir / "control" / "trace.jsonl", eval_dir / "result.json", eval_dir / "client-frames" / "index.jsonl", eval_dir / "server.jsonl"]
    stamps = [f"{path.stat().st_mtime_ns}:{path.stat().st_size}" if path.exists() else "-" for path in paths]
    return hashlib.sha256("|".join(stamps).encode()).hexdigest()[:16]


def frame_png(blobs: Path, name: str) -> bytes | None:
    """A frame blob's PNG bytes, or None when the run has no frame by that name."""
    path = blobs / name
    return base64.b64decode(path.read_bytes()) if path.is_file() and _is_frame(path) else None


def client_frame(eval_dir: Path, name: str) -> bytes | None:
    """A recorded client frame's JPEG bytes, or None when the run has none by that name. `name` is a file name the index gives."""
    path = eval_dir / "client-frames" / name
    return path.read_bytes() if path.is_file() else None
