# Docs

Each file answers one question.

| File | Question |
| --- | --- |
| [adr/](adr/README.md) | What was decided, and who approved it? |
| [STACK.md](STACK.md) | What runs where, and how do I watch it? |
| AGENT_LOOP.md | How does the agent decide, and what was tried before it? |
| [LIVE_TESTS.md](LIVE_TESTS.md) | What do the live scenarios measure, and what did they show? |
| [LOGS.md](LOGS.md) | What does a run log, where, and how long is it kept? |
| [KNOWN_ISSUES.md](KNOWN_ISSUES.md) | What is broken or unfinished, in priority order? |
| [CONTROL_CONTRACT.md](CONTROL_CONTRACT.md) | What must hold whenever control of `lamo` changes hands or input is sent? |
| VIEWER_FEED.md | How do I turn on the mod's viewer feed, and what does it send? |

Other places to look:

- `../RUNBOOK.md` has the commands for the whole stack.
- `../server/PAPER_CONFIG.md` lists every Paper setting changed and why.
- `../mod/README.md` has the bridge API and how to rebuild the mod.
- `../viewer/README.md` has the 3D viewer page that draws the viewer feed.
- `../agent-ts/README.md` has the agent: how it works, the live mode, its flags and tests. Its prompts: the standing file `agent-ts/prompts/agent.md` for the main conversation, `agent-ts/src/policy/gui-sonnet.ts` for the GUI controller.
- `../liveeval/` is the live evaluator. Commands are in `LIVE_TESTS.md`.
- `../eval/DECISION_MODELS.md` lists every decision model tried and the offline results.
- `../bench/RESULTS.md` has the renderer and server benchmarks.
- V0_1.md: what v0.1 was (the tagged Python loop), how it scored, and the prompt comparison.
- [AGENT_DESIGN.md](AGENT_DESIGN.md): the design for the next agent: async, long-running, memory, compaction, safety, build order.
