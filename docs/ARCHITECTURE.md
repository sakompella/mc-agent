# Architecture

How the parts fit, for a new reader. Vocabulary is in `../CONTEXT.md`, decisions in `adr/`, commands in `../RUNBOOK.md`.

An agent plays Minecraft from what a player sees on screen, read first as text, with the frame available beside it but not required (ADR-0047). The programming agent writes TypeScript programs and runs them against the game from a sandbox. An evaluator sets up a task, runs the agent on it and scores it from server state the agent never sees.

```
                      RCON, telemetry: evaluator only
   liveeval ─────────────────────────────────────────────► Paper server
      │  starts, signals, reads                             + lamo-telemetry
      ▼                                                          ▲
   agent main loop ── model calls ──► model routes               │ game
      │ bash, read, write, edit                                  │ protocol
      ▼                                                          │
   ┌ sandbox container (no network) ┐                     hidden client
   │ program ── mcsdk ──┐           │                     + lamo mod (bridge)
   └────────────────────┼───────────┘                          ▲
                        ▼                                      │ HTTP, token
                     broker ───────────────────────────────────┘
                (holds the token and the model keys)

   run viewer ◄── reads the run's records under logs/
```

## One run

1. `liveeval` saves the arena, builds the scene over RCON, opens a telemetry run on the server and starts `sandbox/src/cli.ts agent` with the objective and a time cap.
2. The agent's main loop, one durable conversation on the host, calls the model. Its tools are `read`, `write`, `edit` and `bash`, which act inside an isolated container that has only the workspace, the SDK and the broker's socket.
3. The agent writes TypeScript files and runs them with `bash`. A program imports `mcsdk`, which talks to the broker over that socket.
4. The broker is the only process that holds the bridge token and the model keys. It carries out game actions (`observe`, `move`, `look`, `aim`, `interact`, `gui.click`, `say`) and AI calls for the program that holds control, and traces every request.
5. The bridge in the client mod serves frames and applies input on the game thread; the hidden client is `lamo`, a player on the Paper server.
6. While the agent plays, `liveeval` polls the server for milestones, records the client's screen and freezes the game while the run is paused, for a model rate limit or a lost control session.
7. At done or the time cap `liveeval` tells the agent the run is over (SIGUSR1); the agent gets one post-run turn to file papercuts and leave programs and notes for its later runs, and stops. `liveeval` scores, restores the arena and writes `run.json`.
8. The run viewer replays the run from its records; `liveeval history`, `bench report` and `export-harbor` read `run.json`, and `liveeval rescore` judges it again with the current code.

The agent gets only what a player's screen shows (ADR-0030): no coordinates, F3 data beyond the camera's pitch and yaw and the in-block position, server state or evaluator data.

## Where each part lives

| Part | Where | What it is |
| --- | --- | --- |
| Hidden client | `client/`, `tools/guard/`, `tools/src/setup-instances.ts` | The Fabric client instance, its Linux launcher, and on a Mac the window guard |
| Bridge mod | `mod/` | The `lamo` Kotlin mod: HTTP API for frames, input, chat and screen reads (`../mod/README.md`) |
| Paper server | `server/` | `run.sh`, server config and the pinned Paper build (`../server/PAPER_CONFIG.md`) |
| Telemetry plugin | `server-plugin/lamo-telemetry/` | Records what happens to `lamo` for the evaluator; makes the bench's task worlds |
| Broker, sandbox, agent | `sandbox/` | The broker, the container launcher, the main loop and the `agent`, `program run` and `reconcile` commands (`../sandbox/README.md`) |
| SDK | `mcsdk/` | What agent code imports; type-checked and tested from `sandbox/` (`../mcsdk/README.md`) |
| Evaluator | `liveeval/` | Scenes, bench tasks, scoring, run records and the readers of them (`LIVE_TESTS.md`, `LOGS.md`) |
| Run viewer | `run-viewer/` | Read-only page that shows a run live or replayed (`../run-viewer/README.md`) |
| Tools | `tools/` | `mc.sh` (the stack), host tools in `tools/src/`, `verify.sh` (the merge gate) |
| Training | `training/` | A separate uv project in the training service's Python: token counts, the render, trained-token and serving-parity check, fine-tuning (optionally with thinking masked) on the examples `tools/src/distill-export.ts` makes from recorded runs, the sampled parse check of a checkpoint, and `synthetic.py`'s synthetic examples from the docs (`../training/README.md`, ADR-0046) |
| Shared and test code | `core/`, `testbots/` | JSON, numbers and text the TypeScript packages share; scripted players for live tests |

Which machine holds which role (client machine, server host, inference host) is in `../RUNBOOK.md`; the server, client and bridge settings are in `STACK.md`.
