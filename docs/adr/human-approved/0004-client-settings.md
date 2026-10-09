# 0004. Client settings

- Status: accepted
- Date: 2026-10-09
- Approved by: Owner, 2026-10-09

## Context

The hidden client should use little CPU while giving the model fresh frames.

## Decision

30 FPS cap, VSync off, render and simulation distance 6, `-Xms512M -Xmx5G`.

## Consequences

Frames can be up to about 33 ms older than at 120 FPS; that is small next to model latency.

## Evidence

client/sodium-min/options.txt, client/make_launch_cmd.py
