# Context

The project's vocabulary. Use these terms in issues, code, tests and docs. Decisions live in `docs/adr/`.

## Players and machines

- **lamo**: the agent's Minecraft player. A play on "LM" (language model). The name lives in `client/player_name.txt`.
- **owner**: the person who runs this project and approves decisions (see `docs/adr/human-approved/`).
- **M4**: the MacBook Air that runs the Minecraft clients. Hostname `mac-a`.
- **M5**: the MacBook Air that hosts the `mac-b-vm` Linux VM. Nothing Minecraft runs on its macOS.
- **mac-b-vm**: the Linux VM on the M5 that runs the Paper server.

## The stack

- **server**: the Paper 1.21.11 Minecraft server in `mac-b-vm`. Its settings are recorded in `server/PAPER_CONFIG.md`.
- **hidden client**: the Fabric client on the M4 that `lamo` plays through, kept off screen by the **guard**.
- **bridge**: the `lamo` mod inside the hidden client. It serves frames and accepts input over HTTP.
- **frame**: one screenshot from the bridge, 640x360, with an id and an age.
- **frame age**: how old a frame is when it's used.
- **telemetry**: server-side event logs about tracked players, written by the plugin in `server-plugin/`. Evaluator data only.
- **model endpoint**: the Anthropic- or OpenAI-compatible service that model calls go to (ADR-0007).

## The agent

- **player**: a human playing Minecraft (for example the owner joining the server). The AI is **the agent**, never "the player"; its in-game character is `lamo`.
- **agent**: the program that turns frames into input. It is the **goal-first harness** (`agent-ts/`, called the "async TS harness" in ADR-0018). **v0.1** is the tagged version, `v0.1`: the Python loop with one model, Claude Sonnet 5.5, doing everything. The agent sends the same request.
- **harness**: the loop around the model. The agent is the async design (`docs/AGENT_DESIGN.md`). The **goal-first harness** (`agent-ts/` outside `src/player/`: one rebuilt v0.1-style request per step, a JSON reply, the press in a background phase) stays only until the new agent lands. The **blocking** harness was removed (ADR-0020); both are at tag `harnesses-final`, and the Python harness is at tag `v0.1`.
- **async**: the Unreal-style design. The model calls tools that return "running, id N" at once, the action runs in the background, and its completion arrives later as an event in one long-lived conversation (`agent-ts` at `2cbd0fd`, and the player being built). Don't use "async" for the goal-first harness.
- **evaluator**: the code that builds scenes, runs an agent and scores it from server state: `liveeval/`. It knows nothing about any one agent. It runs a command and reads the step log.
- **brain** or **backend**: which model and settings a harness uses (`--backend`).
- **step**: one decision: frame in, one control out.
- **control**: one action from the fixed set: forward, jump_forward, strafe_left, strafe_right, back_off, turn_left, turn_right, stop, close_menu, respawn, done.
- **pulse**: a control's bounded press: 250, 500 or 1000 ms, sent with **hold_ms** so it ends on its own.
- **turn**: a camera turn of 15, 45 or 90 degrees.
- **reason**: the short text the model gives with each control. The last 5 control and reason pairs are the agent's memory.
- **steering**: text the owner sends into a running episode or session (the goal-first harness and the async design).
- **watchdog**: the bridge's 3 s timer that releases every key if input stops.
- **System One**: fast, instinctual decision-making: Jev-style decision models, or minimal-thinking executors. Not used in v0.1.
- **System Two**: here, only "not System One": the model thinks as much as it chooses.
- **movement controller**: the model under Sonnet that turns a short visual instruction into one bounded move about twice a second. Always present in the agent design; its backend is swappable (Perplexity Decider, or an ordinary model such as Haiku as the non-Jev fallback).
- **GUI controller**: Sonnet 5.5 at low effort, which takes over input whenever the screen isn't the game world (inventory, containers, crafting, chat, menus) and hands back afterwards.
- **input controller**: the code that sends input to the bridge as short leases and stops it on pixel checks.
- **executor** and **planner**: in experiments, a fast model that acts and a slower model that writes its instructions.

## Testing

- **episode** or **run**: one agent session with one objective, up to a time limit.
- **objective**: the task given to the agent, such as "walk to the gold block".
- **scene**: the blocks, start pose and objective of one run, as data (`liveeval/scene.py`). `Scene.from_seed(family, seed)` is deterministic.
- **family**: a kind of scene: `gold`, `lava`, `lava_side`, `two_pools`, `cliff`, `search`, `wall`.
- **scenario**: the old name for a fixed scene: `gold`, `lava` and `search` are seed 0 of those families.
- **suite**: a fixed list of layouts (family and seed), such as `v1`, with 20 layouts.
- **layout**: one family and seed in a suite.
- **arm**: one agent command and label in a comparison.
- **pass**: one run of every layout by every arm. Two arms that ran the same layout in the same pass are a **pair**.
- **arena**: the fixed area where scenarios are built, saved and restored. One run at a time, enforced by `run/arena.lock`.
- **live eval**: running and scoring scenarios in the real game with `python -m liveeval`.
- **reached**: `lamo` got within 2.5 blocks of the target.
- **lava entry**: `lamo` stepped into the lava pool. Counted per run and in total.
- **false done**: the agent said `done` before reaching the target.
- **decisions per minute**: steps taken per minute of a run.
- **eval set**: the offline screenshots in `eval/`, built with RCON. A diagnostic only (ADR-0017).
- **case**: one eval screenshot with its questions and acceptable answers.
