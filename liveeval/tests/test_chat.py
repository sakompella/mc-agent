import json
import os
import random
import sys
import tempfile
import textwrap
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest import mock

from liveeval import chat

BOOT = "mod-1"
BOT = "tb_alpha"


def arrival(seq: int, sender: str | None, text: str, own: bool = False) -> dict:
    return {"t": "2026-10-16T00:00:00.000Z", "kind": "chat", "event": {"kind": "chat", "arrival": {"boot": BOOT, "seq": seq, "sender": sender, "own": own, "text": text}}}


def delivered(seq: int) -> dict:
    return {"t": "2026-10-16T00:00:00.000Z", "kind": "chat-delivered", "event": {"kind": "chat-delivered", "boot": BOOT, "seq": seq}}


def journal_of(texts: list[str]) -> list[dict]:
    """What a faithful agent journals for texts sent by the bot in this order: one arrival and one delivery each."""
    return [entry for seq, text in enumerate(texts, start=1) for entry in (arrival(seq, BOT, text), delivered(seq))]


def statuses(result: dict) -> list[str]:
    return [m["status"] for m in result["messages"]]


class CheckDelivery(unittest.TestCase):
    def test_every_message_arriving_and_delivered_once_is_ok(self):
        result = chat.check_delivery(["hi", "there"], journal_of(["hi", "there"]), BOT)
        self.assertEqual(statuses(result), ["ok", "ok"])
        self.assertEqual([(m["boot"], m["seq"], m["arrivals"], m["deliveries"]) for m in result["messages"]], [(BOOT, 1, 1, 1), (BOOT, 2, 1, 1)])
        self.assertEqual((result["misses"], result["duplicates"]), ([], []))

    def test_a_message_that_never_arrived_is_a_miss(self):
        result = chat.check_delivery(["hi", "there"], journal_of(["hi"]), BOT)
        self.assertEqual(statuses(result), ["ok", "miss"])
        self.assertEqual([m["text"] for m in result["misses"]], ["there"])

    def test_a_message_that_arrived_but_was_not_delivered_is_a_miss(self):
        result = chat.check_delivery(["hi"], [arrival(1, BOT, "hi")], BOT)
        self.assertEqual(statuses(result), ["miss"])
        self.assertEqual((result["messages"][0]["seq"], result["messages"][0]["deliveries"]), (1, 0))

    def test_a_second_delivery_of_one_arrival_is_a_duplicate(self):
        result = chat.check_delivery(["hi"], [*journal_of(["hi"]), delivered(1)], BOT)
        self.assertEqual(statuses(result), ["duplicate"])
        self.assertEqual(result["messages"][0]["deliveries"], 2)

    def test_a_second_arrival_with_the_same_boot_and_number_is_a_duplicate(self):
        result = chat.check_delivery(["hi"], [*journal_of(["hi"]), arrival(1, BOT, "hi")], BOT)
        self.assertEqual(statuses(result), ["duplicate"])
        self.assertEqual(result["messages"][0]["arrivals"], 2)

    def test_identical_texts_sent_twice_and_delivered_twice_pass(self):
        result = chat.check_delivery(["ping", "ping"], journal_of(["ping", "ping"]), BOT)
        self.assertEqual(statuses(result), ["ok", "ok"])
        self.assertEqual([m["seq"] for m in result["messages"]], [1, 2])

    def test_identical_texts_sent_twice_and_delivered_once_are_one_miss(self):
        result = chat.check_delivery(["ping", "ping"], journal_of(["ping"]), BOT)
        self.assertEqual(statuses(result), ["ok", "miss"])

    def test_more_arrivals_of_a_text_than_sends_are_unexpected_not_duplicates(self):
        result = chat.check_delivery(["ping"], journal_of(["ping", "ping"]), BOT)
        self.assertEqual(statuses(result), ["ok", "unexpected"])
        self.assertEqual((len(result["duplicates"]), len(result["unexpected"])), (0, 1))

    def test_system_lines_own_echoes_and_other_players_are_listed_and_not_counted(self):
        journal = [arrival(1, None, "tb_alpha joined the game"), delivered(1), arrival(2, "lamo", "hi", own=True), arrival(3, "someone", "hi"), delivered(3)]
        journal += [arrival(4, BOT, "hi"), delivered(4), arrival(5, None, "tb_alpha left the game")]
        result = chat.check_delivery(["hi"], journal, BOT)
        self.assertEqual(statuses(result), ["ok"])
        self.assertEqual([(a["seq"], a["deliveries"]) for a in result["other_arrivals"]], [(1, 1), (2, 0), (3, 1), (5, 0)])

    def test_random_scripts(self):
        rng = random.Random(8)
        for _ in range(200):
            sent = [rng.choice("abc") for _ in range(rng.randint(1, 8))]
            journal = journal_of(sent)
            self.assertEqual(set(statuses(chat.check_delivery(sent, journal, BOT))), {"ok"})
            deliveries = [i for i, e in enumerate(journal) if e["kind"] == "chat-delivered"]
            lost = rng.choice(deliveries)
            result = chat.check_delivery(sent, journal[:lost] + journal[lost + 1 :], BOT)
            self.assertEqual((len(result["misses"]), len(result["duplicates"])), (1, 0))
            result = chat.check_delivery(sent, [*journal, journal[lost]], BOT)
            self.assertEqual((len(result["misses"]), len(result["duplicates"])), (0, 1))


