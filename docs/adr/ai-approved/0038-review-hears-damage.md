# 0038. The cruise review hears the damage since the last review

- Status: accepted
- Date: 2026-10-18
- Approved by: Agent, 2026-10-18, for issue #27, as a default of gates item 13 that follows the user's ruling on item 3 (not yet approved by the user)

## Context

ADR-0022 and issue #18 say damage stops nothing and that the mind and movement are told of it. ADR-0037 gave movement a review in cruise and said "a review neither carries nor consumes pending news", because instinct clears the news at every launch. The result was that nobody who could take over from cruise ever heard that the player was hurt: the review runs about every 5 s and saw no damage.

## Decision

The instruction keeps a second record of the same health drops, `pendingReviewDamage`, beside `pendingDamage`. Only a review's start clears it, and a drop reaches exactly one review. The review's request shows it as the line careful's request already uses, "Health dropped from X to Y.", with the first value since the last review and the last one now. It is built only while the action mode is cruise, so damage that careful movement already saw is not told again to the first review after a switch.

The review still consumes nothing of instinct's: instinct's pending damage, its request and the review cadence are as before. The mind's direct actions still reach neither the review nor instinct. No rule ties damage to a switch (ADR-0022); the review decides.

## Consequences

This replaces one bullet of ADR-0037, "A review neither carries nor consumes pending news". The rest of 0037 stands. Snapshots from before this record read it as none. The review's system text does not name the health line; whether it should is open.

## Evidence

`agent-ts/src/reduce.ts` (`pendingReviewDamage`), `agent-ts/src/controllers.ts` (`launchReview`), `agent-ts/test/mode-switch.test.ts` (the damage each review is told, a Hegel property, careful damage not carried), ADR-0022, ADR-0037.
