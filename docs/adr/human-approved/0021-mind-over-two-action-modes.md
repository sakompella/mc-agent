# 0021. A mind over two action modes

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11 (names and the careful-mode model, 2026-10-14)

## Context

The probe in `_research/spatial_probe.md` shows the models that judge 3D best are the slowest: Opus 5.5 takes about 7.6 s per answer. Fast models steer well but judge routes badly. Assigning each model a list of probe question types (design v3) was rejected as fitted to the probe.

## Decision

Split the work by time scale. Opus 5.5 is the **mind**: purpose, goals, plans and chat. Under it, the agent acts in one of two modes:

- **cruise mode**: the input controller keeps moving by default, and the fast decision model (the Decider, ADR-0019) updates the movement asynchronously and often. This layer is **instinct**. This knowingly acts on information up to about a second old.
- **careful mode**: instinct is off, and the **movement** layer chooses each action. Sonnet 5.5 is the tentative model; Haiku 5.5 at medium effort gets tested for it too.

Names mind, movement and instinct: the user, 2026-10-14.

## Consequences

The Sonnet-only alternative required by ADR-0019 remains. Who switches modes, and when, was left open here; ADR-0037 (ai-approved, not yet approved by the user) answers it: the mind and movement switch, no harness rule does. Code mode (the model writing short programs of actions) fits careful mode, and is deferred with no issue open (the user, 2026-10-15). In the prototype, Sonnet checked the view before acting in 3 of 20 programs and Opus in 17 of 20, so careful mode should work on its own first. Revisit once it does.

## Evidence

`_research/spatial_probe.md`, `_research/control_design_v4.md`, `_research/codemode_proto/REPORT.md`
