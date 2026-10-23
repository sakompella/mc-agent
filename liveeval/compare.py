"""Runs arms against a suite and appends one row per attempt to a results file, so a crash or a VM drop loses nothing.

    python -m liveeval compare --suite v1 --arms a.json b.json --passes 2 [--out FILE] [--seconds 90] [--retries 2]

An arm file is JSON: {"label": "cruise-decider", "agent_cmd": "bun --env-file=.env run agent-ts/src/main.ts", "agent_args": "--mode cruise --instinct decider"}.
Only the label is required. Each layout runs once per pass for every arm, in an order drawn per layout and pass from a seed
that depends on nothing else, so the same invocation plans the same runs. Rerunning it skips finished runs and retries
failed ones until `--retries` failures have been recorded for a run. Rows that another set recorded in the same file count
for nothing. Before every attempt it waits for RCON and for the set's player to be on the server, up to `--rcon-wait-min`,
and then stops without recording an attempt so the run can resume.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import shlex
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable
from typing import Any
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bench"))
from rcon import Rcon  # noqa: E402

from liveeval import run, suite  # noqa: E402

DEFAULT_SECONDS = 90
DEFAULT_RETRIES = 2
DEFAULT_RCON_WAIT_MIN = 15
PROBE_INTERVAL_S = 10
REJOIN_AFTER_S = 60  # RCON is back but `lamo` is not: the client sat through the outage on a disconnect screen


class ServerDown(Exception):
    """RCON, or `lamo`, did not come back within the time allowed."""


@dataclass(frozen=True)
class Arm:
    label: str
    agent_cmd: tuple[str, ...]
    agent_args: tuple[str, ...]


@dataclass(frozen=True)
class RunKey:
    layout: str
    pass_no: int
    arm: str


def load_arm(path: Path) -> Arm:
    data = json.loads(path.read_text())
    label = data["label"]
    if not re.fullmatch(r"[A-Za-z0-9._-]+", label):
        raise ValueError(f"{path}: label {label!r} must use letters, digits, '.', '_' and '-' (it goes in the run id)")
    return Arm(label, tuple(shlex.split(data["agent_cmd"])) if "agent_cmd" in data else tuple(run.DEFAULT_AGENT_CMD), tuple(shlex.split(data.get("agent_args", ""))))


def plan(suite_name: str, layouts: list[str], arms: list[str], passes: int) -> list[tuple[RunKey, int]]:
    """Every run in order, each with the arm's place in its layout and pass. A pass covers the whole suite before the next starts."""
    ordered = []
    for pass_no in range(1, passes + 1):
        for layout in layouts:
            order = sorted(arms)
            random.Random(f"{suite_name}:{layout}:{pass_no}").shuffle(order)
            ordered += [(RunKey(layout, pass_no, arm), place) for place, arm in enumerate(order)]
    return ordered


def load_rows(path: Path) -> list[dict]:
    """Rows of a results file. A last line cut short by a crash is ignored, so the run it belonged to counts as not done."""
    if not path.exists():
        return []
    rows, lines = [], path.read_text().splitlines()
    for i, line in enumerate(lines):
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            if i != len(lines) - 1:
                raise
            print(f"ignoring a torn last line in {path}", file=sys.stderr)
    return rows


def drop_torn_tail(path: Path) -> None:
    """Cuts a last line that has no newline, which is what a crash in the middle of a write leaves. Appending after it would corrupt the next row."""
    text = path.read_bytes() if path.exists() else b""
    if text and not text.endswith(b"\n"):
        path.write_bytes(text[: text.rfind(b"\n") + 1])


def key_of(row: dict) -> RunKey:
    return RunKey(row["layout"], row["pass"], row["arm"])


def rate_limited_result(result: dict) -> bool:
    """`run.result_status` from the recorded result, so resuming reads no old logs; older results without its fields remain usable."""
    return run.result_status(result) == "rate-limited"


def tally(rows: list[dict]) -> tuple[set[RunKey], Counter[RunKey]]:
    """(runs with a good row, failed attempts per run). Not-run and rate-limited results count as neither."""
    done = {key_of(r) for r in rows if r["status"] == "ok" and not rate_limited_result(r["result"])}
    failures = Counter(key_of(r) for r in rows if r["status"] == "failed")
    return done, failures


def attempts_left(key: RunKey, rows: list[dict], retries: int) -> bool:
    done, failures = tally(rows)
    return key not in done and failures[key] <= retries


def failure_of(error: Exception) -> dict:
    """Why a run failed: the agent, the server link, the player not on the server, or something else. `execute` turns an agent failure
    whose model calls were rate-limited into `rate-limit`."""
    if isinstance(error, run.RunFailed):
        kind = "agent"
    elif isinstance(error, run.PlayerOffline):
        kind = "offline"
    elif isinstance(error, (OSError, EOFError)):
        kind = "rcon"  # connection refused or reset, timeouts and a dropped VM all land here
    else:
        kind = "error"
    return {"kind": kind, "message": f"{type(error).__name__}: {error}"[:500]}


