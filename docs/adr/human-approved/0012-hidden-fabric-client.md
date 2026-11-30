# 0012. Hidden Fabric client with a bridge mod

- Status: accepted
- Approved: the user, 2026-10-29

## Context

The agent needs the screen's state as text, frames and input, without a visible window or OS-level input. It plays from text first (ADR-0047).

## Decision

Fabric 1.21.11 with Sodium and Lithium, plus the `lamo` mod, which reads what the screen shows, captures frames and applies input inside the game. A guard process enforces that the window stays hidden.

Minecraft stays on 1.21.11. The newer 26.x releases (Java 25, a port of the mod) buy nothing yet. Paper has marked 1.21.11 unsupported since 2026-06-15 and ships no more security fixes for it; the server stays on it by choice.

## Consequences

Renderer and mod choices are benchmarked in `bench/RESULTS.md`; the stealth design is `docs/research/stealth_design.md`. The version check is in `docs/results/2026-10-22-version-check.md`.
