# Docs

Each file answers one question. Start with [ARCHITECTURE.md](ARCHITECTURE.md).

| File | Question |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | What are the parts, how does a run flow through them, and where does each live? |
| [adr/](adr/README.md) | What was decided, and who approved it? |
| [STACK.md](STACK.md) | What are the server, client and bridge, and how do I watch it? |
| [LIVE_TESTS.md](LIVE_TESTS.md) | How is the agent scored in the game? Results are in [results/](results/). |
| [LOGS.md](LOGS.md) | What does a run log, where, and in what shape? |
| history/ | What did earlier setups and agents (v0.1, Clef) do and score? The controller agent is at tag `controller-agent-final`; the 3D viewer and the mod's viewer feed are at tag `viewer-final`. |
| research/ | Dated research notes: mods, hidden windows, second macOS users, decision models and pricing |
| [agents/](agents/) | How agent skills use this repo's issue tracker, labels and domain docs |

Outside `docs/`:

- GitHub Issues (`agents/issue-tracker.md`) hold what is broken, unfinished or next, and what waits on the user.
- `../RUNBOOK.md` has the commands for the whole stack and which machine holds which role; `../CONTEXT.md` the vocabulary.
- Package READMEs: `../mod/` (the bridge API), `../sandbox/` (the agent, launcher, broker, seccomp pin), `../mcsdk/` (the SDK's calls and errors), `../run-viewer/`, `../testbots/`, `../core/`, `../client/`, `../server-plugin/lamo-telemetry/`.
- The library of learnings and skills that runs may start with at `/library` (ADR-0050) lives outside the repo; `../RUNBOOK.md`, "Library", has its commands.
- `../server/PAPER_CONFIG.md` lists every Paper setting changed and why; `../bench/RESULTS.md` has the renderer and server benchmarks.
