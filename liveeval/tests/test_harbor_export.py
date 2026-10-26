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

    def export(self, *flags: str) -> list[str]:
        with mock.patch.object(sys, "stdout") as stdout, mock.patch.object(sys, "stderr") as stderr:
            harbor_export.main([*map(str, self.runs), "--out", str(self.job), *flags])
        return ["".join(call.args[0] for call in stream.write.call_args_list) for stream in (stdout, stderr)]

    def trial(self, run_id: str) -> dict:
        return json.loads((self.job / run_id / "result.json").read_text())

    def edit(self, run_id: str, change) -> None:
        path = run.RUNS_DIR / run_id / "run.json"
        record = json.loads(path.read_text())
        change(record)
        path.write_text(json.dumps(record))

    def test_each_record_becomes_a_trial_with_its_reward_or_its_error_and_its_tokens(self):
        printed, skipped = self.export()
        self.assertIn("4 exported", printed)
        self.assertIn("unrecorded: no run.json", skipped)
        outcomes = {run_id: (self.trial(run_id)["verifier_result"], (self.trial(run_id)["exception_info"] or {}).get("exception_type")) for run_id in ("human", "agent", "refused", "failed")}
        self.assertEqual(outcomes, {"human": ({"rewards": {"done": 1.0}}, None), "agent": ({"rewards": {"done": 1.0}}, None), "refused": (None, "ApiRateLimitError"), "failed": (None, "RunFailed")})
        agent = self.trial("agent")
        self.assertEqual((agent["task_name"], agent["agent_info"]["model_info"], agent["config"]["agent"]["override_timeout_sec"]), ("early_game-1/table", {"name": "claude-opus-5-5", "provider": "claude"}, 600.0))
        self.assertEqual({key: agent["agent_result"][key] for key in ("n_input_tokens", "n_cache_tokens", "n_output_tokens")}, {"n_input_tokens": 902 + 2134, "n_cache_tokens": 2134, "n_output_tokens": 143})
        record = json.loads((run.RUNS_DIR / "agent" / "run.json").read_text())
        shown = json.loads((self.job / "agent" / "artifacts" / "record.json").read_text())
        self.assertEqual((shown["task"], shown["verifier"], shown["usage"]), (record["task"], record["verifier"], record["usage"]))
        stats = json.loads((self.job / "result.json").read_text())["stats"]
        self.assertEqual((stats["n_completed_trials"], stats["n_errored_trials"], stats["evals"]["programming__claude-opus-5-5__early_game"]["metrics"]), (4, 2, [{"mean": (1 + 0) / 2}]))

    def test_a_run_whose_client_options_changed_is_an_errored_trial_of_its_own_kind_naming_the_settings(self):
        self.edit("agent", lambda record: record["validity"].update(status="options-changed", client_options_changed=["guiScale", "key_key.use"]))
        self.export()
        self.assertFalse((self.job / "agent" / "verifier" / "reward.json").exists())
        info = self.trial("agent")["exception_info"]
        self.assertEqual((info["exception_type"], info["exception_message"]), ("ClientOptionsChanged", "client options changed from the template or from before the run: guiScale, key_key.use"))

    def test_the_agents_own_logs_are_copied_only_when_asked(self):
        self.export()
        self.assertEqual(list((self.job / "agent" / "agent").iterdir()), [])
        self.export("--include-raw")
        trace = run.RUNS_DIR / "agent" / json.loads((run.RUNS_DIR / "agent" / "run.json").read_text())["files"]["trace"]
        self.assertEqual((self.job / "agent" / "agent" / "trace.jsonl").read_bytes(), trace.read_bytes())

    def test_exporting_again_replaces_the_job_so_a_run_now_rate_limited_keeps_no_reward_and_other_directories_are_refused(self):
        self.export()
        first = tree(self.job)
        self.export()
        self.assertEqual(tree(self.job), first)
        self.edit("agent", lambda record: record["validity"].update(status="rate-limited", rate_limited_calls=1))
        self.export()
        self.assertFalse((self.job / "agent" / "verifier" / "reward.json").exists())
        self.assertEqual(self.trial("agent")["exception_info"]["exception_type"], "ApiRateLimitError")
        self.job = run.RUNS_DIR
        with self.assertRaises(SystemExit):
            self.export()
        self.assertTrue((run.RUNS_DIR / "agent" / "run.json").exists())

    def test_the_job_names_no_host_address_user_or_absolute_path_and_a_human_trial_claims_no_container(self):
        secrets = {"hostname": "secret-build-host", "user": "someone_else", "path": "/data/private/results", "ipv6": "fd7a:115c:a1e0::42"}

        def add_private_text(record: dict) -> None:
            record["future_metadata"] = secrets
            record["trial"]["future"] = secrets
            record["trial"]["run_id"] += "-secret-build-host"
            record["agent"]["label"] = "secret-build-host"
            record["agent"]["args"] = record["description"]["agent"]["args"] = ["--label", "secret-build-host", "--disable-tool", "say", "--model", "fd7a:115c:a1e0::42"]
            record["agent"]["switches"]["future"] = "secret-build-host"
            record["description"]["server"]["future"] = secrets
            record["description"]["agent"]["tools"]["future"] = ["someone_else"]
            record["verifier"]["milestones"]["secret-build-host"] = 1.0

        self.edit("agent", add_private_text)
        self.edit("failed", lambda record: record["failure"].update(message="Connection refused by secret-build-host at fd7a:115c:a1e0::42 for someone_else"))
        self.export()
        private = re.compile("|".join([*map(re.escape, secrets.values()), rf"\b{re.escape(socket.gethostname())}\b", rf"\b{re.escape(Path.home().name)}\b", re.escape(str(Path.home())), re.escape(str(self.root)), r"\b(?!127\.)\d{1,3}(\.\d{1,3}){3}\b"]))
        self.assertEqual({name: private.findall(text.decode()) for name, text in tree(self.job).items() if private.search(text.decode())}, {})
        agent = json.loads((self.job / "agent-label-dc2535e1" / "config.json").read_text())["agent"]["kwargs"]
        self.assertEqual((agent["label"], agent["args"]), ("label-dc2535e1", ["--disable-tool", "say"]))
        human = json.loads((self.job / "human" / "config.json").read_text())["environment"]
        self.assertEqual((human.get("type"), human["kwargs"]["note"]), (None, harbor_export.HUMAN_ENVIRONMENT))

    def test_a_record_whose_description_predates_the_knowledge_field_exports_with_it_unknown(self):
        self.edit("agent", lambda record: record["description"]["agent"].pop("knowledge"))
        printed, _ = self.export()
        self.assertIn("4 exported", printed)
        settings = json.loads((self.job / "agent" / "config.json").read_text())["agent"]["kwargs"]["settings"]
        self.assertIsNone(settings["knowledge"])

    def test_raw_text_shows_in_full_with_this_machines_names_and_any_address_still_cut(self):
        self.edit("failed", lambda record: record["failure"].update(message=f"refused by {socket.gethostname()} at fd7a:115c:a1e0::42 and 10.0.0.7 for someone_else"))
        self.export()
        self.assertNotIn("someone_else", (self.job / "failed" / "result.json").read_text())
        self.export("--include-raw")
        message = self.trial("failed")["exception_info"]["exception_message"]
        self.assertEqual(message, "refused by <host> at <address> and <address> for someone_else")

    @skipUnless(HARBOR_PYTHON, "set HARBOR_PYTHON to an interpreter with harbor==" + harbor_export.HARBOR_VERSION)
    def test_harbors_own_models_load_the_job_and_its_viewer_reads_every_trial_and_a_misspelled_field_at_any_depth_fails(self):
        self.export()
        checked = self.check()
        report = json.loads(checked.stdout)
        self.assertEqual((checked.returncode, report["harbor"], report["trials"], report["errored"], report["problems"]), (0, harbor_export.HARBOR_VERSION, 4, 2, []))
        config = json.loads((self.job / "config.json").read_text())
        config["tasks"][0]["misspelled_field"] = "should fail"
        (self.job / "config.json").write_text(json.dumps(config))
        checked = self.check()
        self.assertEqual(checked.returncode, 1)
        self.assertIn("Harbor has no field tasks[0].misspelled_field", "".join(json.loads(checked.stdout)["problems"]))

    def check(self) -> subprocess.CompletedProcess[str]:
        return subprocess.run([str(HARBOR_PYTHON), str(CHECK), str(self.job)], capture_output=True, text=True, env=os.environ | {"HARBOR_TELEMETRY": "off"})
