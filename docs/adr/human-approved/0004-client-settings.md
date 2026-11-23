# 0004. Client settings

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09; updated 2026-10-19 with the user-approved field of view and 2026-10-26 with maximum brightness
- Amended by Aditya, 2026-10-29: frames drawn on demand, the default #214 asks for
- Amended by Aditya, 2026-11-22 ('merge everything'): the client's JVM flags, a 640 MiB parallel-collector heap with C1 only, for memory

## Context

The hidden client should use little CPU while giving the model fresh frames, and should see about as much as a player does.

## Decision

Frames drawn on demand on a loop of 120 cycles a second: a frame is drawn after an applied input, when the open screen changes, when a reader wants one newer than the latest client tick, and at least 5 times a second; VSync off. A client that draws every cycle (on-demand drawing switched off, or VulkanMod) keeps a 30 FPS cap. Render and simulation distance 6, the JVM flags `-Xms64M -Xmx640M -XX:+UseParallelGC -XX:ParallelGCThreads=2 -XX:TieredStopAtLevel=1 -XX:TrimNativeHeapInterval=5000`, and a vertical field of view of 90 (the game's default is 70; most players use about 90, which shows more of the ground and the sides). Brightness is the in-game maximum, 'Bright' (`gamma:1.0`; the game's default is 0.5), a user decision of 2026-10-26 (issue #193).

The field of view is `fov:0.5` in `client/options.template.txt` (the file stores (fov - 70) / 40). `liveeval/src/scene.ts` holds the same number as `VERTICAL_FOV`, and the scenes' in-view test derives from it.

The client's live heap after a full collection is about 290 MiB, while the garbage-first collector with a 2560 MiB limit committed about 980 MiB of it; the JVM flags hold the heap to 640 MiB with the parallel collector, which gives unused heap back, and drop the C2 compiler, which together cut the resident set of a client that walked and mined from about 1.57 GiB to about 0.8 GiB (`docs/results/2026-11-22-client-memory.md`). The parallel collector pauses about 0.45 s for a full collection, about once every 3 minutes of play. These are heap bounds, not process RSS bounds. Render and simulation distance stay 6. The multiplayer server controls simulation; lowering this client option does not reduce server simulation work.

## Consequences

A 30 FPS loop ran the 50 ms client tick on 33 ms frame boundaries, so ticks came 34 or 67 ms apart, and a frame reached a program about 100 ms old. The fast loop keeps ticks 50 ms apart and draws an input's frame in the same loop cycle as the tick that applied it, while drawing a fifth as many frames as 30 FPS and using less client CPU (2026-10-27 measurement). A read of the frame waits up to 100 ms for a fresh one, about 25 ms on average. A picture with no input and no reader behind it, such as water moving, can be up to 200 ms old.

The field of view changed from 70 to 90 on 2026-10-15 (issue #1). A 16:9 view now spans about 61 degrees to each side instead of 51. Runs from before 2026-10-15 were captured at 70 and are not pooled with later ones. A run's trial description records the FOV the client reported (`description.client.fov`, docs/LOGS.md). The offline eval images (tag `eval-final`) were made at 70, and its generator placed the left and right golds for 70. Brightness changed from 0.5 to 1.0 on 2026-10-26; a run's description records it (`description.client.gamma`, from the bridge's `/health`), so runs before and after do not compare. A built instance keeps its old `options.txt` until `tools/src/setup-instances.ts` rebuilds it or its `fov` or `gamma` line is edited.

## Evidence

`client/options.template.txt`, `tools/src/make-launch-cmd.ts`, `liveeval/src/scene.ts`, `mod/src/main/kotlin/dev/lamo/RenderDemand.kt`, issues #1 and #214.
