# 0019. Decisions use Decider v1.2

- Status: accepted
- Approved: the user, 2026-11-30

## Context

Reflex (`reflex.run`, ADR-0042) and agent code that calls `ai.decide` (ADR-0043) need frequent, fast typed decisions while a held input keeps running.

## Decision

Decisions use Decider v1.2, `perplexity/pplx-decider-v1.2-20261016`, on the decision route (ADR-0007). Agent code asks for it through the `decision` alias, which is also `reflex.run`'s default model, and never names the model; `sandbox/ai-defaults.json` maps the alias. Another decision model becomes the default only after paired live runs (ADR-0015).

## Consequences

- The model is pinned to its dated name (`sandbox/src/models/decider.ts`), so a new model behind the undated name cannot replace it unannounced; if the dated one is retired, calls fail.
- Decision models have no thinking setting (ADR-0016).
