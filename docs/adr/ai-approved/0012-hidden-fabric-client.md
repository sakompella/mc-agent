# 0012. Hidden Fabric client with a bridge mod

- Status: accepted
- Date: 2026-10-09
- Approved by: Agent, 2026-10-07 (not yet approved by the owner)

## Context

The agent needs frames and input without a visible window or OS-level input.

## Decision

Fabric 1.21.11 with Sodium and Lithium, plus the `clef-bridge` mod, which captures frames and applies input inside the game. A guard process enforces that the window stays hidden.

## Consequences

Renderer and mod choices are benchmarked in `bench/RESULTS.md`.

## Evidence

bench/RESULTS.md, _research/stealth_design.md
