# 0017. The offline eval set is a diagnostic

- Status: accepted
- Date: 2026-10-09
- Approved by: user, 2026-10-19 (written by an agent, 2026-10-09)

## Context

A review found that each scene type gets its own questions, so a no-pixel prior scores 64.6%.

## Decision

Use offline eval results only to compare models on perception and as a sanity check, not to rank agents. Rank agents with live runs. The offline set may reject a model; only live runs may choose one.

## Consequences

The eval set and its generators were removed from the tree and are at tag `eval-final`. `eval/perception-v2.jsonl` there is the fixed question set for perception: the same questions and a neutral objective on every image. The original manifest still asks per-scene questions.

## Evidence

_research/full_review.md
