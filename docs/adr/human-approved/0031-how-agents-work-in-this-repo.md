# 0031. How agents work in this repo

- Status: accepted
- Approved: the user, 2026-11-29

## Context

Agents and the workers they start need a few standing rules for how to work in this repo. They cover the repo, workers, checking work and commits. They say nothing about the game or the server, which have their own ADRs.

## Decision

The repo:

- Everything lives in this one repo, as one context; some of its TypeScript packages share one root Bun workspace (#176).
- Work is tracked in GitHub Issues through `gh`, with the default triage labels (`docs/agents/`).
- Decisions are ADRs, split into `human-approved/` and `ai-approved/` (`docs/adr/README.md`).

Workers and verification:

- Workers are Claude models: Opus for code, Sonnet or Haiku for small bounded work. Every model, writer or reviewer, runs at medium effort unless the task needs more.
- A code change gets one fresh reviewer that did not write it: another Opus session with its own context, until the reviewer approves. Small code changes need no review. Docs changes, especially straightforward ones, need no review subagent; the coordinating agent checks them itself.
- A branch with several commits lands with an explicit `--no-ff` merge commit. A single small commit lands on main directly, with no merge commit.
- Verify every worker's output yourself before reporting. Run the tests, read the diffs and check live state.

Commits:

- Commit with the user's normal git identity and its standard GitHub email. No other name or email.
- Use Conventional Commits.
- Don't push unless asked.
- Keep secrets out of git.

Working:

- Explain the plan briefly before each chunk of work.

## Consequences

`AGENTS.md`, under "Rules that are easy to break", repeats the commit lines as the always-loaded summary.
