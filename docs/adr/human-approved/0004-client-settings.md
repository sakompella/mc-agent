# 0004. Client settings

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09; updated 2026-10-19 with the user-approved field of view

## Context

The hidden client should use little CPU while giving the model fresh frames, and should see about as much as a player does.

## Decision

30 FPS cap, VSync off, render and simulation distance 6, `-Xms512M -Xmx5G`, and a vertical field of view of 90. The game's default is 70; most players use about 90, which shows more of the ground and the sides.

## Consequences

Frames can be up to about 33 ms older than at 120 FPS, small next to model latency. The number lives in `client/options.template.txt` and `liveeval/scene.py` (`VERTICAL_FOV`). Runs from before 2026-10-15 were captured at 70 and are not pooled with later ones; `docs/LIVE_TESTS.md` and `RUNBOOK.md` ("Spatial probe") say how each tool handles that.
