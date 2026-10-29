# mc-agent-tampering

> **This README may not be accurate.** It will be rewritten once the agent settles (#148). Until then, trust `CONTEXT.md`, the ADRs and `RUNBOOK.md` over it.

**This repository is private.** Its history contains machine-specific details: hostnames, LAN and Tailscale addresses, local paths and run logs. Do not make it public without removing them from the whole history.

An agent plays Minecraft from what a player sees. The programming agent (`sandbox/`) is one long Claude conversation that writes and runs its own TypeScript programs against the game, in a sandbox. The controller agent before it is at tag `controller-agent-final`, and the Python loop that was v0.1 at tag `v0.1`. A hidden Minecraft client and its bridge mod run on the client machine, and the Paper server on the server host (`RUNBOOK.md` says which machines).

## The idea

In the controller agent a mind gave an instruction, and a controller chose each input. The programming agent writes TypeScript instead. It writes TypeScript files, runs them with `bun run` from its shell, reads their logs, and changes them when they fail. The harness gives it fair plumbing, model access and persistence, and almost nothing else. Navigation, gathering, crafting and recovery are the agent's own code. The failures measured with the controller agent (reached but never claimed, scanning at doorways, search drift, water) are its first test cases: the question is what the agent writes to get past them.

The limit stays the fair player's (ADR-0030): the agent may do what a human player could do fairly, and sees no coordinates, F3 data (beyond the camera's pitch and yaw and the in-block position), server state or evaluator data.

The decisions are ADR-0042 to ADR-0045 (`docs/adr/human-approved/`). The specs are issues [#75](https://github.com/sakompella/mc-agent-tampering/issues/75), [#76](https://github.com/sakompella/mc-agent-tampering/issues/76), [#77](https://github.com/sakompella/mc-agent-tampering/issues/77), [#78](https://github.com/sakompella/mc-agent-tampering/issues/78) and [#117](https://github.com/sakompella/mc-agent-tampering/issues/117). `sandbox/README.md` and `mcsdk/README.md` hold the commands and the SDK.

Start with `AGENTS.md`, then `CONTEXT.md` for the vocabulary, `docs/README.md` for the docs and `RUNBOOK.md` for the commands. Decisions are in `docs/adr/`.
