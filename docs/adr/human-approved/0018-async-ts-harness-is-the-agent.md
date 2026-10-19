# 0018. The async TS harness is the agent; the Python agent is removed

- Status: superseded by [0020](0020-async-agent-only.md) for the choice of agent. The removal of the Python agent stands.
- Date: 2026-10-09
- Approved by: the user, 2026-10-09

## Context

ADR-0008 made two TypeScript harnesses and kept the Python loop as the reference "until a TS harness matches it live". The async harness (`agent-ts/`) now sends v0.1's request, and the user decided it is the agent.

The evidence, all from 2026-10-09:

- **Identical request.** With no steering, the request bodies match v0.1's key by key, in order, with the same text and image bytes (6 of 6 steps against a fake endpoint and bridge, same headers and `/input` bodies). `agent-ts/test/prompt.test.ts` builds v0.1's saved requests byte for byte.
- **Offline parity.** One recorded lava frame, 60 calls each, same time, real endpoint. The opening is `turn_left 15` in 41 of 60 calls for Python and 39 of 60 for the harness (Fisher p = 0.84). Thinking tokens per call are 85 and 99, reasons the same length, latency p50 1.7 to 2.0 s in both.
- **Live gap not significant.** 90 s runs, interleaved, one arena layout. Lava runs with an entry: 1 of 10 for Python and 4 of 10 for the harness (95% Wilson 2 to 40% and 17 to 69%, Fisher p = 0.30). Both reached the gold in 8 of 10 lava runs, with median times of 28.9 and 30.1 s. Gold: Python 3 of 5, harness 5 of 5. The control's own rate moved from 2 of 10 to 1 of 10 between sessions, as much as the gap.

## Decision

The async TS harness is the agent. The Python agent is removed from the tree: the loop, the backends (Sonnet, Haiku, Luna, planner, vote, Jev), the policy and schema, the bridge client and the experiment runners. The Python evaluator stays, as `liveeval/` (`python -m liveeval`), and its default agent is `bun run agent-ts/src/main.ts`, label `ts-async`. Other agents are scored with `--agent-cmd`.

## Consequences

- The Python agent lives on in git history. The loop is at tag `v0.1`. The runners (`fast_eval`, `vote_eval`, `prompt_eval`, `prompt_live`) and the other backends are in commit `1562446`, the last one that has them.
- The prompt files moved to `prompts/`, read by both TS harnesses.
- Nothing compares live against Python from now on. The saved golden fixtures (`agent-ts/test/fixtures/v01_requests.json`, `agent-ts-blocking/test/fixtures/python-golden.json`) are frozen records of v0.1's request. The scripts that ran Python beside the harnesses are gone.
- `agent-ts-blocking/` stays until the user decides about it.
- This supersedes the line in ADR-0008 that Python stays the reference. A new Python agent needs a new ADR.
- ADRs 0001, 0010 and 0011 name `agent/live_eval.py` and `agent/prompts/`. Those are now `liveeval/run.py` and `prompts/`.
- At 10 runs the live comparison cannot show that the harness adds no risk. A seeded set of layouts with at least 20 runs a variant is the next test.

## Evidence

agent-ts/README.md, docs/history/v0-1.md, docs/history/agent-loop-2026-10-09.md
