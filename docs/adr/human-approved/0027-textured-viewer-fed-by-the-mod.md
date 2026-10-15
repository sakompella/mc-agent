# 0027. A textured world viewer for the user, fed by the mod

- Status: accepted
- Date: 2026-10-14
- Approved by: the user, 2026-10-14 (textured viewer built from prismarine-viewer parts); isolation of the feed, 2026-10-15

## Context

The user wants to watch what `lamo` does in 3D, beyond the agent's own frames. prismarine-viewer can't be used as a package on 1.21.11: it decodes block states with the 1.21.4 registry, so most blocks come out wrong, and its npm release draws stairs as invisible.

## Decision

Build a browser viewer for the user only, in its own codebase. It lifts three files from prismarine-viewer master (`models.js`, `modelsBuilder.js`, `atlas.js`, MIT, pinned to a commit, with its LICENSE) and builds textures at build time from the real 1.21.11 client jar. Blocks the mesher can't draw get plain boxes in the block's map colour. The mod feeds it the loaded chunks, entities and the player's pose.

## Consequences

The feed is hidden state under ADR-0001, and the mod is also the agent's input channel. So the feed has its own listener, off unless started on purpose, with its own port and token file that the agent never reads, and the bridge port never serves it (tested). Mojang's textures are never committed or served past loopback or the tailnet.

## Evidence

`_research/mineflayer_vendoring.md`, "Viewer from the mod"
