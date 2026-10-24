# Context

The project's vocabulary. Use these terms in issues, code, tests and docs. Decisions live in `docs/adr/`.

## Players and machines

- **lamo**: the agent's Minecraft player. A play on "LM" (language model). The name lives in `client/player_name.txt`.
- **user**: the person who runs this project and approves decisions (see `docs/adr/human-approved/`). In the game they are just another **player**, and the agent may ignore them. _Avoid_: owner.
- **client machine**, **server host**, **inference host**: the three machine roles. The client machine is the M4, the server host is server-box and the inference host is the M5. Work lives almost entirely on server-box unless a measurement shows a benefit elsewhere (`docs/PROGRAMMING_AGENT.md`, "Machines"). The server host is whichever machine `run/site.env` names (`RUNBOOK.md`).
- **M4**: the MacBook Air that runs the Minecraft clients. Hostname `mac-a`. A laptop: it moves and its Wi-Fi drops.
- **M5**: the MacBook Air that runs model inference when asked, only Python inference the user approved, in `~/sandbox`. Machine assignment is operational guidance, not a strict inference-host restriction.
- **server-box**: an always-on Linux machine (NixOS, x86_64, 12 threads, 31 GB, no GPU for ML, on the tailnet) that is the server host. All our files there live under `~/lamo`. Clients run there through the Linux launcher (`client/linux/run.sh`).
- **mac-b-vm**: the Linux VM on the M5 that was the server host until 2026-10-18. It is not a supported server host.

## The stack

- **server**: the Paper 1.21.11 Minecraft server on the server host, built from `server/` by `tools/mc.sh sync-server`. Its settings are recorded in `server/PAPER_CONFIG.md`.
- **hidden client**: the Fabric client on the client machine that `lamo` plays through, kept off screen by the **guard**.
- **bridge**: the `lamo` mod inside the hidden client. It serves frames and accepts input over HTTP.
- **frame**: one screenshot from the bridge, with an id and an age. The controller agent requests 640x360; the programming agent requests the full source size, 854x480 at the default client window size.
- **frame age**: how old a frame is when it's used.
- **telemetry**: server-side event logs about tracked players, written by the plugin in `server-plugin/`. Evaluator data only.
- **model endpoint**: the Anthropic- or OpenAI-compatible service that model calls go to (ADR-0007). Code knows only its endpoints in the root `.env`: `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` (Anthropic-compatible) and `OPENAI_BASE_URL` and `OPENAI_API_KEY` (OpenAI-compatible), never the service behind them. Instinct's decision models go through OpenRouter instead (ADR-0019) and are paid.

## The agent

