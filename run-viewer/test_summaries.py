import copy
import json
import random
import tempfile
import threading
import time
import unittest
from pathlib import Path

import records
import summaries
from test_records import START, make_bash_run

CASES = 300
LIVE_CASES = 40
LAG_MS = 15_000


def random_moments(rng: random.Random) -> list[dict]:
    """A run's activity: model turns that call tools, some running bash commands, and events, at random gaps."""
    moments: list[dict] = []
    at = START + rng.randint(0, 5_000)
    for _ in range(rng.randint(0, 60)):
        at += rng.choice([200, 2_000, 9_000, 40_000, 200_000])
        moments.append({"kind": "turn", "at": at - 1_000, "end": at, "model": None, "tokens": {}, "cost": 0, "error": None})
        moments.append({"kind": "words", "at": at, "text": "next", "thinking": ""})
        for i in range(rng.randint(0, 3)):
            end = at + rng.randint(1, 5_000)
            command = "\n".join(f"bun run {i}.ts" for _ in range(rng.choice([1, 1, 3, 4, 9])))
            moments.append({"kind": "tool", "id": f"t{len(moments)}", "at": at, "end": end, "name": "bash", "args": {"command": command}, "ok": True, "result": "exit code 0"})
            if rng.random() < 0.3:
                moments.append({"kind": "bash", "at": at + 1, "end": end, "id": len(moments), "command": "x", "mode": "waited", "span": "s", "status": "exit 0", "tail": "", "output": None})
        if rng.random() < 0.2:
            moments.append({"kind": "event", "at": at + 6_000, "text": "lamo_b was slain by a zombie"})
            at += 6_000
    return sorted(moments, key=lambda m: m["at"])


def run_of(moments: list[dict], running: bool, run_id: str = "r") -> records.Run:
    last = max([m.get("end") or m["at"] for m in moments], default=START)
    return {"id": run_id, "startedAt": START, "endedAt": None if running else last + 1_000, "status": "running" if running else "finished", "objective": None,
            "model": None, "set": None, "frameSize": None, "evaluator": None, "moments": moments}


def arriving(moments: list[dict], rng: random.Random) -> list[tuple[int, int, dict]]:
    """Each moment with the wall time its source writes it, each source lagging on its own; a bash command's end arrives after its start."""
    out = []
    for i, m in enumerate(moments):
        known = m["end"] if m["kind"] in {"tool", "turn"} else m["at"]
        out.append((known + rng.randint(0, LAG_MS), i, m))
    return out


def snapshot(arrivals: list[tuple[int, int, dict]], rng_lags: dict[int, int], now: int) -> list[dict]:
    """The records at `now`: what has arrived, with a bash command whose end has not arrived yet still running."""
    seen = []
    for arrived, i, m in arrivals:
        if arrived > now:
            continue
        if m["kind"] == "bash" and m["end"] + rng_lags[i] > now:
            m = {**m, "end": None, "status": None}
        seen.append(m)
    return sorted(seen, key=lambda m: m["at"])


class WindowTest(unittest.TestCase):
    def test_each_call_with_enough_code_gets_one_line_and_no_other_call_does(self) -> None:
        for seed in range(CASES):
            moments = random_moments(random.Random(seed))
            line = summaries.timeline(run_of(moments, running=False))
            long = [m["id"] for m in moments if m["kind"] == "tool" and m["args"]["command"].count("\n") + 1 >= summaries.CALL_LINES]
            self.assertEqual(sorted(call.id for call in line.calls), sorted(long), f"seed {seed}")

    def test_story_paragraphs_come_at_most_once_a_minute_at_least_every_three_minutes_of_activity_and_never_for_idle_time(self) -> None:
        for seed in range(CASES):
            line = summaries.timeline(run_of(random_moments(random.Random(seed)), running=False))
            found = summaries.story_windows(line, START)
            for previous, window in zip([None, *found], found):
                inside = [e.at for e in line.entries if window.start < e.at <= window.end]
                self.assertTrue(inside, f"seed {seed}: a paragraph for idle time")
                self.assertLessEqual(window.end - inside[0], summaries.STORY_MAX_MS)
                if previous is not None and window is not found[-1]:
                    self.assertGreaterEqual(window.end - previous.end, summaries.STORY_MIN_MS)


def usable(body: dict) -> summaries.Reply:
    kind = body["text"]["format"]["name"]
    answer = {"paragraph": f"Story {summaries.key(body)[:8]}."} if kind == "story" else {"line": f"Call {summaries.key(body)[:8]}."}
    return {"output": json.dumps(answer), "inputTokens": 100, "outputTokens": 10}