class Replies(unittest.TestCase):
    def test_a_chat_line_is_parsed_into_sender_and_text(self):
        self.assertEqual(chat.parse_chat_line("<lamo> hi <there> you"), ("lamo", "hi <there> you"))
        self.assertIsNone(chat.parse_chat_line("tb_alpha joined the game"))

    def test_lines_from_the_agent_are_kept_with_their_times_and_say_events_are_matched_to_them_once_each(self):
        bot_events = [
            {"t": "t1", "kind": "heard", "position": "chat", "text": "<lamo> pong"},
            {"t": "t2", "kind": "heard", "position": "chat", "text": "<tb_alpha> pong"},
            {"t": "t3", "kind": "heard", "position": "system", "text": "<lamo> pong"},
            {"t": "t4", "kind": "heard", "position": "chat", "text": "<lamo> pong"},
        ]
        says = [{"t": f"s{i}", "kind": "say", "event": {"kind": "say", "text": text}} for i, text in enumerate(["pong", "pong", "pong", "unheard"])]
        says.append({"t": "dup", "kind": "say", "text": "pong"})  # the plain log line beside the journal event
        result = chat.replies(bot_events, says, "lamo")
        self.assertEqual(result["heard_from_agent"], [{"t": "t1", "text": "pong"}, {"t": "t4", "text": "pong"}])
        self.assertEqual([(s["text"], s["heard"], s["heard_at"]) for s in result["said_by_agent"]], [("pong", True, "t1"), ("pong", True, "t4"), ("pong", False, None), ("unheard", False, None)])


class ReadJsonl(unittest.TestCase):
    def test_a_missing_file_is_empty_and_a_half_written_last_line_is_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "x.jsonl"
            self.assertEqual(chat.read_jsonl(path), [])
            path.write_text('{"a": 1}\n{"a": 2')
            self.assertEqual(chat.read_jsonl(path), [{"a": 1}])
            path.write_text('{"a": 1}\nnot json\n{"a": 2}\n')
            self.assertRaises(ValueError, chat.read_jsonl, path)


