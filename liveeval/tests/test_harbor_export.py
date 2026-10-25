import json
import os
import re
import socket
import subprocess
import sys
from pathlib import Path
from unittest import mock, skipUnless

from liveeval import harbor_export, run
from liveeval.early_game import Human
from liveeval.tests.test_early_game import HUMAN, TABLE_RUN
from liveeval.tests.test_run_record import AgentSandbox

CHECK = Path(harbor_export.__file__).with_name("harbor_check.py")
HARBOR_PYTHON = os.environ.get("HARBOR_PYTHON")  # an interpreter whose environment has harbor==HARBOR_VERSION; the Harbor check skips without it


def tree(directory: Path) -> dict[str, bytes]:
    return {str(path.relative_to(directory)): path.read_bytes() for path in sorted(directory.rglob("*")) if path.is_file()}


class Exported(AgentSandbox):
    """A human's run, a programming agent's run, one the model service rate-limited, one that failed, and a directory with no record."""

    def setUp(self):
        super().setUp()
        self.play("table", Human(HUMAN), TABLE_RUN, real_pause=0.05, run_id="human")
        self.play("table", self.agent(), TABLE_RUN, real_pause=0.05, run_id="agent")
        self.play("table", self.agent("--refused"), TABLE_RUN, real_pause=0.05, run_id="refused")
        with self.assertRaises(run.RunFailed):
            self.play("table", self.agent("--fails"), TABLE_RUN, real_pause=0.05, run_id="failed")
        (run.RUNS_DIR / "unrecorded").mkdir()
        self.runs = sorted(run.RUNS_DIR.iterdir())
        self.job = self.root / "jobs" / "job"

    def export(self) -> list[str]:
        with mock.patch.object(sys, "stdout") as stdout, mock.patch.object(sys, "stderr") as stderr:
            harbor_export.main([*map(str, self.runs), "--out", str(self.job)])
        return ["".join(call.args[0] for call in stream.write.call_args_list) for stream in (stdout, stderr)]

    def trial(self, run_id: str) -> dict:
        return json.loads((self.job / run_id / "result.json").read_text())

    def test_each_record_becomes_a_trial_with_its_reward_or_its_error_its_tokens_and_a_copy_of_its_records(self):
        printed, skipped = self.export()
        self.assertIn("4 exported", printed)
        self.assertIn("unrecorded: no run.json", skipped)
        outcomes = {run_id: (self.trial(run_id)["verifier_result"], (self.trial(run_id)["exception_info"] or {}).get("exception_type")) for run_id in ("human", "agent", "refused", "failed")}
        self.assertEqual(outcomes, {"human": ({"rewards": {"done": 1.0}}, None), "agent": ({"rewards": {"done": 1.0}}, None), "refused": (None, "ApiRateLimitError"), "failed": (None, "RunFailed")})
        agent = self.trial("agent")
        self.assertEqual((agent["task_name"], agent["agent_info"]["model_info"], agent["config"]["agent"]["override_timeout_sec"]), ("early_game-1/table", {"name": "claude-opus-5-5", "provider": "claude"}, 600.0))
        self.assertEqual({key: agent["agent_result"][key] for key in ("n_input_tokens", "n_cache_tokens", "n_output_tokens")}, {"n_input_tokens": 902 + 2134, "n_cache_tokens": 2134, "n_output_tokens": 143})
        record = run.RUNS_DIR / "agent" / "run.json"
        copy, original = json.loads((self.job / "agent" / "artifacts" / "run.json").read_text()), json.loads(record.read_text())
        self.assertEqual((copy["task"], copy["verifier"], copy["usage"], sorted(copy["trial"])), (original["task"], original["verifier"], original["usage"], sorted(set(original["trial"]) - {"host", "run_dir"})))
        trace = run.RUNS_DIR / "agent" / json.loads(record.read_text())["files"]["trace"]
        self.assertEqual((self.job / "agent" / "agent" / "trace.jsonl").read_bytes(), trace.read_bytes())
        stats = json.loads((self.job / "result.json").read_text())["stats"]
        self.assertEqual((stats["n_completed_trials"], stats["n_errored_trials"], stats["evals"]["programming__claude-opus-5-5__early_game"]["metrics"]), (4, 2, [{"mean": (1 + 0) / 2}]))

    def test_exporting_again_writes_the_same_job(self):
        self.export()
        first = tree(self.job)
        self.export()
        self.assertEqual(tree(self.job), first)

    def test_the_job_names_no_host_address_user_or_absolute_path_and_a_human_trial_claims_no_container(self):
        self.export()
        private = re.compile(rf"\b{re.escape(socket.gethostname())}\b|\b{re.escape(Path.home().name)}\b|{re.escape(str(Path.home()))}|{re.escape(str(self.root))}|\b(?!127\.)\d{{1,3}}(\.\d{{1,3}}){{3}}\b")
        self.assertEqual({name: private.findall(text.decode()) for name, text in tree(self.job).items() if private.search(text.decode())}, {})
        human = json.loads((self.job / "human" / "config.json").read_text())["environment"]
        self.assertEqual((human.get("type"), human["kwargs"]["note"]), (None, harbor_export.HUMAN_ENVIRONMENT))

    @skipUnless(HARBOR_PYTHON, "set HARBOR_PYTHON to an interpreter with harbor==" + harbor_export.HARBOR_VERSION)
    def test_harbors_own_models_load_the_job_and_its_viewer_reads_every_trial(self):
        self.export()
        checked = subprocess.run([str(HARBOR_PYTHON), str(CHECK), str(self.job)], capture_output=True, text=True, env=os.environ | {"HARBOR_TELEMETRY": "off"})
        report = json.loads(checked.stdout)
        self.assertEqual((report["harbor"], report["trials"], report["errored"], report["problems"]), (harbor_export.HARBOR_VERSION, 4, 2, []))
