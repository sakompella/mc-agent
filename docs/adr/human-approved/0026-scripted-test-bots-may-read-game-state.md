# 0026. Scripted test bots for live tests may read game state

- Status: accepted
- Date: 2026-10-12
- Approved by: the user, 2026-10-12

## Context

Live tests of chat, and of the agent around other players, need a second player that behaves the same way every time. A human can't do that on demand. ADR-0001 keeps hidden game state away from the models, but test equipment is not a model.

## Decision

Live tests may use scripted bots (mineflayer, in `testbots/`) as other players. The bots may read any game state they need (positions, blocks, chat) to act out a script. Nothing a bot reads reaches the agent's models; the agent sees a bot only as it appears on screen and in chat, like any other player. Bot names start with `tb_`, are whitelisted for tests, and are never scored as `lamo`.

## Consequences

The pinned mineflayer 4.39.0 loses knockback on 1.21.11 (mineflayer#4167) and needs a local patch until upstream fixes it. A viewer for the user (a 3D view of the world fed by the mod) is a separate, undecided stretch goal: its data feed would carry hidden state over the mod, so it needs its own ADR first.

## Evidence

`_research/mineflayer_vendoring.md`
