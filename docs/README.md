# Docs

Each file answers one question.

| File | Question |
| --- | --- |
| [adr/](adr/README.md) | What was decided, and who approved it? |
| [STACK.md](STACK.md) | What are the server, client and bridge, and how do I watch it? |
| [LIVE_TESTS.md](LIVE_TESTS.md) | How is the agent scored in the game? Results are in [results/](results/). |
| [LOGS.md](LOGS.md) | What does a run log, where, and how long is it kept? |
| history/ | What did earlier setups and agents (v0.1, Clef) do and score? The controller agent is at tag `controller-agent-final`; the 3D viewer and the mod's viewer feed are at tag `viewer-final`. |
| research/ | Dated research notes: mods, hidden windows, second macOS users, decision models and pricing |
| [agents/](agents/) | How agent skills use this repo's issue tracker, labels and domain docs |

Other places to look:

- GitHub Issues (`agents/issue-tracker.md`) hold what is broken, unfinished or next, and what waits on the user.
- `../RUNBOOK.md` has the commands for the whole stack and which machine holds which role.
- `../CONTEXT.md` has the vocabulary.
- `../mod/README.md` has the bridge API and how to rebuild the mod.
- `../sandbox/README.md` has the agent (`agent`), the sandbox launcher, the broker, `program run` and the seccomp profile pin; `../mcsdk/README.md` the SDK's calls and errors.
- `../server/PAPER_CONFIG.md` lists every Paper setting changed and why.
- `../core/README.md` has the shared Python-compatible JSON, numbers and text, and how their Python vectors are kept.
- `../run-viewer/README.md` has the page that shows a programming-agent run, live or replayed.
- `../testbots/README.md` has the scripted test bots.
- `../bench/RESULTS.md` has the renderer and server benchmarks.
