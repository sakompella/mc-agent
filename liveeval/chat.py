"""Live chat test: a test bot talks to the agent in the real game, and the run is checked for every message reaching the agent once.

    python -m liveeval chat [--name tb_alpha]

The bot (`testbots/src/chat-driver.ts`) is driven from here through stdin, so this script decides when each message goes out relative to the
agent's restart. The agent runs in session mode twice into one run directory (ADR-0033: once per run across restarts):

    A  agent 1 is running: a greeting, then "ping" twice back to back, each followed by a wait for replies
    B  agent 1 has ended: two messages arrive while no agent runs
    C  agent 2 starts in the same run directory: a last message, a wait for replies, the bot leaves

Each message the bot sent must be one `chat` arrival and one `chat-delivered` in the agent's events log. The run directory
(`logs/runs/<run-id>/`) is kept and holds the agent's files, `bot.jsonl` (the bot's events), the process output and `result.json`.
Nothing here reaches a model: the agent only sees the game.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable, Sequence
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path

from liveeval import run
from liveeval.run import Rcon, RunFailed

DEFAULT_BOT = "tb_alpha"
BOT_COMMAND = ["bun", "run", "src/chat-driver.ts"]  # run from testbots/
OPENING = "Look around and do what you like."
AGENT_SECONDS = (75, 55)  # agent 1 outlasts phase A, agent 2 outlasts the last wait
SETTLE_S = 8  # after the bot joins or the agent boots, so the first message is not the first thing it sees
REPLY_WAIT_S = 20
IDENTICAL_GAP_S = 1
DOWN_GAP_S = 3
START_TIMEOUT_S = 60  # for the agent's chat-start or boot and for the bot to join
SAY_TIMEOUT_S = 10
EXIT_GRACE_S = 30  # past --seconds, before the agent is told to stop
KILL_GRACE_S = 15
LEAVE_WAIT_S = 5  # for the bot to leave on its own once its input ends

GREETING = "hi {agent}, {bot} here. what can you see right now?"
PING = "ping"
WHILE_DOWN = ("message 4", "message 5, are you there?")
LAST = "message 6, last one. bye"


def utc_now() -> str:
    """Like the times the bot and the agent write: UTC, milliseconds, a Z, so the strings compare in time order."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read_jsonl(path: Path) -> list[dict]:
    """The lines of a file another process is still appending to: a missing file is empty and a half-written last line is skipped."""
    if not path.exists():
        return []
    lines = path.read_bytes().decode(errors="replace").splitlines()
    rows = []
    for i, line in enumerate(lines):
        try:
            rows.append(json.loads(line))
        except ValueError:
            if i < len(lines) - 1:
                raise
    return rows


def sent_texts(bot_events: list[dict]) -> list[str]:
    return [e["text"] for e in bot_events if e["kind"] == "said"]


def check_delivery(sent: list[str], journal: list[dict], bot: str) -> dict:
    """Matches what the bot sent against the agent's journal. A message is its text and its place among identical texts: the nth "ping" sent
    is the nth "ping" arrival from the bot. It is ok with one arrival and one delivery of that (boot, seq), a miss with no delivery, and
    a duplicate with a second arrival or delivery of it. An arrival of the bot's text beyond the number of sends is unexpected.
    Arrivals from anyone else, system lines and own echoes are listed in `other_arrivals` and never counted against the bot's messages."""
    arrivals = [e["event"]["arrival"] for e in journal if e.get("kind") == "chat"]
    delivered = Counter((e["event"]["boot"], e["event"]["seq"]) for e in journal if e.get("kind") == "chat-delivered")
    arrival_counts = Counter((a["boot"], a["seq"]) for a in arrivals)
    from_bot = [a for a in arrivals if a["sender"] == bot and not a["own"]]
    keys_by_text: dict[str, list[tuple[str, int]]] = {}
    for a in from_bot:
        keys = keys_by_text.setdefault(a["text"], [])
        if (a["boot"], a["seq"]) not in keys:
            keys.append((a["boot"], a["seq"]))

    def row(text: str, key: tuple[str, int] | None, extra: bool) -> dict:
        if key is None:
            return {"text": text, "boot": None, "seq": None, "arrivals": 0, "deliveries": 0, "status": "miss"}
        arrived, got = arrival_counts[key], delivered[key]
        if extra:
            status = "unexpected"
        elif got == 0:
            status = "miss"
        else:
            status = "duplicate" if arrived > 1 or got > 1 else "ok"
        return {"text": text, "boot": key[0], "seq": key[1], "arrivals": arrived, "deliveries": got, "status": status}

    sent_so_far: Counter[str] = Counter()
    messages = []
    for text in sent:
        keys = keys_by_text.get(text, [])
        nth = sent_so_far[text]
        sent_so_far[text] += 1
        messages.append(row(text, keys[nth] if nth < len(keys) else None, False))
    for text, keys in keys_by_text.items():
        messages += [row(text, key, True) for key in keys[sent_so_far[text] :]]
    sent_keys = {(m["boot"], m["seq"]) for m in messages}
    other, seen = [], set()
    for a in arrivals:
        key = (a["boot"], a["seq"])
        if key not in sent_keys and key not in seen:
            seen.add(key)
            other.append({**a, "deliveries": delivered[key]})
    return {
        "messages": messages,
        "misses": [m for m in messages if m["status"] == "miss"],
        "duplicates": [m for m in messages if m["status"] == "duplicate"],
        "unexpected": [m for m in messages if m["status"] == "unexpected"],
        "other_arrivals": other,
    }


