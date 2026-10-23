# 0044. Actions report that input was sent, never its effect

- Status: accepted as the direction; not built
- Date: 2026-10-22
- Approved by: pending. The user decided this on 2026-10-22; move to `human-approved/` once he approves this wording.

## Context

An SDK could answer `move` with how far the player went, or `look` with the new facing. That would be convenient, and it would tell the agent things a player learns only by looking. The user wants the model to work out what happened.

## Decision

A game action returns only one of these:

- the input went out and the client applied it;
- a plumbing error: no control, a bad argument, a stale or foreign command, the client is gone.

It never returns distance moved, position, facing, whether a target was reached, or any other effect. The agent learns the effect from its next observation, which follows the fair-play limit (ADR-0030). The SDK provides no odometry.

## Consequences

- Code the agent writes may keep its own record of what it sent, such as "held forward 2 s, turned right 90". That is its own memory and stays allowed (ADR-0030 already permits estimates built only from its own inputs). The SDK neither supplies nor blocks it.
- "Applied" means the client tick took the input. A hold sent while a screen is open counts as applied without a press (`mod/src/main/kotlin/dev/lamo/Lamo.kt`); the next observation shows it.
- `waitFor` (ADR-0042) reports only whether the agent's own predicate held before the timeout, or the timeout passed. Its predicate sees only what the agent could observe (fair observations and events, ADR-0030), so it adds no game outcome. `reflex.run` reports only how it ended (ADR-0043).
- The evaluator-only reach announcement (`liveeval session --announce-reach`) stays an experiment, reported under its own label.

## Evidence

The user's comment of 2026-10-22; ADR-0030.