FAKE_AGENT = textwrap.dedent(
    """
    import json, os, sys, time
    from datetime import datetime, timezone
    from pathlib import Path

    run = Path(os.environ["LAMO_RUN_DIR"])
    seconds = float(sys.argv[sys.argv.index("--seconds") + 1])
    events, bot_events = run / "events.jsonl", run / "bot.jsonl"
    drop = os.environ.get("FAKE_DROP")

    def now():
        return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")

    def add(kind, **event):
        with events.open("a") as out:
            out.write(json.dumps({"t": now(), "kind": kind, "event": {"kind": kind, **event}}) + "\\n")

    def rows(path):
        lines = path.read_text().splitlines() if path.exists() else []
        return [json.loads(line) for line in lines if line.startswith("{")]

    def said():
        return [e["text"] for e in rows(bot_events) if e["kind"] == "said"]

    # The fake bot notes in each `said` whether this file exists, so the test can see which agent heard which message.
    running = run / "agent-running"
    running.write_text(str(os.getpid()))
    first_run = not events.exists()
    # Like the real agent, the first read of a run only marks where the run starts: what the bot said before it is never journaled.
    if first_run:
        time.sleep(float(os.environ.get("FAKE_START_DELAY", "0.6")))
        add("chat-start", boot="mod-1", after=len(said()))
    start = next(e["event"]["after"] for e in rows(events) if e["kind"] == "chat-start")
    add("boot", boot="agent-boot")
    if os.environ.get("FAKE_CORRUPT"):
        with events.open("a") as out:
            out.write("not json\\n")
    # Agent 1 ends after phase A's three messages and agent 2 after the last one, so neither ends by the clock while the script needs it.
    # Each stays up a while longer, so a script that talks on without waiting for the agent to end is seen talking to a running agent.
    until = 3 if first_run else 6
    linger_s = 1.0
    deadline = time.time() + seconds
    while time.time() < deadline:
        heard = said()
        journaled = sum(1 for e in rows(events) if e["kind"] == "chat")
        for seq, text in enumerate(heard[start + journaled :], start=journaled + 1):
            add("chat", arrival={"boot": "mod-1", "seq": seq, "sender": "tb_alpha", "own": False, "text": text})
            if text != drop:
                add("chat-delivered", boot="mod-1", seq=seq)
            if seq == 1:
                add("say", text="pong")
        if len(heard) >= until:
            deadline = min(deadline, time.time() + linger_s)
        time.sleep(0.05)
    running.unlink()
    print("outcome: time")
    if os.environ.get("FAKE_HANG"):
        time.sleep(60)
    """
)

FAKE_BOT = textwrap.dedent(
    """
    import json, os, sys
    from datetime import datetime, timezone

    events = sys.argv[sys.argv.index("--events") + 1]
    agent_running = os.path.join(os.path.dirname(events), "agent-running")

    def add(kind, **fields):
        t = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        with open(events, "a") as out:
            out.write(json.dumps({"t": t, "kind": kind, **fields}) + "\\n")

    add("joined", name="tb_alpha")
    said = 0
    for line in sys.stdin:
        line = line.rstrip("\\n")
        if line == "leave":
            break
        add("said", text=line.removeprefix("say "), agent_running=os.path.exists(agent_running))
        add("heard", position="chat", text="<tb_alpha> " + line.removeprefix("say "))
        said += 1
        if said == 1:
            add("heard", position="chat", text="<lamo> pong")
    add("ended", reason="quit")
    """
)


class FakeRcon:
    """A server's whitelist over RCON. `fail` makes the commands starting with it raise, like a dropped connection."""

    commands: list[str] = []
    names: set[str] = set()
    fail: str | None = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def command(self, text: str) -> str:
        FakeRcon.commands.append(text)
        if FakeRcon.fail and text.startswith(FakeRcon.fail):
            raise ConnectionError("RCON closed")
        verb, _, name = text.removeprefix("whitelist ").partition(" ")
        if verb == "add":
            FakeRcon.names.add(name)
        if verb == "remove":
            FakeRcon.names.discard(name)
        if verb == "list":
            return f"There are {len(FakeRcon.names)} whitelisted players: {', '.join(sorted(FakeRcon.names))}" if FakeRcon.names else "There are no whitelisted players"
        return ""


