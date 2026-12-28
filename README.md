# mc-agent

An evaluation environment for LLMs to interact with minecraft in a realtime-ish environment without extending into questionably useful client mods

This is a work in progress.

I test whether a model can finish a task in Minecraft within a time limit. The model gets 5 minutes to make a crafting table, 30 minutes to make an iron sword or 4 hours to kill the Ender Dragon. The 19 tasks also include counting cows in a pen and talking to another player.

## How the model plays

A run is one long conversation. The model writes TypeScript programs and runs them in a sandbox. A Fabric mod lets those programs read what a player could see and send key presses, mouse movements and clicks to the game.

The model gets a text description and can ask for a screenshot. It gets no coordinates, server state or information from the evaluator. By default I let it see in every direction without turning.

Minecraft keeps running while the model thinks. In eight 30-minute runs on the iron sword task, the model took a turn every 7 to 13 seconds. Its programs sent 18 to 34 inputs per turn. The game pauses only if the model hits a rate limit or the agent loses its connection to the controls.

The evaluator checks the player's inventory, statistics and advancements on the server. The model never sees its score. I count a run only if the agent could act for at least 80% of the time, no client settings changed and no telemetry went missing.

## Results

I ran both models from December 22 to 27, 2026, with the same agent code within each task. Both used medium effort except that Sonnet used high effort on the Ender Dragon task.

| Task | Time limit | World | Opus 5.6 | Sonnet 5.6 |
|---|---|---|---|---|
| Make an iron sword | 30 min | 1 | 12 min 0 s | 23 min 54 s |
| Make an iron sword | 30 min | 2 | 10 min 44 s | 25 min 0 s |
| Make an iron sword | 30 min | 3 | Not run | Not made |
| Make an iron sword | 30 min | 4 | Not run | 25 min 55 s |
| Reach the Nether | 2 h | 1 | 91 min | Not reached |
| Reach the Nether | 2 h | 2 | Not reached | Not reached |
| Kill the Ender Dragon | 4 h | 1 | Never reached the Nether | Never reached the Nether |

Each run starts from the same save for that world. Which mobs spawn and how they behave still vary. Each time or failure in the table comes from a single run, so I can't tell how often either model would succeed.

## Why runs fail

I had Sonnet 5.6 review 154 failed runs and team games. In 102 of them (66%), the model's program kept going without a working check for what went wrong. For example, some programs never checked how much air the player had left or whether the player was stuck. Drowning decided 35 of the 154 games.

Only some of Sonnet's labels have been checked. Of the 154 games, 147 predate December 7 and used older agent code. The sample skews toward a few maps and Sonnet 5.5.

## Where to start

| File | What it covers |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | How a run works |
| [Live tests](docs/LIVE_TESTS.md) | Tasks and scoring |
| [Runbook](RUNBOOK.md) | Setup and commands |
| [Glossary](CONTEXT.md) | Project terms |
| [Decisions](docs/adr/) | Design decisions |
| [AGENTS.md](AGENTS.md) | Rules for coding agents |

## Checks

There is no one-command setup for a live run. It needs a model API key, a Paper server, a hidden Minecraft client and a sandbox host. The server, client and sandbox can share a Linux machine.

The checks and most tests need none of that.

```sh
nix develop
for dir in . sandbox mcsdk testbots; do bun install --cwd $dir; done
bun run check:all
bun run test:all
```

## License

MPL-2.0 (`LICENSE`), except the files listed in `THIRD_PARTY_NOTICES.md`. This is not an official Minecraft product and is not approved by or associated with Mojang or Microsoft. The repo includes no game files. Running the server means you accept the [Minecraft EULA](https://www.minecraft.net/en-us/eula).
