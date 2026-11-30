# 0034. A held drive in two input slots

- Status: accepted
- Date: 2026-10-16
- Approved by: the user, 2026-10-16. Written by an agent for issues #10 and #11; cut to the input rules when the controller agent was removed (2026-10-24), and to held keys when its action model went (2026-10-26).

## Context

The controller agent (tag `controller-agent-final`) kept moving in its cruise mode while a slow, paid model updated the movement. Its control state held one action, so a look ended a running move, and every input had a duration of its own, so a drive would stop between slow calls. The programming agent's code, and reflex (`reflex.run`, ADR-0042), move the same way.

## Decision

- **Two slots.** Input runs in a hold (held keys: a move or a held button) and a pulse (a look, a tap, a click). A pulse runs beside the hold and does not end it. A new hold replaces the hold, and a stop ends both. A pulse that replaces one not yet applied ends it as `superseded`. The input controller (`sandbox/src/bridge/input-controller.ts`) keeps the two slots.
- **Held keys are leased.** The input controller renews a hold in 250 ms leases until its own end, until a newer hold replaces it, or until the fence goes. The broker renews it, not the caller, so a hold does not stop between slow calls.

## Consequences

A hold's renewals are not decisions, and never hold a decision back.

## Evidence

`_research/astra_system_review/design.md` ("Cruise and careful", "Admission without age rules"), `candidates/sol.md` 5.6 and 5.9, `sandbox/test/input-controller.test.ts`.
