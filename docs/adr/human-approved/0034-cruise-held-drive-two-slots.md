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
- **Instinct keeps the Decider's question set.** Instinct is `classifierPolicy` with the movement questions and choice ids, so the
  benchmark still describes it and the saved request bodies do not change. ADR-0036 (ai-approved, not yet approved by the user) adds one choice, `jump-forward`. Only the mapping differs: a step is a drive in its direction, a
  small turn is a look beside the drive, stop lets go, and the hand-backs are as before.
- **A failure streak lets the drive lapse.** After three failed instinct calls in a row the drive's lease is no longer renewed, so its
  keys let go when the lease that is out ends. No fence moves and nothing is released. The instruction stands, the ended drive stays in
  the hold slot, and the mind gets one urgent notice per streak. Instinct keeps trying under the backoff; its next admitted answer drives
  again. Careful movement keeps its old behaviour: it stops and the instruction is cleared.
- **The CLI.** `--mode cruise|careful` (default careful), `--instinct decider|haiku` (cruise; default decider; `decider-flash` and `mercury`, on the same service, came later; ADR-0019 covers only the Decider, see `docs/KNOWN_ISSUES.md`) and `--movement
  sonnet|haiku` (careful; default sonnet, both with adaptive thinking at medium effort). A run with no flags makes no Decider call. `--movement decider` stops with a message that names the new flags. The manifest
  records `action_mode`, `instinct` and `movement`.

## Consequences

The mode is one reducer value; the first boot sets it and a restart keeps it. A request records the mode it started under, so a later
switch (#13) makes it `wrong-mode`. A path's own running hold no longer refuses its next reply as intervening input. A drive's renewals
are not decisions and not applied inputs, so they never hold a decision back (control contract, rules 3 and 5). A renewal in flight at a
stop can still apply until the mod checks a generation; it ends at its own `hold_ms`.

## Evidence

`_research/astra_system_review/design.md` ("Cruise and careful", "Admission without age rules"), `candidates/sol.md` 5.6 and 5.9,
`.audit/ticket-program/gates.md` item 7, `agent-ts/test/modes.test.ts`.
