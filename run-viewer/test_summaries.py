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


def random_moments(rng: random.Random) -> list[dict]:
    """A run's activity: model turns that call tools, some running bash commands, and user messages or events, at random gaps."""
    moments: list[dict] = []
    at = START + rng.randint(0, 5_000)
    for _ in range(rng.randint(0, 80)):
        at += rng.choice([200, 2_000, 9_000, 40_000, 200_000])
        moments.append({"kind": "turn", "at": at - 1_000, "end": at, "model": None, "tokens": {}, "cost": 0, "error": None})
        moments.append({"kind": "words", "at": at, "text": "next", "thinking": ""})
        for i in range(rng.randint(0, 3)):
            end = at + rng.randint(1, 5_000)
            moments.append({"kind": "tool", "at": at, "end": end, "name": "bash", "args": {"command": f"bun run {i}.ts"}, "ok": True, "result": "exit code 0"})
            if rng.random() < 0.3:
                moments.append({"kind": "bash", "at": at + 1, "end": end, "id": len(moments), "command": "x", "mode": "waited", "span": "s", "status": "exit 0", "tail": "", "output": None})
        if rng.random() < 0.2:
            moments.append({"kind": "user", "at": at + 6_000, "text": "lamo_b was slain by a zombie"})
            at += 6_000
    return sorted(moments, key=lambda m: m["at"])


def run_of(moments: list[dict], running: bool) -> records.Run:
    last = max([m.get("end") or m["at"] for m in moments], default=START)
    return {"id": "r", "startedAt": START, "endedAt": None if running else last + 1_000, "status": "running" if running else "finished", "objective": None,
            "model": None, "set": None, "frameSize": None, "evaluator": None, "moments": moments}


def recorded_by(moments: list[dict], now: int) -> list[dict]:
    """What a live run's records hold at `now`: the conversation up to then, a tool call once its result came back."""
    return [m for m in moments if (m["end"] if m["kind"] in {"tool", "turn"} else m["at"]) <= now]


def windows(run: records.Run) -> list[summaries.Window]:
    line = summaries.timeline(run)
    return summaries.intent_windows(line) + summaries.story_windows(line)


class WindowTest(unittest.TestCase):
    def test_a_window_ready_while_the_run_is_live_is_the_same_window_once_it_has_grown_or_ended(self) -> None:
        for seed in range(CASES):
            rng = random.Random(seed)
            moments = random_moments(rng)
            if not moments:
                continue
            now = rng.randint(START, moments[-1]["at"] + 10_000)
            early = windows(run_of(recorded_by(moments, now), running=True))
            later = set(windows(run_of(moments, running=rng.random() < 0.5)))
            self.assertLessEqual(set(early), later, f"seed {seed}")

    def test_an_intent_line_covers_ten_tool_calls_and_thirty_seconds_and_a_finished_run_leaves_no_call_out(self) -> None:
        for seed in range(CASES):
            run = run_of(random_moments(random.Random(seed)), running=False)
            line = summaries.timeline(run)
            found = summaries.intent_windows(line)
            calls = [e.at for e in line.entries if e.call]
            self.assertEqual([w.start for w in found], [START, *[w.end for w in found]][: len(found)])
            for window in found[:-1]:
                self.assertGreaterEqual(len([at for at in calls if window.start < at <= window.end]), summaries.INTENT_CALLS)
                self.assertGreaterEqual(window.end - window.start, summaries.INTENT_MS)
            self.assertTrue(all(found and at <= found[-1].end for at in calls), f"seed {seed}")

    def test_story_paragraphs_come_at_most_once_a_minute_at_least_every_three_minutes_of_activity_and_never_for_idle_time(self) -> None:
        for seed in range(CASES):
            run = run_of(random_moments(random.Random(seed)), running=False)
            line = summaries.timeline(run)
            found = summaries.story_windows(line)
            for previous, window in zip([None, *found], found):
                inside = [e.at for e in line.entries if window.start < e.at <= window.end]
                self.assertTrue(inside, f"seed {seed}: a paragraph for idle time")
                self.assertLessEqual(window.end - inside[0], summaries.STORY_MAX_MS)
                if previous is not None and window is not found[-1]:
                    self.assertGreaterEqual(window.end - previous.end, summaries.STORY_MIN_MS)


