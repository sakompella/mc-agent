# 0021. A planner over two action modes

- Status: accepted
- Date: 2026-10-11
- Approved by: the user, 2026-10-11

## Context

The probe in `_research/spatial_probe.md` shows the models that judge 3D best are the slowest: Opus 5.5 takes about 7.6 s per answer. Fast models steer well but judge routes badly. Assigning each model a list of probe question types (design v3) was rejected as fitted to the probe.

## Decision

Split the work by time scale. Opus 5.5 is the planner: purpose, goals, plans and chat. Under it, the agent acts in one of two modes:

- **cruise mode**: the input controller keeps moving by default, and the fast decision model (the Decider, ADR-0019) updates the movement asynchronously and often. This knowingly acts on information up to about a second old.
- **careful mode**: the fast decision model is off, and Sonnet 5.5 chooses each action.

The names "planner" and the name of the layer under it are not final.

## Consequences

The Sonnet-only alternative required by ADR-0019 remains. Who switches modes, and when, is still open. Code mode (the model writing short programs of actions) fits careful mode, and is deferred.

## Evidence

`_research/spatial_probe.md`, `_research/control_design_v4.md`, `_research/codemode_proto/REPORT.md`
