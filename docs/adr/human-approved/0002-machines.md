# 0002. Clients on the M4, server in the M5 Linux VM

- Status: superseded by 0040
- Date: 2026-10-09
- Approved by: the user, 2026-10-07 and 2026-10-09

## Context

The M5 Mac must not run Minecraft. The user moved the server off the M4 on 2026-10-09.

## Decision

Minecraft clients (the hidden client, the bridge, the guard) run only on the M4. The Paper server runs in the Linux VM `mac-b-vm` on the M5, bound to its Tailscale address. Nothing Minecraft runs on the M5 macOS itself; the M5 host is used only for model inference when asked.

## Consequences

The server is reached over Tailscale; RCON details live in `run/site.env`. See ADR-0003.

## Evidence

the rules list of 2026-10-09 (`git show cc21cc1:docs/OWNER_RULES.md`), docs/STACK.md
