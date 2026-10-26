"""Summaries of a run for the user's page (README.md, "Summaries"): a line for each complicated tool call and story paragraphs, which a
model writes from the run's records. The agent is never asked to explain itself and never sees them (ADR-0042).

The run's activity becomes `Entry`s, each at the time the records first hold it. A call is complicated when its code (a command, a
program, a file it writes or an edit) has `CALL_LINES` lines or `CALL_CHARS` characters; its line is asked for once its result is in,
from the call and the agent's last thought before it, which never change after. Story `Window`s are cut by rules on the entries' times:
a window closes at a natural boundary (a bash command ends, an event such as a death or a chat advancement,
`STORY_TURNS` model turns), no sooner than `STORY_MIN_MS` after the last one and no later than `STORY_MAX_MS` after its first activity;
a stretch with no activity has none. A window is ready once the run has stopped, or `SETTLE_MS` after its end; it is then frozen with
its evidence in the cache, so records that arrive later never change it. Each request is keyed by its hash and its answer cached per
run in `<summaries root>/<run id>.json`, outside the run's directory. A worker thread asks the model, oldest first, for the requests a
page last asked about, never twice for one request, and never starts a call that could take the run's tokens past its cap. Every call
it makes, usable or not, counts towards the cap.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import math
import os
import threading
import time
import urllib.request
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Literal, TypedDict

import records

MODEL = "gpt-6-luna"
CALL_LINES = 4
CALL_CHARS = 240
STORY_TURNS = 8
STORY_MIN_MS = 60_000
STORY_MAX_MS = 180_000
EVIDENCE_CHARS = 24_000
CHARS_PER_TOKEN = 3  # a high guess, so the estimate of a call's tokens before it is made errs high
RETRY_MS = (30_000, 120_000, 600_000)  # the wait after each failed call in a row; after the last, a run waits for a request it has not asked for before
SETTLE_MS = 20_000  # how long after a window's end every record source has written what falls in it
CALL_TIMEOUT_S = 120

Kind = Literal["call", "story"]


class Links(TypedDict):
    bash: list[int]
    executions: list[str]
    frames: list[str]


class Story(TypedDict):
    """A story paragraph: its window, `start` (exclusive) to `end`, ms since the epoch, and what it summarizes."""

    start: int
    end: int
    text: str
    links: Links


class CallLine(TypedDict):
    """The line for a complicated tool call, by its id."""

    call: str
    text: str


class Spend(TypedDict):
    calls: int
    inputTokens: int
    outputTokens: int


class Summaries(TypedDict):
    """`state` is `on`, `off` (no `openai` endpoint configured) or `capped` (the run's tokens reached `capTokens`)."""

    state: Literal["on", "off", "capped"]
    model: str
    spend: Spend
    capTokens: int
    pending: int
    error: str | None
    calls: list[CallLine]
    stories: list[Story]


class Reply(TypedDict):
    """A model's reply: the text of its answer, if it gave one, and the tokens it reports, if it does."""

    output: str | None
    inputTokens: int | None
    outputTokens: int | None


Ask = Callable[[dict], Reply]


@dataclass(frozen=True)
class Entry:
    at: int
    text: str
    boundary: bool = False
    bash: tuple[int, ...] = ()
    executions: tuple[str, ...] = ()
    frames: tuple[str, ...] = ()


@dataclass(frozen=True)
class Window:
    start: int
    end: int


@dataclass(frozen=True)
class Call:
    """A complicated tool call: its id, when its result came back, and what its line is written from."""

    id: str
    at: int
    evidence: str


@dataclass(frozen=True)
class Timeline:
    """What the summaries are made from: the entries in time order, the complicated calls, the ends of model turns, and `settled`, the
    time up to which the records are complete (the run's end once it stopped, else the newest moment of the conversation)."""

    started_at: int
    entries: list[Entry]
    calls: list[Call]
    turns: list[int]
    settled: int
    stopped: bool


def clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else f"{text[:limit]} [... {len(text) - limit} more characters]"


def _clock(ms: int) -> str:
    seconds = max(0, ms // 1000)
    return f"{seconds // 60}:{seconds % 60:02d}"


def _diff(path: str, before: str, after: str) -> str:
    return "".join(difflib.unified_diff(before.splitlines(keepends=True), after.splitlines(keepends=True), f"{path} before", f"{path} after", n=2))


def _apply(content: str | None, edits: list[dict]) -> str | None:
    for edit in edits:
        old, new = edit.get("oldText"), edit.get("newText")
        if content is None or not isinstance(old, str) or not isinstance(new, str) or old not in content:
            return None
        content = content.replace(old, new, 1)
    return content


def code_of(tool: records.Tool) -> str | None:
    """The code a call carries: a command, a program, a file's content or an edit's replacements; None for a call with none."""
    args = tool["args"]
    if tool["name"] == "edit":
        edits = args.get("edits") or [args]
        return "\n".join(f"{e.get('oldText')}\n{e.get('newText')}" for e in edits if isinstance(e, dict))
    return next((args[name] for name in ("command", "content") if isinstance(args.get(name), str)), None)


def complicated(tool: records.Tool) -> bool:
    code = code_of(tool)
    return code is not None and (code.count("\n") + 1 >= CALL_LINES or len(code) >= CALL_CHARS)


def _file_entry(at: int, tool: records.Tool, files: dict[str, str]) -> Entry:
    """A write or edit, as a diff against the file as the run last wrote it when the run wrote it before."""
    path = str(tool["args"].get("path", ""))
    before = files.get(path)
    if tool["name"] == "write":
        after = str(tool["args"].get("content", ""))
    else:
        edits = tool["args"].get("edits") or [tool["args"]]
        after = _apply(before, edits)
    failed = "" if tool["ok"] else f" (failed: {clip(tool['result'], 300)})"
    if after is None:
        changes = "\n".join(f"- {clip(str(e.get('oldText')), 800)}\n+ {clip(str(e.get('newText')), 800)}" for e in edits)
        return Entry(at, f"edited {path}{failed}, replacing:\n{changes}")
    if tool["ok"]:
        files[path] = after
    body = f"wrote {path}{failed}:\n{clip(after, 6000)}" if before is None else f"changed {path}{failed}:\n{clip(_diff(path, before, after), 6000)}"
    return Entry(at, body)


def _tool_entry(tool: records.Tool, files: dict[str, str]) -> Entry | None:
    at, name, args = tool["end"], tool["name"], tool["args"]
    if name == "parallel":
        return None
    if name in {"write", "edit"}:
        return _file_entry(at, tool, files)
    status = "" if tool["ok"] else " (error)"
    if (code := code_of(tool)) is not None:
        return Entry(at, f"ran {name}{status}:\n{clip(code, 3000)}\n-> {clip(tool['result'], 800)}")
    if name == "read":
        return Entry(at, f"read{status} {args.get('path', '')}: {clip(tool['result'], 300)}")
    return Entry(at, f"called {name}{status} {clip(json.dumps(args), 600)}\n-> {clip(tool['result'], 400)}")


def timeline(run: records.Run) -> Timeline:
    """Each moment the summaries read, at the time the records first hold it: a tool call when its result came back, a program twice,
    when it started and when it ended. Frames, client frames and the evaluator are never read."""
    files: dict[str, str] = {}
    entries: list[Entry] = []
    calls: list[Call] = []
    turns: list[int] = []
    conversation: list[int] = []
    thought = ""
    for m in sorted(run["moments"], key=lambda m: m.get("end") or m["at"] if m["kind"] == "tool" else m["at"]):
        match m["kind"]:
            case "event":
                conversation.append(m["at"])
                entries.append(Entry(m["at"], f"event: {clip(m['text'], 800)}", boundary=True))
            case "words":
                conversation.append(m["at"])
                thought = "\n".join(filter(None, [m["thinking"] and f"agent thought: {clip(m['thinking'], 1200)}", m["text"] and f"agent said: {clip(m['text'], 1200)}"]))
                entries.append(Entry(m["at"], thought))
            case "tool":
                conversation.append(m["at"])
                if (entry := _tool_entry(m, files)) is not None:
                    entries.append(entry)
                    if complicated(m):
                        calls.append(Call(m["id"], entry.at, f"{thought}\n\n{entry.text}" if thought else entry.text))
            case "look":
                entries.append(Entry(m["at"], f"looked at an image ({m['via']} {m['label']})", frames=(m["image"],)))
            case "execution":
                program = m["program"] or m["execution"]
                via = "" if m["bash"] is None else f" by bash {m['bash']}"
                entries.append(Entry(m["at"], f"program {program} started{via}", bash=() if m["bash"] is None else (m["bash"],), executions=(m["execution"],)))
                if m["end"] is not None:
                    source = "" if m["source"] is None or program in files else f", its source:\n{clip(m['source'], 3000)}"
                    entries.append(Entry(m["end"], f"program {program} ended{source}", executions=(m["execution"],)))
            case "bash":
                entries.append(Entry(m["at"], "", bash=(m["id"],)))
                if m["end"] is not None:
                    entries.append(Entry(m["end"], f"bash {m['id']} ended: {m['status']}", bash=(m["id"],), boundary=True))
            case "llm":
                entries.append(Entry(m["end"], f"code asked {m['name']}: {clip(m['prompt'] or '', 600)}\n-> {clip(m['answer'] or m['status'], 400)}", frames=tuple(m["images"])))
            case "log":
                entries.append(Entry(m["at"], f"program log {m['level']} {m['event']} {clip(json.dumps(m['fields']), 300)}"))
            case "turn":
                turns.append(m["end"])
    entries.sort(key=lambda entry: entry.at)
    stopped = run["status"] != "running"
    last = max([entry.at for entry in entries] + turns + [run["startedAt"]])
    settled = (run["endedAt"] or last) if stopped else max(conversation, default=run["startedAt"])
    return Timeline(run["startedAt"], entries, calls, sorted(turns), max(settled, last) if stopped else settled, stopped)


def story_windows(line: Timeline, previous: int) -> list[Window]:
    """After `previous`, each starts at its first activity and closes at its first boundary, but not before `STORY_MIN_MS` after the previous close nor
    after `STORY_MAX_MS` from its start; a boundary is a bash command's end, an event, or the end of the `STORY_TURNS`th
    model turn in the window. The last closes with the run."""
    natural = [entry.at for entry in line.entries if entry.boundary]
    windows: list[Window] = []
    while True:
        first = next((entry.at for entry in line.entries if entry.at > previous), None)
        if first is None:
            break
        turns = [at for at in line.turns if at > previous]
        bounds = sorted([*natural, *turns[STORY_TURNS - 1 : STORY_TURNS]])
        boundary = next((at for at in bounds if at > first), None)
        end = first + STORY_MAX_MS if boundary is None else min(max(boundary, previous + STORY_MIN_MS), first + STORY_MAX_MS)
        if line.stopped:
            end = min(end, line.settled)
        if end > line.settled:
            break
        windows.append(Window(previous, end))
        previous = end
    return windows


def _inside(line: Timeline, window: Window) -> list[Entry]:
    return [entry for entry in line.entries if window.start < entry.at <= window.end]


def evidence(line: Timeline, window: Window) -> str:
    text = "\n\n".join(f"[{_clock(entry.at - line.started_at)}] {entry.text}" for entry in _inside(line, window) if entry.text)
    return clip(text, EVIDENCE_CHARS)


def links(line: Timeline, window: Window) -> Links:
    inside = _inside(line, window)

    def gather[T](pick: Callable[[Entry], Iterable[T]]) -> list[T]:
        return list(dict.fromkeys(item for entry in inside for item in pick(entry)))

    return {"bash": gather(lambda e: e.bash), "executions": gather(lambda e: e.executions), "frames": gather(lambda e: e.frames)}


ABOUT = (
    "You watch a programming agent that plays Minecraft by writing TypeScript programs against an SDK and running them with bash in a "
    "sandbox. You get one stretch of its activity from its records: files it wrote or changed, commands and programs it ran and their "
    "results, images it looked at, and what it said and thought. A person watching the run reads your summary instead of the code. "
    "Write plain English with no markdown. Say what the code is meant to do and what happened, never how it is written. Use only the "
    "evidence; do not guess at what it does not show. The stretch is one part of a longer run: do not remark on where it starts or ends."
)

CALL = ABOUT + (
    " This stretch is a single tool call, with the agent's last thought before it. Answer with `line`: one short sentence, at most 15 "
    "words, on what the call does, or for a file it writes, what that code is meant to do. Say how it went only when its result shows it."
)

STORY = ABOUT + (
    " Continue the story of the run with one short paragraph, two to four sentences: what the agent tried, what happened and what it "
    "learned or changed. The previous paragraph, if any, is there for continuity; do not repeat it. Answer with `paragraph`."
)

STRING = {"type": "string"}
SCHEMAS: dict[Kind, dict] = {
    "call": {"type": "object", "properties": {"line": STRING}, "required": ["line"], "additionalProperties": False},
    "story": {"type": "object", "properties": {"paragraph": STRING}, "required": ["paragraph"], "additionalProperties": False},
}
FIELDS: dict[Kind, str] = {"call": "line", "story": "paragraph"}
MAX_OUTPUT_TOKENS: dict[Kind, int] = {"call": 100, "story": 500}


def request(kind: Kind, evidence_text: str, previous: str | None = None) -> dict:
    """The Responses request for a call or a story window: strict structured output (#150), thinking off."""
    context = f"Previous paragraph:\n{previous}\n\n" if previous else ""
    return {
        "model": MODEL,
        "reasoning": {"effort": "none"},
        "store": False,
        "max_output_tokens": MAX_OUTPUT_TOKENS[kind],
        "instructions": CALL if kind == "call" else STORY,
        "input": [{"role": "user", "content": [{"type": "input_text", "text": f"{context}Activity:\n{evidence_text}"}]}],
        "text": {"format": {"type": "json_schema", "name": kind, "strict": True, "schema": SCHEMAS[kind]}},
    }


def key(body: dict) -> str:
    return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()


def estimate(body: dict) -> int:
    """The most tokens a call can take, over-guessed from its size."""
    return len(json.dumps(body)) // CHARS_PER_TOKEN + body["max_output_tokens"]


def parse(kind: Kind, answer: object) -> str:
    """The text in a model's answer, which the schema shapes; raises ValueError on any other."""
    field_name = FIELDS[kind]
    if not isinstance(answer, dict) or not isinstance(text := answer.get(field_name), str):
        raise ValueError(f"the answer has no {field_name}")
    return text


def openai_responses(base_url: str, api_key: str) -> Ask:
    """Asks the OpenAI Responses endpoint at `OPENAI_BASE_URL`, the `openai` route of the root `.env` (ADR-0007)."""

    def ask(body: dict) -> Reply:
        sent = urllib.request.Request(f"{base_url.rstrip('/')}/responses", json.dumps(body).encode(), {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"})
        with urllib.request.urlopen(sent, timeout=CALL_TIMEOUT_S) as response:
            reply = json.load(response)
        texts = [part.get("text") for item in reply.get("output") or [] if item.get("type") == "message" for part in item.get("content") or [] if part.get("type") == "output_text"]
        usage = reply.get("usage") or {}
        return {"output": texts[0] if texts else None, "inputTokens": usage.get("input_tokens"), "outputTokens": usage.get("output_tokens")}

    return ask


class Frozen(TypedDict):
    """A story window as it was when it first became ready, with its evidence: what it summarizes never changes after. Caches written
    before call lines also hold `intent` windows, which nothing reads."""

    kind: str
    start: int
    end: int
    evidence: str
    links: Links


class Attempt(TypedDict):
    """One call made, usable or not. `estimated` when the reply gave no usage, so the tokens are the most the call could have taken."""

    key: str
    at: int
    inputTokens: int
    outputTokens: int
    estimated: bool
    error: str | None


class Cache(TypedDict):
    windows: list[Frozen]
    answers: dict[str, dict]
    attempts: list[Attempt]


def _spend(cache: Cache) -> Spend:
    attempts = [_reported(a) for a in cache["attempts"]]
    return {"calls": len(attempts), "inputTokens": sum(a["inputTokens"] for a in attempts), "outputTokens": sum(a["outputTokens"] for a in attempts)}


def _reported(attempt: Attempt) -> Attempt:
    """The tokens the provider reported for an attempt. Older caches hold guesses for calls it reported none for (`estimated`); those count 0."""
    return {**attempt, "inputTokens": 0, "outputTokens": 0} if attempt["estimated"] else attempt


def _spent(cache: Cache) -> int:
    return sum(a["inputTokens"] + a["outputTokens"] for a in map(_reported, cache["attempts"]))


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class _Wanted:
    """A run's calls still to make, oldest first, from the latest view of it."""

    bodies: list[tuple[str, Kind, dict]]
    retry_at: float = 0.0  # on the summarizer's clock, in ms
    failures: int = 0
    error: str | None = None


@dataclass
class Summarizer:
    """Serves a run's summaries from its cache file and makes the missing ones on one worker thread. `ask` None turns summaries off.

    A story window becomes ready once the run has stopped or `SETTLE_MS` has passed since its end with the conversation past it, so records
    from every source have landed; it is then frozen in the cache, and later records never change it. Views and the worker read and
    write the cache under one lock, and the worker skips a request already answered, so no request is made twice. Every call made is an
    attempt in the cache, and the run's spend is their sum."""

    root: Path
    ask: Ask | None
    cap_tokens: int
    clock: Callable[[], int] = _now_ms
    _wanted: dict[str, _Wanted] = field(default_factory=dict)
    _lock: threading.Condition = field(default_factory=threading.Condition)
    _worker: threading.Thread | None = None

    def path(self, run_id: str) -> Path:
        return self.root / f"{run_id}.json"

    def _load(self, run_id: str) -> Cache:
        try:
            return json.loads(self.path(run_id).read_text())
        except FileNotFoundError:
            return {"windows": [], "answers": {}, "attempts": []}

    def _save(self, run_id: str, cache: Cache) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        temporary = self.path(run_id).with_suffix(".tmp")
        temporary.write_text(json.dumps(cache))
        os.replace(temporary, self.path(run_id))

    def _freeze(self, run: records.Run, line: Timeline, cache: Cache) -> bool:
        """Adds the story windows that became ready since the last frozen one; whether there were any."""
        if not line.stopped:
            line = replace(line, settled=min(line.settled, self.clock() - SETTLE_MS))
        last = max((w["end"] for w in cache["windows"] if w["kind"] == "story"), default=run["startedAt"])
        ready = story_windows(line, last)
        cache["windows"] += [{"kind": "story", "start": w.start, "end": w.end, "evidence": evidence(line, w), "links": links(line, w)} for w in ready]
        return bool(ready)

    def view(self, run: records.Run) -> Summaries:
        """The run's summaries so far; the ready requests not yet answered are queued for the worker, oldest first. A story paragraph
        follows the one before it, so none is asked for while an earlier one is missing."""
        with self._lock:
            line = timeline(run)
            cache = self._load(run["id"])
            if self._freeze(run, line, cache):
                self._save(run["id"], cache)
            wanted_bodies: list[tuple[int, str, Kind, dict]] = []
            pending = 0
            calls: list[CallLine] = []
            for call in line.calls:
                body = request("call", call.evidence)
                if (answer := cache["answers"].get(key(body))) is None:
                    pending += 1
                    wanted_bodies.append((call.at, key(body), "call", body))
                else:
                    calls.append({"call": call.id, "text": parse("call", answer["answer"])})
            stories: list[Story] = []
            previous: str | None = None
            missing = False
            for window in sorted((w for w in cache["windows"] if w["kind"] == "story"), key=lambda w: w["end"]):
                if missing:
                    pending += 1
                    continue
                body = request("story", window["evidence"], previous)
                if (answer := cache["answers"].get(key(body))) is None:
                    pending += 1
                    missing = True
                    wanted_bodies.append((window["end"], key(body), "story", body))
                    continue
                previous = parse("story", answer["answer"])
                stories.append({"start": window["start"], "end": window["end"], "text": previous, "links": window["links"]})
            bodies = [(body_key, kind, body) for _, body_key, kind, body in sorted(wanted_bodies, key=lambda b: b[0])]
            fits = not bodies or _spent(cache) + estimate(bodies[0][2]) <= self.cap_tokens
            state: Literal["on", "off", "capped"] = "off" if self.ask is None else "on" if fits else "capped"
            wanted = self._wanted.get(run["id"])
            error = wanted.error if wanted else None
            if state == "on" and bodies:
                asks_new = wanted is None or any(b[0] not in {seen[0] for seen in wanted.bodies} for b in bodies)
                self._wanted[run["id"]] = _Wanted(bodies, 0.0, 0, error) if asks_new else _Wanted(bodies, wanted.retry_at, wanted.failures, error)
                self._start()
                self._lock.notify()
            else:
                self._wanted.pop(run["id"], None)
            return {"state": state, "model": MODEL, "spend": _spend(cache), "capTokens": self.cap_tokens, "pending": pending, "error": error, "calls": calls, "stories": stories}

    def _start(self) -> None:
        if self._worker is None:
            self._worker = threading.Thread(target=self._work, name="summaries", daemon=True)
            self._worker.start()

    def _next(self) -> tuple[str, str, Kind, dict]:
        """The next call to make: the oldest wanted request not already answered that fits under its run's cap."""
        while True:
            now = self.clock()
            for run_id, wanted in list(self._wanted.items()):
                if wanted.retry_at > now:
                    continue
                cache = self._load(run_id)
                wanted.bodies = [b for b in wanted.bodies if b[0] not in cache["answers"]]
                if wanted.bodies and _spent(cache) + estimate(wanted.bodies[0][2]) <= self.cap_tokens:
                    return (run_id, *wanted.bodies[0])
                del self._wanted[run_id]
            waits = [w.retry_at - now for w in self._wanted.values() if math.isfinite(w.retry_at)]
            self._lock.wait(min(waits) / 1000 if waits else None)

    def _attempt(self, body: dict, kind: Kind) -> tuple[Attempt, dict | None]:
        """Makes the call and returns its attempt, with the answer when it is usable."""
        assert self.ask is not None
        attempt: Attempt = {"key": key(body), "at": self.clock(), "inputTokens": 0, "outputTokens": 0, "estimated": False, "error": None}
        try:
            reply = self.ask(body)
        except Exception as error:  # a failed call is shown on the page and retried; nothing else may stop the worker
            return {**attempt, "error": f"{type(error).__name__}: {error}"}, None
        attempt = {**attempt, "inputTokens": reply["inputTokens"] or 0, "outputTokens": reply["outputTokens"] or 0}
        try:
            answer = json.loads(reply["output"] or "")
            parse(kind, answer)
        except ValueError as error:
            return {**attempt, "error": f"unusable answer: {error}"}, None
        return attempt, answer

    def _work(self) -> None:
        while True:
            with self._lock:
                run_id, body_key, kind, body = self._next()
            attempt, answer = self._attempt(body, kind)
            with self._lock:
                cache = self._load(run_id)
                cache["attempts"].append(attempt)
                if answer is not None:
                    cache["answers"][body_key] = {"kind": kind, "answer": answer}
                self._save(run_id, cache)
                if (wanted := self._wanted.get(run_id)) is not None:
                    wanted.failures = 0 if answer is not None else wanted.failures + 1
                    wanted.error = attempt["error"]
                    wanted.retry_at = 0.0 if wanted.failures == 0 else self.clock() + RETRY_MS[wanted.failures - 1] if wanted.failures <= len(RETRY_MS) else math.inf
