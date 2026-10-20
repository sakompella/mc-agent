# 0026. Scripted test bots for live tests may read game state

- Status: accepted
- Date: 2026-10-14
- Approved by: the user, 2026-10-14

## Context

Live tests of chat, and of the agent around other players, need a second player that behaves the same way every time. A human can't do that on demand. ADR-0030 keeps hidden game state away from the models, but test equipment is not a model.

## Decision

Live tests may use scripted bots (mineflayer) as other players. They live in their own codebase, `testbots/`, separate from the agent, and exist only for testing. Within that, they may do whatever a test needs, including reading any game state (positions, blocks, chat). Nothing a bot reads reaches the agent's models; the agent sees a bot only as it appears on screen and in chat, like any other player. Bot names start with `tb_`, are whitelisted for tests, and are never scored as `lamo`.

## Consequences

The pinned mineflayer 4.39.0 loses knockback on 1.21.11 (mineflayer#4167) and needs a local patch until upstream fixes it. A viewer for the user (a 3D view of the world fed by the mod) is a separate, undecided stretch goal: its data feed would carry hidden state over the mod, so it needs its own ADR first. That is now ADR-0027.

## Evidence

`_research/mineflayer_vendoring.md`
