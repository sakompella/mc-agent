# Control contract

What must hold for every path that changes who controls `lamo`, or that sends input to the game. Each rule has a check at the
model-request or bridge-input seam (`agent-ts/test/control-contract.test.ts`, the mod's bridge tests). Design background:
`_research/astra_system_review/design.md` (local only). Decisions this keeps: no age limit on a picture or a reply (#20), damage stops nothing (#18),
no scene rules (ADR-0022).

## Words

- **request**: one call to a model that may change control: an instinct, movement or GUI controller decision, movement's review of cruise, or a mind turn.
- **request identity**: the decision id and the basis the reducer records when the request starts (`decision-started`): picture, fence,
  safety revision, instruction revision, path, action mode. It is fixed at that moment and never rebuilt later.
- **action mode**: cruise or careful (ADR-0021), one value in the session reducer. Instinct follows the instruction only in cruise,
  movement only in careful (ADR-0034). Movement's **review** is a movement request that starts in cruise: it holds no input and can only keep
  cruise or ask for careful (ADR-0037).
- **hold** and **pulse**: the two input slots. A hold holds keys (a move, a drive, a held interaction, or a stop that lets go); a pulse is
  one-shot (a look, a tap, a click). Within one path a pulse runs beside the hold; a new hold replaces the hold; a stop, or an action of
  another path, ends both. The session decides this once: the `start-action` effect names the slots it ended, and the input controller ends
  exactly those, also when it then refuses the action. Only a stale fence ends nothing.
- **reply**: anything a request returns: an action, a hand-back, a GUI completion, or a failure.
- **queued**: the bridge took the input into its queue (`POST /input` answered 202).
- **applied**: the game thread took the input out of the queue and pressed, released or turned with it.
- **click**: a pulse at a point of the picture or a named visible menu slot. It names the screen of its basis frame. The mod resolves a slot to a mouse point, then uses the same press and release. The mod refuses it on its tick when no screen is open, another one is, or the slot is not visible and active; a refused click is reported rejected (`wrong-screen`), never applied (rule 4).

## Rules

1. **One owner.** The session reducer alone decides who controls the player (instinct or movement, GUI, the mind's direct action, or
   nobody) and in which action mode. Nothing else changes the owner, the action mode, the instruction or the fence.
2. **Fixed identity.** Every request carries its request identity from start to reply. The reducer judges a reply against that recorded
   identity only, never against a basis built when the reply arrives.
3. **One admission rule.** A reply of any kind takes effect only if it is the reply the reducer is waiting for on that path, and its
   identity is still current: same fence, same safety revision, same instruction revision, an acting mode, and for instinct and movement a
   path that fits the action mode, which is still the one the request started under (else `wrong-mode`; a review fits cruise). A reply that fails the rule
   changes nothing: no owner, instruction, input or failure count. It is recorded with its reason. A GUI controller's finished or gave-up result that fails it is also told to the mind once, as a late result: information, not a change of control (#25). How long the request took is not part
   of the rule. The path's own running hold (a cruise drive, a careful move) is its continuing input, not input that intervened: it does
   not refuse that path's next reply. Input of another path applied since the picture still does.
4. **Queued is not applied.** Input counts as applied only when the game thread reports it. A 202 means queued. Logs, outcomes, notices
   and the step log say queued, applied or unknown, and never turn one into another.
5. **Decide on what the input did.** A controller does not start a decision on a picture taken before the last applied input, and not
   while an input of either slot is still waiting to be applied (admitted, not yet applied). It waits for a later picture. This is an
   order rule, not an age rule: a picture of any age that comes after the input is fine. It holds for instinct, movement and movement's review alike. A
   drive's lease renewals are not decisions and not applied inputs: only its first application counts, so a running drive never holds a
   decision back. A mind direct-action completion attaches the latest picture only if its action still has an applied-input receipt,
   no input is waiting for application, and `receivedAt - captureAgeUpperMs` is strictly after every recorded application. The
   completion waits up to 1.5 s (`COMPLETION_PICTURE_WAIT_MS`) for a picture that meets this, so the mind sees what its look
   did; if none comes, or the action has no receipt, it goes as text with no picture notes. Terminal accounting never waits, and
   neither do the events behind the completion: one that comes within the wait reaches the mind first, and the completion follows
   with the status from when its action ended. Checks for this notice boundary: `agent-ts/test/mind.test.ts`.
6. **A switch is a revoke.** The mind's switch and movement's switch answer are events of the one reducer (ADR-0037). A switch to the mode in
   force changes nothing. Any other, with an instruction standing, the game screen shown and the GUI controller not owning the input, moves the
   fence and ends both slots, as a new instruction does, so the held keys let go or the running move ends and the instruction stands whole.
   No reply of a request that started before it is admitted, also after a switch back: the fence differs and the recorded mode may. Aborting
   those calls only saves cost and decides nothing. A switch answer of movement counts only under rule 3, so the mind wins over a review
   that started before its own switch, a new instruction or a stop. No harness rule switches. Checks: `agent-ts/test/mode-switch.test.ts`.

## Not yet met (follow-ups, not part of this step)

- The mind's direct tools build their basis when the tool runs, not when the mind's turn started (`runtime.ts`). They need a turn identity.
## Mod enforcement

On the native session path the mod checks the session, generation, sequence and deadline on arrival. Stop moves the generation before answering, and the next tick drops older queued input and releases held keys. Receipts confirm admission; status confirms application. Session expiry releases keys on the next tick even if the broker dies. The 404-only legacy path has a local fence, so an in-flight input may outlive stop by its remaining `hold_ms`, at most 250 ms for a cruise renewal.