def players_online(list_reply: str) -> set[str]:
    """The names in a `list` reply, e.g. "There are 2 of a max of 20 players online: lamo, tb_alpha"."""
    _, _, names = list_reply.partition(":")
    return {name.strip() for name in names.split(",") if name.strip()}


def probe_server() -> str | None:
    """None when RCON answers and `lamo` is on, else why not. The name must match exactly: `tb_lamo` is a test bot."""
    try:
        with Rcon(timeout=10) as rcon:
            online = rcon.command("list")
    except (OSError, EOFError) as error:
        return f"rcon: {error}"
    return None if run.PLAYER in players_online(online) else f"{run.PLAYER} is not on the server"


def rejoin_client() -> None:
    """Restarts the selected set's client through tools/mc.sh, which knows where and how each set's client runs."""
    subprocess.run([str(run.ROOT / "tools" / "mc.sh"), "restart-client"], env={**os.environ, "LAMO_SET": run.SET.name}, check=False, capture_output=True)


def wait_for_server(timeout_s: float, probe: Callable[[], str | None] = probe_server, rejoin: Callable[[], None] | None = rejoin_client, sleep=time.sleep, clock=time.monotonic) -> None:
    """Blocks until the probe is clean. Kicks the client once if `lamo` stays off after RCON is back. Raises ServerDown at the deadline."""
    deadline, missing_since, kicked = clock() + timeout_s, None, False
    while (reason := probe()) is not None:
        now = clock()
        if now >= deadline:
            raise ServerDown(reason)
        missing_since = (now if missing_since is None else missing_since) if reason.endswith("is not on the server") else None
        if rejoin and missing_since is not None and not kicked and now - missing_since >= REJOIN_AFTER_S:
            print(f"{run.PLAYER} is off the server, restarting the client", file=sys.stderr, flush=True)
            rejoin()
            kicked = True
        sleep(PROBE_INTERVAL_S)


