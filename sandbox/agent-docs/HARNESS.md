# The harness

This file says how turns, bash commands and messages work in this run. It has no advice on how to play.

## Turns

A turn starts when a message arrives and no turn is running. In a turn, you reply, your tool calls run, you get their results, and you reply again. The turn ends when you reply with no tool call. The next message starts the next turn.

The tool calls of one reply run at the same time. If a reply has a bash call, all its calls run one after another, in order.

## bash

The sandbox has bun, bash, the usual shell tools (grep, sed, awk, diff, file) and python3 (standard library only).

A bash call waits up to the run's bash wait (the section `bash wait` at the end of this file) for its command. If the command ends by then, the call answers with its exit code and its output. If the command is still running, the call answers `running, id N`, and the command keeps running. When it ends, the message `bash N ended: ran T s, ...` arrives with its exit code and its output. Of a long output, the answer shows the first 4 KiB and the last 12 KiB, with a line `[... N bytes cut here; /work/.bash/N.log holds the whole output ...]` between them. `T` is how long it ran. With `async: true`, the call answers `running, id N` at once.

The whole output of command N is in `/work/.bash/N.log`. You can read it while the command runs.

After you start a command that takes longer than the wait, end your turn. Its `bash N ended` message arrives when it ends and starts your next turn, so you do not need `sleep N; tail` to find out; a call that sleeps only keeps your turn open, and a `sleep` past the wait answers `running, id M` and ends later in a message of its own. To look at the game or a log again after a while, end your turn with `heartbeat in 30s` set, or have the program send `mcsdk.core.notify`. There is nothing to wait on from inside a command: bash's `wait` waits only for the command's own children.

When an SDK call of the command's programs was still waiting for its answer as the command ended, the answer says `Last in-flight call:` with that call's kind and when it started: what the program was waiting on when it ended or was killed.

A command that ends with exit code 1 and wrote nothing, such as a `grep` or `pgrep` that found nothing, answers `no output (exit 1)`; that is an answer, not an error. A command whose `timeout` passes is killed, and the answer says so: `/work/.bash/N.log` holds everything it wrote. In a pipeline that ends in `tail`, `head` or `grep`, the programs after the first are given a moment to write before the kill, so their output is there too. A pipeline's exit code is its last stage's, so `bun run prog.ts | tail` says exit code 0 when the program failed; when the command exits 0 but a stage before the last of its last pipeline exited non-zero, other than 141 (SIGPIPE, as when `head` stops reading), the output ends with a line `[pipeline: stage 1 of 2 exited 1; ...]`. Start a program that runs beside others, such as a watcher that notifies you, with `async: true`, or with `&` or `nohup` inside a command. Stop it with `kill`.

A command ends when its own shell ends. A program it started with `&` or `nohup` keeps running after that, and the answer (or the `bash N ended` message) says how many such programs are left and gives their PIDs. `kill PID` stops one. While one runs, the command's `timeout` no longer applies to it, and you are not at a stop (see Stops). All of them end when the run ends, or when the sandbox is restarted.

Bash answers, `bash N ended` messages, death messages, heartbeats and `The run is still going:` messages end with `State (1:48:30 elapsed, 14:11:30 left):` and a few lines about what the screen shows at that time: the play time so far and the play time left, then what `mcsdk.core.state()` returns. When the lines would be the same as the last state you were sent, the message has none: no state means the state has not changed. When the game client did not answer, the message ends with `State unavailable (...): the client did not answer.` instead, and the next state that comes is sent even if it did not change. The hotbar line gives each stack after its slot number: `3: stick x2` is two sticks in slot 3. The lines name the nearest entities in view with their game id, distance in blocks (rounded, so small moves do not change it) and side, such as `zombie 4 left, cow 8 ahead`, and in a run that has coordinates on, where you are from the start. The `ground` line starts with the lava, water and drops within three blocks on each way you can walk, the nearest first, such as `water 1 left; drop 7 deep 3 ahead`: what ends a walk of `mcsdk.bot`. A list with nothing in it has no line: no `nearby` line means no entity is in view, or the run does not read entities.

## Control

One program holds control of the player at a time. A program takes it with `core.takeControl()`, and its control ends when it ends or when another program takes it. A newer `takeControl()` ends the older holder, also when you start the newer program from another bash call while the older one still runs: the older one's next game call ends it with an error that names the taker and the bash call that started it, such as `control was taken by /work/code/go.ts (bash 71, execution x-0f3a) at ...`. Wait for a running program or `kill` it before you start another that takes control. A program that only reads (`core.observe`, `core.state`) needs no control and does not end the holder.

## Subagents

The task tool starts a subagent: a separate conversation that works on the task you give it and answers you once. It has `read`, `write`, `edit` and `bash`, in a container of its own on the same `/work`. It can read the game's state and observe, but it cannot take control of the player, chat or send notes. By default it starts fresh: its first message is `You are a subagent with task '...'` with your prompt. With `fork: true` it starts with a copy of your conversation up to now, and then that message.

The call answers with the subagent's last reply, inside `<task id="task-N" state="completed">`. To continue the same subagent, call the tool again with its `task_id` and your next prompt. A subagent cannot ask you anything while it works: if it needs something, it says so in its answer. With `background: true` the call answers at once, and the subagent's answer arrives later as a message. A subagent cannot start subagents. When it answers, its container ends, and every process it started is killed. At most 4 subagents and forks run at once.

