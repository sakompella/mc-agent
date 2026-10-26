"""Checks a Harbor job directory, as `bun run liveeval export-harbor` (`liveeval/src/harbor-export.ts`) writes it, with Harbor's own code: its pydantic models load the job and every
trial with no field of ours ignored, its `JobStats` and `Mean` give the job's stats, and its viewer's API lists and reads every trial.
It runs in an environment that has Harbor, never liveeval's:

    bun run liveeval harbor-check JOB_DIR [--python HARBOR_PYTHON]

It prints a JSON report and exits 1 when anything failed.
"""

import importlib.metadata
import json
import sys
from pathlib import Path

from fastapi.testclient import TestClient
from harbor.metrics.mean import Mean
from harbor.models.job.config import JobConfig
from harbor.models.job.result import JobResult, JobStats
from harbor.models.trial.config import TrialConfig
from harbor.models.trial.result import TrialResult
from harbor.viewer.server import create_app
from pydantic import BaseModel, ValidationError


def ignored(written: object, kept: object, path: str = "") -> list[str]:
    """The keys of `written`, at any depth, that the model dropped: a name Harbor does not have."""
    if isinstance(written, dict) and isinstance(kept, dict):
        return [found for key, value in written.items() for found in ([f"{path}{key}"] if key not in kept else ignored(value, kept[key], f"{path}{key}."))]
    if isinstance(written, list) and isinstance(kept, list):
        return [found for index, (value, kept_value) in enumerate(zip(written, kept, strict=True)) for found in ignored(value, kept_value, f"{path.rstrip('.')}[{index}].")]
    return []


def load[Model: BaseModel](model: type[Model], path: Path, problems: list[str]) -> Model | None:
    try:
        loaded = model.model_validate_json(path.read_text())
    except (OSError, ValidationError) as error:
        problems.append(f"{path}: {error}")
        return None
    problems.extend(f"{path}: Harbor has no field {key}" for key in ignored(json.loads(path.read_text()), loaded.model_dump(mode="json")))
    return loaded


def check(job_dir: Path) -> dict:
    problems: list[str] = []
    load(JobConfig, job_dir / "config.json", problems)
    job = load(JobResult, job_dir / "result.json", problems)
    trials: list[TrialResult] = []
    for trial_dir in sorted(path for path in job_dir.iterdir() if (path / "result.json").exists()):
        result, config = load(TrialResult, trial_dir / "result.json", problems), load(TrialConfig, trial_dir / "config.json", problems)
        if result and config:
            trials.append(result)
            if result.config != config:
                problems.append(f"{trial_dir.name}: config.json differs from the result's config")
    if job:
        expected = JobStats.from_trial_results(trials).model_dump(mode="json")
        for key, stats in expected["evals"].items():
            stats["metrics"] = [Mean().compute([trial.verifier_result.rewards if trial.verifier_result else None for trial in trials if JobStats.format_agent_evals_key(trial.agent_info.name, trial.agent_info.model_info.name if trial.agent_info.model_info else None, trial.source or "adhoc") == key])]
        if (written := job.stats.model_dump(mode="json")) != expected:
            problems.append(f"job stats differ from Harbor's: {json.dumps(written, sort_keys=True)} != {json.dumps(expected, sort_keys=True)}")
        if job.n_total_trials != len(trials):
            problems.append(f"n_total_trials {job.n_total_trials}, {len(trials)} trials")
    viewer = TestClient(create_app(job_dir.parent, mode="jobs"))
    jobs = viewer.get("/api/jobs").json()["items"]
    listed = viewer.get(f"/api/jobs/{job_dir.name}/trials", params={"page_size": 100}).json()
    if job_dir.name not in [item["name"] for item in jobs]:
        problems.append("the viewer does not list the job")
    if listed["total"] != len(trials):
        problems.append(f"the viewer lists {listed['total']} trials of {len(trials)}")
    for trial in trials:
        shown = viewer.get(f"/api/jobs/{job_dir.name}/trials/{trial.trial_name}")
        if shown.status_code != 200 or shown.json()["id"] != str(trial.id):
            problems.append(f"the viewer shows {trial.trial_name} as {shown.status_code}")
        reward = viewer.get(f"/api/jobs/{job_dir.name}/trials/{trial.trial_name}/verifier-output").json()["reward"]
        if reward != (trial.verifier_result.rewards if trial.verifier_result else None):
            problems.append(f"the viewer reads reward {reward} for {trial.trial_name}")
    summary = next((item for item in jobs if item["name"] == job_dir.name), {})
    return {
        "harbor": importlib.metadata.version("harbor"),
        "trials": len(trials),
        "errored": sum(trial.exception_info is not None for trial in trials),
        "viewer_job": {key: summary.get(key) for key in ("n_total_trials", "n_errored_trials", "evals", "total_input_tokens", "total_cached_input_tokens", "total_output_tokens", "total_cost_usd")},
        "problems": problems,
    }


if __name__ == "__main__":
    report = check(Path(sys.argv[1]))
    print(json.dumps(report, indent=2))
    sys.exit(1 if report["problems"] else 0)