def append_row(out: Path, row: dict) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("a") as handle:
        handle.write(json.dumps(row) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    run_dir = Path(row["run_dir"]) if row.get("run_dir") else None
    if run_dir and run_dir.is_dir():
        (run_dir / "row.json").write_text(json.dumps(row))


def execute(
    chosen: suite.Suite,
    arms: dict[str, Arm],
    passes: int,
    out: Path,
    seconds: float = DEFAULT_SECONDS,
    retries: int = DEFAULT_RETRIES,
    rcon_wait_s: float = DEFAULT_RCON_WAIT_MIN * 60,
    runner: Callable[..., dict] = run.run_scene,
    wait: Callable[[float], None] = wait_for_server,
    log: Callable[[str], None] = print,
    sleep: Callable[[float], None] = time.sleep,
    preflight: Callable[[Arm], None] = lambda arm: None,
) -> Counter[str]:
    """Runs what the results file does not already hold. Returns counts of runs by final state: ok, exhausted. Before each attempt it waits
    for the server and then calls `preflight` with the arm (`main` passes `run.wait_for_models`).

    A run with rate-limited model calls is recorded as not run, whether it returned a result or failed. It costs no retry and is run
    again after a wait that starts at 2 minutes and doubles up to 15; RateLimited stops the batch after an hour of that."""
    scenes = {layout.id: (layout, scene) for layout, scene in chosen.scenes()}
    drop_torn_tail(out)
    rows = [row for row in load_rows(out) if row.get("set", run.site_env.DEFAULT_SET) == run.SET.name]
    steps = plan(chosen.name, list(scenes), list(arms), passes)
    total = len(steps)
    limited_for, limit_wait = 0.0, run.RATE_LIMIT_WAIT_S[0]
    for number, (key, place) in enumerate(steps, start=1):
        layout, scene = scenes[key.layout]
        arm = arms[key.arm]
        while attempts_left(key, rows, retries):
            wait(rcon_wait_s)
            preflight(arm)
            attempt = tally(rows)[1][key] + 1
            run_id = run.make_run_id(scene, arm.label)
            context = {"suite": chosen.name, "layout": layout.id, "pass": key.pass_no, "arm": arm.label, "order": place, "attempt": attempt}
            row: dict[str, Any] = {**context, "set": run.SET.name, "family": scene.family, "seed": scene.seed, "scene_digest": scene.digest, "run_id": run_id, "run_dir": str(run.RUNS_DIR / run_id), "at": time.strftime("%Y-%m-%dT%H:%M:%S")}
            bug = None
            try:
                result = runner(scene, arm.label, seconds, list(arm.agent_cmd), list(arm.agent_args), context=context, run_id=run_id)
                if rate_limited_result(result):
                    failure = {"kind": "rate-limit", "message": f"{result.get('rate_limited_calls')} model calls were rate-limited, outcome {result.get('agent_outcome')}"}
                    row.update(status="not-run", failure=failure, result=result)
                    outcome = f"NOT RUN rate-limit: {failure['message']}"
                else:
                    row.update(status="ok", failure=None, result=result)
                    outcome = _summary(result)
            except Exception as error:  # noqa: BLE001 - every cause becomes a recorded reason, and KeyboardInterrupt still stops the loop
                failure = failure_of(error)
                if failure["kind"] == "agent" and run.rate_limited_calls(Path(row["run_dir"])) > 0:
                    failure["kind"] = "rate-limit"
                # A run without the player or without the model service is not an attempt: it costs no retry, and the loop runs it again.
                row.update(status="not-run" if failure["kind"] in ("offline", "rate-limit") else "failed", failure=failure, result=None)
                outcome = f"FAILED {failure['kind']}: {failure['message']}"
                bug = error if failure["kind"] == "error" else None
            append_row(out, row)
            rows.append(row)
            if bug:
                raise bug  # an evaluator bug, not a bad run: retrying it for every layout would only repeat it
            log(f"[{number}/{total}] {layout.id} pass {key.pass_no} {arm.label} attempt {attempt}: {outcome}")
            if row["failure"] is None or row["failure"]["kind"] != "rate-limit":
                limited_for, limit_wait = 0.0, run.RATE_LIMIT_WAIT_S[0]
                continue
            if limited_for + limit_wait > run.RATE_LIMIT_GIVE_UP_S:
                raise run.RateLimited(f"the agent's model calls were rate-limited for {limited_for / 60:.0f} min")
            log(f"rate-limited, waiting {limit_wait / 60:g} min")
            sleep(limit_wait)
            limited_for, limit_wait = limited_for + limit_wait, min(limit_wait * 2, run.RATE_LIMIT_WAIT_S[1])
    done, failures = tally(rows)
    wanted = {key for key, _ in steps}
    return Counter(ok=len(wanted & done), exhausted=len({k for k in wanted if k not in done and failures[k] > retries}))


def _summary(result: dict) -> str:
    stale, share = result.get("stale_starts"), result.get("movement_held_share")
    control = f"stale_starts={'-' if stale is None else sum(stale.values())} held={'-' if share is None else f'{share:.0%}'}"
    claim = f"claimed={'-' if result.get('claimed') is None else result['claimed']} early={'-' if result.get('claimed_before_reached') is None else result['claimed_before_reached']}"
    return f"reached={result['reached_target']} {claim} lava={result['lava_entries']} falls={result['fall_entries']} deaths={result['deaths']} outcome={result['agent_outcome']} applied={result['applied']} refused={sum(result['refusals'].values())} {control} {result['run_s']}s"


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval compare", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--suite", default="v1")
    parser.add_argument("--arms", nargs="+", type=Path, required=True, help="arm JSON files")
    parser.add_argument("--passes", type=int, default=1)
    parser.add_argument("--out", type=Path, help="results file (default logs/compare/<suite>-<labels>.jsonl, logs/compare/sets/NAME/... on set NAME, so the same command resumes)")
    parser.add_argument("--only", nargs="*", default=[], help="run only these layout ids, such as lava-1")
    parser.add_argument("--seconds", type=float, default=DEFAULT_SECONDS)
    parser.add_argument("--retries", type=int, default=DEFAULT_RETRIES, help="failed attempts allowed per run before it is given up on")
    parser.add_argument("--rcon-wait-min", type=float, default=DEFAULT_RCON_WAIT_MIN)
    parser.add_argument("--no-rejoin", action="store_true", help="never restart the hidden client when lamo is missing")
    args = parser.parse_args(argv)
    arms = {arm.label: arm for arm in map(load_arm, args.arms)}
    if len(arms) != len(args.arms):
        raise SystemExit("two arms share a label")
    chosen = suite.load(args.suite)
    if args.only:
        chosen = suite.Suite(chosen.name, tuple(layout for layout in chosen.layouts if layout.id in args.only))
    results_dir = run.ROOT / "logs" / "compare" if run.SET.is_default else run.ROOT / "logs" / "compare" / "sets" / run.SET.name
    out = args.out or results_dir / f"{chosen.name}-{'+'.join(sorted(arms))}.jsonl"
    wait = lambda seconds: wait_for_server(seconds, rejoin=None if args.no_rejoin else rejoin_client)  # noqa: E731
    try:
        counts = execute(chosen, arms, args.passes, out, args.seconds, args.retries, args.rcon_wait_min * 60, wait=wait, preflight=lambda arm: run.wait_for_models(arm.agent_cmd, arm.agent_args))
    except ServerDown as down:
        raise SystemExit(f"server not back after {args.rcon_wait_min:g} min ({down}). Rerun the same command to resume: {out}") from None
    except run.RateLimited as limited:
        raise SystemExit(f"stopped: {limited}. Rerun the same command to resume when the model service is back: {out}") from None
    print(f"{out}: {counts['ok']} runs done, {counts['exhausted']} given up after {args.retries + 1} attempts")
    if counts["exhausted"]:
        raise SystemExit(1)
