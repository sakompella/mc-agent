# Architecture decision records

Decisions are split by who approved them.

- `human-approved/`: the user explicitly made or approved the decision. These win any conflict.
- `ai-approved/`: an agent made the decision while working. The user hasn't explicitly approved it yet.

## Format

Every ADR has the same shape:

- The title, `# NNNN. Title`, stating the decision.
- `- Status:` `accepted`, or `accepted behind an off-by-default switch` and the like.
- In `human-approved/` only, `- Approved: the user, DATE`, with the date of the latest approval, and, if parts of the decision still wait for the user, one line `- Not yet approved by the user: ...` naming exactly those parts.
- `## Context`: why the decision is needed and the reasons for it.
- `## Decision`: the decision as it stands, with `###` subsections if it is long.
- `## Consequences`: what follows from it, and where the code or docs that carry it out are.

An ADR describes the current decision only. It holds no log of who approved or amended what and when, no quotes of chat messages and no names; git history keeps those. When a decision changes, rewrite its body so that it says the new decision, and update the `Approved` date when the user approves it.

## Rules

- New decisions an agent makes go in `ai-approved/`.
- Move an ADR to `human-approved/` only when the user explicitly approves it, and add its `Approved` line.
- Numbers are one sequence across both folders, so a moved ADR keeps its number. The next number is 0054.
- Update a decision in place when it changes. An ADR merged into another is deleted and its references repointed; an ADR whose decision is gone is deleted. Git history keeps them.
- ADRs govern production defaults and record why. A test may break any ADR behind a switch that is off by default; decisions need test evidence. Ask the user only when a change would make such a test the default.
- ADRs hold no machine-specific facts: no host names, addresses, user names, home directories or per-machine paths. Name a role (client machine, server host, inference host); which machine holds which role is local setup, not part of an ADR.
- ADRs name no service behind a model endpoint (ADR-0007).

## Human-approved

| ADR | Decision |
|---|---|
| [0003](human-approved/0003-paper-vanilla-server.md) | Paper server that plays like vanilla |
| [0004](human-approved/0004-client-settings.md) | Client settings, field of view 90 included |
| [0005](human-approved/0005-player-name.md) | The agent player's name is per set; the default set's is `lamo` |
| [0007](human-approved/0007-model-route.md) | Model calls go through three configured endpoints |
| [0009](human-approved/0009-repo-and-tracking.md) | One repo, GitHub issues, ADRs split by approval |
| [0010](human-approved/0010-server-telemetry.md) | Server-side telemetry for scoring |
| [0012](human-approved/0012-hidden-fabric-client.md) | Hidden Fabric client with a bridge mod |
| [0013](human-approved/0013-bridge-api.md) | Bridge HTTP API with expiring input (accepted for now) |
| [0015](human-approved/0015-live-eval.md) | Live scoring in a restored arena |
| [0016](human-approved/0016-keep-adaptive-thinking.md) | Keep adaptive thinking at medium effort |
| [0017](human-approved/0017-offline-eval-diagnostic-only.md) | The offline eval set is a diagnostic |
| [0019](human-approved/0019-fast-controller-decider.md) | Agent code asks for decisions through a generic alias; the model behind it is chosen by latency, quality and cost |
| [0020](human-approved/0020-async-agent-only.md) | One agent in the tree; earlier agents are removed and kept at tags |
| [0022](human-approved/0022-no-vetoes-general-mechanisms-only.md) | No vetoes against mistakes; general mechanisms only; bot steps stop at water, lava and drops unless switched off |
| [0023](human-approved/0023-simple-open-prompts-no-owner-framing.md) | Simple, open prompts with no owner or assistant framing |
| [0024](human-approved/0024-chat-messages-reach-the-agent-once.md) | Each chat message reaches the agent once, as an event |
| [0025](human-approved/0025-kotlin-for-mod-and-server-plugins.md) | Kotlin for all JVM code, mixins included |
| [0026](human-approved/0026-scripted-test-bots-may-read-game-state.md) | Scripted test bots for live tests may read game state |
| [0030](human-approved/0030-agent-may-do-what-a-fair-player-could.md) | Fair-play capability limit; no F3 or privileged information; optional named height grid |
| [0031](human-approved/0031-how-agents-work-in-this-repo.md) | How agents work in this repo: workers, fresh-session review, merges, commits |
| [0034](human-approved/0034-cruise-held-drive-two-slots.md) | A held drive in two input slots |
| [0039](human-approved/0039-gui-click-at-a-point.md) | GUI input may name a screen point or an inventory slot |
| [0042](human-approved/0042-agent-writes-its-own-programs.md) | The agent writes its own programs over fair plumbing |
| [0043](human-approved/0043-three-ai-apis.md) | Three AI APIs for agent code: clean-context LLM, typed decision, fork |
| [0044](human-approved/0044-actions-report-input-not-effect.md) | Core actions report that input was sent, never its effect |
| [0045](human-approved/0045-agent-code-in-rootless-container-with-broker.md) | Agent code runs in a rootless container; a broker holds every secret |
| [0052](human-approved/0052-relaxed-sight.md) | Relaxed sight: an `around` read (blocks and entities in every direction with a line of sight, within 48 blocks) behind `agent.sight: "around"`, which is the default; knowing is not acting: breaks, uses and attacks still land only on what the crosshair meets |
| [0053](human-approved/0053-lost-control-pauses-the-run.md) | A lost control session pauses the run while the broker takes control back; only outages past a bounded total fail it |

## AI-approved

| ADR | Decision |
|---|---|
| [0046](ai-approved/0046-typescript-only.md) | The project is TypeScript; Python left at tag `python-final` |
| [0047](ai-approved/0047-text-first.md) | The agent plays from text first, with keyboard-and-mouse input; frames available, not required |
| [0048](ai-approved/0048-team-runs.md) | Team runs: several agents on one world, no assigned roles, the game's chat and a shared folder, one team score |
| [0050](ai-approved/0050-run-library.md) | Behind a switch: a library of learnings and skills outside the runs, mounted read-only at `/library`; it only grows, from a refine step after each run (a separate model and a script gate); every run's `/work/skills` and `/work/notes` accrue in it as candidates |
| [0051](ai-approved/0051-game-wiki.md) | A game wiki generated from the game's data (items, blocks, mobs, mechanics) in `/work/wiki`, behind `agent.wiki`; a reference, no advice |
