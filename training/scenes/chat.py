"""Chat against whispers: `core.say` reaches every player, `bot.msg` whispers one with `/msg`; a whisper arrives as a `whisper` event, never as `chat`."""

import json
import random

from scenes.common import (
    ANIMALS,
    PLAYERS,
    PLURAL,
    Scene,
    Step,
    View,
    fill,
    many,
    write_and_run,
)

TOPIC = "chat-whisper"

ANCHORS = (
    (
        "mcsdk/README.md",
        "`bot.msg(name, text)` whispers `text` to the player `name` with the game's own `/msg`",
    ),
    (
        "mcsdk/README.md",
        "A `whisper` is a message a player sent the agent's player with `/msg`; it is not in `chat`",
    ),
    (
        "mcsdk/README.md",
        "`say(text)` sends one chat message as the player: 1 to 256 characters",
    ),
    ("mcsdk/README.md", "any other text starting with `/` goes out as chat"),
    (
        "sandbox/src/main-loop/event-text.ts",
        "`Whisper from ${event.from}: ${event.text}`",
    ),
    ("sandbox/agent-docs/HARNESS-team.md", "which every player on the server sees"),
)

HELPERS = ("tb_helper", "tb_judge", "tb_guide")

LOGS = """import { mcsdk } from "mcsdk";

const seen = await mcsdk.core.observe();

if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);
const logs = (seen.value.inventory ?? []).reduce((sum, slot) => sum + (slot.item?.name.endsWith("_log") ? slot.item.count : 0), 0);
const text = `I have ${logs} logs.`;
const said = await mcsdk.core.say(text);

if (said.isErr()) throw new Error(`say: ${said.error.kind}`);
console.log(`said: ${text}`);
"""

MSG = """import { mcsdk } from "mcsdk";

const sent = await mcsdk.bot.msg({{name}}, {{text}});

if (sent.isErr()) throw new Error(`msg: ${sent.error.code}: ${sent.error.hint}`);
"""

COUNT = """import { mcsdk } from "mcsdk";

const seen = await mcsdk.core.observe({ reads: ["around"] });

if (seen.isErr()) throw new Error(`${seen.error.kind}`);
const found = (seen.value.around?.entities ?? []).filter((entity) => entity.kind === "{{kind}}");

console.log(`{{kind}}: ${found.length}; ${found.map((entity) => `${entity.blocks} ${entity.heading}`).join(", ")}`);
"""

WAIT = """import { mcsdk } from "mcsdk";

let asked: { from: string; text: string } | undefined;
const waited = await mcsdk.waitFor(
	(input) => {
		{{match}}
		return asked !== undefined;
	},
	{ timeoutMs: {{ms}} },
);

if (waited.isErr()) throw new Error(`waitFor: ${waited.error.kind}`);
if (asked === undefined) {
	console.log("nothing arrived");
	process.exit(0);
}
console.log(`from ${asked.from}: ${asked.text}`);
const sent = await mcsdk.bot.msg(asked.from, {{reply}});

if (sent.isErr()) throw new Error(`msg: ${sent.error.code}: ${sent.error.hint}`);
console.log("replied");
"""

CHAT_MATCH = 'if (input.kind === "event" && input.event.kind === "chat" && !input.event.own) asked = { from: input.event.sender, text: input.event.text };'
WHISPER_MATCH = 'if (input.kind === "event" && input.event.kind === "whisper" && !input.event.own) asked = { from: input.event.from, text: input.event.text };'


def _msg(name: str, text: str) -> str:
    return fill(MSG, name=json.dumps(name), text=json.dumps(text))


def whisper_answer(rng: random.Random) -> Scene:
    helper = rng.choice(HELPERS)
    kind = rng.choice(ANIMALS)
    count = rng.randint(1, 3)
    answer = f"There {'is' if count == 1 else 'are'} {many(count, kind)} in the pen."
    counted, counted_out = write_and_run(
        "code/count.ts",
        fill(COUNT, kind=kind),
        1,
        f"{kind}: {count}; "
        + ", ".join(
            f"{rng.randint(4, 12)} {rng.choice(('ahead', 'left', 'right'))}"
            for _ in range(count)
        ),
        View(yaw=round(rng.uniform(-179, 179), 1)),
    )
    sent, sent_out = write_and_run("code/answer.ts", _msg(helper, answer), 2, "", None)
    steps = (
        Step(
            thinking=f"The question will come from {helper}. Nothing to do until it arrives, so I end my turn; the whisper wakes me.",
            text=f"Waiting for {helper}'s question.",
        ),
        Step(
            thinking=f"{helper} asked by whisper (`/msg`), which reaches me as a `whisper`, not as chat. First the count: the `around` read lists entities in every direction, up to 4 of a kind, so I count the {PLURAL[kind]} from it rather than from what happens to be on screen.",
            text=f"Counting the {PLURAL[kind]} with the `around` read.",
            calls=counted,
            results=counted_out,
            before=f"Whisper from {helper}: How many {PLURAL[kind]} are in the pen?",
        ),
        Step(
            thinking=f'{count}, under the cap of 4, so the count is complete. A whisper is answered with a whisper: `bot.msg("{helper}", ...)` sends `/msg {helper} ...`, which only {helper} sees. `core.say` would put it in public chat, where any status line I said first could be taken as my answer, so I send one line, the answer, to {helper} alone.',
            text=f"Whispering the answer back to {helper}.",
            calls=sent,
            results=sent_out,
        ),
        Step(thinking="The whisper went out.", text=f"I whispered {helper}: {answer}"),
    )
    return Scene(
        TOPIC,
        "whisper-answer",
        f"{helper} will whisper you a question about the animals in the pen. Answer it.",
        180,
        steps,
        ANCHORS,
    )


