# mc-agent-tampering

**This repository is private.** Its history contains machine-specific details: hostnames, LAN and Tailscale addresses, local paths and run logs. Do not make it public without removing them from the whole history.

An agent plays Minecraft from what a player sees. The programming agent (`sandbox/`, `docs/PROGRAMMING_AGENT.md`) is one long Claude conversation that writes and runs its own TypeScript programs against the game, in a sandbox. The controller agent before it is at tag `controller-agent-final`, and the Python loop that was v0.1 at tag `v0.1`. A hidden Minecraft client and its bridge mod run on the client machine, and the Paper server on the server host (`RUNBOOK.md` says which machines).

Start with `AGENTS.md`, then `CONTEXT.md` for the vocabulary, `docs/README.md` for the docs and `RUNBOOK.md` for the commands. Decisions are in `docs/adr/`.
