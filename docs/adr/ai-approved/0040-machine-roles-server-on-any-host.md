# 0040. Machine roles, and the server on any host

- Status: accepted
- Date: 2026-10-18
- Approved by: the user asked for it, 2026-10-18 ("update AGENTS.md to allow server infra to be generic"; "ADRs shouldn't have machine specific info"). Written by an agent. Supersedes 0002.

## Context

ADR-0002 named machines: which laptop runs the clients and which VM runs the server. When the server's host went offline, the server had to be rebuilt by hand elsewhere from a backup. `tools/mc.sh sync-server` now builds a whole server directory from git plus `run/site.env`, and a fresh world from the pinned seed rebuilds every liveeval scene exactly.

## Decision

There are three roles, and machines are assigned to them outside the ADRs:

- The **client machine** runs the Minecraft clients (hidden client, bridge, guard). Only one machine has this role.
- The **server host** runs the Paper server. It is whichever Linux host or Mac `run/site.env` names, started through `server/run.sh`. All server code, scripts and config are in git; the only untracked inputs are the secrets in `run/site.env` and generated data (world, logs, caches).
- The **inference host** runs local model inference when asked. It runs no Minecraft.

## Consequences

Which machine holds which role lives in `RUNBOOK.md` and `CONTEXT.md`, not in ADRs. Moving the server is `sync-server` on the new host, a new `run/site.env`, and a live check. Server settings change only in `server/`.
