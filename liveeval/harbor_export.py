"""Export run records to Harbor's job and trial directories, so Harbor's viewer, and anyone who reads Harbor's format, can read our runs.
`run.json` stays the authority: each trial carries a copy of it, and what Harbor has no field for stays only there. docs/LOGS.md,
"Harbor export", maps the fields. An export may leave this machine, so it names no host, address, user or absolute host path (`scrub`).

    python -m liveeval export-harbor RUN_DIR... --out JOB_DIR

`JOB_DIR` is one Harbor job, a trial per run named by its run id; `harbor view` takes the directory that holds it. `harbor_check.py`
checks a job directory with Harbor's own models and viewer, in an environment that has Harbor `HARBOR_VERSION`.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import uuid
from pathlib import Path
from typing import TypeGuard

from liveeval import run_record
from liveeval.run_record import RunRecord, Scored

HARBOR_VERSION = "0.24.0"  # the release the export is checked against
IDS = uuid.UUID("5d0f1c7e-8a52-4c1b-9a3e-6f2b7c41d9a0")  # namespace of the trial and job ids, so exporting a run again gives it the same id
AGENT_LOGS = ("agent_manifest", "trace", "conversation", "papercuts", "rate_limits")  # copied to agent/; the agent's other records are listed in artifacts/manifest.json, not copied
RATE_LIMITED = "ApiRateLimitError"  # Harbor's exception for a refused model call: a rate-limited run is an errored trial with no reward
HUMAN_ENVIRONMENT = "none: a human played at a Minecraft client"  # Harbor has no environment type for that, so a human trial names none and Harbor reads its default
PRIVATE = (  # what `scrub` replaces in everything the export writes
    (re.compile(r"(?<![\w.~-])/(?:home|Users|root|nix|tmp|mnt|srv|opt|var|run|etc)/[^\s\"'<>]*"), lambda match: match.group().rstrip("/").rpartition("/")[2]),
    (re.compile(r"\b(?!127\.)\d{1,3}(?:\.\d{1,3}){3}\b"), lambda _: "<address>"),
    (re.compile(r"\b[\w-]+\.(?:local|lan|ts\.net)\b"), lambda _: "<host>"),
    (re.compile(rf"\b{re.escape(Path.home().name)}\b"), lambda _: "<user>"),
)


def main_model(record: RunRecord) -> str | None:
    """The agent's main model as "route/model", the alias its description names, else `main`."""
    settings = record.get("description", {}).get("agent")
    return record["agent"]["models"].get((settings and settings["main_model"]) or "main")


def model_info(model: str | None) -> dict[str, object] | None:
    if model is None:
        return None
    provider, _, name = model.rpartition("/")
    return {"name": name, "provider": provider or None}


def scrub(text: str) -> str:
    """`text` with each absolute host path cut to its last part, and each address other than loopback, host name in a local or tailnet
    domain and this user's name replaced."""
    for pattern, replacement in PRIVATE:
        text = pattern.sub(replacement, text)
    return text


def shareable(record: RunRecord) -> dict:
    """The record without the fields that name this machine: the host, the client's machine and the absolute run directories."""
    trial = {key: value for key, value in record["trial"].items() if key not in ("host", "run_dir")}
    shared = dict(record) | {"trial": trial, "agent": {key: value for key, value in record["agent"].items() if key != "run_dir"}}
    if description := record.get("description"):
        shared["description"] = description | {"client": {key: value for key, value in description["client"].items() if key != "machine"}}
    return shared


def valid(record: RunRecord) -> TypeGuard[Scored]:
    return record["outcome"] == "scored" and record["validity"]["status"] == "ok"


def exception_info(record: RunRecord) -> dict[str, object] | None:
    if record["outcome"] == "failed":
        kind, message = record["failure"]["type"], record["failure"]["message"]
    elif not valid(record):
        validity = record["validity"]
        kind, message = RATE_LIMITED, f"{validity['status']}: {validity['rate_limited_calls']} refused model calls, agent outcome {validity['agent_outcome']}, unresumed wait {validity['unresumed_wait']}"
    else:
        return None
    return {"exception_type": kind, "exception_message": message, "exception_traceback": "", "occurred_at": record["trial"]["ended_at"]}


