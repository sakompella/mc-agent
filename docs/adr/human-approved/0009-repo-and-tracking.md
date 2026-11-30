# 0009. One repo, GitHub issues, ADRs split by approval

- Status: accepted
- Approved: the user, 2026-10-09

## Context

The project had grown across two repos.

## Decision

Everything lives in `mc-agent-tampering`, as one context; some of its TypeScript packages share one root Bun workspace (#176). Work is tracked in GitHub Issues through `gh`, with the default triage labels (`docs/agents/`). ADRs are split into `human-approved/` and `ai-approved/`.

## Consequences

The earlier repo, `clef-minecraft`, is retired; its setup is described in `docs/history/`.