def parse_chat_line(text: str) -> tuple[str, str] | None:
    """A player's chat line as the bot hears it, `<name> message`. Anything else (a system line) has no sender."""
    match = re.fullmatch(r"<([^>\s]+)> (.*)", text, re.DOTALL)
    return (match[1], match[2]) if match else None


def replies(bot_events: list[dict], journal: list[dict], agent: str) -> dict:
    """What the agent said, from its journal, and what the bot heard from it. A `say` is heard when the bot hears a line from the agent
    with the same text, each heard line used once. Not hearing one is not a failure: a message said before the bot joined cannot be heard."""
    heard = [
        {"t": e["t"], "text": parsed[1]}
        for e in bot_events
        if e["kind"] == "heard" and e["position"] == "chat" and (parsed := parse_chat_line(e["text"])) and parsed[0] == agent
    ]
    unused = list(heard)
    said = []
    for e in journal:
        if e.get("kind") != "say" or "event" not in e:
            continue
        text = e["event"]["text"]
        match = next((h for h in unused if h["text"] == text), None)
        if match:
            unused.remove(match)
        said.append({"text": text, "said_at": e["t"], "heard": match is not None, "heard_at": match["t"] if match else None})
    return {"heard_from_agent": heard, "said_by_agent": said}


JOURNAL_TIMELINE_KINDS = ("chat-start", "boot", "chat", "chat-delivered", "say", "chat-gap")


def timeline(script: list[dict], journal: list[dict], bot_events: list[dict]) -> list[dict]:
    """What the script did, what the agent journaled about chat and what the bot did, in one list in time order, to read a run by."""
    rows = [{"t": e["t"], "from": "script", **{k: v for k, v in e.items() if k != "t"}} for e in script]
    rows += [{"t": e["t"], "from": "agent", "what": e["kind"], **{k: v for k, v in e["event"].items() if k not in ("kind", "id", "at")}} for e in journal if e.get("kind") in JOURNAL_TIMELINE_KINDS and "event" in e]
    rows += [{"t": e["t"], "from": "bot", "what": e["kind"], **{k: v for k, v in e.items() if k not in ("t", "kind")}} for e in bot_events]
    return sorted(rows, key=lambda row: row["t"])


def format_timeline(rows: list[dict]) -> str:
    """One line per row: `<t>  <from>  <what>  <the rest as JSON>`."""
    lines = []
    for row in rows:
        rest = {k: v for k, v in row.items() if k not in ("t", "from", "what")}
        lines.append(f"{row['t']}  {row['from']:<6}  {row['what']}  {json.dumps(rest) if rest else ''}".rstrip())
    return "\n".join(lines)


