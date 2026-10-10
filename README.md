# mc-agent-tampering

**This repository is private.** Its history contains machine-specific details: hostnames, LAN and Tailscale addresses, local paths and run logs. Do not make it public without removing them from the whole history.

An agent plays Minecraft from what a player sees. The agent in `agent-ts/` is one long Claude Sonnet 5.5 conversation with a fast movement controller and a GUI controller under it (`docs/AGENT_DESIGN.md`). The Python loop that was v0.1 is at tag `v0.1`. A hidden Minecraft client and its bridge mod run on an M4 MacBook Air; the Paper server runs in a Linux VM on an M5 MacBook Air.

Start with `AGENTS.md`, then `CONTEXT.md` for the vocabulary, `docs/README.md` for the docs and `RUNBOOK.md` for the commands. Decisions are in `docs/adr/`.
