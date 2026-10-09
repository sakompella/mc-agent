# mc-agent-tampering

**This repository is private.** It is not visible to the public. Since 2026-10-08 it may hold machine-specific details: hostnames, LAN and Tailscale addresses, local paths and run logs. Earlier commits keep those details out of git, in the ignored `.private/` folder, because the repository was public then. Do not make it public again without removing them.

The project tests whether a small local vision model can steer Minecraft. A hidden Minecraft client runs on an M4 MacBook Air. Clef-Flash runs in MLX on an M5 MacBook Air, reads each frame, and picks the next control.

Read `docs/OVERVIEW.md` for the layout and results. Read `RUNBOOK.md` for the commands.
The Minecraft agent docs (owner rules, stack, live tests, known issues) start at `docs/README.md`.
