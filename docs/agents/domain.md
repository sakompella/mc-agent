# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root, or
- **`CONTEXT-MAP.md`** at the repo root if it exists: it points at one `CONTEXT.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. They are split by who approved them: `docs/adr/human-approved/` (the user explicitly decided) and `docs/adr/ai-approved/` (an agent decided, the user hasn't explicitly approved). Human-approved ADRs win any conflict. See `docs/adr/README.md`.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

Single-context repo (most repos):

```
/
├── CONTEXT.md
├── docs/adr/
│   ├── README.md
│   ├── human-approved/
│   │   └── 0030-agent-may-do-what-a-fair-player-could.md
│   └── ai-approved/
│       └── 0012-hidden-fabric-client.md
└── sandbox/, liveeval/, mod/, server/, ...
```

This repo is single-context.

Multi-context repo (presence of `CONTEXT-MAP.md` at the root):

```
/
├── CONTEXT-MAP.md
├── docs/adr/                          ← system-wide decisions
└── src/
    ├── ordering/
    │   ├── CONTEXT.md
    │   └── docs/adr/                  ← context-specific decisions
    └── billing/
        ├── CONTEXT.md
        └── docs/adr/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `CONTEXT.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_

## Where new ADRs go

A decision an agent makes goes in `docs/adr/ai-approved/`. Move it to `docs/adr/human-approved/` only when the user explicitly approves it, and add its `Approved: the user, DATE` line (`docs/adr/README.md`, "Format"). Never write into `human-approved/` on your own judgment. Numbers are one sequence across both folders, so a moved ADR keeps its number.
