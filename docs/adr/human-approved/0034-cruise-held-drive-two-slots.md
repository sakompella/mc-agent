# 0034. Cruise: a held drive in two input slots

- Status: accepted
- Date: 2026-10-16
- Approved by: the user, 2026-10-16. Written by an agent for issues #10 and #11; the failure rule is the gate default in `.audit/ticket-program/gates.md` item 7.

## Context

ADR-0021 asks for two action modes under the mind. In cruise the agent keeps moving while instinct, the Decider, updates the movement;
in careful movement chooses each action. The control state held one action, so a look ended a running move, and every input had a
duration of its own, so a drive would stop between slow instinct calls. The Decider is paid and sometimes slow or down.

## Decision

- **Two slots.** Input runs in a hold (held keys: a move, a drive, a held interaction, or a stop that lets go) and a pulse (a look, a
  tap, a click). Within one path a pulse runs beside the hold and does not end it. A new hold replaces the hold. A stop, or an action of
  another path, ends both, so a direct action still suspends delegation. A pulse that replaces one not yet applied ends it as
  `superseded`. The reducer and the input controller keep the same two slots.
- **The drive.** A new motor intent with a direction, a gait and a jump, and no duration. Its authority ends at the instruction's own end,
  and the input controller renews it in 250 ms leases until then, until a newer hold or a stop replaces it, or until the fence goes. Only
  instinct in cruise may propose one. There is no new horizon: cruise does not stop by itself between slow calls.
- **Instinct's choice list includes `jump-forward`**, because one-block steps needed it. The other movement choices keep their ids: a step is a held drive, a small turn is a look beside it, stop lets go, and hand-backs are unchanged. The offline benchmark must name the question variant it measures.
- **A failure streak lets the drive lapse.** After three failed instinct calls in a row the drive's lease is no longer renewed, so its
  keys let go when the lease that is out ends. No fence moves and nothing is released. The instruction stands, the ended drive stays in
  the hold slot, and the mind gets one urgent notice per streak. Instinct keeps trying under the backoff; its next admitted answer drives
  again. Careful movement keeps its old behaviour: it stops and the instruction is cleared.
- **The CLI.** `--mode cruise|careful` (default careful), `--instinct` and `--movement` pick the models (ADR-0019 governs instinct's model). A run with no flags makes no Decider call. The flags and their defaults are in `agent-ts/README.md`.

## Consequences

The mode is one reducer value; the first boot sets it and a restart keeps it. A request records the mode it started under, so a later switch makes it `wrong-mode` (ADR-0037). A drive's renewals are not decisions and never hold a decision back (control contract, rules 3 and 5).

## Evidence

`_research/astra_system_review/design.md` ("Cruise and careful", "Admission without age rules"), `candidates/sol.md` 5.6 and 5.9,
`.audit/ticket-program/gates.md` item 7, `agent-ts/test/modes.test.ts`.
