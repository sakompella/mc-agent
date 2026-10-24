# 0034. A held drive in two input slots

- Status: accepted
- Date: 2026-10-16
- Approved by: the user, 2026-10-16. Written by an agent for issues #10 and #11; cut to the input rules when the controller agent was removed (2026-10-24).

## Context

The controller agent (tag `controller-agent-final`) kept moving in its cruise mode while a slow, paid model updated the movement. Its control state held one action, so a look ended a running move, and every input had a duration of its own, so a drive would stop between slow calls. The programming agent's code, and reflex (`reflex.run`, ADR-0042), move the same way.

## Decision

- **Two slots.** Input runs in a hold (held keys: a move, a drive, a held interaction, or a stop that lets go) and a pulse (a look, a tap, a click). A pulse runs beside the hold and does not end it. A new hold replaces the hold, and a stop ends both. A pulse that replaces one not yet applied ends it as `superseded`. The input controller (`sandbox/src/bridge/input-controller.ts`) keeps the two slots.
- **The drive.** A motor intent with a direction, a gait and a jump, and no duration. The input controller renews it in 250 ms leases until its own end, until a newer hold or a stop replaces it, or until the fence goes. There is no horizon: a drive does not stop by itself between slow calls.
- **A drive can lapse.** When renewal stops, the keys let go when the lease that is out ends. No fence moves and nothing is released.

## Consequences

A drive's renewals are not decisions, and never hold a decision back.

## Evidence

`_research/astra_system_review/design.md` ("Cruise and careful", "Admission without age rules"), `candidates/sol.md` 5.6 and 5.9, `sandbox/test/bridge.test.ts`.