def shown(view: summaries.Summaries) -> set[tuple]:
    return {("call", c["call"], c["text"]) for c in view["calls"]} | {("story", s["start"], s["end"], s["text"]) for s in view["stories"]}


class SummarizerTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.calls: list[str] = []
        self.lock = threading.Lock()
        self.now = START

    def asking(self, reply=usable) -> summaries.Ask:
        def ask(body: dict) -> summaries.Reply:
            with self.lock:
                self.calls.append(summaries.key(body))
            return reply(body)

        return ask

    def summarizer(self, ask: summaries.Ask | None, cap: int = 1_000_000) -> summaries.Summarizer:
        return summaries.Summarizer(self.root / "summaries", ask, cap, clock=lambda: self.now)

    def settle(self, summarizer: summaries.Summarizer, run: records.Run) -> summaries.Summaries:
        deadline = time.monotonic() + 10
        while (view := summarizer.view(run))["pending"] and view["state"] == "on" and not view["error"] and time.monotonic() < deadline:
            time.sleep(0.002)
        return view

    def test_summaries_are_cached_outside_the_run_and_never_asked_for_twice(self) -> None:
        run_dir, eval_dir = make_bash_run(self.root)
        run = records.read_run(run_dir, eval_dir)
        before = set(run_dir.rglob("*"))
        view = self.settle(self.summarizer(self.asking()), run)
        self.assertEqual((len(view["calls"]), len(view["stories"]), view["spend"]), (1, 1, {"calls": 2, "inputTokens": 200, "outputTokens": 20}))
        self.assertEqual((view["calls"][0]["call"], view["stories"][0]["links"]["bash"]), ("p1.2", [1, 2]))
        self.assertEqual(set(run_dir.rglob("*")), before)
        self.assertEqual(list((self.root / "summaries").iterdir()), [self.root / "summaries" / f"{run['id']}.json"])
        again = self.summarizer(self.asking()).view(run)
        self.assertEqual((len(self.calls), again["pending"], again["calls"]), (2, 0, view["calls"]))

    def test_a_live_runs_summaries_never_change_however_its_record_sources_arrive(self) -> None:
        for seed in range(LIVE_CASES):
            rng = random.Random(seed)
            moments = random_moments(rng)
            arrivals = arriving(moments, rng)
            lags = {i: rng.randint(0, LAG_MS) for i in range(len(moments))}
            summarizer = summaries.Summarizer(self.root / f"live-{seed}", self.asking(), 10_000_000, clock=lambda: self.now)
            last = max([a for a, _, _ in arrivals] + [m["end"] + lags[i] for i, m in enumerate(moments) if m["kind"] == "bash"], default=START)
            earlier: set[tuple] = set()
            self.calls.clear()
            for self.now in sorted(rng.sample(range(START, last + 1), min(6, last + 1 - START))):
                view = self.settle(summarizer, run_of(snapshot(arrivals, lags, self.now), running=True))
                self.assertLessEqual(earlier, shown(view), f"seed {seed}")
                earlier = shown(view)
            view = self.settle(summarizer, run_of(moments, running=False))
            self.assertLessEqual(earlier, shown(view), f"seed {seed}")
            self.assertEqual(len(self.calls), len(set(self.calls)), f"seed {seed}: a request made twice")

    def test_a_bash_end_or_trace_record_that_lands_late_leaves_a_ready_story_as_it_was(self) -> None:
        start = {"kind": "event", "at": START + 1, "text": "The run has started."}
        bash = {"kind": "bash", "at": START + 1_000, "end": None, "id": 1, "command": "bun run walk.ts", "mode": "async", "span": "s", "status": None, "tail": None, "output": None}
        event = {"kind": "event", "at": START + 61_000, "text": "chat: hello"}
        words = {"kind": "words", "at": START + 120_000, "text": "walking", "thinking": ""}
        summarizer = self.summarizer(self.asking())
        self.now = START + 150_000
        first = self.settle(summarizer, run_of([start, bash, event, words], running=True))
        self.assertEqual([(s["start"], s["end"]) for s in first["stories"]], [(START, START + 61_000)])
        ended = {**bash, "end": START + 50_000, "status": "exit 0"}
        log = {"kind": "log", "at": START + 30_000, "execution": "x-1", "event": "late", "level": "info", "fields": {}}
        later = self.settle(summarizer, run_of([start, bash, log, ended, event, words], running=True))
        self.assertEqual(later["stories"], first["stories"])
        self.assertEqual(len(self.calls), 1)

    def test_a_window_is_not_ready_until_its_records_have_had_time_to_land(self) -> None:
        moments = [{"kind": "event", "at": START + 1, "text": "go"}, {"kind": "words", "at": START + 70_000, "text": "ok", "thinking": ""}, {"kind": "event", "at": START + 80_000, "text": "chat"}]
        summarizer = self.summarizer(None)
        self.now = START + 80_000
        self.assertEqual(summarizer.view(run_of(moments, running=True))["pending"], 0)
        self.now = START + 80_000 + summaries.SETTLE_MS
        self.assertEqual(summarizer.view(run_of(moments, running=True))["pending"], 1)

    def test_pages_asking_at_once_never_repeat_a_request(self) -> None:
        run_dir, eval_dir = make_bash_run(self.root)
        run = records.read_run(run_dir, eval_dir)
        release = threading.Event()

        def slow(body: dict) -> summaries.Reply:
            release.wait()
            return usable(body)

        summarizer = self.summarizer(self.asking(slow))
        pages = [threading.Thread(target=lambda: [summarizer.view(run) for _ in range(200)]) for _ in range(4)]
        for page in pages:
            page.start()
        time.sleep(0.05)
        release.set()
        for page in pages:
            page.join()
        view = self.settle(summarizer, run)
        self.assertEqual((len(self.calls), len(set(self.calls)), view["spend"]["calls"], view["pending"]), (2, 2, 2, 0))

    def test_unusable_replies_count_their_tokens_and_a_reply_without_usage_counts_none(self) -> None:
        run_dir, eval_dir = make_bash_run(self.root)
        run = records.read_run(run_dir, eval_dir)
        view = self.settle(self.summarizer(self.asking(lambda body: {"output": "{not json", "inputTokens": 50, "outputTokens": 5})), run)
        self.assertEqual((view["spend"], view["calls"]), ({"calls": 1, "inputTokens": 50, "outputTokens": 5}, []))
        self.assertIn("unusable answer", view["error"] or "")
        cache = json.loads((self.root / "summaries" / f"{run['id']}.json").read_text())
        self.assertEqual(cache["answers"], {})
        (self.root / "summaries" / f"{run['id']}.json").unlink()
        view = self.settle(self.summarizer(self.asking(lambda body: {"output": None, "inputTokens": None, "outputTokens": None})), run)
        self.assertEqual((view["spend"]["calls"], view["spend"]["inputTokens"], view["spend"]["outputTokens"]), (1, 0, 0))

    def test_failed_calls_count_no_tokens_and_wait_30_s_2_min_and_10_min_then_stop_until_something_new_is_asked_for(self) -> None:
        run_dir, eval_dir = make_bash_run(self.root)
        run = records.read_run(run_dir, eval_dir)

        def refuse(body: dict) -> summaries.Reply:
            raise OSError("429 Too Many Requests")

        summarizer = self.summarizer(self.asking(refuse))
        asked = []
        for wait_ms in (0, 29_000, 1_000, 120_000, 600_000, 3_600_000):
            self.now += wait_ms
            view = summarizer.view(run)
            time.sleep(0.05)
            asked.append(len(self.calls))
        self.assertEqual(asked, [1, 1, 2, 3, 4, 4])
        self.assertEqual((view["state"], view["error"], view["spend"]["inputTokens"]), ("on", "OSError: 429 Too Many Requests", 0))
        written = next(m for m in run["moments"] if m.get("id") == "p1.2")
        later = {**run, "moments": [*run["moments"], {**written, "id": "p9.1", "args": {"path": "other.txt", "content": "five\nsix\nseven\neight"}}]}
        summarizer.view(later)
        time.sleep(0.05)
        self.assertEqual(len(self.calls), 5)

    def test_without_an_endpoint_summaries_are_off(self) -> None:
        run_dir, eval_dir = make_bash_run(self.root)
        view = self.summarizer(None).view(records.read_run(run_dir, eval_dir))
        self.assertEqual((view["state"], view["pending"]), ("off", 2))

    def test_requests_are_strict_structured_output_with_thinking_off_and_no_evaluator_data(self) -> None:
        run_dir, eval_dir = make_bash_run(self.root)
        bodies: list[dict] = []
        summarizer = self.summarizer(lambda body: bodies.append(copy.deepcopy(body)) or usable(body))
        self.settle(summarizer, records.read_run(run_dir, eval_dir))
        for body in bodies:
            self.assertEqual((body["model"], body["reasoning"], body["text"]["format"]["strict"]), ("gpt-6-luna", {"effort": "none"}, True))
            self.assertNotIn("milestone", json.dumps(body).lower())


if __name__ == "__main__":
    unittest.main()
