# Context

The project's vocabulary. Use these terms in issues, code, tests and docs. Decisions live in `docs/adr/`.

## Players and machines

- **lamo**: the agent's Minecraft player. A play on "LM" (language model). The name lives in `client/player_name.txt`.
- **user**: the person who runs this project and approves decisions (see `docs/adr/human-approved/`). In the game they are just another **player**, and the agent may ignore them. _Avoid_: owner.
- **client machine**, **server host**, **inference host**: the three machine roles. The client machine runs the hidden clients: a Mac (natively, under the guard) or a Linux host (through the Linux launcher, `client/linux/run.sh`). The server host is an always-on Linux host on the tailnet that runs the Paper servers, the evaluator and the sandbox; it is whichever machine `run/site.env` names, and it can be a client machine too. The inference host runs model inference when asked. Which of the user's machines holds which role is in the untracked `run/machines.md` (`RUNBOOK.md`).

## The stack

- **server**: the Paper 1.21.11 Minecraft server on the server host, built from `server/` by `tools/mc.sh sync-server`. Its settings are recorded in `server/PAPER_CONFIG.md`.
- **hidden client**: the Fabric client on the client machine that `lamo` plays through, kept off screen by the **guard**.
- **bridge**: the `lamo` mod inside the hidden client. It serves frames and accepts input over HTTP.
- **frame**: one screenshot from the bridge, with an id and an age. The programming agent requests the full source size, 854x480 at the default client window size.
- **frame age**: how old a frame is when it's used.
- **client frame**: a frame of the hidden client's screen that the evaluator records about once a second during an agent run, for the user and the run viewer. Evaluator data; the agent never sees it.
- **telemetry**: server-side event logs about tracked players, written by the plugin in `server-plugin/`. Evaluator data only.
- **route**: the API a model alias is called through (ADR-0007): `anthropic` (Claude), `openai` (GPT) or `typesafeai` (decision models for `ai.decide` and `reflex.run`). Each has an endpoint, a base URL and key pair in the untracked root `.env`; code and tracked config name no service behind it. A model is priced at its list price unless the run's AI config gives it another (`prices`); a model with neither runs with its calls' cost unknown. Prices only feed reports: time caps bound a run.

## The agent

