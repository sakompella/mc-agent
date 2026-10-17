# 0036. Instinct may walk forward while jumping

- Status: accepted
- Date: 2026-10-17
- Approved by: Agent, 2026-10-17, for the decider-jump task (not yet approved by the user)

## Context

ADR-0034 gives instinct the movement controller's questions and choice ids, with a step read as a drive. None of those choices jumps, so a cruise drive cannot climb a one-block step or rise through water. The first cruise live checks (`.audit/ticket-program/reports/t10-t11-modes.md`) reached the goal in 0 of 2 runs and sank in water in one. That the missing jump is the cause is a hypothesis; the new choice lets a live check test it.

## Decision

Instinct has one more choice, `jump-forward`, placed right after `forward-medium`. It is asked as "Walk straight ahead while jumping, to climb up a step or rise through water" and read as the drive `{ kind: "drive", direction: "forward", gait: "walk", jump: true }`. Like the other steps it holds until the next answer. It names no scene and blocks nothing (ADR-0022).

The choices of a classifier question are one value, a `ChoiceSet` (what is asked, in order, and what each answer does). `classifierPolicy` takes it, so the question a backend gets and the answers the policy parses come from the same place. Instinct passes `INSTINCT_CHOICE_SET` (the movement choices read as drives, plus `jump-forward`). The movement controller passes `MOVEMENT_CHOICE_SET` and does not offer `jump-forward`: its question, its request bodies and the offline benchmark are unchanged, and an answer of `jump-forward` to it is a parse failure as before.

## Consequences

This changes one statement of ADR-0034, "Instinct keeps the Decider's question set": instinct's request now has one more choice than the benchmark's, so the benchmark in `eval/` describes the movement controller and the first nine choices of instinct, not the tenth. The instinct request bodies are not among the saved ones, so no fixture changed. The held jump is renewed with the drive's other keys in every 250 ms lease, so it lasts until the next answer.

## Evidence

`agent-ts/src/policy/policy.ts`, `agent-ts/test/adapters.test.ts` (the choice set and the request), `agent-ts/test/bridge.test.ts` (the jump held across renewals), ADR-0019, ADR-0022, ADR-0034.
