# 0007. Model calls go through configured endpoints

- Status: accepted
- Approved: the user, 2026-11-30

## Context

The agent calls Claude, GPT and decision models. Which service answers is each machine's choice, and it changes; the code should not (#157).

## Decision

Model calls go through three endpoints, each a base URL and key pair read from the host environment, normally the untracked root `.env`:

- Claude: the Anthropic Messages API at `ANTHROPIC_BASE_URL`, with `ANTHROPIC_API_KEY` (route `anthropic`).
- GPT: the OpenAI Responses API at `OPENAI_BASE_URL`, with `OPENAI_API_KEY` (route `openai`).
- `ai.decide`: a service that takes the decision model's request (ADR-0019), at `TYPESAFEAI_BASE_URL`, with `TYPESAFEAI_API_KEY` (route `typesafeai`).

Each pair is optional. Model aliases (`main`, `haiku`, `sonnet`, `opus`, `decision`) map onto these routes. Code, tracked config and docs name no service behind an endpoint and give no default URL; each machine's values stay in its untracked config.

## Consequences

Runs have no dollar caps: a run's time cap bounds it (ADR-0042). Each model call's cost is recorded for reports, at the model's list price unless the run's AI config gives another in `prices` (USD per million tokens by model id; 0 for an endpoint that costs the run nothing), or at a decision service's own reported cost when it gives one. A model with no price still starts, and its cost is recorded as unknown. The Anthropic and OpenAI routes also take `ANTHROPIC_CUSTOM_HEADERS` / `OPENAI_CUSTOM_HEADERS` (one `Name: Value` per line) from the same untracked config, for extra request headers. Pointing a route at another service changes no code.