def evaluate(run_dir: Path, bot: str, agent: str, problems: list[str], agents: list[dict]) -> dict:
    """The result of a finished (or broken) run, read from the files in its directory. Any problem, miss, duplicate or unexpected arrival fails it.
    Gaps (the agent's `chat-gap` events) are listed and not judged: a game restart or an overfull mod buffer explains misses, it does not cause them."""
    bot_events, journal = read_jsonl(run_dir / "bot.jsonl"), read_jsonl(run_dir / "events.jsonl")
    sent = sent_texts(bot_events)
    problems = list(problems)
    if not any(e["kind"] == "joined" for e in bot_events):
        problems.append("the bot did not join")
    if len(sent) != len(script_messages(bot, agent)):
        problems.append(f"the bot sent {len(sent)} of {len(script_messages(bot, agent))} messages")
    problems += [f"bot {e['kind']}: {e.get('reason') or e.get('message')}" for e in bot_events if e["kind"] in ("kicked", "error")]
    problems += [f"agent {a['n']} did not exit within --seconds + {EXIT_GRACE_S} s and was stopped" for a in agents if a["terminated"]]
    problems += [f"agent {a['n']} exited with {a['exit_code']}" for a in agents if a["exit_code"] not in (0, None) and not a["terminated"]]
    delivery = check_delivery(sent, journal, bot)
    gaps = [e["event"] for e in journal if e.get("kind") == "chat-gap"]
    failed = problems or delivery["misses"] or delivery["duplicates"] or delivery["unexpected"]
    events = timeline(read_jsonl(run_dir / "script.jsonl"), journal, bot_events)
    return {"verdict": "failed" if failed else "ok", "problems": problems, **delivery, **replies(bot_events, journal, agent), "gaps": gaps, "agents": agents, "timeline": events}


def script_messages(bot: str, agent: str) -> list[str]:
    return [GREETING.format(agent=agent, bot=bot), PING, PING, *WHILE_DOWN, LAST]


def wait_until(condition: Callable[[], bool], timeout_s: float, what: str, process: subprocess.Popen | None = None) -> None:
    deadline = time.monotonic() + timeout_s
    while not condition():
        if process is not None and process.poll() is not None:
            raise RunFailed(f"{what}: the process exited with {process.returncode} first")
        if time.monotonic() > deadline:
            raise RunFailed(f"{what} did not happen within {timeout_s:g} s")
        time.sleep(0.2)


