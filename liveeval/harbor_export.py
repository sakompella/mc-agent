"""Export run records to Harbor's job and trial directories, so Harbor's viewer, and anyone who reads Harbor's format, can read our runs.
`run.json` stays the authority. docs/LOGS.md, "Harbor export", maps the fields.

    python -m liveeval export-harbor RUN_DIR... --out JOB_DIR [--include-raw]

`JOB_DIR` is one Harbor job, a trial per run named by its run id; `harbor view` takes the directory that holds it. An export may leave this
machine, so it is built from an allow-list: `exported` takes each field it maps by name and keeps nothing else, and `scrub` then cuts host
paths, addresses and names from all it writes. `--include-raw` adds copies of the agent's own logs, which no allow-list covers.
`harbor_check.py` checks a job directory with Harbor's own models and viewer, in an environment that has Harbor `HARBOR_VERSION`.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
import uuid
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from liveeval import run_record
from liveeval.run_record import RunRecord

HARBOR_VERSION = "0.24.0"  # the release the export is checked against
IDS = uuid.UUID("5d0f1c7e-8a52-4c1b-9a3e-6f2b7c41d9a0")  # namespace of the trial and job ids, so exporting a run again gives it the same id
MARK = ".liveeval-harbor-export"  # in a job directory this command wrote, which it may therefore replace whole
RECORD = "record.json"  # in artifacts/: the fields of run.json that `exported` keeps
RAW_LOGS = ("agent_manifest", "trace", "conversation", "papercuts", "rate_limits")  # copied to agent/ with --include-raw
RATE_LIMITED = "ApiRateLimitError"  # Harbor's exception for a refused model call: a rate-limited run is an errored trial with no reward
HUMAN_ENVIRONMENT = "none: a human played at a Minecraft client"  # Harbor has no environment type for that, so a human trial names none and Harbor reads its default
NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_.]*\Z")  # a key or name the export keeps from a map whose keys the record does not fix
MODEL = re.compile(r"[\w.-]+/[\w.:@-]+\Z")  # "route/model"
PRIVATE = (  # what `scrub` replaces in everything the export writes
    (re.compile(r"(?<![\w.~-])/(?:home|Users|root|nix|tmp|mnt|srv|opt|var|run|etc|data|media)/[^\s\"'<>]*"), lambda match: match.group().rstrip("/").rpartition("/")[2]),
    (re.compile(r"\b(?!127\.)\d{1,3}(?:\.\d{1,3}){3}\b"), lambda _: "<address>"),
    (re.compile(r"\b[\w-]+\.(?:local|lan|ts\.net)\b"), lambda _: "<host>"),
    (re.compile(rf"\b{re.escape(Path.home().name)}\b"), lambda _: "<user>"),
)


def scrub(text: str) -> str:
    """The second layer: `text` with each absolute host path cut to its last part, and each address other than loopback, host name in a
    local or tailnet domain and this user's name replaced."""
    for pattern, replacement in PRIVATE:
        text = pattern.sub(replacement, text)
    return text


def scalars(mapping: Mapping[str, object] | None) -> dict[str, object] | None:
    """The entries of a map whose keys the record does not fix (switches, limits, counts) that have a plain name and a number, flag or null."""
    if mapping is None:
        return None
    return {key: value for key, value in mapping.items() if NAME.match(key) and (value is None or isinstance(value, bool | int | float))}


def names(values: Iterable[object]) -> list[str]:
    return [value for value in values if isinstance(value, str) and NAME.match(value)]


def models(mapping: Mapping[str, str] | None) -> dict[str, str] | None:
    return None if mapping is None else {alias: model for alias, model in mapping.items() if NAME.match(alias) and MODEL.match(model)}


def pick(section: Mapping[str, Any], *keys: str) -> dict[str, Any]:
    return {key: section[key] for key in keys}


