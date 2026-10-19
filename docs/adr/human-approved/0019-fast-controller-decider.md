# 0019. A fast visual controller may use Perplexity Decider through OpenRouter

- Status: accepted
- Date: 2026-10-10
- Approved by: the user, 2026-10-10

## Context

The next harness (design in `_research/harness_design.md`) is a long-running player. Without a fast controller it still stops while Sonnet thinks (2-3 s per decision). A Jev-like decision model can pick a bounded steering action from pixels in about 0.3-0.6 s. Decisions are cheap: Perplexity Decider costs $0.02 per million input tokens, about $0.12-0.15 an hour at 2 decisions a second.

## Decision

For the near future, the fast visual controller may call `perplexity/pplx-decider-v1.2` through OpenRouter (`POST /api/alpha/decisions`, key in `.env`), outside the endpoint. (The user decided on 2026-10-17 that v1.2 replaces `perplexity/pplx-decider-v1.1-27b`, which lost its OpenRouter endpoints. The agent pins the dated name `perplexity/pplx-decider-v1.2-20261016`.) This is an exception to ADR-0007 for this controller only; Sonnet and other model calls stay on the endpoint. The controller sees only rendered frames and a short visual intent (ADR-0001), and its actions go through the same arbiter and bounded leases as Sonnet's.

For development and harness testing, a mock decision service backed by Claude Haiku 5.5 through the endpoint may stand in for the Decider. It is a stand-in for the API and the control path, not evidence about safety.

## Consequences

Spend is capped per campaign and logged per request. A design must keep a Sonnet-only alternative (ADR-0006).

## Evidence

`eval/DECISION_MODELS.md` (Decider: 85% offline, 0.34 s p50), `_research/harness_design.md` section 8.