class ChatRun:
    """The processes of one chat test. `close` stops whatever still runs, so a failed run never leaves a bot in the game."""

    def __init__(self, run_dir: Path, bot: str, agent_cmd: list[str], bot_cmd: list[str]):
        self.run_dir, self.bot_name, self.agent_cmd, self.bot_cmd = run_dir, bot, agent_cmd, bot_cmd
        self.events, self.bot_events = run_dir / "events.jsonl", run_dir / "bot.jsonl"
        self.running: list[subprocess.Popen] = []
        self.agents: list[dict] = []
        self.bot: subprocess.Popen | None = None

    def note(self, what: str, **fields) -> None:
        """One line of `script.jsonl`, written as it happens, so even a run that breaks off shows how far the script got."""
        with (self.run_dir / "script.jsonl").open("a") as out:
            out.write(json.dumps({"t": utc_now(), "what": what, **fields}) + "\n")

    def count(self, kind: str) -> int:
        return sum(e.get("kind") == kind for e in read_jsonl(self.events))

    def said(self) -> int:
        return len(sent_texts(read_jsonl(self.bot_events)))

    def start_agent(self, seconds: float) -> subprocess.Popen:
        n = len(self.agents) + 1
        (self.run_dir / "init.txt").write_text(OPENING)
        args = ["--session", "--init", str(self.run_dir / "init.txt"), "--seconds", str(seconds), "--mode", "careful", "--movement", "haiku"]
        context = {"label": "chat", "scenario": "chat", "bot": self.bot_name}
        started = utc_now()
        with (self.run_dir / f"agent-{n}.stdout.log").open("w") as out, (self.run_dir / f"agent-{n}.stderr.log").open("w") as err:
            agent = subprocess.Popen([*self.agent_cmd, *args], stdout=out, stderr=err, text=True, cwd=run.ROOT, env=run.run_dir_env(self.run_dir, context))
        self.running.append(agent)
        self.agents.append({"n": n, "seconds": seconds, "started": started, "ended": None, "exit_code": None, "terminated": False, "outcome": None})
        self.note(f"agent {n} started", pid=agent.pid, seconds=seconds)
        return agent

    def finish_agent(self, agent: subprocess.Popen) -> None:
        """Waits for the agent to run out its --seconds. One that does not exit in time is told to stop, then killed, and the run says so."""
        info = self.agents[-1]
        try:
            agent.wait(info["seconds"] + EXIT_GRACE_S)
        except subprocess.TimeoutExpired:
            info["terminated"] = True
            stop(agent)
        info["ended"], info["exit_code"] = utc_now(), agent.returncode
        self.note(f"agent {info['n']} ended", exit_code=agent.returncode, terminated=info["terminated"])
        outcomes = [line for line in (self.run_dir / f"agent-{info['n']}.stdout.log").read_text().splitlines() if line.startswith("outcome: ")]
        info["outcome"] = outcomes[-1].removeprefix("outcome: ") if outcomes else None
        self.running.remove(agent)

    def start_bot(self) -> None:
        with (self.run_dir / "bot.out.log").open("w") as out:
            self.bot = subprocess.Popen(
                [*self.bot_cmd, "--name", self.bot_name, "--events", str(self.bot_events)],
                stdin=subprocess.PIPE, stdout=out, stderr=subprocess.STDOUT, text=True, cwd=run.ROOT / "testbots",
            )
        self.running.append(self.bot)
        wait_until(lambda: any(e["kind"] == "joined" for e in read_jsonl(self.bot_events)), START_TIMEOUT_S, "the bot joining", self.bot)

    def send(self, line: str) -> subprocess.Popen:
        if self.bot is None or self.bot.stdin is None:
            raise RunFailed("the bot is not running")
        self.bot.stdin.write(f"{line}\n")
        self.bot.stdin.flush()
        return self.bot

    def say(self, text: str) -> None:
        before = self.said()
        self.note("bot told to say", text=text)
        bot = self.send(f"say {text}")
        wait_until(lambda: self.said() > before, SAY_TIMEOUT_S, f"the bot saying {text!r}", bot)

    def leave(self) -> None:
        self.note("bot told to leave")
        bot = self.send("leave")
        if bot.stdin:
            bot.stdin.close()
        try:
            bot.wait(KILL_GRACE_S)
        except subprocess.TimeoutExpired:
            stop(bot)
        self.running.remove(bot)

    def close(self) -> None:
        """Ends the bot by closing its input, which makes it leave, and stops whatever is still running."""
        if self.bot in self.running and self.bot.stdin:
            with suppress(OSError):
                self.bot.stdin.close()
            with suppress(subprocess.TimeoutExpired):
                self.bot.wait(LEAVE_WAIT_S)
        for process in self.running:
            stop(process)
        self.running.clear()


def stop(process: subprocess.Popen) -> None:
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(KILL_GRACE_S)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def play(chat: ChatRun) -> None:
    """The fixed script. A step that cannot happen raises RunFailed and the checks still run on what was recorded."""
    first, second = AGENT_SECONDS
    greeting, ping, ping_again, *down, last = script_messages(chat.bot_name, run.PLAYER)
    chat.note("phase A: agent 1 runs")
    agent = chat.start_agent(first)
    wait_until(lambda: chat.count("chat-start") >= 1, START_TIMEOUT_S, "the agent's chat-start", agent)
    chat.start_bot()
    time.sleep(SETTLE_S)
    chat.say(greeting)
    time.sleep(REPLY_WAIT_S)
    chat.say(ping)
    time.sleep(IDENTICAL_GAP_S)
    chat.say(ping_again)
    time.sleep(REPLY_WAIT_S)
    chat.finish_agent(agent)
    chat.note("phase B: no agent runs")
    for text in down:
        chat.say(text)
        time.sleep(DOWN_GAP_S)
    chat.note("phase C: agent 2 runs")
    agent = chat.start_agent(second)
    wait_until(lambda: chat.count("boot") >= 2, START_TIMEOUT_S, "the restarted agent's boot", agent)
    time.sleep(SETTLE_S)
    chat.say(last)
    time.sleep(REPLY_WAIT_S)
    chat.leave()
    chat.finish_agent(agent)


def make_run_id() -> str:
    return f"{time.strftime('%Y%m%d-%H%M%S')}-chat"


