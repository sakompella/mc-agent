import json
import tempfile
import unittest
from pathlib import Path

from liveeval import bench, code_metrics

RUN = "x"


def stamp(seconds: float) -> str:
    whole = int(seconds)
    return f"2026-10-26T05:{whole // 60:02d}:{whole % 60:02d}.{round((seconds - whole) * 1000):03d}Z"


def line(kind: str, name: str, start: float, end: float | None = None, status: str = "ok", execution: str | None = None, **attrs) -> dict:
    return {"run": RUN, "execution": execution, "span": f"s{start}", "parent": None, "kind": kind, "name": name, "start": stamp(start), "end": stamp(start if end is None else end), "status": status, "attrs": attrs}


def execution(id: str, start: float, end: float, program: str, source: str) -> dict:
    return line("execution", "execution", start, end, execution=id, program=program, source=source, socket="main", fork=None)


def action(id: str, at: float, status: str = "ok", **attrs) -> dict:
    return line("game-action", "move", at, at + 0.1, status, id, **attrs)


# a line of a real trace (bench T1-0): the broker names a schema refusal `request`, not the game action
BAD_ARGUMENT = {'run': 'x', 'execution': 'b', 'span': '14eb89731e3d42d6', 'parent': '373b31573ef249c7', 'kind': 'event', 'name': 'request', 'start': '2026-10-26T05:00:07.707Z', 'end': '2026-10-26T05:00:07.713Z', 'status': 'refused', 'attrs': {'code': 'bad-request', 'message': 'the move request does not fit its schema at /strafe', 'field': '/strafe'}}


class CodeMetricsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.workspace = Path(temp.name)

    def metrics(self, trace: list[dict]) -> code_metrics.CodeMetrics:
        return code_metrics.of_run(trace, self.workspace)

    def test_a_rerun_is_a_source_run_again_and_a_revision_a_new_source_at_a_path(self):
        got = self.metrics([
            execution("a", 1, 2, "/work/walk.ts", "h1"),
            execution("b", 3, 4, "/work/walk.ts", "h1"),
            execution("c", 5, 6, "/work/walk.ts", "h2"),
            execution("d", 7, 8, "/work/look.ts", "h3"),
            execution("e", 9, 10, "/work/look.ts", "h2"),
        ])
        self.assertEqual((got["executions"], got["distinct_programs"], got["reruns"]), (5, 3, 2))
        self.assertEqual(got["revisions"], {"/work/look.ts": 2, "/work/walk.ts": 2})
        self.assertEqual(got["first_revision_s"], 4)

    def test_no_run_of_a_changed_source_means_no_first_revision(self):
        got = self.metrics([execution("a", 1, 2, "/work/a.ts", "h1"), execution("b", 3, 4, "/work/a.ts", "h1")])
        self.assertIsNone(got["first_revision_s"])

    def test_game_requests_say_how_many_came_from_executions_that_lived_over_thirty_seconds(self):
        got = self.metrics([
            execution("long", 0, 40, "/work/loop.ts", "h1"),
            execution("short", 50, 52, "/work/once.ts", "h2"),
            action("long", 5),
            action("long", 6),
            action("long", 7),
            action("short", 51),
        ])
        self.assertEqual((got["game_requests"], got["long_run_share"], got["first_input_s"]), (4, 0.75, 5))

    def test_no_game_request_leaves_the_share_and_the_first_input_unknown(self):
        got = self.metrics([execution("a", 0, 5, "/work/a.ts", "h1")])
        self.assertEqual((got["game_requests"], got["long_run_share"], got["first_input_s"]), (0, None, None))

    def test_time_is_split_between_programs_the_main_model_and_idle_without_counting_overlap_twice(self):
        got = self.metrics([
            line("turn", "main", 0, 10),
            execution("a", 5, 15, "/work/a.ts", "h1"),
            execution("b", 10, 20, "/work/b.ts", "h2"),
            line("bash", "bash", 30, 35, id=1),
            line("event", "end", 100),
        ])
        self.assertEqual((got["turn_s"], got["program_s"], got["idle_s"]), (10, 15, 100 - 25))

    def test_what_starts_after_the_post_run_phase_is_left_out_but_its_papercuts_count_apart(self):
        got = self.metrics([
            line("papercut", "papercut", 5),
            execution("a", 10, 20, "/work/a.ts", "h1"),
            line("phase", "post-run", 30, 60),
            execution("b", 40, 50, "/work/b.ts", "h2"),
            action("b", 41),
            line("papercut", "papercut", 45),
            line("papercut", "papercut", 46),
        ])
        self.assertEqual((got["executions"], got["game_requests"], got["papercuts"]), (1, 0, {"play": 1, "post_run": 2}))
        self.assertEqual(got["program_s"], 10)

    def test_plumbing_errors_count_the_executions_that_met_each_kind_once_whoever_answered(self):
        got = self.metrics([
            action("a", 1, "error", error="NoControl"),
            action("a", 2, "error", error="NoControl"),
            line("event", "gui.click", 3, status="refused", execution="a", code="no-control"),
            BAD_ARGUMENT | {"execution": "b"},
            BAD_ARGUMENT | {"execution": "c", "start": stamp(5)},
            line("event", "request", 6, status="refused", execution="c", code="bad-json"),
            action("b", 7, "unknown", error="ApplicationUnknown"),
            action("b", 8),
        ])
        self.assertEqual(got["plumbing_errors"], {"ApplicationUnknown": 1, "BadArgument": 2, "NoControl": 1})

    def test_ai_calls_are_counted_by_kind(self):
        got = self.metrics([line("model-call", "ai.generate", 5), line("model-call", "ai.generate", 6), line("model-call", "ai.fork", 7)])
        self.assertEqual(got["ai_calls"], {"ai.fork": 1, "ai.generate": 2})

    def test_lines_left_is_unknown_when_no_workspace_was_saved(self):
        self.assertIsNone(code_metrics.of_run([], self.workspace / "missing")["lines_left"])

    def test_lines_left_counts_the_programs_in_the_workspace_and_not_its_hidden_or_other_files(self):
        (self.workspace / "skills").mkdir()
        (self.workspace / ".bash").mkdir()
        (self.workspace / "walk.ts").write_text("a\nb\nc\n")
        (self.workspace / "skills" / "look.js").write_text("one\ntwo")
        (self.workspace / ".bash" / "1.ts").write_text("hidden\n")
        (self.workspace / "notes.md").write_text("not a program\n")
        self.assertEqual(self.metrics([])["lines_left"], 5)

    def test_an_empty_trace_is_all_zero(self):
        got = self.metrics([])
        self.assertEqual((got["executions"], got["program_s"], got["turn_s"], got["idle_s"], got["revisions"]), (0, 0, 0, 0, {}))

    def test_a_metrics_record_is_plain_json(self):
        got = self.metrics([execution("a", 1, 2, "/work/a.ts", "h1"), action("a", 1.5)])
        self.assertEqual(json.loads(json.dumps(got)), got)


class CodeMeansTest(unittest.TestCase):
    def test_a_condition_shows_the_mean_of_its_runs_and_nothing_when_none_has_metrics(self):
        zero = code_metrics.of_run([], Path("/nonexistent"))
        tallies = [bench.Tally(cap_s=60, code=[zero | {"executions": 2}, zero | {"executions": 5}]), bench.Tally(cap_s=60)]
        self.assertEqual(bench.code_means(tallies)["executions"], 3.5)
        unsaved = bench.Tally(cap_s=60, code=[zero | {"lines_left": None}, zero | {"lines_left": 10}])
        self.assertEqual(bench.code_means([unsaved])["lines_left"], 10)
        self.assertEqual(bench.code_means([bench.Tally(cap_s=60)]), {})


if __name__ == "__main__":
    unittest.main()
