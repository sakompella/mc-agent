# 0011. A short, general player prompt

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09
- Amended by: ADR-0023 (standing file, opening message, no owner framing)

## Context

The v0.1 prompt is written in a "pick the next short control" style.

## Decision

The prompt should be a short, general player prompt, shorter than v0.1's 113 words, with no push to think more or less. One prompt file is read by every harness.

## Consequences

Changes are tested before the default changes.

## Evidence

`agent/prompts/` at tag `v0.1`; the prompt today is the standing file `agent-ts/prompts/agent.md` (ADR-0023)