def answer(body: dict) -> summaries.Answer:
    kind = body["text"]["format"]["name"]
    reply = {"paragraph": "It walked to a tree."} if kind == "story" else {"intent": "Walks to the tree.", "files": [{"path": "note.txt", "intent": "A note."}, {"path": "invented.ts", "intent": "x"}]}
    return {"answer": reply, "inputTokens": 100, "outputTokens": 10}


class SummarizerTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.run_dir, self.eval_dir = make_bash_run(self.root)
        self.run = records.read_run(self.run_dir, self.eval_dir)
        self.calls: list[dict] = []
        self.lock = threading.Lock()

    def asking(self, reply=answer) -> summaries.Ask:
        def ask(body: dict) -> summaries.Answer:
            with self.lock:
                self.calls.append(body)
            return reply(body)

        return ask

    def settle(self, summarizer: summaries.Summarizer) -> summaries.Summaries:
        deadline = time.monotonic() + 10
        while (view := summarizer.view(self.run))["pending"] and view["state"] == "on" and not view["error"] and time.monotonic() < deadline:
            time.sleep(0.02)
        return view

    def files_in(self, path: Path) -> set[Path]:
        return {p for p in path.rglob("*")}

    def test_summaries_are_cached_outside_the_run_and_never_asked_for_twice(self) -> None:
        before = self.files_in(self.run_dir)
        view = self.settle(summaries.Summarizer(self.root / "summaries", self.asking(), 10_000))
        self.assertEqual(([s["text"] for s in view["intents"]], [s["text"] for s in view["stories"]]), (["Walks to the tree."], ["It walked to a tree."]))
        self.assertEqual(view["spend"], {"calls": 2, "inputTokens": 200, "outputTokens": 20})
        self.assertEqual(view["intents"][0]["files"], [{"path": "note.txt", "intent": "A note."}])
        self.assertEqual((view["intents"][0]["links"]["bash"], view["intents"][0]["links"]["files"]), ([1, 2], ["note.txt"]))
        self.assertEqual(self.files_in(self.run_dir), before)
        self.assertEqual(list((self.root / "summaries").iterdir()), [self.root / "summaries" / f"{self.run['id']}.json"])
        again = summaries.Summarizer(self.root / "summaries", self.asking(), 10_000).view(self.run)
        self.assertEqual((len(self.calls), again["pending"], again["intents"]), (2, 0, view["intents"]))

    def test_no_call_starts_that_could_take_the_run_past_its_token_cap(self) -> None:
        view = summaries.Summarizer(self.root / "summaries", self.asking(), 500).view(self.run)
        time.sleep(0.1)
        self.assertEqual((view["state"], view["pending"], self.calls), ("capped", 2, []))

    def test_a_failed_call_is_reported_and_nothing_is_cached(self) -> None:
        def refuse(body: dict) -> summaries.Answer:
            raise OSError("the endpoint is down")

        view = self.settle(summaries.Summarizer(self.root / "summaries", self.asking(refuse), 10_000))
        self.assertEqual(view["error"], "OSError: The endpoint is down")
        self.assertFalse((self.root / "summaries").exists())

    def test_without_an_endpoint_summaries_are_off(self) -> None:
        view = summaries.Summarizer(self.root / "summaries", None, 10_000).view(self.run)
        self.assertEqual((view["state"], view["pending"]), ("off", 2))

    def test_requests_are_strict_structured_output_with_thinking_off_and_no_evaluator_data(self) -> None:
        self.settle(summaries.Summarizer(self.root / "summaries", self.asking(), 10_000))
        for body in self.calls:
            self.assertEqual((body["model"], body["reasoning"], body["text"]["format"]["strict"]), ("gpt-6-luna", {"effort": "none"}, True))
            self.assertNotIn("milestone", json.dumps(body).lower())


if __name__ == "__main__":
    unittest.main()
