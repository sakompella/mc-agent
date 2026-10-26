# 0004. Client settings

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09; updated 2026-10-19 with the user-approved field of view

## Context

The hidden client should use little CPU while giving the model fresh frames, and should see about as much as a player does.

## Decision

30 FPS cap, VSync off, render and simulation distance 6, `-Xms500M -Xmx2560M`, and a vertical field of view of 90 (the game's default is 70; most players use about 90, which shows more of the ground and the sides).

The field of view is `fov:0.5` in `client/options.template.txt` (the file stores (fov - 70) / 40). `liveeval/scene.py` holds the same number as `VERTICAL_FOV`, and the evaluator's camera (`spatial_labels`, the scenes' in-view test) derives from it.

The client heap uses 500 MiB initially and at most 2560 MiB, after the user requested a smaller starting point on 2026-10-26. These are heap bounds, not process RSS bounds. The capacity check in `docs/results/2026-10-26-clients-capacity.md` found no failure with this heap in short camera-motion runs. It does not establish a long-session memory limit. Render and simulation distance stay 6. The multiplayer server controls simulation; lowering this client option does not reduce server simulation work.

## Consequences

Frames can be up to about 33 ms older than at 120 FPS; that is small next to model latency.

The field of view changed from 70 to 90 on 2026-10-15 (issue #1). A 16:9 view now spans about 61 degrees to each side instead of 51. Runs and probe frames from before 2026-10-15 were captured at 70 and are not pooled with later ones. Each run's `result.json` records `vertical_fov`; a run without it was captured at 70. The spatial probe frames (`logs/probe/spatial-v1`) were captured at 70, so their labels no longer match: `spatial build` skips runs from another FOV, `spatial relabel` refuses a set from another FOV, and the default set is now `spatial-v2`, to be built from runs at 90. From the legacy start pose of `gold` and `lava` seed 0 the gold sits on the edge of the left third, so frames near that pose get no gold direction or straight-walk label. The offline eval images in `eval/` were made at 70, and `tools/eval_gen.py` places its left and right golds for 70; regenerating at 90 puts most of them in the centre third. A built instance keeps its old `options.txt` until `client/setup_instances.py` rebuilds it or its `fov` line is edited.

## Evidence

`client/options.template.txt`, `client/make_launch_cmd.py`, `liveeval/scene.py`, issue #1.
