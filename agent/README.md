# Screenshot-only agent loop

Overview, owner rules, live results and known issues are in [../docs/README.md](../docs/README.md).

## Sonnet mode (default)

Claude Sonnet 5.5 is the whole brain. Each step it gets the newest frame, the objective and its last 5 (control, reason) pairs. It returns JSON `{control, duration_ms | turn_deg, reason}`. There are no fixed questions and no policy table. Code in `agent/sonnet.py` parses the reply at the boundary (anything invalid becomes `stop`) and sends one bounded pulse: 250, 500 or 1000 ms for forward, jump_forward, strafe_left/right and back_off, and 15, 45 or 90 degrees for turns. `done` ends the episode as `reached`. `stop` and `close_menu` need no amount.

The call goes to the endpoint (`model-endpoint.example/v1/messages`, model `claude-sonnet-5-5`, adaptive thinking, medium effort) over one reused `httpx.Client`. The key comes from `$MODEL_API_KEY` or `~/.prime/agent/models.json` and is never logged. A call that takes over 8 s is dropped and logged. Steps are capped by `--max-steps`.

```sh
uv run --with httpx --with python-dotenv python -m agent "walk to the gold block" --seconds 90
```

Other LLM modes, same loop and logs: `--backend haiku` (Haiku, three-word reply, fast), `planner` (Sonnet writes an instruction, Haiku acts), `vote --samples 5 --threshold 0.6` (Haiku sampled N times at once, act on vote share). `--backend luna --effort none|low` (GPT-6 Luna through the Responses API, same prompt and parser as Haiku) and `--backend planner --executor luna`. `python -m agent.fast_eval run|report` compares fast executors offline. Speed flags `--frame 320x180:jpeg:70` and `--overlap 0.4`. Details and results are in ../docs/AGENT_LOOP.md. `python -m agent.vote_eval` scores voting offline on 30 eval cases.

Jev mode is still here: `--backend pplx|clef_cloud|openjev`. The rest of this file describes it.

---

Reads the newest frame from the hidden client's bridge, asks a fixed set of visual questions, maps the answers to one short control, and sends it. The model sees pixels and the objective text, nothing else.

## Run

```sh
tools/mc.sh up
uv run --with python-dotenv python -m agent "walk to the gold block" --seconds 60
```

Flags: `--backend pplx|clef_cloud|openjev` (default `pplx`), `--seconds`, `--max-age-ms` (default 1000), `--env-file` (default `~/repos/projects/mc-agent-tampering/.env`, holds `OPENROUTER_API_KEY`), `--log`.

- `pplx`: Perplexity Decider through OpenRouter.
- `clef_cloud`: Cloudflare Workers AI. Needs `bunx cf auth whoami` to work; the account id and OAuth token come from the `cf` CLI.
- `openjev`: needs `OPENJEV_API_KEY` in the env file.

HTTP goes through `eval/adapters.py` (`JevSystemOne`). Keys are never printed or logged.

## One step

1. Fetch the newest frame (PNG, 640x360). Skip it if its id was already decided.
2. Ask the five questions below. One request in flight at a time.
3. Parse the answers into a `Perception`, then `policy.choose` returns a `Control`. A failed request or unparsable answer gives `stop`.
4. If the frame is now older than `--max-age-ms` (header age plus time since fetch), drop the decision and send nothing. The previous pulse expires on its own.
5. Otherwise send the control's pulse and write one JSONL line to `logs/agent/`: frame id, frame age, answers with probabilities, control, latency, usage, error.

## Questions (same ids for every frame)

| id | answers |
| --- | --- |
| `menu` | yes, no |
| `ahead` | open, step, wall, hazard |
| `hazard` | none, lava, water, drop |
| `hostile` | none, left, ahead, right |
| `target` | left, ahead, right, not_visible |

## Policy

First matching row wins.

| Condition | Control |
| --- | --- |
| menu open | `close_menu` (tap `close_screen`) |
| hostile ahead | `back_off` (hold back 250 ms) |
| `ahead` is wall or hazard, or `hazard` is not none | turn toward the target side; target ahead or not visible: turn right |
| `ahead` is step | `jump_forward` (hold forward and jump 300 ms) |
| target ahead | `forward` (hold forward 250 ms) |
| target left or right | `turn_left` or `turn_right` (20 degrees) |
| target not visible | `turn_right` (scan) |

`stop` (release everything) is only the failure fallback. Every pulse starts with `release_all`, and held keys carry `hold_ms`, so the bridge releases them itself if the loop stalls. The bridge also releases everything after 3 s without any `/input`.

## Known limits

The policy has no memory. With a hazard in view from every heading, it turns in place and never passes the hazard. It is safe and makes no progress. Going around a pool needs a sidestep control or a memory of the last turn.

## Tests

```sh
uv run --with hypothesis --with python-dotenv python -m unittest discover -s agent/tests -t .
```

`agent/live_eval.py` builds a flat floor, a gold target and an optional lava pool with RCON, runs the loop, and scores it from RCON positions. This script holds the privileged state. The model never gets it.

```sh
uv run --with python-dotenv python -m agent.live_eval gold|lava --seconds 60
```