- **controller agent**: the agent of `AGENT_DESIGN.md`: a mind that gives instructions to controllers (instinct in cruise, movement in careful) which choose each input. It stays the default and is the baseline the programming agent is compared with. _Avoid_: old agent, today's agent.
- **player**: a human playing Minecraft (for example the user joining the server). The AI is **the agent**, never "the player"; its in-game character is `lamo`.
- **agent**: the program that turns frames into input: the async agent in `agent-ts/` (`docs/AGENT_DESIGN.md`, ADR-0020). **v0.1** is the tagged version, `v0.1`: the Python loop with one model, Claude Sonnet 5.5, doing everything.
- **harness**: the loop around the model. The agent is the async design (`docs/AGENT_DESIGN.md`). The **goal-first harness** (one rebuilt v0.1-style request per step, a JSON reply, the press in a background phase) was removed when the async agent landed. The **blocking** harness was removed (ADR-0020); both are at tag `harnesses-final`, and the Python harness is at tag `v0.1`.
- **async**: the Unreal-style design. The model calls tools that return "running, id N" at once, the action runs in the background, and its completion arrives later as an event in one long-lived conversation (`agent-ts/`). Don't use "async" for the goal-first harness.
- **evaluator**: the code that builds scenes, runs an agent and scores it from server state: `liveeval/`. It knows nothing about any one agent. It runs a command and reads the step log.
- **early-game task**: one of the two tasks of the `early_game` scene family, "Make a crafting table." and "Make a stone pickaxe.". The objective is those words and nothing else. The evaluator scores it from what the player carries; the agent or a human may play it (`docs/LIVE_TESTS.md`, "Early-game tasks").
- **milestone**: an item in an early-game task's chain (log, planks, crafting table, wooden pickaxe, cobblestone, stone pickaxe) whose first-seen time the evaluator records. _Avoid_: step, which is a line of `steps.jsonl`.
- **backend**: which model and settings a layer uses: `--mind`, `--instinct`, `--movement`. v0.1 picked one with `--backend`. _Avoid_: brain.
- **step**: one line of a run's `steps.jsonl`: one input applied or refused. In v0.1 it was one decision, frame in, one control out.
- **control**: in v0.1, one action from its fixed set (forward, jump_forward, strafe_left, strafe_right, back_off, turn_left, turn_right, stop, close_menu, respawn, done). Today the mind acts through tools and instinct and movement through their choice sets; `control` remains a field of `steps.jsonl`.
- **pulse**: a one-shot input: a look, a tap or a click. It runs beside the **hold** of its path. In v0.1 the word meant a control's bounded press of 250, 500 or 1000 ms.
- **hold**: held keys: a move, a **drive** or a held interaction, renewed in short leases. A new hold replaces the old one, and a stop ends the hold and the pulse.
- **drive**: the hold of **cruise mode**: a direction held with no duration of its own, until the instruction ends or **instinct** replaces or stops it.
- **look**: a camera turn, up to 90 degrees, as a pulse. In v0.1 a camera turn was a **turn** of 15, 45 or 90 degrees; today **turn** means one model turn, such as a mind turn.
- **reason**: the short text a model gives with an action (`why` in movement's answers). In v0.1 the last 5 control and reason pairs were the agent's memory.
- **watchdog**: the bridge's 3 s timer that releases every key if input stops.
- **System One** and **System Two**: in the v0.1 docs, fast decision-making (Jev-style decision models) and its opposite. Today the fast layer is **instinct**.
- **movement controller**: the older name for the layer under the mind that follows its short visual instruction. It is now **instinct** in cruise mode and **movement** in careful mode. _Avoid_ in new text.
- **GUI controller**: Sonnet 5.5 at low effort, which takes over input whenever the screen isn't the game world (inventory, containers, crafting, chat, menus) and hands back afterwards.
- **input controller**: the code that sends input to the bridge as short leases and stops it on pixel checks.
- **standing file**: `agent-ts/prompts/agent.md`, the few plain lines every context window of the main model starts with: its system prompt, so it also heads the first request after a compaction (ADR-0023). It names no scene, block or person.
- **opening message**: the optional first words of a run, the start of the first user message, sent once, before the game-started text, the screen text and the first picture. It may be empty. A live check's opening message is its **objective** and a request to say when it is done; `--session --init FILE` reads one from a file.
- **chat event**: one chat message the game client receives, from any sender, journaled once when it arrives and put into the conversation once. The agent may answer or ignore it. The agent's own messages are journaled too and go to no model. _Avoid_: steering (the old inbox-file messages).
- **chat gap**: chat the agent cannot have: the game client restarted, or its buffer dropped messages before they were read. It is journaled and logged, not shown to a model (ADR-0033).
- **mind**: the slow layer (Opus 5.5) that holds purpose, goals and plans, and handles chat (ADR-0021). _Avoid_: planner, for this layer.
- **movement**: the layer that chooses each action in careful mode (Sonnet 5.5 for now). In cruise mode it looks in now and then (a **review**).
- **instinct**: the fast decision model (the Decider, Perplexity Decider v1.2 by default; Decider Flash v1.2 is selectable) that updates the movement in cruise mode.
- **cruise mode**: the agent keeps moving by default while **instinct** updates the movement often, and **movement** may ask for careful through a **review**.
- **careful mode**: **instinct** is off and **movement** chooses each action, and may switch to cruise.
- **switch**: a change of action mode. Only the mind (its `mode` tool) and movement (its `cruise` answer in careful, or a **review** in cruise) switch; no harness rule does (ADR-0022, ADR-0037).
- **idle wake**: the turn the mind gets when nothing is delegated and nothing has reached it for 30 s, or for the wait the mind chose with its `reconsider` tool (`mind-idle` in the journal).
- **review**: movement's look-in while cruise mode runs: a request at most every 5 s with two answers, keep cruise or take over (switch to careful). It holds no input (ADR-0037).
- **height grid**: the optional table of ground heights in front of `lamo`, five rows of 5 columns ahead (up to 10 with `--grid-ahead`, a test switch), with an optional leading rank 0 for the agent's own column and those beside it (`--grid-from 0`, default 1), built only from what the screen shows (ADR-0030). By default each cell may also carry the display name of what the grid's rays met on top of that column, and a fluid cell shows its name alone (ADR-0030).
- **crosshair target**: the optional name of the block, fluid or entity under the crosshair, with its distance in whole blocks up to 12; past that, the name only. Switched per run with `--crosshair` (ADR-0030).
- **entities in view**: the optional list of entities the frame draws, nearest first: kind, where on the screen (fifths across, thirds down) and distance in whole blocks up to 12. Switched per run with `--entities` (ADR-0030).
- **entity**: a mob, player, dropped item or other non-block thing in the world. _Avoid_: object.
- **executor** and **planner**: in the old experiments, a fast model that acts and a slower model that writes its instructions. Replaced by **mind**, **movement** and **instinct**.
- **timing trace**: the spans a run writes to `timings.jsonl`: each frame fetch, model request and input post with its parts and the bridge's own times (`agent-ts/README.md`, "Timing traces"). Always on. `python -m liveeval timings` summarizes them.

## The programming agent

- **programming agent**: the agent that writes and runs its own TypeScript programs (`docs/PROGRAMMING_AGENT.md`, ADR-0042 to ADR-0045).

- **program**: a TypeScript file the agent writes and saves in its workspace, then runs as a job.
- **job**: one run of a program, with its own id, logs, output and the code revision that ran. It can be inspected, cancelled and preempted.
- **workspace**: the agent's writable directory of programs, notes and skills. The only host directory its code can write; anything else it writes (for example in `/tmp`) is lost with the container.
- **sandbox**: the rootless container agent code runs in, with no network; it sees only the workspace, the SDK and its documentation (read-only) and the broker's socket. Its launcher is the **sandbox launcher** (`sandbox/src/launcher.ts`), not the Linux client launcher.
- **broker**: the process outside the sandbox that holds the bridge token, the model keys and control of the player, and carries out game actions and AI calls for agent code. It answers game actions and AI calls and writes trace records.
- **execution**: one program the runtime registered with the broker, a job or one REPL evaluation. Its one-use token binds the program's broker connection (`hello`); every request on it is the execution's, and only the execution holding **control** may send game actions.
- **trace**: the run's one JSONL file of spans and events, each with run, execution, span and parent ids, written only by the broker. Not the controller agent's **timing trace**.
- **slot group**: a part of an open menu as the game's menu structure names it (`hotbar`, `inventory`, `armor`, `offhand`, `crafting`, `result`, `container`), the same in every menu of a kind. The SDK names a slot by its group and its index in the group, never by scene.
- **waitFor**: a supplied porcelain command that waits until a predicate over events and observations holds or a timeout passes, and reports only which of the two happened.
- **reflex**: a supplied porcelain command (`reflex.run`), a fast controller that follows a short instruction: the controller agent's instinct, a loop of Jev-style decisions that choose and hold the drive. Everything else the agent writes itself.
- **PaperCut**: the one supplied utility, a log the agent writes to about friction in the SDK or harness (confusing interfaces, missing affordances, suspected bugs). A report is a claim, not a finding. A bug may be fixed once shown real; features wait for the user. Each decision on a report is kept in a decision log.
- **set**: one server with its own world, ports, RCON password and arena, and its own client with its player name, bridge port, token and render node, so several runs can go on in parallel. Each set's player has its own name (ADR-0005). The default set is `lamo`; another set is named by `--set NAME`.

## Testing

- **run**: from the agent's start until its memory is cleared. Killing and restarting the program doesn't end a run. In live eval, each attempt at a layout clears memory first, so each attempt is one run.
- **objective**: the task given to the agent, such as "walk to the gold block". It reaches the agent as the **opening message**.
- **scene**: the blocks, start pose and objective of one live eval attempt, as data (`liveeval/scene.py`). `Scene.from_seed(family, seed)` is deterministic.
- **family**: a kind of scene: `gold`, `lava`, `lava_side`, `two_pools`, `cliff`, `cliff_ledge`, `search`, `wall`, `doorway`, `step_beside`.
- **scenario**: the old name for a fixed scene: `gold`, `lava` and `search` are seed 0 of those families.
- **suite**: a fixed list of layouts (family and seed) in `liveeval/suites/`, such as `v1` (20 layouts), `grid-names` (6), `grid-names-2` (6), `claim-reach` (4) or `cliff-ledge` (4).
- **layout**: one family and seed in a suite.
- **at-target test**: a live test that the agent reaches the target, stops there and says done (suite `claim-reach`). Older reports call it the claim A/B.
- **arm**: one agent command and label in a comparison.
- **pass**: one run of every layout by every arm. Two arms that ran the same layout in the same pass are a **pair**.
- **arena**: the fixed area where scenarios are built, saved and restored. One run at a time, enforced by `run/arena.lock`.
- **live eval**: running and scoring scenarios in the real game with `python -m liveeval`.
- **open session**: a live check of 10 or 60 minutes in the normal world, not the arena: the agent runs with `--session` and walks to **targets** one at a time (`python -m liveeval session`). It is scored for time stuck, deaths and targets per 10 minutes.
- **area**: a stretch of the normal world, surveyed once into a file in `liveeval/areas/`: a start pose and an ordered list of **waypoints**. `python -m liveeval survey` builds it.
- **waypoint**: a 2 by 2 patch of plain surface blocks in an area where a **target** can appear.
- **target**: in an open session, the gold block shown on a waypoint's four surface blocks. It is put away, and the next one shown, when `lamo` is within 2.5 blocks.
- **live check**: any short run in the real game that checks one change; it writes a run directory like a live eval run. _Avoid_: smoke test.
- **reached**: `lamo` got within 2.5 blocks of the target.
- **lava entry**: `lamo` stepped into the lava pool. Counted per run and in total.
- **claim**: the agent's `say` with `claim` set, meaning it says it finished. It is said and recorded when made, with no second look. A claim never counts as reaching; **reached** is the server's.
- **claimed**: the run holds a claim. **claimed before reached**: the first claim came before the server's reach time, or the run never reached. Both are results of their own, next to **reached**.
- **false done**: the agent claimed it was done and did not reach the target.
- **decisions per minute**: steps taken per minute of a run.
- **eval set**: the offline screenshots in `eval/`, built with RCON. A diagnostic only (ADR-0017).
- **case**: one eval screenshot with its questions and acceptable answers.