def exported(record: RunRecord) -> dict[str, Any]:
    """The fields of the record that the export carries, each taken by name. A field the record gains later stays out until it is added here."""
    agent = record["agent"]
    projection: dict[str, Any] = {
        "schema_version": record["schema_version"],
        "outcome": record["outcome"],
        "backfilled": record["backfilled"],
        "task": pick(record["task"], "id", "name", "scenario", "family", "seed", "scene_digest", "objective", "cap_s", "version"),
        "agent": pick(agent, "name", "label", "version", "commit", "dirty", "diff_sha256", "untracked_sha256")
        | {"models": models(agent["models"]), "switches": scalars(agent["switches"]), "source_frame_size": scalars(agent["source_frame_size"]), "args": list(agent["args"])},
        "trial": pick(record["trial"], "run_id", "set", "player", "started_at", "ended_at"),
    }
    if description := record.get("description"):
        settings, client = description["agent"], description["client"]
        projection["description"] = {
            "set": description["set"],
            "server": pick(description["server"], "paper", "telemetry_plugin", "telemetry_plugin_sha256"),
            "client": pick(client, "minecraft", "mod", "mod_sha256", "renderer", "fov") | {"frame": scalars(client["frame"])},
            "agent": None
            if settings is None
            else pick(settings, "image_id", "main_model")
            | {
                "models": models(settings["models"]),
                "tools": None if settings["tools"] is None else {part: names(settings["tools"].get(part, [])) for part in ("available", "disabled")},
                "resources": scalars(settings["resources"]),
                "pause": scalars(settings["pause"]),
                "switches": scalars(settings["switches"]),
                "args": list(settings["args"]),
            },
            "verifier": description["verifier"],
            "restoration": pick(description["restoration"], "method", "region", "world_settings"),
        }
    if record["outcome"] == "failed":
        return projection | {"failure": pick(record["failure"], "type", "message")}
    verifier, validity, usage = record["verifier"], record["validity"], record["usage"]
    return projection | {
        "verifier": pick(verifier, "end", "done", "time_to_done_s", "run_s", "deaths", "region", "left_region", "left_region_s")
        | {"rewards": scalars(verifier["rewards"]), "milestones": scalars(verifier["milestones"])},
        "validity": pick(validity, "status", "paused_s", "unresumed_wait", "rate_limited_calls", "agent_outcome"),
        "usage": None
        if usage is None
        else pick(usage, "cost_usd", "mind_turns", "inputs_applied", "inputs_refused", "repl_evaluations", "jobs", "papercuts")
        | {"tokens": pick(usage["tokens"], "input", "output", "cache_read", "cache_write"), "model_calls": scalars(usage["model_calls"])},
    }


def main_model(shown: dict[str, Any]) -> str | None:
    """The agent's main model as "route/model": the alias its description names, else `main`."""
    settings = shown.get("description", {}).get("agent")
    return (shown["agent"]["models"] or {}).get((settings and settings["main_model"]) or "main")


def model_info(model: str | None) -> dict[str, object] | None:
    if model is None:
        return None
    provider, _, name = model.rpartition("/")
    return {"name": name, "provider": provider}


def valid(shown: dict[str, Any]) -> bool:
    return shown["outcome"] == "scored" and shown["validity"]["status"] == "ok"


def exception_info(shown: dict[str, Any]) -> dict[str, object] | None:
    if shown["outcome"] == "failed":
        kind, message = shown["failure"]["type"], shown["failure"]["message"]
    elif not valid(shown):
        validity = shown["validity"]
        kind, message = RATE_LIMITED, f"{validity['status']}: {validity['rate_limited_calls']} refused model calls, agent outcome {validity['agent_outcome']}, unresumed wait {validity['unresumed_wait']}"
    else:
        return None
    return {"exception_type": kind, "exception_message": message, "exception_traceback": "", "occurred_at": shown["trial"]["ended_at"]}


def agent_result(shown: dict[str, Any]) -> dict[str, object] | None:
    """Tokens as Harbor counts them: input includes the cache reads and writes, and cache counts the reads."""
    if shown["outcome"] == "failed":
        return None
    usage, metadata = shown["usage"], {"validity": shown["validity"]}
    if usage is None:
        return {"metadata": metadata}
    tokens = usage["tokens"]
    return {
        "n_input_tokens": tokens["input"] + tokens["cache_read"] + tokens["cache_write"],
        "n_cache_tokens": tokens["cache_read"],
        "n_output_tokens": tokens["output"],
        "cost_usd": usage["cost_usd"],
        "metadata": metadata | {"cache_write_tokens": tokens["cache_write"]} | {key: value for key, value in usage.items() if key not in ("cost_usd", "tokens")},
    }


def trial_config(shown: dict[str, Any], job_name: str, job_id: uuid.UUID) -> dict[str, object]:
    task, agent, trial, description = shown["task"], shown["agent"], shown["trial"], shown.get("description")
    environment = {"set": trial["set"], "player": trial["player"]} | ({key: description[key] for key in ("server", "client", "verifier", "restoration")} if description else {})
    return {
        "task": {"name": task["id"], "ref": task["version"], "source": task["family"]},
        "trial_name": trial["run_id"],
        "trials_dir": job_name,
        "agent": {
            "name": agent["name"],
            "model_name": main_model(shown),
            "override_timeout_sec": task["cap_s"],
            "kwargs": {key: value for key, value in agent.items() if key not in ("name", "version")} | ({"settings": description["agent"]} if description else {}),
        },
        "environment": {"kwargs": {"note": HUMAN_ENVIRONMENT} | environment} if agent["name"] == "human" else {"type": "podman", "kwargs": environment},
        "job_id": str(job_id),
    }


