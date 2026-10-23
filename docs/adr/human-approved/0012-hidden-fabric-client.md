# 0012. Hidden Fabric client with a bridge mod

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-15

## Context

The agent needs frames and input without a visible window or OS-level input.

## Decision

Fabric 1.21.11 with Sodium and Lithium, plus the `lamo` mod, which captures frames and applies input inside the game. A guard process enforces that the window stays hidden.

Minecraft stays on 1.21.11 (the user, 2026-10-22). Rechecked that day against primary sources: 1.21.11 is still served by Paper, Fabric, ReplayMod, CoreProtect and BlueMap, so the newer 26.x releases (Java 25, a port of the mod) buy nothing yet.

## Consequences

Renderer and mod choices are benchmarked in `bench/RESULTS.md`. The version check is in `docs/results/2026-10-22-version-check.md`.

## Evidence

bench/RESULTS.md, _research/stealth_design.md
