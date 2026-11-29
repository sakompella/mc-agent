# 0044. Core actions report that input was sent, never its effect

- Status: accepted
- Date: 2026-10-22
- Approved by: the user, 2026-10-23; the look exception by the user, 2026-10-26 (#196); the hold displacement by the user, 2026-10-26 (#210); the two-stage hold result by the user, 2026-10-29
- Amended by Aditya, 2026-10-29: when the next observation is drawn (#214)
- Amended by Aditya, 2026-10-29 (approved by Aditya, 2026-10-29): the rule covers `mcsdk.core`; porcelain in `mcsdk.bot` may return results in two stages; a `move`'s `blocked`.
- Amended by Aditya, 2026-11-29: a control outage pauses the run as a rate limit does (ADR-0053).
- See ADR-0047 (ai-approved): the agent plays from text first, frames still available (Aditya, 2026-10-29).

## Context

An SDK could answer `move` with how far the player went, or `look` with the new facing. That would be convenient, and it would tell the agent things a player learns only by looking. The user wants the model to work out what happened.

## Decision

This covers `mcsdk.core`. Porcelain in `mcsdk.bot` may return results in two stages: the input, then the state and changes that followed, read from fair observations (ADR-0030) (Aditya, 2026-10-29).

A game action of `mcsdk.core` returns only one of these:

- the input went out and the client applied it;
- a typed plumbing error, such as no control or a bad argument (the full list is in the SDK spec, #75).

It never returns position, facing, whether a target was reached, or any other effect, with these exceptions. A `look` also returns the turn the client applied, the change of the camera's yaw and pitch rounded to a hundredth of a degree. It differs from the turn asked for only where the client limits it, such as pitch stopping at straight up or down. That is what the input did, not where the camera points: a look returns no absolute angle. An `aim`, which names an absolute direction and lets the client work out the turn (ADR-0030, 2026-10-28), returns the same turn. A `move`, and a held button, also returns its displacement, as a second stage of its result: the action resolves at the keys' release with the receipt, which carries a `settled` promise of the displacement, so code that awaits short moves one after another does not stop between them (the user, 2026-10-29, modeled on twilight-http's `ResponseFuture`). The displacement is how far the player's feet moved over the hold along the world's axes, in blocks to a tenth, measured by the client between the tick that applied the hold and the tick the player came to rest after its release, one second at most, or the tick the next hold started, which counts the rest, so the slide to a stop is in it (the user, 2026-10-26: "relative position, without drift"). It is what the hold did, not where the player is. A `move` that held a walking key for its whole duration also says whether it was `blocked`: true when that displacement was under 0.1 block horizontally. `blocked` lives in `settled` beside `moved`. Where the camera points and where the feet are within their block are part of every observation, ADR-0030's exceptions to the F3 ban. The agent learns every other effect from its next observation, which follows the fair-play limit (ADR-0030). The SDK sums nothing for the agent: code that tracks its position adds the displacements itself and corrects them with the in-block position.

## Consequences

- Code the agent writes may keep its own record of what it sent and what the holds moved, such as "held forward 2 s, moved 8.6 south". That is its own memory and stays allowed (ADR-0030 already permits estimates built only from its own inputs). The SDK neither supplies nor blocks it.
- "Applied" means the client tick took the input. A hold sent while a screen is open counts as applied without a press (`mod/src/main/kotlin/dev/lamo/Lamo.kt`); the next observation shows it. The client draws a frame in the loop cycle of the tick that applied an input (ADR-0004), and an observation waits for that frame, up to 500 ms (#221), so the next observation shows the client's state after the input.
- `waitFor` (ADR-0042) reports only whether the agent's own predicate held before the timeout, or the timeout passed. Its predicate sees only what the agent could observe (fair observations and events, ADR-0030), so it adds no game outcome. `reflex.run` reports only how it ended (ADR-0043).
- While a model rate limit or a control outage pauses the run (ADR-0042, ADR-0053), no execution holds control, so a game action returns `NoControl`. A program keeps running through the pause and learns of it only that way and from the events, `control.lost` with reason `paused` and the `control.granted` at its end; nothing says how long it lasts.
- The evaluator-only reach announcement was a controller-agent experiment, retired with it (tag `controller-agent-final`).

## Evidence

The user's comment of 2026-10-22; ADR-0030.
