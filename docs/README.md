# Docs

Each file answers one question.

| File | Question |
| --- | --- |
| [OWNER_RULES.md](OWNER_RULES.md) | What did the owner fix in advance? |
| [STACK.md](STACK.md) | What runs where, and how do I watch it? |
| AGENT_LOOP.md | How does the agent decide, and what was tried before it? |
| [LIVE_TESTS.md](LIVE_TESTS.md) | What do the live scenarios measure, and what did they show? |
| [LOGS.md](LOGS.md) | What does a run log, where, and how long is it kept? |
| [KNOWN_ISSUES.md](KNOWN_ISSUES.md) | What is broken or unfinished, in priority order? |

Other places to look:

- `../RUNBOOK.md` has the commands for the whole stack.
- `../server/PAPER_CONFIG.md` lists every Paper setting changed and why.
- `../mod/README.md` has the bridge API and how to rebuild the mod.
- `../agent-ts/README.md` has the agent: flags, the request, how a step runs, tests and live results.
- `../prompts/README.md` has the prompt files and their placeholders.
- `../liveeval/` is the live evaluator. Commands are in `LIVE_TESTS.md`.
- `../eval/DECISION_MODELS.md` lists every decision model tried and the offline results.
- `../bench/RESULTS.md` has the renderer and server benchmarks.
- V0_1.md: what v0.1 was (the tagged Python loop), how it scored, and the prompt comparison.
- [adr/](adr/README.md): the decisions. ADR-0018 is why the async TS harness is the agent.
- [AGENT_DESIGN.md](AGENT_DESIGN.md): the design for the next agent: async, long-running, memory, compaction, safety, build order.
