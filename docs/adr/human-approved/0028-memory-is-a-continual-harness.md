# 0028. The agent's memory is a continual harness, refined during play

- Status: deferred (the user, 2026-10-15)
- Date: 2026-10-15
- Approved by: the user, 2026-10-15

## Deferred

Set aside on 2026-10-15, the same day it was approved. For now the agent has no memory system: it keeps context only through compaction of its conversation, plus its `notes` page, which is sent again in full after each compaction, and the `recall` tool, which searches its journal (ADR-0023). This ADR records the intended direction for when memory comes back; nothing in it is to be built yet.

## Context

The agent is meant to run for long stretches and is rarely restarted. Today its memory is one `notes` page plus a journal, and nothing in it improves while it plays. Two sources describe a harness that improves itself: the Continual Harness paper (Karten et al., arXiv:2605.09998), tested on Pokémon Red and Emerald, and prime-agent (github.com/primeintellect-ai/prime-agent), which implements the idea for a coding agent.

## Decision

The agent's memory is a continual harness: stored entries (notes and memories to start with) that a refinement pass edits with small create, update and delete changes, each with its evidence. Refinement happens continuously during play, in the background, without stopping the agent, and not only between restarts. It works like prime-agent's: a pass can be asked for by the agent, asked for by the user, or start automatically (prime-agent does this at compaction, after a cheap check of whether anything is worth saving). Edits take effect in the next model call. Every pass is logged so the user can study what the agent learned.

## Open

Not decided yet: which model runs the refinement pass (the mind is the proposal); whether `agent.md` stays fixed with notes added beside it (prime-agent) or can be rewritten (the paper); whether skills and self-made sub-agents are included; whether a fixed schedule is added (the paper refines every F steps).

## Evidence

`_research/continual_harness_notes.md` (local only)
