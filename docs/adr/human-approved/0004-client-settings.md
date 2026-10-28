# 0004. Client settings

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09; updated 2026-10-19 with the user-approved field of view and 2026-10-26 with maximum brightness

## Context

The hidden client should use little CPU while giving the model fresh frames, and should see about as much as a player does.

## Decision

30 FPS cap, VSync off, render and simulation distance 6, `-Xms500M -Xmx2560M`, and a vertical field of view of 90 (the game's default is 70; most players use about 90, which shows more of the ground and the sides). Brightness is the in-game maximum, 'Bright' (`gamma:1.0`; the game's default is 0.5), a user decision of 2026-10-26 (issue #193).

The field of view is `fov:0.5` in `client/options.template.txt` (the file stores (fov - 70) / 40). `liveeval/src/scene.ts` holds the same number as `VERTICAL_FOV`, and the scenes' in-view test derives from it.

The client heap uses 500 MiB initially and at most 2560 MiB, after the user requested a smaller starting point on 2026-10-26. These are heap bounds, not process RSS bounds. The capacity check in `docs/results/2026-10-26-clients-capacity.md` found no failure with this heap in short camera-motion runs. It does not establish a long-session memory limit. Render and simulation distance stay 6. The multiplayer server controls simulation; lowering this client option does not reduce server simulation work.

## Consequences

Frames can be up to about 33 ms older than at 120 FPS; that is small next to model latency.

The field of view changed from 70 to 90 on 2026-10-15 (issue #1). A 16:9 view now spans about 61 degrees to each side instead of 51. Runs from before 2026-10-15 were captured at 70 and are not pooled with later ones. A run's trial description records the FOV the client reported (`description.client.fov`, docs/LOGS.md). The offline eval images (tag `eval-final`) were made at 70, and its generator placed the left and right golds for 70. Brightness changed from 0.5 to 1.0 on 2026-10-26; a run's description records it (`description.client.gamma`, from the bridge's `/health`), so runs before and after do not compare. A built instance keeps its old `options.txt` until `tools/src/setup-instances.ts` rebuilds it or its `fov` or `gamma` line is edited.

## Evidence

`client/options.template.txt`, `tools/src/make-launch-cmd.ts`, `liveeval/src/scene.ts`, issue #1.
