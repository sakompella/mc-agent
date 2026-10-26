# 0019. Fast decisions use the decision model chosen by latency, quality and cost

- Status: accepted
- Date: 2026-10-10
- Approved by: the user, 2026-10-20

## Context

Reflex (`reflex.run`, ADR-0042) and agent code that calls `ai.decide` (ADR-0043) need frequent, fast decisions while a held input keeps running. The controller agent's cruise instinct (tag `controller-agent-final`) was the first such use. No model is required forever. Offline accuracy, live movement, latency and paid cost can point in different directions.

## Decision

Agent code asks for a decision through a generic alias, `decision`, which is also `reflex.run`'s default model. The alias is opaque: the code never names the model behind it. `sandbox/ai-defaults.json` maps it to the model that gives the best trade-off of latency, decision quality and cost, an evidence-based choice and not a strict model requirement. The current pick is pinned Decider v1.2, `perplexity/pplx-decider-v1.2-20261016`, on the `typesafeai` route (ADR-0007); Mercury Decide is the backup. Its calls are paid and count against the run's spend cap.

A production switch needs offline screening and paired live runs under ADR-0017. Paid spend stays within campaign caps and is logged per request. Decision models use their own endpoint, apart from the Claude and GPT endpoints (ADR-0007). Stand-ins may test the harness without claiming evidence about a decision model's play.

The capability and information limits are ADR-0030. Every model's actions use the same input control path.

## Options

The comparison of candidates (Decider, Mercury Decide, d1-ultra, Decider Flash, local small models, Mercury chat models) is in `eval/DECISION_MODELS.md` at tag `eval-final`, "Options as of 2026-10-20". It screens candidates; it does not replace paired live runs.

## Evidence

`eval/DECISION_MODELS.md` and `eval/results/2026-10-19-local-policy-exp1.md` at tag `eval-final`, and `.audit/ticket-program/reports/local-policy-exp1.md`.