- **agent**: the program that turns what the player's screen shows, read first as text (ADR-0047), into input: the **programming agent** (`sandbox/`), the only agent. **v0.1** is the tagged version, `v0.1`: the Python loop with one model, Claude Sonnet 5.5, doing everything.
- **controller agent**: the agent before the programming agent: a mind that gave instructions to controllers which chose each input. It is at tag `controller-agent-final` (`agent-ts/`). _Avoid_: old agent.
- **player**: a human playing Minecraft (for example the user joining the server). The AI is **the agent**, never "the player"; its in-game character is `lamo`.
- **harness**: the loop around the model: the programming agent's main loop (`sandbox/src/main-loop.ts`). The goal-first and blocking harnesses are at tag `harnesses-final` (ADR-0020), and the Python harness at tag `v0.1`.
- **evaluator**: the code that builds scenes, runs an agent and scores it from server state: `liveeval/`. It runs the programming agent, or seats a human, and reads the agent's records afterwards.
- **early-game task**: one of the two tasks of the `early_game` scene family, "Make a crafting table." and "Make a stone pickaxe.". The objective is those words and nothing else. The evaluator scores it from what the player carries; the agent or a human may play it (`docs/LIVE_TESTS.md`, "Early-game tasks").
- **milestone**: an item in an early-game task's chain (log, planks, crafting table, wooden pickaxe, cobblestone, stone pickaxe) whose first-seen time the evaluator records; for a micro-skill task, a step of its `Milestones` verifier.
- **pulse**: a one-shot input: a look, a tap or a click. It runs beside the **hold**. In v0.1 the word meant a control's bounded press of 250, 500 or 1000 ms.
- **hold**: held keys: a move or a held interaction, renewed in short leases. A new hold replaces the old one, and a stop ends the hold and the pulse.
- **aim**: an absolute camera direction, the direction to face as the frame's `camera` gives it, as a pulse; the client turns to it from where the camera points when it applies it. **look** is the relative one.
- **look**: a relative camera turn, a delta from where the camera points now, yaw -180 to 180 and pitch -90 to 90 degrees, as a pulse. In v0.1 a camera turn was a **turn** of 15, 45 or 90 degrees; today **turn** means one model turn of the main loop.
- **watchdog**: the bridge's 3 s timer that releases every key if input stops.
- **tick watchdog**: the mod's thread that logs the stacks of a client whose tick is 10 s old and halts the client at 60 s, so it can be started again. _Avoid_: watchdog, which is the input timer.
- **input controller**: the code that sends input to the bridge as short leases, under the newest fence, in a hold slot and a pulse slot (`sandbox/src/bridge/input-controller.ts`).
- **chat event**: one chat message the game client receives, from any sender, put into the run's events once. The agent may answer or ignore it. _Avoid_: steering (the old inbox-file messages).
- **chat gap**: chat the agent cannot have: the game client restarted, or its buffer dropped messages before they were read. It is an event of its own (ADR-0024).
- **hurt event**: one hit the player took, with its cause in a closed list of words (`melee`, `fall`, `lava`, ...) and, when a frame showed it, what hit the player. It tells the agent what a player sees of a hit (ADR-0030).
- **failure code**: the closed set of reasons a bot call fails (`not_found`, `missing_item`, `out_of_reach`, ...), with a hint for the next call, on every bot error (`mcsdk/README.md`).
- **height grid**: the table of ground heights in front of `lamo`, five rows of 5 columns ahead (up to 10), with an optional leading rank 0 for the agent's own column and those beside it (both chosen per run in the run spec's `agent.height_grid`), built only from what the screen shows (ADR-0030). Each cell may also carry the game id of what the grid's rays met on top of that column, and a fluid cell shows its name alone. A helper read, enabled per run in the run spec's `agent.reads`.
- **crosshair target**: the name of the block, fluid or entity under the crosshair, with its distance in whole blocks up to 12; past that, the name only. A helper read, enabled per run in the run spec's `agent.reads` (ADR-0030).
- **entities in view**: the list of entities the frame draws, the largest first: kind (the entity's game id) and the box of the frame its visible part covers, in pixels, its distance in whole blocks up to twelve, and for a near, lit dropped item its item id when the run's `itemNames` read is on. A helper read, enabled per run in the run spec's `agent.reads` (ADR-0030).
- **visible surfaces**: patches of the block and fluid surfaces the frame shows legibly, from a grid of screen samples: name, the box of the frame the patch spans, how many cells named it, the camera turn to it and its distance up to 12 blocks. A helper read, on by default since 2026-11-22; a run spec's `agent.reads` can leave it out (ADR-0030).
- **around** (relaxed sight): the blocks and entities in every direction, not only in the frame, that have a line of sight from the player's eyes within 48 blocks, by game id with distance, the camera turn to each and a heading (`ahead`, `behind-left`, ...). A helper read, on for runs whose spec has `agent.sight: "around"`, the default since 2026-11-22 (`screen` leaves it off); it says where things are and never lets an input act on them: breaks, uses and attacks land only on what the crosshair meets (ADR-0052).
- **screen cues**: the action cues the frame draws: the crack stage on the block under the crosshair, the attack indicator's fill, full-screen overlays (fire, water, powder snow, a block the camera is inside, a portal), the open furnace screen's flame and arrow, and the action bar, title and subtitle text. Each is absent while it is not drawn. A helper read, off unless the run spec's `agent.reads` names it (ADR-0030).
- **subtitles**: the caption rows the game's own subtitle overlay draws, each its text and the arrow drawn beside it (`<`, `>` or none). A helper read, off unless the run spec's `agent.reads` names it; a run that has it turns the client's subtitle option on (ADR-0030).
- **entity**: a mob, player, dropped item or other non-block thing in the world. _Avoid_: object.

## The programming agent

- **programming agent**: the agent that writes and runs its own TypeScript programs (ADR-0042 to ADR-0045).

- **program**: a TypeScript file the agent writes and saves in its workspace, then runs with `bun run` from `bash`.
- **main loop**: the programming agent's one durable conversation (`sandbox/src/main-loop.ts`, ADR-0042). Its tools are `read`, `write`, `edit` and `bash`; the tool calls of one message run at once, unless one is `bash`. The start of the run, chat from other players and the server, a program's **note** (`mcsdk.core.notify`), the end of a bash command that answered `running`, deaths and the end of the run reach it as events, each labelled with what it is. No user takes part in a run, so nothing reaches it as a user message.
- **bash command**: one call of the main loop's `bash` tool, with its own id and log file. It answers inline if it ends within 15 s, else `running, id N`, and its end then arrives as an event. `async: true` answers at once.
- **workspace**: the agent's writable directory of programs, notes and skills. The only host directory its code can write; anything else it writes (for example in `/tmp`) is lost with the container.
- **sandbox**: the container agent code runs in, with no network; it sees only the workspace, the SDK and its documentation (read-only) and the broker's socket. Its launcher is the **sandbox launcher** (`sandbox/src/launcher.ts`), not the Linux client launcher.
- **broker**: the process outside the sandbox that holds the bridge token, the model keys and control of the player, and carries out game actions and AI calls for agent code. It answers game actions and AI calls and writes trace records.
- **execution**: one connection to the broker from the sandbox: a process the agent started. It begins with `hello`; every request on it is the execution's, and only the execution holding **control** may send game actions. An execution takes control with an SDK call, and the newest taker holds it.
- **control**: the right to send game actions. One execution holds it: the newest to take it, with `mcsdk.core.takeControl()`. It passes when another execution takes it, and ends when the holder releases it, hangs up or ends, or while the run is paused, for a model rate limit or a lost bridge control session.
- **fork**: a separate conversation that `mcsdk.ai.fork` starts from the main loop's latest entry (ADR-0043), in its own container on the same workspace. Its broker socket refuses control, chat and starting a fork.
- **subagent** (task child): a conversation the main conversation's `task` tool starts, fresh or forked from it, with a task id it can be resumed by (ADR-0042). It works on the fork socket.
- **trace**: the run's one JSONL file of spans and events, each with run, execution, span and parent ids, written only by the broker.
- **slot group**: a part of an open menu as the game's menu structure names it (`hotbar`, `inventory`, `armor`, `offhand`, `crafting`, `result`, `container`), the same in every menu of a kind. The SDK names a slot by its group and its index in the group, never by scene.
- **waitFor**: a supplied porcelain command that waits until a predicate over events and observations holds or a timeout passes, and reports only which of the two happened.
- **reflex**: a supplied porcelain command (`reflex.run`), a fast controller that follows a short instruction: a loop of Jev-style decisions that choose and hold the movement, as the controller agent's instinct did. Everything else the agent writes itself.
- **papercut**: the one supplied utility, a `papercut` command in the sandbox that files a report about friction in the SDK or harness (confusing interfaces, missing affordances, suspected bugs). A report is a claim, not a finding. A bug may be fixed once shown real; features wait for the user. Each decision on a report is kept in a decision log.
- **post-run turn**: the main loop's last turn, after a run ends at its time cap or is finished: game input is closed and the agent is asked to file papercuts and to leave programs in `/work/skills` and lessons in `/work/notes` for its later runs. It is bounded, and nothing it does is scored.
- **set**: a server, with its world, ports, RCON password and arena, and its own client with its player name, bridge port, token and, on a host with a GPU, render node; a set without a client is a server only. The arena and its lock belong to the server: a set made with `MC_PLAYER_OF` plays on another set's server and shares its arena, so runs on sets with their own servers go on in parallel and runs on one server queue. Each set's player has its own name (ADR-0005). The default set is `lamo`; another set is named by `--set NAME`.

## Testing

- **run**: from the agent's start until its memory is cleared. In live eval, each attempt clears memory first, so each attempt is one run. A run whose runtime died is **interrupted**: `reconcile` settles what it left (`sandbox/README.md`, "Stop and reconcile"), and starting again is a new run, not a resume.
- **team run**: a run in which several programming agents, one per **player** of one server, play one task on one world for one team score (ADR-0048). The players split the work themselves; they talk in the game's chat and share a folder, `/team`. _Avoid_: swarm (as a name in code or docs).
- **team home**: where a player's own folder, `/team/home/NAME`, is kept under its name between team runs (`team.home`, ADR-0048).
- **library**: a git repository outside the project of learnings (short notes with evidence) and skills (programs) kept from earlier runs; a run with `agent.library` gets one commit of it read-only at `/library`; after every run what the agents left in `/work/skills` and `/work/notes` is kept in it as **candidates**, which runs never get, and the **refine step** (a separate model and a script gate) adds, updates or retires (never deletes) learnings and skills, a candidate among them (ADR-0050). _Avoid_: skill library, memory; not the SDK's libraries (`sdk-libraries`).
- **objective**: the task given to the agent, such as "Make a crafting table.". It is in the run's first message to the agent, labelled `Objective:`.
- **scene**: the blocks, start pose and objective of one live eval attempt, as data (`liveeval/src/scene.ts`). `drawScene(family, seed)` (`liveeval/src/scene-draw.ts`) is deterministic; the revisions Python drew are at tag `python-draws` (`liveeval/DRAW_RANDOM.md`).
- **family**: a kind of scene: `early_game` or `cliff_ledge`. The controller agent's other families and the spatial probe that labelled its saved frames are at the tag `spatial-probe-final`.
- **reach task**: "Walk to the gold block." on a `cliff_ledge` scene, done when the player stays by the gold, and **stalled** when it gets no nearer for a set time (`docs/LIVE_TESTS.md`, "The reach task").
- **intervention**: a kill the evaluator sends the agent at a set time of play. A planned kill, followed by `reconcile`, is an expected end of the run, not a failure (`docs/LIVE_TESTS.md`, "Kills mid-run").
- **arena**: the fixed area where scenes are built, saved and restored. One run at a time on each server, enforced by its `run/servers/HOST-PORT/arena.lock`.
- **live eval**: running and scoring early-game tasks, the reach task and bench tasks in the real game with `bun run liveeval`.
- **bench task**: one of the tasks on natural terrain in `liveeval/src/bench-tasks.ts` (T1 to T15, the long-horizon T14 and T15 among them, and the micro-skill tasks M1 to M4), played in the **task world** and scored from server state (`docs/LIVE_TESTS.md`, "Bench tasks").
- **task world**: the world `bench_task` a bench task is played in, beside the main world, put back from its **template** before each run. _Avoid_: arena, for it.
- **template**: a task's saved world from a scored seed, with the start, the border and the area round the start generated, and the sha256 of its files.
- **draw**: what a bench run's seed chose for it: a colour, a count, a request, where a bot stands. The same task and run seed give the same draw.
- **peak rate**: the most a throughput task counts in any 5 minutes of play, per minute (T11, T12).
- **run record**: a run's `run.json`, scored or failed, in a versioned shape that names the task version and the agent version, so runs of one task compare across changes to the agent (`docs/LOGS.md`, "The run record"). _Avoid_: trial, which is Harbor's word for it.
- **trial description**: the part of a run record that says what an attempt was played under, fixed before it started: set, server and client versions, renderer, frame size and FOV, the agent's image id and settings, the verifier and the restoration. Unknown fields stay `null`, and a run with one compares with no other.
- **live check**: any short run in the real game that checks one change; it writes a run directory like a live eval run. _Avoid_: smoke test.
