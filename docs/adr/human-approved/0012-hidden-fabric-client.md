# 0012. Hidden Fabric client with a bridge mod

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-15
- See ADR-0047 (ai-approved): the agent plays from text first, frames still available (Aditya, 2026-10-29).

## Context

The agent needs frames and input without a visible window or OS-level input.

## Decision

Fabric 1.21.11 with Sodium and Lithium, plus the `lamo` mod, which captures frames and applies input inside the game. A guard process enforces that the window stays hidden.

Minecraft stays on 1.21.11 (the user, 2026-10-22). The newer 26.x releases (Java 25, a port of the mod) buy nothing yet. Paper has marked 1.21.11 unsupported since 2026-06-15 and ships no more security fixes for it; the server stays on it by choice.

## Consequences

Renderer and mod choices are benchmarked in `bench/RESULTS.md`. The version check is in `docs/results/2026-10-22-version-check.md`.

## Evidence

bench/RESULTS.md, docs/research/stealth_design.md
