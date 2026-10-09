# 0017. The offline eval set is a diagnostic

- Status: accepted
- Date: 2026-10-09
- Approved by: Agent, 2026-10-09 (not yet approved by the owner)

## Context

A review found that each scene type gets its own questions, so a no-pixel prior scores 64.6%.

## Decision

Use `eval/` results only to compare models on perception and as a sanity check, not to rank agents. Rank agents with live runs.

## Consequences

A fixed question set across scenes is the planned fix.

## Evidence

_research/full_review.md