def agent_result(record: RunRecord) -> dict[str, object] | None:
    """Tokens as Harbor counts them: input includes the cache reads and writes, and cache counts the reads."""
    if record["outcome"] == "failed":
        return None
    usage, metadata = record["usage"], {"validity": record["validity"]}
    if usage is None:
        return {"metadata": metadata}
    tokens = usage["tokens"]
    return {
        "n_input_tokens": tokens["input"] + tokens["cache_read"] + tokens["cache_write"],
        "n_cache_tokens": tokens["cache_read"],
        "n_output_tokens": tokens["output"],
        "cost_usd": usage["cost_usd"],
        "metadata": metadata | {"cache_write_tokens": tokens["cache_write"], **{key: value for key, value in usage.items() if key not in ("cost_usd", "tokens")}},
    }


def trial_config(record: RunRecord, job_name: str, job_id: uuid.UUID) -> dict[str, object]:
    shared = shareable(record)
    task, agent, trial, description = shared["task"], shared["agent"], shared["trial"], shared.get("description")
    environment = {"set": trial["set"], "player": trial["player"]} | ({key: value for key, value in description.items() if key not in ("set", "agent", "agent_manifest")} if description else {})
    return {
        "task": {"name": task["id"], "ref": task["version"], "source": task["family"]},
        "trial_name": trial["run_id"],
        "trials_dir": job_name,
        "agent": {
            "name": agent["name"],
            "model_name": main_model(record),
            "override_timeout_sec": task["cap_s"],
            "kwargs": {key: value for key, value in agent.items() if key not in ("name", "version", "run_dir")} | ({"settings": description["agent"]} if description else {}),
        },
        "environment": {"kwargs": {"note": HUMAN_ENVIRONMENT} | environment} if agent["name"] == "human" else {"type": "podman", "kwargs": environment},
        "job_id": str(job_id),
    }


def trial_result(record: RunRecord, trial_dir: Path, job_id: uuid.UUID) -> dict[str, object]:
    task, agent, trial = record["task"], record["agent"], record["trial"]
    return {
        "id": str(uuid.uuid5(IDS, trial["run_id"])),
        "task_name": task["id"],
        "trial_name": trial["run_id"],
        "trial_uri": f"{trial_dir.parent.name}/{trial_dir.name}",
        "task_id": {"org": task["scenario"], "name": task["name"], "ref": task["version"]},
        "source": task["family"],
        "task_checksum": task["version"],
        "config": trial_config(record, trial_dir.parent.name, job_id),
        "agent_info": {"name": agent["name"], "version": agent["version"] or "unknown", "model_info": model_info(main_model(record))},
        "agent_result": agent_result(record),
        "verifier_result": {"rewards": record["verifier"]["rewards"]} if valid(record) else None,
        "exception_info": exception_info(record),
        "started_at": trial["started_at"],
        "finished_at": trial["ended_at"],
    }


def mean(rewards: list[dict | None]) -> dict[str, float]:
    """Harbor's `Mean` metric: one `mean` when the trials have one reward name, else a mean per name, a missing reward counting 0."""
    names = sorted({name for reward in rewards if reward for name in reward})
    if len(names) <= 1:
        return {"mean": sum(next(iter(reward.values()), 0) if reward else 0 for reward in rewards) / len(rewards)}
    return {name: sum((reward or {}).get(name, 0) for reward in rewards) / len(rewards) for name in names}


def job_stats(results: list[dict]) -> dict[str, object]:
    """Harbor's `JobStats` of the trials, as its `JobStats.from_trial_results` counts them, with each evaluation's `mean`. pass@k is left
    empty."""
    evals: dict[str, dict] = {}
    rewards: dict[str, list[dict | None]] = {}
    totals: dict[str, float | None] = dict.fromkeys(("n_input_tokens", "n_cache_tokens", "n_output_tokens", "cost_usd"))
    for result in results:
        model = result["agent_info"]["model_info"]
        key = "__".join([result["agent_info"]["name"], *([model["name"]] if model else []), result["source"]])
        stats = evals.setdefault(key, {"n_trials": 0, "n_errors": 0, "metrics": [], "pass_at_k": {}, "reward_stats": {}, "exception_stats": {}})
        verified = result["verifier_result"]
        rewards.setdefault(key, []).append(verified and verified["rewards"])
        if verified:
            stats["n_trials"] += 1
            for name, value in verified["rewards"].items():
                stats["reward_stats"].setdefault(name, {}).setdefault(value, []).append(result["trial_name"])
        if exception := result["exception_info"]:
            stats["n_errors"] += 1
            stats["exception_stats"].setdefault(exception["exception_type"], []).append(result["trial_name"])
        for name, total in totals.items():
            if (value := (result["agent_result"] or {}).get(name)) is not None:
                totals[name] = (total or 0) + value
    for key, stats in evals.items():
        stats["metrics"] = [mean(rewards[key])]
    return {
        "n_completed_trials": len(results),
        "n_errored_trials": sum(result["exception_info"] is not None for result in results),
        "n_running_trials": 0,
        "n_pending_trials": 0,
        "n_cancelled_trials": 0,
        "n_retries": 0,
        "evals": evals,
        **totals,
    }


