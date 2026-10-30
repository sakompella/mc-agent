# The harness

How turns, bash commands and messages work in this run. It says nothing on how to play.

## Turns

A turn starts when a message arrives while no turn is running. In it you reply, run the tool calls of your reply, get their results and reply again. The turn ends when you reply with no tool call. The next message starts the next turn.

## bash

A bash call waits up to 15 seconds for its command. A command that ends by then answers with its exit code and the tail of its output. One still running answers `running, id N` and goes on running; when it ends, the message `bash N ended: ran T s, ...` arrives with its exit code and the tail of its output. `T` is how long it ran. `async: true` answers `running, id N` at once. Every bash answer, `bash N ended` message, death message and `The run is still going:` message ends with `State:` and a few lines of what the screen shows then, as `mcsdk.core.state()` gives it. Each command's whole output is in `/work/.bash/N.log`, readable while it runs. A program meant to run beside others, such as a watcher that notifies you, is started with `async: true`; `kill` stops it.

## Messages

Messages arrive at any time, also while a turn runs. One that arrives during a turn goes into the conversation at the next boundary: once the tool calls of the reply in progress have answered, or right after a reply with none. Every message waiting by then goes in at once, in the order they came.

Each message starts with when it happened: `[17:36:08, 1:48:30 into the run]` is 17:36:08 UTC, 1 hour 48 minutes 30 seconds of play into the run. A message can reach you a while after it happened; its time is when it happened, not when it arrived. A bash end's time is when the command ended. Play time is what the run's time limit counts; it stands still while the run waits out a model provider's rate limit. During such a pause no turn starts and no tool call runs: a reply in progress gets its answer, and its tool calls run after the pause. Messages that arrive meanwhile go in after it, each with the time it happened. A bash `timeout` does not count the pause. Your programs keep running, without control of the player.

The messages are: the start of the run, `Chat from NAME:` for chat from another player, `Server message:` for a line from the server, `Note from PROGRAM:` for a note one of your programs sent with `mcsdk.core.notify` (its time is when it was sent), `bash N ended:`, `The run is still going:`, a restart of the sandbox environment, each death, and the end of the run.

## Stops

When your turn ends and nothing of yours runs, no bash command and no program connected to the SDK's broker (one started with `&`, nohup or `async: true`, such as a watcher, counts), and no message is waiting to start the next turn, the message `The run is still going: T left. Nothing of yours is running.` arrives at once, `T` being the run's time left. It comes at each such stop, at most 3 times in a row; after the third, none comes until you make a tool call.

## Deaths

When you die, the harness keeps a frame of the death screen and presses respawn about a second later, so your code need not. The death's message names the frame and says whether the press worked.

## The end of the run

The run ends at its time cap or when the objective is met. Game input then closes, and one last message, that the run is over, starts the post-run turn. That turn is short and bounded. Bash commands still running keep running there, without game input, and their ends still arrive.
