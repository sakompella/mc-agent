# 0016. Keep adaptive thinking at medium effort

- Status: accepted
- Date: 2026-10-09
- Approved by: user, 2026-10-19 (written by an agent, 2026-10-09)

## Context

Measured on the one-model agent of v0.1 (`docs/history/v0-1.md`, tag `v0.1`), before the mind and the two action modes (ADR-0021). Offline, Sonnet with thinking off (`between_tools`, low effort) was as accurate and faster.

## Decision

Keep adaptive thinking at medium effort. Live, thinking off entered lava in 10 of 10 runs, against 2 of 10 for adaptive.

Today this covers the Claude models that play: the mind and careful movement (Opus, Sonnet and Haiku, all adaptive at medium). The GUI controller runs adaptive thinking at low effort, for speed. Cruise's instinct is a decision model and has no thinking setting. Turning thinking off or down for a model that moves the player needs a live test first.

## Consequences

The offline eval does not predict hazard safety.

## Evidence

docs/LIVE_TESTS.md
