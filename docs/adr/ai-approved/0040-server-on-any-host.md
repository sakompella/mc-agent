# 0040. The server runs on any host that run/site.env names

- Status: accepted
- Date: 2026-10-18
- Approved by: the user asked for it, 2026-10-18 ("update AGENTS.md to allow server infra to be generic"). Written by an agent. It replaces the server location in ADR-0002; the rest of ADR-0002 stands.

## Context

ADR-0002 put the Paper server in the `mac-b-vm` VM on the M5. When the M5 was off on 2026-10-17/18, the server had to be rebuilt by hand on the M4 from a backup. `tools/mc.sh sync-server` (629f603) now builds a whole server directory from git plus `run/site.env`, and a fresh world from seed 424242 rebuilds every liveeval scene exactly.

## Decision

The server runs on whichever host `run/site.env` points at: a Linux host through its systemd user unit, or a Mac through `server/run.sh`. Candidate hosts are `server-box`, the `mac-b-vm` VM and the M4. All server code, scripts and config are in git; the only untracked inputs are the secrets in `run/site.env` and generated data. Minecraft clients still run only on the M4, and nothing Minecraft runs on the M5 macOS.

## Consequences

Moving the server is `sync-server` on the new host, a new `run/site.env`, and a live check. `RUNBOOK.md` names the current host. Server settings change only in `server/`.