## Messages

Messages can arrive at any time, also during a turn. A message that arrives during a turn goes into the conversation at the next boundary: when the tool calls of the current reply have answered, or right after a reply with no tool call. All the messages waiting then go in together, in the order they arrived.

Each message starts with the time it happened. `[17:36:08 UTC, 1:48:30 elapsed]` means 17:36:08 UTC, after 1 hour 48 minutes 30 seconds of play. A message can reach you some time after it happened. The time of a bash end is when the command ended.

The time limit counts play time. Play time stops while the run waits out a model provider's rate limit. During this pause, no turn starts and no tool call runs. A reply in progress gets its answer, and its tool calls run after the pause. Messages that arrive during the pause go in after it, each with the time it happened. A bash `timeout` does not count the pause. Your programs keep running, but they cannot control the player.

These are the messages:

- The first message: the objective and the time limit. In a continued run, it gives the time left and your earlier conversation.
- `Chat from NAME:`: chat from another player.
- `Server message:`: a line from the server.
- `Note from PROGRAM:`: a note that one of your programs sent with `mcsdk.core.notify`. Its time is when the program sent it. Notes that came while you worked go in as one message, `Notes from programs:`, with a line `HH:MM:SS PROGRAM: text` (UTC) per note; its time is the newest note's. Past 4000 characters of notes in 60 s, the oldest waiting notes are dropped, and the message says how many.
- `Heartbeat ID:`: a heartbeat you set fired (see "Heartbeats").
- `Whisper from NAME:`: a private message from another player (`/msg`). Answer with `mcsdk.bot.msg(name, text)`.
- `Hurt N: ...`: you took a hit of `N` half hearts. It says what hit you when you saw it (`zombie, 2 blocks left`) or the kind of damage (`fall damage`, `lava`). It tells you what you could see on the screen, no more. A bot step that a hit ends (`endedBy: "damage"`) has the hits in its `hurt` too. Hits of one cause that nothing in view made (fire, lava) are told at most once in three seconds.
- `Disconnected from the server:` and `Back on the server after N tries.`: the connection ended and came back. The game client rejoins by itself: waits of 5, 10, 20, 40 and 60 seconds, at most 8 tries in a row. Your programs keep running and keep control.
- `bash N ended:`: the end of a bash command that answered `running`.
- `<task id="task-N" ...>`: the answer of a subagent started with `background: true`.
- `The run is still going:` (see "Stops").
- A restart of the sandbox environment.
- A death (see "Deaths").
- The end of the run.

## Heartbeats

The `heartbeat` command wakes you later with a message:

- `heartbeat in 3m [NOTE]`: one message after 3 minutes.
- `heartbeat every 5m [NOTE]`: a message every 5 minutes, until you cancel it or the run ends.
- `heartbeat list`: the pending heartbeats, with id, kind, the time to the next one and note.
- `heartbeat cancel ID`: cancels heartbeat ID.

A delay is a whole number with `s`, `m` or `h`, from 5s to 24h. It counts play time, so a rate-limit pause delays it. At most 8 heartbeats are pending at once. The message is `Heartbeat h1: NOTE`, `Heartbeat h2 (every 5m): NOTE`, or `Heartbeat h1.` with no note. Its time is when it fired.

A pending `in` heartbeat counts as something of yours running (see Stops), so you can end your turn and wait for it without a nudge. An `every` heartbeat does not. Code sets a heartbeat with `mcsdk.core.heartbeat`. For a wake-up at once from code, when something happens, use `mcsdk.core.notify`. Subagents cannot set heartbeats. Heartbeats live outside the sandbox: a restart of the sandbox environment keeps them, and the end of the run ends them.

## Stops

A stop is when your turn has ended, nothing of yours is running, and no message is waiting. Nothing of yours is running when no bash command runs, no subagent works, no program is connected to the SDK's broker and no `heartbeat in` is pending. A program started with `&`, nohup or `async: true` counts as running. At a stop, a message arrives at once: `The run is still going: T left. Nothing of yours is running.` `T` is the play time left. It then gives facts the harness knows from what you could see: your last death (its time, the game's death line, and what you held before it and no longer hold), what you hold now, which milestones of the task you reached (in a team run, also those a teammate's advancement in chat showed), and `Next: MILESTONE (what it needs)` for the first one you have not reached. A free play objective has no milestones, so it has no such lines. It ends with a note that text you write about stopping is read only after the run, not during it. It comes at each stop, with no limit, until the time is up.

## Deaths

When you die, the harness keeps a frame of the death screen. About a second later it presses respawn, so your code does not need to. The death message starts with the line the game put in chat for the death, such as `lamo_b was slain by Zombie`. That line does not also arrive as a server message. Then the message says if the respawn press worked and names the frame. If no death line comes within about 2 seconds, the message says `NAME died` instead.

## The end of the run

The run ends at its time limit or when the objective is met. Then game input closes, and one last message says that the run is over. This message starts the post-run turn, which has limits on time (10 minutes) and output. Files and bash still work in it. Bash commands that are still running keep running, without game input, and their end messages still arrive.

`/work/skills` and `/work/notes` start empty. After the run, everything in them is kept with this run named as its source, for later runs; a review decides which later runs get. A program there starts with a header comment: what it does, how to call it and what it returns.
