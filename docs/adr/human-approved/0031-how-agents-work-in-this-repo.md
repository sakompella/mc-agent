# 0031. How agents work in this repo

- Status: accepted
- Date: 2026-10-09
- Approved by: the user (from OWNER_RULES.md, 2026-10-09)

These rules were in `docs/OWNER_RULES.md` (first in HANDOFF.md's hard rules, 2026-10-09) until 2026-10-15, when they moved here and the file was removed.

## Context

Agents and the workers they start need a few standing rules for how to work in this repo. They cover workers, checking work and commits. They say nothing about the game, the server or the machines, which have their own ADRs.

## Decision

Workers and verification:

- Workers use Sonnet 5.5 at medium effort or higher for real work.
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

The rest of the old file already lives in ADR-0002 (machines), ADR-0003 (server), ADR-0005 (player name) and ADR-0030 (what the model sees). Its other lines were out of date and were dropped. The ban on Jev-like decision models was lifted by ADR-0006's 2026-10-10 amendment and ADR-0019. The note that the server was moving into the M5's Linux VM ended when the move was done (ADR-0002).

The old rule to commit as `clef-agent` was never the user's. On 2026-10-15 the user dropped it and had history rewritten so every commit is `sakompella`.
