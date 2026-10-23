# 0019. Instinct chooses a decision model by latency, quality and cost

- Status: accepted
- Date: 2026-10-10
- Approved by: the user, 2026-10-20

## Context

Cruise needs frequent decisions while the held drive keeps running. No model is required forever. Offline accuracy, live movement, latency and paid cost can point in different directions.

## Decision

Cruise's instinct uses whichever decision model gives the best trade-off of latency, decision quality and cost. This is a choice based on evidence, not a strict model requirement. The current default is pinned Decider v1.2, `perplexity/pplx-decider-v1.2-20261016`; Mercury Decide is the backup.

A production switch needs offline screening and paired live runs under ADR-0017. Paid spend stays within campaign caps and is logged per request. Decision models may use OpenRouter; Claude and GPT calls use their own endpoints under ADR-0007. A Sonnet-only setup remains available, and stand-ins may test the harness without claiming evidence about a decision model's play.

The capability and information limits are ADR-0030. Every model's actions use the same input control path.

## Options

The comparison of candidates (Decider, Mercury Decide, d1-ultra, Decider Flash, local small models, Mercury chat models) is in `eval/DECISION_MODELS.md`, "Options as of 2026-10-20". It screens candidates; it does not replace paired live runs.

## Evidence

`eval/DECISION_MODELS.md`, `eval/results/2026-10-19-local-policy-exp1.md` and `.audit/ticket-program/reports/local-policy-exp1.md`.
