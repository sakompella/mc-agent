# mc-agent-tampering

**This repository is private.** Its history contains machine-specific details: hostnames, LAN and Tailscale addresses, local paths and run logs. Do not make it public without removing them from the whole history.

An agent plays Minecraft from what a player sees. The agent in `agent-ts/` is a mind (one long Claude Opus 5.5 conversation) over two action modes: cruise, where a fast decision model keeps it moving, and careful, where a Claude model picks each action. A GUI controller works menus (`docs/AGENT_DESIGN.md`). The Python loop that was v0.1 is at tag `v0.1`. A hidden Minecraft client and its bridge mod run on the client machine, and the Paper server on the server host (`RUNBOOK.md` says which machines).

Start with `AGENTS.md`, then `CONTEXT.md` for the vocabulary, `docs/README.md` for the docs and `RUNBOOK.md` for the commands. Decisions are in `docs/adr/`.
