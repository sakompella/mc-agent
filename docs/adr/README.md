# Architecture decision records

Decisions are split by who approved them.

- `human-approved/`: the user explicitly made or approved the decision. These win any conflict.
- `ai-approved/`: an agent made the decision while working. The user hasn't explicitly approved it yet.

Rules:

- New decisions an agent makes go in `ai-approved/`.
- Move an ADR to `human-approved/` only when the user explicitly approves it, and update its `Approved by` line with who and when.
- Numbers are one sequence across both folders, so a moved ADR keeps its number. The next number is 0046.
- Update a decision in place when it changes. An ADR merged into another is deleted and its references repointed; git history keeps it. ADRs list current decisions only.
- ADRs govern production defaults and record why (the user, 2026-10-20). A test may break any ADR behind a switch that is off by default; decisions need test evidence. Ask the user only when a change would make such a test the default.
- ADRs hold no machine-specific facts: no host names, addresses or per-machine paths. Name a role (client machine, server host, inference host); which machine holds it lives in `RUNBOOK.md` and `CONTEXT.md`.

| ADR | Decision | Approved by |
|---|---|---|
| [0003](human-approved/0003-paper-vanilla-server.md) | Paper server that plays like vanilla | user |
| [0004](human-approved/0004-client-settings.md) | Client settings, field of view 90 included | user |
| [0005](human-approved/0005-player-name.md) | The agent player's name is per set; today it is `lamo` | user |
| [0006](human-approved/0006-v0-1-one-model.md) | v0.1: one model is the whole agent | user |
| [0007](human-approved/0007-model-route.md) | Model calls go through configured endpoints | user |
| [0009](human-approved/0009-repo-and-tracking.md) | One repo, GitHub issues, ADRs split by approval | user |
| [0010](human-approved/0010-server-telemetry.md) | Server-side telemetry for scoring | user |
| [0012](human-approved/0012-hidden-fabric-client.md) | Hidden Fabric client with a bridge mod | user |
| [0013](human-approved/0013-bridge-api.md) | Bridge HTTP API with expiring input (approved for now) | user |
| [0015](human-approved/0015-live-eval.md) | Live scoring in a restored arena | user |
| [0016](human-approved/0016-keep-adaptive-thinking.md) | Keep adaptive thinking at medium effort | user |
| [0017](human-approved/0017-offline-eval-diagnostic-only.md) | The offline eval set is a diagnostic | user |
| [0019](human-approved/0019-fast-controller-decider.md) | Instinct chooses a decision model by latency, quality and cost | user |
| [0020](human-approved/0020-async-agent-only.md) | The async agent is the only agent; both earlier harnesses are removed | user |
| [0021](human-approved/0021-mind-over-two-action-modes.md) | A mind over two action modes (cruise and careful) | user |
| [0022](human-approved/0022-no-guards-general-mechanisms-only.md) | No guards against mistakes; general mechanisms only | user |
| [0023](human-approved/0023-simple-open-prompts-no-owner-framing.md) | Simple, open prompts with no owner or assistant framing | user |
| [0024](human-approved/0024-chat-messages-are-events-for-the-mind.md) | Chat messages are events for the mind | user |
| [0025](human-approved/0025-kotlin-for-mod-and-server-plugins.md) | Kotlin for all JVM code, mixins included | user |
| [0026](human-approved/0026-scripted-test-bots-may-read-game-state.md) | Scripted test bots for live tests may read game state | user |
| [0027](human-approved/0027-textured-viewer-fed-by-the-mod.md) | A textured world viewer for the user, fed by the mod | user |
| [0028](human-approved/0028-memory-is-a-continual-harness.md) | The agent's memory is a continual harness, refined during play (deferred) | user |
| [0030](human-approved/0030-agent-sees-only-the-players-screen.md) | Fair-play capability limit; no F3 or privileged information; optional named height grid | user |
| [0031](human-approved/0031-how-agents-work-in-this-repo.md) | How agents work in this repo: workers, verification, commits | user |
| [0033](human-approved/0033-chat-delivery-contract.md) | Each chat message reaches the mind once | user |
| [0034](human-approved/0034-cruise-held-drive-two-slots.md) | Cruise: a held drive in two input slots | user |
| [0035](human-approved/0035-opus-mind-mode-text-mind-actions-to-movement.md) | Opus is the mind by default; the mind knows the action mode; movement hears of the mind's direct actions | user |
| [0037](human-approved/0037-mind-and-movement-switch-action-mode.md) | The mind and movement switch action mode; cruise reviews hear damage | user |
| [0039](human-approved/0039-gui-click-at-a-point.md) | GUI input may name a screen point or an inventory slot | user |
| [0042](ai-approved/0042-agent-writes-its-own-programs.md) | The agent writes its own programs over fair plumbing (direction, not built) | pending |
| [0043](ai-approved/0043-three-ai-apis.md) | Three AI APIs for agent code: clean-context LLM, typed decision, fork (not built) | pending |
| [0044](ai-approved/0044-actions-report-input-not-effect.md) | Actions report that input was sent, never its effect (not built) | pending |
| [0045](ai-approved/0045-agent-code-in-rootless-container-with-broker.md) | Agent code runs in a rootless container; a broker holds every secret (launcher, broker with `ping` and `log`, and seccomp profile built; SDK and runtime not) | pending |