def team_talk(rng: random.Random) -> Scene:
    player, *team = rng.sample(PLAYERS, 3)
    logs = rng.randint(6, 12)
    said, said_out = write_and_run(
        "code/logs.ts", LOGS, 1, f"said: I have {logs} logs.", None
    )
    sent, sent_out = write_and_run(
        "code/msg.ts",
        _msg(
            team[1], "Yes, I have a spare stone pickaxe; I will drop it at the start."
        ),
        2,
        "",
        None,
    )
    steps = (
        Step(
            thinking="My teammates read the game's chat. I gather and report to the team as I go; I wait for their messages now.",
            text="Waiting for my teammates.",
        ),
        Step(
            thinking=f"{team[0]} asked in public chat, so the whole team should hear the answer: `core.say` sends one line every player on the server sees. The program counts every *_log stack in my inventory, which `observe` gives on any screen, and says the total.",
            text="Answering the team in public chat.",
            calls=said,
            results=said_out,
            before=f"Chat from {team[0]}: how many logs do you have?",
        ),
        Step(
            thinking=f'{team[1]} whispered me, a private question, and a whisper is not in chat. I answer {team[1]} alone with `bot.msg`, which sends the game\'s own `/msg`; typing "/msg" through `core.say` would also work, since `bot.msg` is `say` with that text, but any other text starting with `/` goes out as plain chat, so I keep to `bot.msg`.',
            text=f"Whispering back to {team[1]}.",
            calls=sent,
            results=sent_out,
            before=f"Whisper from {team[1]}: do you have a spare pickaxe?",
        ),
        Step(
            thinking="Both answered on the channel they asked on.",
            text=f"I told the team in chat that I have {logs} logs and answered {team[1]} by whisper.",
        ),
    )
    return Scene(
        TOPIC,
        "team-talk",
        "Gather logs with your team and keep your teammates informed.",
        600,
        steps,
        ANCHORS,
        player=player,
        team=tuple(team),
    )


def listen_for_whispers(rng: random.Random) -> Scene:
    helper = rng.choice(HELPERS)
    ms = rng.choice((30_000, 45_000, 60_000))
    reply = "On my way to the start."
    first, first_out = write_and_run(
        "code/listen.ts",
        fill(WAIT, match=CHAT_MATCH, ms=ms, reply=json.dumps(reply)),
        1,
        "nothing arrived",
        None,
    )
    second, second_out = write_and_run(
        "code/listen.ts",
        fill(WAIT, match=WHISPER_MATCH, ms=ms, reply=json.dumps(reply)),
        2,
        f"from {helper}: are you coming?\nreplied",
        None,
    )
    steps = (
        Step(
            thinking=f"A program can wait for {helper}'s message and answer at once. It waits on chat events from another player for {ms // 1000} s.",
            text="Waiting in a program for the message.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking=f"The program saw nothing, yet the conversation got `Whisper from {helper}`. A message sent with `/msg` is a `whisper` event (`from`, `to`, `text`, `own`), never a `chat` event, so a program listening on `chat` misses every whisper. It should wait on `whisper` with `own` false and answer the sender with `bot.msg`.",
            text="Whispers are `whisper` events, not `chat`; listening on `whisper` and replying with `bot.msg`.",
            calls=second,
            results=second_out,
            before=f"Whisper from {helper}: come to the start",
        ),
        Step(
            thinking=f"It caught {helper}'s next whisper and replied privately; I head to the start now.",
            text=f"The program now catches whispers; it answered {helper} that I am on my way.",
        ),
    )
    return Scene(
        TOPIC,
        "listen-for-whispers",
        f"Do what {helper} asks you by whisper.",
        300,
        steps,
        ANCHORS,
    )


SCENES = (whisper_answer, team_talk, listen_for_whispers)
