# 0032. Client FOV 90

- Status: accepted
- Date: 2026-10-15
- Approved by: Agent, 2026-10-15, for issue #1 (not yet approved by the user)

## Context

ADR-0004 sets the client's frame rate, render distance and memory but leaves the field of view at the game's default, 70. Most players use about 90, which shows more of the ground and the sides. Issue #1 asks for 90.

## Decision

The client runs at a vertical FOV of 90: `fov:0.5` in `client/options.template.txt` (the file stores (fov - 70) / 40). This adds to ADR-0004 and changes nothing else in it. `liveeval/scene.py` holds the same number as `VERTICAL_FOV`, and the evaluator's camera (`spatial_labels`, the scenes' in-view test) derives from it.

## Consequences

A 16:9 view now spans about 61 degrees to each side instead of 51. Runs and probe frames from before 2026-10-15 were captured at 70 and are not pooled with later ones. The spatial probe frames (`logs/probe/spatial-v1`) were captured at 70, so their labels no longer match; a new frame set at 90 is needed before comparing models offline. A built instance keeps its old `options.txt` until `client/setup_instances.py` rebuilds it or its `fov` line is edited.

## Evidence

Issue #1, `client/options.template.txt`, `liveeval/scene.py`.
