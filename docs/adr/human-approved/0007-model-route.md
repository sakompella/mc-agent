# 0007. Model calls go through configured endpoints

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09
- Amended by the user, 2026-10-26: generic endpoints, no service named in the repo (#157).
- Extended at the user's request, 2026-11-15: a fourth endpoint, `cerebras`.

## Context

The agent calls Claude, GPT and decision models. Which service answers is a choice of each machine, and it changes; the code should not.

## Decision

Model calls go through four endpoints, each a base URL and key pair read from the host environment, normally the untracked root `.env`:

- Claude: the Anthropic Messages API at `ANTHROPIC_BASE_URL`, with `ANTHROPIC_API_KEY` (route `anthropic`).
- GPT: the OpenAI Responses API at `OPENAI_BASE_URL`, with `OPENAI_API_KEY` (route `openai`).
- Cerebras models: the OpenAI Chat Completions API at `CEREBRAS_BASE_URL`, with `CEREBRAS_API_KEY` (route `cerebras`). A model served on a Dedicated endpoint (Kimi K3.1 Pro) is called by the endpoint ID the organization is assigned, which comes with its own optional base URL and key from the same untracked config (`CEREBRAS_<MODEL>_ENDPOINT_ID`, `_BASE_URL`, `_API_KEY`, `<MODEL>` the model's id in capitals, `_` for other characters), so no organization-specific ID is in tracked code.
- `ai.decide`: any service that takes the TypeSafe Jev / Decider request, at `TYPESAFEAI_BASE_URL`, with `TYPESAFEAI_API_KEY` (route `typesafeai`).

Each pair is optional. Model aliases (`main`, `haiku`, `sonnet`, `opus`, `decision`) map onto these routes. Code, tracked config and docs name no service behind an endpoint and give no default URL; each machine's values stay in its untracked config.

## Consequences

Every route is paid unless the machine declares its endpoint zero-priced with `ANTHROPIC_PRICE_ZERO=1`, `OPENAI_PRICE_ZERO=1`, `CEREBRAS_PRICE_ZERO=1` or `TYPESAFEAI_PRICE_ZERO=1` beside the pair, in the same untracked config. A paid call costs its usage at the model's list price (a decision service's own reported cost when it gives one), and a paid route whose model has no list price does not start. A zero-priced route's calls cost 0. Pointing a route at another service changes no code.

## Evidence

docs/history/agent-loop-2026-10-09.md; #157.