def summary(result: dict, run_dir: Path) -> str:
    messages = result["messages"]
    gaps = f", {len(result['gaps'])} chat gaps" if result["gaps"] else ""
    said, heard = result["said_by_agent"], result["heard_from_agent"]
    lines = [
        f"chat live test: {result['verdict']}",
        f"run directory: {run_dir}",
        f"messages: {len(messages)}, ok {sum(m['status'] == 'ok' for m in messages)}, missed {len(result['misses'])}, duplicated {len(result['duplicates'])}, unexpected {len(result['unexpected'])}",
        f"agent said {len(said)}, heard by the bot {sum(s['heard'] for s in said)}; the bot heard {len(heard)} lines from the agent{gaps}",
    ]
    return "\n".join([*lines, *(f"problem: {p}" for p in result["problems"])])


def whitelist(command: str) -> str:
    """One command on its own short RCON connection: the test runs minutes, and an idle connection could be gone by the cleanup."""
    with Rcon() as rcon:
        return rcon.command(command)


def whitelisted(reply: str) -> list[str]:
    """The names in the reply to `whitelist list`: "There are 2 whitelisted players: a, b" or "There are no whitelisted players"."""
    return [name.strip() for name in reply.partition(":")[2].split(",") if name.strip()]


def run_chat_test(bot: str = DEFAULT_BOT, agent_cmd: list[str] | None = None, bot_cmd: list[str] | None = None, runs_dir: Path | None = None) -> tuple[dict, Path]:
    """Holds the arena lock for the whole test and whitelists the bot unless it already is (and removes it only if this test added it).
    Plays the script and always writes `result.json`, listing any failure of the script, the whitelist or the files it reads as a problem."""
    run_dir = (runs_dir or run.RUNS_DIR) / make_run_id()
    run_dir.mkdir(parents=True)
    started = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    problems: list[str] = []
    chat = ChatRun(run_dir, bot, agent_cmd or run.DEFAULT_AGENT_CMD, bot_cmd or BOT_COMMAND)
    added = False
    with run.arena_lock():
        try:
            added = bot not in whitelisted(whitelist("whitelist list"))
            if added:
                whitelist(f"whitelist add {bot}")
            play(chat)
        except (RunFailed, OSError, ValueError) as error:
            problems.append(f"{type(error).__name__}: {error}" if isinstance(error, ValueError) else str(error))
        finally:
            chat.close()
            if added:
                try:
                    whitelist(f"whitelist remove {bot}")
                except OSError as error:
                    problems.append(f"whitelist remove failed, {bot} is still whitelisted: {error}")
    try:
        evaluated = evaluate(run_dir, bot, run.PLAYER, problems, chat.agents)
    except (ValueError, KeyError, TypeError) as error:
        unread = [*problems, f"the run's files could not be read: {type(error).__name__}: {error}"]
        evaluated = {"verdict": "failed", "problems": unread, "messages": [], "misses": [], "duplicates": [], "unexpected": [], "other_arrivals": [], "heard_from_agent": [], "said_by_agent": [], "gaps": [], "agents": chat.agents, "timeline": read_jsonl(run_dir / "script.jsonl")}
    result = {"bot": bot, "run_id": run_dir.name, "run_dir": str(run_dir), "started": started, **evaluated}
    (run_dir / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    return result, run_dir


def bot_name(text: str) -> str:
    if not re.fullmatch(r"tb_[A-Za-z0-9_]{1,13}", text):
        raise argparse.ArgumentTypeError("a bot name is tb_ and 1 to 13 letters, digits or underscores")
    return text


def main(argv: Sequence[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m liveeval chat", description=__doc__.split("\n")[0])
    parser.add_argument("--name", default=DEFAULT_BOT, type=bot_name, help="the bot's name, whitelisted for the test (default %(default)s)")
    args = parser.parse_args(argv)
    result, run_dir = run_chat_test(args.name)
    print(summary(result, run_dir), flush=True)
    if result["verdict"] != "ok":
        print(f"timeline (also in {run_dir / 'result.json'}):\n{format_timeline(result['timeline'])}", flush=True)
    run.index_run(run_dir)
    sys.exit(0 if result["verdict"] == "ok" else 1)