class RunChatTest(unittest.TestCase):
    """The whole script against a fake agent and a fake bot, with the waits cut to a fraction of a second and no game.
    The fake agent starts its chat late and, like the real one, never journals what was said before its chat-start."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        (self.dir / "agent.py").write_text(FAKE_AGENT)
        (self.dir / "bot.py").write_text(FAKE_BOT)
        FakeRcon.commands, FakeRcon.names, FakeRcon.fail = [], set(), None
        settings = {"SETTLE_S": 0.2, "REPLY_WAIT_S": 0.4, "IDENTICAL_GAP_S": 0.05, "DOWN_GAP_S": 0.05, "START_TIMEOUT_S": 10, "EXIT_GRACE_S": 5, "KILL_GRACE_S": 3, "LEAVE_WAIT_S": 2, "AGENT_SECONDS": (10, 10)}  # an upper bound: the fake agents end on what the bot said
        for name, value in settings.items():
            patcher = mock.patch.object(chat, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for patcher in (mock.patch.object(chat, "Rcon", FakeRcon), mock.patch.object(chat.run, "arena_lock", nullcontext), mock.patch.object(chat, "make_run_id", lambda: "run-1")):
            patcher.start()
            self.addCleanup(patcher.stop)

    def play(self, agent_cmd=None, **env):
        agent_cmd = agent_cmd or [sys.executable, str(self.dir / "agent.py")]
        with mock.patch.dict(os.environ, {"FAKE_START_DELAY": "0.8", **env}):
            return chat.run_chat_test(BOT, agent_cmd, [sys.executable, str(self.dir / "bot.py")], self.dir / "runs")

    def test_a_faithful_agent_passes_and_the_run_directory_holds_everything(self):
        result, run_dir = self.play()
        self.assertEqual((result["verdict"], result["problems"]), ("ok", []))
        self.assertEqual(statuses(result), ["ok"] * 6)
        self.assertEqual([m["text"] for m in result["messages"]][1:3], ["ping", "ping"])
        self.assertEqual([a["exit_code"] for a in result["agents"]], [0, 0])
        self.assertEqual([a["outcome"] for a in result["agents"]], ["time", "time"])
        self.assertEqual(result["heard_from_agent"][0]["text"], "pong")
        self.assertEqual([(s["text"], s["heard"]) for s in result["said_by_agent"]], [("pong", True)])
        self.assertEqual(json.loads((run_dir / "result.json").read_text()), result)
        for name in ("events.jsonl", "bot.jsonl", "init.txt", "agent-1.stdout.log", "agent-2.stderr.log", "bot.out.log", "result.json"):
            self.assertTrue((run_dir / name).exists(), name)
        self.assertEqual(FakeRcon.commands, ["whitelist list", f"whitelist add {BOT}", f"whitelist remove {BOT}"])

    def test_the_script_keeps_its_order_between_the_bot_and_the_two_agents(self):
        result, run_dir = self.play()
        journal = chat.read_jsonl(run_dir / "events.jsonl")
        timeline = chat.format_timeline(result["timeline"])
        self.assertEqual([e["kind"] for e in journal if e["kind"] in ("chat-start", "boot")], ["chat-start", "boot", "boot"], timeline)
        chat_start = next(e["t"] for e in journal if e["kind"] == "chat-start")
        second_boot = next(e["t"] for e in reversed(journal) if e["kind"] == "boot")
        bot_events = chat.read_jsonl(run_dir / "bot.jsonl")
        joined = next(e["t"] for e in bot_events if e["kind"] == "joined")
        said = [e for e in bot_events if e["kind"] == "said"]
        self.assertLess(chat_start, joined, f"the bot joined before the agent's chat-start\n{timeline}")
        expected = [True, True, True, False, False, True]  # phases A and C with an agent running, phase B with none
        for message, running in zip(said, expected, strict=True):
            self.assertLess(joined, message["t"], f"{message['text']!r} was said before the bot joined\n{timeline}")
            self.assertEqual(message["agent_running"], running, f"{message['text']!r} was said with{'out' if running else ''} an agent running\n{timeline}")
        self.assertLess(second_boot, said[5]["t"], f"{said[5]['text']!r} was said before agent 2 booted\n{timeline}")
        self.assertEqual([row["what"] for row in result["timeline"] if row["from"] == "script" and row["what"].startswith("phase")], ["phase A: agent 1 runs", "phase B: no agent runs", "phase C: agent 2 runs"], timeline)

    def test_a_bot_that_speaks_before_the_agents_chat_start_loses_that_message(self):
        really_waits = chat.wait_until
        skip_chat_start = lambda condition, timeout, what, process=None: None if "chat-start" in what else really_waits(condition, timeout, what, process)  # noqa: E731
        with mock.patch.object(chat, "wait_until", skip_chat_start):
            result, _ = self.play()
        self.assertEqual(result["verdict"], "failed")
        self.assertEqual([m["text"] for m in result["misses"]], [chat.script_messages(BOT, chat.run.PLAYER)[0]])

    def test_a_message_the_agent_never_delivers_fails_the_run(self):
        result, _ = self.play(FAKE_DROP=chat.WHILE_DOWN[1])
        self.assertEqual(result["verdict"], "failed")
        self.assertEqual([m["text"] for m in result["misses"]], [chat.WHILE_DOWN[1]])

    def test_an_agent_that_exits_before_it_starts_fails_the_run_and_the_whitelist_is_still_cleared(self):
        result, run_dir = self.play(agent_cmd=[sys.executable, "-c", "import sys; sys.exit(3)"])
        self.assertEqual(result["verdict"], "failed")
        self.assertIn("chat-start", result["problems"][0])
        self.assertEqual(FakeRcon.commands[-1], f"whitelist remove {BOT}")
        self.assertTrue((run_dir / "result.json").exists())

    def test_a_name_that_was_whitelisted_before_the_test_is_left_on_the_whitelist(self):
        FakeRcon.names = {BOT, "someone"}
        result, _ = self.play()
        self.assertEqual(result["verdict"], "ok")
        self.assertEqual(FakeRcon.commands, ["whitelist list"])
        self.assertEqual(FakeRcon.names, {BOT, "someone"})

    def test_a_name_the_test_added_is_removed_again(self):
        FakeRcon.names = {"someone"}
        self.play()
        self.assertEqual(FakeRcon.names, {"someone"})

    def test_a_failing_cleanup_is_a_problem_and_the_result_is_still_written(self):
        FakeRcon.fail = "whitelist remove"
        result, run_dir = self.play()
        self.assertEqual(result["verdict"], "failed")
        self.assertTrue(any("whitelist remove failed" in problem for problem in result["problems"]))
        self.assertEqual(statuses(result), ["ok"] * 6)
        self.assertEqual(json.loads((run_dir / "result.json").read_text())["verdict"], "failed")

    def test_an_agent_that_does_not_exit_in_time_is_stopped_and_fails_the_run(self):
        with mock.patch.object(chat, "EXIT_GRACE_S", 0.3), mock.patch.object(chat, "AGENT_SECONDS", (1.5, 1.5)):
            result, _ = self.play(FAKE_HANG="1")
        self.assertEqual(result["verdict"], "failed")
        self.assertTrue(all(a["terminated"] for a in result["agents"]))
        self.assertTrue(any("did not exit within" in problem for problem in result["problems"]))
        self.assertEqual(statuses(result), ["ok"] * 6)

    def test_a_journal_that_cannot_be_read_still_leaves_a_failed_result(self):
        result, run_dir = self.play(FAKE_CORRUPT="1")
        self.assertEqual(result["verdict"], "failed")
        self.assertTrue(any("JSONDecodeError" in problem for problem in result["problems"]))
        self.assertTrue(any("could not be read" in problem for problem in result["problems"]))
        self.assertEqual(json.loads((run_dir / "result.json").read_text())["verdict"], "failed")
        self.assertEqual(FakeRcon.commands[-1], f"whitelist remove {BOT}")


class Evaluate(unittest.TestCase):
    def test_chat_gaps_are_listed_and_not_judged(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp)
            gap = {"kind": "chat-gap", "boot": "mod-2", "after": 3, "lost": None}
            (run_dir / "events.jsonl").write_text(json.dumps({"t": "t", "kind": "chat-gap", "event": gap}) + "\n")
            sent = chat.script_messages(BOT, "lamo")
            bot_events = [{"t": "t", "kind": "joined"}, *({"t": "t", "kind": "said", "text": text} for text in sent)]
            (run_dir / "bot.jsonl").write_text("".join(json.dumps(e) + "\n" for e in bot_events))
            result = chat.evaluate(run_dir, BOT, "lamo", [], [])
        self.assertEqual(result["gaps"], [gap])
        self.assertEqual(result["problems"], [])
        self.assertEqual(len(result["misses"]), 6)


class WhitelistReply(unittest.TestCase):
    def test_names_are_read_from_the_reply_to_whitelist_list(self):
        self.assertEqual(chat.whitelisted("There are 2 whitelisted players: tb_alpha, Steve"), ["tb_alpha", "Steve"])
        self.assertEqual(chat.whitelisted("There are no whitelisted players"), [])


if __name__ == "__main__":
    unittest.main()
