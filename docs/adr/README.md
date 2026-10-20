# Architecture decision records

Decisions are split by who approved them.

- `human-approved/`: the user explicitly made or approved the decision. These win any conflict.
- `ai-approved/`: an agent made the decision while working. The user hasn't explicitly approved it yet.

Rules:

- New decisions an agent makes go in `ai-approved/`.
- Move an ADR to `human-approved/` only when the user explicitly approves it, and update its `Approved by` line with who and when.
- Numbers are one sequence across both folders, so a moved ADR keeps its number. The next number is 0042.
- To change a decision, write a new ADR that supersedes the old one, and set the old one's status to `superseded by NNNN`.
- ADRs govern production defaults and record why (the user, 2026-10-20). A test may break any ADR behind a switch that is off by default; decisions need test evidence. Ask the user only when a change would make such a test the default.
- ADRs hold no machine-specific facts: no host names, addresses or per-machine paths. Name a role (client machine, server host, inference host); which machine holds it lives in `RUNBOOK.md` and `CONTEXT.md`.

| ADR | Decision | Approved by |
|---|---|---|
| [0001](human-approved/0001-screenshot-only-agent.md) | Screenshot-only agent (historical, superseded by 0030) | user |
| [0002](human-approved/0002-machines.md) | Machine assignments (superseded by 0040) | user |
| [0003](human-approved/0003-paper-vanilla-server.md) | Paper server that plays like vanilla | user |
| [0004](human-approved/0004-client-settings.md) | Client settings, field of view 90 included | user |
| [0005](human-approved/0005-player-name.md) | The agent player is `lamo` | user |
| [0006](human-approved/0006-v0-1-one-model.md) | v0.1: one model is the whole agent | user |
| [0007](human-approved/0007-model-route.md) | Model calls go through configured endpoints | user |
| [0008](human-approved/0008-ts-harnesses.md) | TypeScript harnesses on pi-durable, blocking and non-blocking | user |
| [0009](human-approved/0009-repo-and-tracking.md) | One repo, GitHub issues, ADRs split by approval | user |
| [0010](human-approved/0010-server-telemetry.md) | Server-side telemetry for scoring | user |
| [0011](human-approved/0011-short-general-prompt.md) | A short, general player prompt (merged into 0023) | user |
| [0012](human-approved/0012-hidden-fabric-client.md) | Hidden Fabric client with a bridge mod | user |
| [0013](human-approved/0013-bridge-api.md) | Bridge HTTP API with expiring input (approved for now) | user |
| [0014](ai-approved/0014-bounded-controls.md) | Bounded controls, one action per step (superseded by 0021) | agent |
| [0015](human-approved/0015-live-eval.md) | Live scoring in a restored arena | user |
| [0016](human-approved/0016-keep-adaptive-thinking.md) | Keep adaptive thinking at medium effort | user |
| [0017](human-approved/0017-offline-eval-diagnostic-only.md) | The offline eval set is a diagnostic | user |
| [0018](human-approved/0018-async-ts-harness-is-the-agent.md) | The async TS harness is the agent; the Python agent is removed | user |
| [0019](human-approved/0019-fast-controller-decider.md) | A fast visual controller may use Perplexity Decider through OpenRouter | user |
| [0020](human-approved/0020-async-agent-only.md) | The async agent is the only agent; both earlier harnesses are removed | user |
| [0021](human-approved/0021-mind-over-two-action-modes.md) | A mind over two action modes (cruise and careful) | user |
| [0022](human-approved/0022-no-guards-general-mechanisms-only.md) | No guards against mistakes; general mechanisms only | user |
| [0023](human-approved/0023-simple-open-prompts-no-owner-framing.md) | Simple, open prompts with no owner or assistant framing | user |
| [0024](human-approved/0024-chat-messages-are-events-for-the-mind.md) | Chat messages are events for the mind | user |
| [0025](human-approved/0025-kotlin-for-mod-and-server-plugins.md) | Kotlin for all JVM code, mixins included | user |
| [0026](human-approved/0026-scripted-test-bots-may-read-game-state.md) | Scripted test bots for live tests may read game state | user |
| [0027](human-approved/0027-textured-viewer-fed-by-the-mod.md) | A textured world viewer for the user, fed by the mod | user |
| [0028](human-approved/0028-memory-is-a-continual-harness.md) | The agent's memory is a continual harness, refined during play (deferred) | user |
| [0029](human-approved/0029-mixins-may-be-kotlin.md) | Mixins may be Kotlin (merged into 0025) | user |
| [0030](human-approved/0030-agent-sees-only-the-players-screen.md) | The agent sees only what a player sees (moved from 0001); height-grid cells may carry names | user |
| [0031](human-approved/0031-how-agents-work-in-this-repo.md) | How agents work in this repo: workers, verification, commits | user |
| [0032](human-approved/0032-client-fov-90.md) | Client FOV 90 (merged into 0004) | user |
| [0033](ai-approved/0033-chat-delivery-contract.md) | Chat delivery: once per run across agent restarts, gaps reported | agent |
| [0034](human-approved/0034-cruise-held-drive-two-slots.md) | Cruise: a held drive in two input slots | user |
| [0035](ai-approved/0035-opus-mind-mode-text-mind-actions-to-movement.md) | Opus is the mind by default; the mind knows the action mode; movement hears of the mind's direct actions | agent |
| [0036](ai-approved/0036-instinct-may-jump-forward.md) | Instinct may walk forward while jumping | agent |
| [0037](ai-approved/0037-mind-and-movement-switch-action-mode.md) | The mind and movement can switch the action mode; movement looks in on cruise (one bullet superseded by 0038) | agent |
| [0038](ai-approved/0038-review-hears-damage.md) | The cruise review hears the damage since the last review | agent |
| [0039](ai-approved/0039-gui-click-at-a-point.md) | The bridge clicks a point of the screen, not a slot index | agent |
| [0040](ai-approved/0040-machine-roles-server-on-any-host.md) | Machine roles; the server runs on any host that `run/site.env` names (supersedes 0002) | agent |
| [0041](human-approved/0041-height-grid-cells-may-carry-names.md) | Height-grid cells may carry names (merged into 0030) | user |
