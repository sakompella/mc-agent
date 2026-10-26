"""The programming agent as the early-game contestant: `sandbox/src/cli.ts agent` (sandbox/README.md, "agent") on the selected set, its
main loop on Opus over the Anthropic route. The evaluator runs it, tells it when the run is over (`finish`) and stops it, can send it user
messages on its stdin or kill it mid-run (`interventions.py`), and reads its counts from the run's records afterwards.

The agent's run lives under `RUNS_ROOT/<run-id>/` (docs/LOGS.md, "Programming agent runs") with the evaluator's run id, so both sides line up.
The evaluator's own directory is `run.RUNS_DIR/<run-id>/`, outside `RUNS_ROOT`, where the launcher accepts workspaces, and is never mounted
(#77). The agent process gets nothing of it: its environment is `PASSED_ENV` of the evaluator's, so no `LAMO_RUN_DIR`, no context, no scene.
While the agent runs, the evaluator records the client's own screen there (`client_frames.py`).
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shlex
import signal
import socket
import subprocess
import time
import urllib.request
from collections import Counter
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import cast

import site_env

from liveeval import client_frames, code_metrics, run, run_record
from liveeval.code_metrics import GAME_ACTIONS
from liveeval.run import PLAYER, ROOT, RunFailed
from liveeval.tasks import Task

COMMAND = ("bun", "--env-file=../.env", "src/cli.ts", "agent")  # run from sandbox/, as its README says; ROOT's .env holds the model endpoints
RECONCILE_COMMAND = ("bun", "src/cli.ts", "reconcile")  # from sandbox/ too, after a planned kill (`kill`)
LABEL = "programming"
MANIFEST_WAIT_S = 120  # the runtime inspects the image and writes its manifest before it starts a container
POST_RUN_WAIT_S = 180  # the agent's post-run turn is bounded at 120 s (POST_RUN_LIMITS in sandbox/src/main-loop.ts), then it stops its runtime
SANDBOX_IMAGE = json.loads((ROOT / "sandbox" / "image.json").read_text())
IMAGE = f"{SANDBOX_IMAGE['name']}:{SANDBOX_IMAGE['tag']}"
RUNS_ROOT = ROOT / "logs" / "programming-runs"
AI_CONFIG = json.loads((ROOT / "sandbox" / "ai-defaults.json").read_text())
PASSED_ENV = ("PATH", "HOME", "TMPDIR", "XDG_CACHE_HOME")  # all of the evaluator's environment the agent gets; its routes' keys come from ROOT's .env


def trace_use(lines: list[dict]) -> dict:
    """What the run's trace counts. `mind_turns` are the main loop's replies; `model_calls` has them as `mind`, and the calls agent code made
    by API, counting only calls that reached the route. An input is applied when its game action was answered `Applied`, and refused when it
    came back as a plumbing error or the broker refused it (no control, say); one whose application is unknown is neither.
    `rate_limited_calls` are main-loop replies that failed with a refusal and model calls whose last answer was a 429 or 529: the agent
    waits out every refusal with the game frozen (`pause_events`) until its pause bound, so only a refusal it gave up on counts, and none
    that started in the post-run turn (the `post-run` phase), which is after the score.
    `executions` are the broker connections agent code opened that ended. `cost_usd` sums the recorded cost, None when nothing recorded one;
    `tokens` sums the tokens of the turns and of those calls."""
    turns = [line for line in lines if line["kind"] == "turn"]
    calls = [line for line in lines if line["kind"] == "model-call" and line["attrs"].get("httpStatuses")]
    actions = [line for line in lines if line["kind"] == "game-action"]
    refused_by_broker = [line for line in lines if line["kind"] == "event" and line["status"] == "refused" and line["name"] in GAME_ACTIONS]
    costs = [cost for line in turns + calls if isinstance(cost := line["attrs"].get("cost"), (int, float))]
    post_run = next((line["start"] for line in lines if line["kind"] == "phase" and line["name"] == "post-run"), None)
    played_turns, played_calls = ([line for line in kind if post_run is None or line["start"] < post_run] for kind in (turns, calls))
    rate_limited = sum(isinstance(error := line["attrs"].get("error"), str) and bool(run.RATE_LIMITED.search(error)) for line in played_turns)
    rate_limited += sum(line["attrs"]["httpStatuses"][-1] in (429, 529) for line in played_calls)
    tokens = run_record.Tokens(input=0, output=0, cache_read=0, cache_write=0)
    for line in turns + calls:
        if isinstance(used := line["attrs"].get("tokens"), dict):
            for key, name in (("input", "input"), ("output", "output"), ("cache_read", "cacheRead"), ("cache_write", "cacheWrite")):
                tokens[key] += used.get(name) or 0
    return {
        "mind_turns": len(turns),
        "model_calls": {"mind": len(turns), **Counter(line["name"] for line in calls)},
        "cost_usd": sum(costs) if costs else None,
        "inputs_applied": sum(line["status"] == "ok" for line in actions),
        "inputs_refused": sum(line["status"] == "error" for line in actions) + len(refused_by_broker),
        "rate_limited_calls": rate_limited,
        "executions": sum(line["kind"] == "execution" for line in lines),
        "tokens": tokens,
    }


def agent_env() -> dict[str, str]:
    return {name: os.environ[name] for name in PASSED_ENV if name in os.environ}


def json_lines(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().split("\n") if line.strip()] if path.exists() else []


@dataclass
class ProgrammingAgent:
    label: str = LABEL
    args: tuple[str, ...] = ()
    command: tuple[str, ...] = COMMAND
    runs_root: Path = RUNS_ROOT
    reconcile_command: tuple[str, ...] = RECONCILE_COMMAND
    player: str = PLAYER
    process: subprocess.Popen | None = None
    terminated: bool = False
    killed: bool = False
    run_dir: Path | None = None
    source_frame_size: dict[str, int] | None = None
    started_settings: run_record.AgentSettings | None = None
    started_manifest: run_record.ManifestRead | None = None
    client_frames: client_frames.Recording | None = None

    def admitted(self, rcon, task: Task, clock: Callable[[], float], sleep: Callable[[float], None]) -> contextlib.AbstractContextManager:
        return contextlib.nullcontext()

    def client(self) -> run_record.Client:
        """The set's client as its bridge reports itself: `/health`, and the source frame size of `/frame`, which `start` needs."""
        token = run.SET.bridge_token_file.read_text().strip()

        def get(path: str) -> tuple[bytes, Mapping[str, str]] | None:
            request = urllib.request.Request(f"{run.SET.bridge_url}{path}", headers={"Authorization": f"Bearer {token}"})
            try:
                with urllib.request.urlopen(request, timeout=5) as response:
                    return response.read(), response.headers
            except OSError:
                return None

        health = json.loads(answer[0]) if (answer := get("/health")) else {}
        if frame := get("/frame?format=png&size=source"):
            size = {axis: int(frame[1].get(f"X-Source-{axis.title()}") or 0) for axis in ("width", "height")}
            self.source_frame_size = size if all(value > 0 for value in size.values()) else None
        ssh = run.SET.settings.get("MC_CLIENT_SSH")
        return run_record.Client(
            machine=shlex.split(ssh)[-1] if ssh else socket.gethostname(),
            minecraft=health.get("minecraft_version"),
            mod=health.get("mod_version"),
            mod_sha256=health.get("mod_sha256"),
            renderer=health.get("renderer"),
            frame=cast(run_record.Frame | None, self.source_frame_size),
            fov=health.get("fov"),
        )

    def start(self, task: Task, seconds: float, run_dir: Path) -> None:
        if self.source_frame_size is None:
            raise RunFailed("client did not report its source frame size")
        token = run.SET.bridge_token_file.read_text().strip()
        ai_config = run_dir / "ai-config.json"
        ai_config.write_text(json.dumps(AI_CONFIG))
        self.runs_root.mkdir(parents=True, exist_ok=True)
        host, port = site_env.server_address()
        flags = ["--runs-root", str(self.runs_root), "--run-id", run_dir.name, "--image", IMAGE, "--bridge", run.SET.bridge_url, "--token-file", str(run.SET.bridge_token_file)]
        flags += ["--ai-config", str(ai_config), "--player", self.player, "--server", f"{host}:{port}", "--seconds", f"{seconds:g}"]
        flags += ["--liveeval-set", run.SET.name]  # host-side only: `reconcile` names this set's arena restore
        self.run_dir = run_dir
        self.client_frames = client_frames.Recording(run_dir, run.SET.bridge_url, token)
        with (run_dir / "agent.stderr.log").open("w") as output:
            try:
                self.process = subprocess.Popen([*self.command, *flags, *self.args, task.objective], stdin=subprocess.PIPE, stdout=output, stderr=output, cwd=ROOT / "sandbox", env=agent_env(), start_new_session=True)
            except OSError as error:
                raise RunFailed(f"agent did not start: {error}") from error
        self.started_settings, self.started_manifest = self.wait_for_manifest(run_dir)

    def wait_for_manifest(self, run_dir: Path) -> tuple[run_record.AgentSettings, run_record.ManifestRead]:
        """The agent's settings from the manifest its runtime writes before it first asks anything of the game, once it is there."""
        manifest = self.runs_root / run_dir.name / run_record.AGENT_FILES["agent_manifest"]
        deadline = time.monotonic() + MANIFEST_WAIT_S
        while not manifest.exists():
            if self.ended():
                tail = (run_dir / "agent.stderr.log").read_text()[-300:].strip()
                raise RunFailed(f"agent exit {self.process.returncode} with no run records: {tail or 'no output'}")
            if time.monotonic() > deadline:
                raise RunFailed(f"agent wrote no manifest in {MANIFEST_WAIT_S} s")
            time.sleep(0.05)
        written = manifest.read_bytes()
        read = run_record.ManifestRead(path=os.path.relpath(manifest, run_dir), sha256=hashlib.sha256(written).hexdigest())
        return run_record.agent_settings(json.loads(written), list(self.args)), read

    def pause_events(self, run_dir: Path) -> Path:
        """The agent's `records/rate-limits.jsonl`, outside its workspace, which its code cannot write."""
        return self.runs_root / run_dir.name / "records" / "rate-limits.jsonl"

    def ended(self) -> bool:
        return self.process is not None and self.process.poll() is not None

    def send(self, text: str) -> bool:
        """Writes `text` as one line to the agent's stdin, which its main loop takes as a user message. False when it had already exited."""
        if self.ended():
            return False
        try:
            self.process.stdin.write(f"{text}\n".encode())
            self.process.stdin.flush()
        except BrokenPipeError:
            return False
        return True

    def kill(self) -> run_record.Reconcile:
        """SIGKILL to the agent's process group (its own session since `start`), so the runtime gets no chance to clean up, then `reconcile` of
        its run, which ends its control session, removes its containers and marks what was open interrupted. Its stderr goes to
        `reconcile.stderr.log` in the evaluator's run directory."""
        with contextlib.suppress(ProcessLookupError):
            os.killpg(self.process.pid, signal.SIGKILL)
        self.process.wait()
        self.killed = True
        with (self.run_dir / "reconcile.stderr.log").open("w") as errors:
            settled = subprocess.run([*self.reconcile_command, str(self.runs_root / self.run_dir.name)], stdout=subprocess.PIPE, stderr=errors, text=True, cwd=ROOT / "sandbox", env=agent_env())
        try:
            printed = json.loads(settled.stdout)
        except json.JSONDecodeError:
            printed = None
        return run_record.Reconcile(exit_code=settled.returncode, settled=printed)

    def finish(self) -> None:
        """Tells the agent the run is over (SIGUSR1), so it has its post-run turn and ends with outcome `finished`, and waits up to
        POST_RUN_WAIT_S for it to exit; `stop` ends it if it has not. Ctrl-C ends the wait."""
        if self.process is None or self.ended():
            return
        self.process.send_signal(signal.SIGUSR1)
        with contextlib.suppress(subprocess.TimeoutExpired, KeyboardInterrupt):  # Ctrl-C cuts the turn short, not the scored run
            self.process.wait(POST_RUN_WAIT_S)

    def stop(self) -> None:
        try:
            if self.process is None:
                return
            with contextlib.suppress(BrokenPipeError):
                self.process.stdin.close()
            if self.process.poll() is None:
                self.process.terminate()
                self.terminated = True
            try:
                self.process.wait(run.STOP_GRACE_S)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        finally:
            if self.client_frames is not None:
                self.client_frames.stop()

    def agent(self, run_dir: Path) -> run_record.Agent:
        return run_record.agent_record(LABEL, self.label, list(self.command), list(self.args), self.source_frame_size, self.runs_root / run_dir.name)

    def settings(self, run_dir: Path) -> run_record.AgentSettings:
        return self.started_settings or run_record.agent_settings({}, list(self.args))

    def manifest(self) -> run_record.ManifestRead | None:
        return self.started_manifest

    def report(self, run_dir: Path) -> dict:
        """Its turns, model calls, inputs and cost from the agent's records and trace, its bash commands, executions and papercut reports, and what
        recording the client's screen kept and cost (`client_frames.Recording.summary`).
        `agent_outcome` is how the main loop ended (`time`, `finished`, `stopped`, `rate-limited` or `idle`), `interrupted` when the evaluator killed it and
        `reconcile` settled its run, and None when the evaluator stopped or killed it and nothing wrote an end. `idle_s` and `last_turn_s` are the
        outcome's time with nothing running and time of the main conversation's last reply, when the outcome has them."""
        records = self.runs_root / run_dir.name
        manifest_file = records / "records" / "manifest.json"
        outcome = json.loads(manifest_file.read_text())["outcome"]
        if outcome is None and not (self.terminated or self.killed):
            raise RunFailed(f"agent exit {self.process.returncode} without an outcome in {manifest_file}")
        if outcome is not None and "ended" not in outcome and not (self.killed and "interrupted" in outcome):
            raise RunFailed(f"agent failed: {outcome}")
        trace = json_lines(records / "control" / "trace.jsonl")
        return {
            "client_frames": self.client_frames.summary(),
            "agent_outcome": None if outcome is None else outcome.get("ended", "interrupted"),
            **({"idle_s": outcome["idleS"], "last_turn_s": outcome["lastTurnS"]} if outcome is not None and "idleS" in outcome else {}),
            **trace_use(trace),
            "code": code_metrics.of_run(trace, records / "records" / "workspace"),
            "bash_commands": len(list((records / "records" / "bash").glob("*.json"))),
            "papercuts": len(json_lines(records / "records" / "papercut.jsonl")),
        }