def write_text(path: Path, text: str) -> None:
    path.write_text(scrub(text), errors="surrogateescape")


def write_json(path: Path, value: object) -> None:
    write_text(path, json.dumps(value, indent=2) + "\n")


def write_trial(run_dir: Path, record: RunRecord, job_dir: Path, job_id: uuid.UUID) -> dict:
    trial_dir = job_dir / record["trial"]["run_id"]
    for part in ("agent", "verifier", "artifacts"):
        (trial_dir / part).mkdir(parents=True, exist_ok=True)
    result = trial_result(record, trial_dir, job_id)
    files = record["files"]
    for name in AGENT_LOGS:
        if name in files:
            write_text(trial_dir / "agent" / Path(files[name]).name, (run_dir / files[name]).read_text(errors="surrogateescape"))
    if valid(record):
        write_json(trial_dir / "verifier" / "reward.json", record["verifier"]["rewards"])
    if record["outcome"] == "scored":
        write_json(trial_dir / "verifier" / "test-stdout.txt", {"verifier": record["verifier"], "validity": record["validity"]})
    write_json(trial_dir / "artifacts" / run_record.FILE, shareable(record))
    write_json(trial_dir / "artifacts" / "manifest.json", [
        {"source": run_record.FILE, "destination": run_record.FILE, "type": "file", "status": "ok"},
        *({"source": path, "destination": name, "type": "directory" if (run_dir / path).is_dir() else "file", "status": "skipped"} for name, path in files.items() if name not in AGENT_LOGS),
    ])
    write_json(trial_dir / "config.json", result["config"])
    write_json(trial_dir / "result.json", result)
    return result


def export(run_dirs: list[Path], job_dir: Path) -> dict[Path, str]:
    """Writes the job directory from the runs' records, and returns the runs it could not export, with the reason."""
    records: dict[Path, RunRecord] = {}
    skipped: dict[Path, str] = {}
    for run_dir in run_dirs:
        try:
            records[run_dir] = run_record.load(run_dir / run_record.FILE)
        except FileNotFoundError:
            skipped[run_dir] = f"no {run_record.FILE}"
        except ValueError as error:
            skipped[run_dir] = str(error)
    job_id = uuid.uuid5(IDS, " ".join(sorted(record["trial"]["run_id"] for record in records.values())))
    results = []
    for run_dir, record in records.items():
        try:
            results.append(write_trial(run_dir, record, job_dir, job_id))
        except OSError as error:
            skipped[run_dir] = f"{type(error).__name__}: {error}"
    if not results:
        return skipped
    configs = [result["config"] for result in results]
    write_json(job_dir / "config.json", {
        "job_name": job_dir.name,
        "jobs_dir": ".",
        "environment": {"type": "podman"} if all(config["environment"].get("type") == "podman" for config in configs) else {"kwargs": {"note": "per trial"}},
        "agents": list({json.dumps(agent := {"name": config["agent"]["name"], "model_name": config["agent"]["model_name"]}, sort_keys=True): agent for config in configs}.values()),
        "tasks": list({json.dumps(config["task"], sort_keys=True): config["task"] for config in configs}.values()),
    })
    write_json(job_dir / "result.json", {
        "id": str(job_id),
        "started_at": min(result["started_at"] for result in results),
        "finished_at": max(result["finished_at"] for result in results),
        "n_total_trials": len(results),
        "stats": job_stats(results),
    })
    return skipped


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval export-harbor")
    parser.add_argument("runs", nargs="+", type=Path, help="run directories, each with a run.json")
    parser.add_argument("--out", type=Path, required=True, help="the Harbor job directory to write; its name is the job's")
    args = parser.parse_args(argv)
    args.out.mkdir(parents=True, exist_ok=True)
    skipped = export(args.runs, args.out)
    for run_dir, reason in skipped.items():
        print(f"skip   {run_dir.name}: {reason}", file=sys.stderr)
    exported = len(args.runs) - len(skipped)
    print(f"{exported} exported to {args.out}, {len(skipped)} skipped")
    if not exported:
        raise SystemExit(1)