def trial_result(shown: dict[str, Any], job_name: str, job_id: uuid.UUID) -> dict[str, object]:
    task, agent, trial = shown["task"], shown["agent"], shown["trial"]
    return {
        "id": str(uuid.uuid5(IDS, trial["run_id"])),
        "task_name": task["id"],
        "trial_name": trial["run_id"],
        "trial_uri": f"{job_name}/{trial['run_id']}",
        "task_id": {"org": task["scenario"], "name": task["name"], "ref": task["version"]},
        "source": task["family"],
        "task_checksum": task["version"],
        "config": trial_config(shown, job_name, job_id),
        "agent_info": {"name": agent["name"], "version": agent["version"] or "unknown", "model_info": model_info(main_model(shown))},
        "agent_result": agent_result(shown),
        "verifier_result": {"rewards": shown["verifier"]["rewards"]} if valid(shown) else None,
        "exception_info": exception_info(shown),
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


def write_trial(run_dir: Path, record: RunRecord, job_dir: Path, job_id: uuid.UUID, include_raw: bool) -> dict:
    shown = exported(record)
    trial_dir = job_dir / shown["trial"]["run_id"]
    for part in ("agent", "verifier", "artifacts"):
        (trial_dir / part).mkdir(parents=True)
    result = trial_result(shown, job_dir.name, job_id)
    if include_raw:
        for name in RAW_LOGS:
            if name in record["files"]:
                path = run_dir / record["files"][name]
                write_text(trial_dir / "agent" / path.name, path.read_text(errors="surrogateescape"))
    if valid(shown):
        write_json(trial_dir / "verifier" / "reward.json", shown["verifier"]["rewards"])
    if shown["outcome"] == "scored":
        write_json(trial_dir / "verifier" / "test-stdout.txt", {"verifier": shown["verifier"], "validity": shown["validity"]})
    write_json(trial_dir / "artifacts" / RECORD, shown)
    write_json(trial_dir / "artifacts" / "manifest.json", [{"source": run_record.FILE, "destination": RECORD, "type": "file", "status": "ok"}])
    write_json(trial_dir / "config.json", result["config"])
    write_json(trial_dir / "result.json", result)
    return result


def export(run_dirs: list[Path], job_dir: Path, include_raw: bool = False) -> dict[Path, str]:
    """Writes the job directory from the runs' records, replacing a job this command wrote there before, and returns the runs it could not
    export, with the reason. Raises ValueError for a directory that holds anything else."""
    if job_dir.exists() and any(job_dir.iterdir()) and not (job_dir / MARK).exists():
        raise ValueError(f"{job_dir} is not empty and is not a job export-harbor wrote; give a new or empty directory")
    records: dict[Path, RunRecord] = {}
    skipped: dict[Path, str] = {}
    for run_dir in run_dirs:
        try:
            records[run_dir] = run_record.load(run_dir / run_record.FILE)
        except FileNotFoundError:
            skipped[run_dir] = f"no {run_record.FILE}"
        except ValueError as error:
            skipped[run_dir] = str(error)
    if not records:
        return skipped
    shutil.rmtree(job_dir, ignore_errors=True)
    job_dir.mkdir(parents=True)
    (job_dir / MARK).write_text("")
    job_id = uuid.uuid5(IDS, " ".join(sorted(record["trial"]["run_id"] for record in records.values())))
    results = []
    for run_dir, record in records.items():
        try:
            results.append(write_trial(run_dir, record, job_dir, job_id, include_raw))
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
    parser.add_argument("--out", type=Path, required=True, help="the Harbor job directory to write, new or written by this command before; its name is the job's")
    parser.add_argument("--include-raw", action="store_true", help="also copy the agent's own logs into agent/; they are not built from an allow-list, only scrubbed, so read them before sharing")
    args = parser.parse_args(argv)
    try:
        skipped = export(args.runs, args.out, args.include_raw)
    except ValueError as error:
        raise SystemExit(str(error)) from None
    for run_dir, reason in skipped.items():
        print(f"skip   {run_dir.name}: {reason}", file=sys.stderr)
    count = len(args.runs) - len(skipped)
    print(f"{count} exported to {args.out}, {len(skipped)} skipped" + (" (agent logs copied raw, only scrubbed)" if args.include_raw and count else ""))
    if not count:
        raise SystemExit(1)
