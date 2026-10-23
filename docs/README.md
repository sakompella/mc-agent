# Docs

Each file answers one question.

| File | Question |
| --- | --- |
| [adr/](adr/README.md) | What was decided, and who approved it? |
| [AGENT_DESIGN.md](AGENT_DESIGN.md) | What shape does the agent have, and why? |
| [PROGRAMMING_AGENT.md](PROGRAMMING_AGENT.md) | What is the planned programming agent, what exists for it, and what comes first? |
| [CONTROL_CONTRACT.md](CONTROL_CONTRACT.md) | What must hold whenever control of `lamo` changes hands or input is sent? |
| [STACK.md](STACK.md) | What are the server, client and bridge, and how do I watch it? |
| [LIVE_TESTS.md](LIVE_TESTS.md) | How are agents scored in the game, what did the tests show, and which test switches exist? |
| [LOGS.md](LOGS.md) | What does a run log, where, and how long is it kept? |
| [KNOWN_ISSUES.md](KNOWN_ISSUES.md) | What is broken or unfinished, in priority order? What waits on the user, and what is next? |
| VIEWER_FEED.md | How do I turn on the mod's viewer feed, and what does it send? |
| history/ | What did earlier setups and agents (v0.1, Clef) do and score? |
| research/ | Dated research notes: mods, hidden windows, second macOS users, decision models and pricing |
| [agents/](agents/) | How agent skills use this repo's issue tracker, labels and domain docs |

Other places to look:

- `../RUNBOOK.md` has the commands for the whole stack and which machine holds which role.
- `../CONTEXT.md` has the vocabulary.
- `../agent-ts/README.md` has the agent: how it works, the live mode, its flags and tests. Its prompts: the standing file `agent-ts/prompts/agent.md` for the mind, `agent-ts/src/policy/gui-sonnet.ts` for the GUI controller.
- `../mod/README.md` has the bridge API and how to rebuild the mod.
- `../sandbox/README.md` has the sandbox launcher, the broker and the seccomp profile pin.
- `../server/PAPER_CONFIG.md` lists every Paper setting changed and why.
- `../viewer/README.md` has the 3D viewer page that draws the viewer feed.
- `../testbots/README.md` has the scripted test bots.
- `../eval/README.md` and `../eval/DECISION_MODELS.md` have the offline eval set and every decision model tried.
- `../bench/RESULTS.md` has the renderer and server benchmarks.
