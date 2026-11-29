# 0031. How agents work in this repo

- Status: accepted
- Date: 2026-10-09
- Approved by: the user (from OWNER_RULES.md, 2026-10-09; workers, review and merges updated by the user, 2026-10-23; effort, 2026-10-24; Claude workers and a fresh Opus reviewer in place of the other-family reviewer, Aditya, 2026-11-29)

These rules were in `docs/OWNER_RULES.md` (first in HANDOFF.md's hard rules, 2026-10-09) until 2026-10-15, when they moved here and the file was removed.

## Context

Agents and the workers they start need a few standing rules for how to work in this repo. They cover workers, checking work and commits. They say nothing about the game or the server, which have their own ADRs. Current machine assignments live in `RUNBOOK.md` and `CONTEXT.md`.

## Decision

Workers and verification:

- Workers are Claude models: Opus (`claude/claude-opus-5-5`) for code, Sonnet or Haiku for small bounded work. Every model, writer or reviewer, runs at medium effort unless the task needs more.
- A code change gets one fresh reviewer that did not write it: another Opus session with its own context, until the reviewer approves. Small code changes need no review. Docs changes, especially straightforward ones, need no review subagent; the coordinating agent checks them itself.
- A branch with several commits lands with an explicit `--no-ff` merge commit. A single small commit lands on main directly, with no merge commit.
- Verify every worker's output yourself before reporting. Run the tests, read the diffs and check live state.

Commits:

- Commit with the user's normal git identity (`sakompella` and its standard GitHub email). No other name or email.
- Use Conventional Commits.
- Don't push unless asked. The 2026-10-09 wording was "Do not push". The later wording in `AGENTS.md` is the current one.
- Keep secrets out of git.

Working:

- Explain the plan briefly before each chunk of work.

## Consequences

`AGENTS.md`, under "Rules that are easy to break", repeats the commit lines as the always-loaded summary. This ADR records where they came from.

The rest of the old file already lives in `RUNBOOK.md` and `CONTEXT.md` for machines, ADR-0003 (server), ADR-0005 (player name) and ADR-0030 (what the model sees). Its other lines were out of date and were dropped. The ban on Jev-like decision models was lifted on 2026-10-10 (ADR-0019). The note that the server was moving to another host ended when the move was done (see `RUNBOOK.md` and `CONTEXT.md`).
