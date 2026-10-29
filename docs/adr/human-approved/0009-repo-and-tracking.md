# 0009. One repo, GitHub issues, ADRs split by approval

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09

## Context

The project had grown across two repos.

## Decision

Everything lives in `mc-agent-tampering` (private, `sakompella/mc-agent-tampering`), as one context; some of its TypeScript packages share one root Bun workspace (#176). Work is tracked in GitHub Issues through `gh`, with the default triage labels. ADRs are split into `human-approved/` and `ai-approved/`.

## Consequences

`clef-minecraft` is retired once its content and runtime move here.

## Evidence

AGENTS.md, docs/agents/
