# 0050. A library that outlives runs, refined after each run (behind a switch)

- Status: accepted behind an off-by-default switch
- Date: 2026-11-21
- Approved by: none yet (agent decision). Aditya approved the experiment on 2026-11-21 ("continual learning + a small wiki setup"). Making it a default needs his approval, since ADR-0042 (human-approved) says there is no automatic skill curation and no continual harness.

## Context

Every run starts from zero: `/work/docs` and `/work/code` start the same (ADR-0042), and what one run learned reaches the next only by hand (`agent.seed_knowledge`). Work on agents that improve across episodes points one way: Voyager keeps programs that worked, not advice; ExpeL and ACE keep short lessons and change them by small edits, not rewrites, because rewriting loses detail; prime-agent's Continual Harness and Letta's memory repositories keep the store outside the agent, in files with a history, and let a separate, stronger model edit it after the fact; RuneBench's agents keep `learnings/` and file bug reports. Its authors and ours found agents' own end-of-run accounts often wrong (they blame the game), so whatever reaches the next run is checked first. ADR-0042 keeps this out of the default; ADR rules let a test break it behind a switch.

## Decision

- **The library** is a git repository outside the project (for example `~/lamo/library`): `learnings/NAME.md` (short notes, each with a one-line description and evidence: run ids and what happened there), `skills/NAME.ts` (programs, each with the same header), `README.md` (the index, generated) and `refine/history.jsonl` (the refine log). `liveeval library init` makes one.
- **A run gets one snapshot, read-only.** A run spec's `agent.library` (`repo`, `ref`, `refine`; off when absent) names it. `liveeval run` pins `ref` to its commit before the run, so every player of a team run and every retry gets the same one. The runtime exports `README.md`, `learnings/` and `skills/` of that commit into the run's records and mounts them read-only at `/library` in each of the run's containers; players cannot change the library. `/work/docs/HARNESS.md` says what `/library` is in one paragraph, with no advice. The manifest records the commit as `knowledge.libraryCommit`, which the trial description carries, so runs compare only with runs of the same library; a run without a library has no such field and compares with runs from before libraries.
- **The refine step** (`liveeval library refine`, and after each scored run with `agent.library.refine`) is a separate model call, Opus at high effort by default, off the run's critical path. It reads the run's records as an agent or an outcome label shows them: each player's conversation (its end-of-run account included), papercuts, the notes and programs it wrote, the score, and for a team run the game chat log and the shared folder, each player's own folder in it; plus the library and the SDK's README. It proposes at most 8 edits, each adding, updating or removing one learning or skill, with evidence and a reason.
- **A script checks each edit** before it lands: the path names a learning or a skill; an add is new and an update or remove names an existing file; the evidence names a run that was read; size limits (a learning 40 lines, a skill 200); a fairness lint (no RCON, server commands, seeds, debug-screen or telemetry terms, bench world names or coordinates, ADR-0030); a skill type-checks against the SDK. Accepted edits, the regenerated index and a log line (runs, model, parent commit, edits, refusals) are one commit whose message names the runs. Rollback is `git revert`.
- **Only general lessons from bench worlds.** Bench templates restore the same world every run, so a note about one would turn a test of play into a test of memory. The refine prompt asks for lessons that hold in any world, and the lint refuses coordinates and world names. Notes tied to one world belong to a lasting world's team home (ADR-0048), not the library.

## Consequences

- A run with a library is a different condition; comparisons are between runs of the same library commit, and a library built from the worlds it is tested on is labelled as such.
- A refine costs one strong-model request per run (tens of thousands of tokens in), after the run ends.
- Skills are type-checked, not played: a skill can still fail in the game. Running new skills against the simulator before they land is not part of the gate.
- Two refines of one library wait for each other (a lock in its `.git`).
