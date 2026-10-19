# lamo recovery notes

Historical. Written 2026-10-10, when the mod was rebuilt from agent transcripts. It records how that went. For how the mod works today, read `README.md`. Statements below are as of that day.

Client-side Fabric mod for Minecraft 1.21.11 (Loader 0.19.5, Loom 1.14.10, Mojang mappings, Java 21).
It serves the newest rendered frame and takes input over HTTP. Source was rebuilt from agent transcripts
(written 2026-10-07 on a Linux VM, then deleted). Rebuilt by replaying every file write and `edit` call.

## Layout

- `build.gradle`, `settings.gradle`, `gradle.properties`, `src/` - the Gradle project (was `clef_bridge/`).
- `README.md` - started as the original agent README (API, options.txt, hidden window). It has been rewritten since.
- `tests/verify_bridge.py`, `tests/measure_bridge.py` - live scripts. They need a running game. Not run on the M4.
- `python/minecraft_control/bridge.py` - stdlib Python client (`BridgeClient`).
  `python/minecraft_control/tests/test_bridge.py` - its unit tests. Run: `cd python && python3 -m unittest minecraft_control.tests.test_bridge`.
- `gradlew`, `gradle/wrapper` - generated on the M4 (Gradle 9.2.1). `.gradle-dist/` is a local Gradle 9.2.1 (not in git).

## How it was recovered

Replay script (kept out of git): `_work/replay.py`. It runs each tool-call cell of the four sessions, in timestamp order,
with file I/O remapped to a staging dir and shell/network calls stubbed.
- 141 cells replayed. 0 `edit` calls failed to match.
- Cells that failed in the replay were checked by hand. Each failed cell either failed the same way in the original
  (e.g. `a7ace1`, `3g1Tw8`: a missing config file and an f-string syntax error), or only did non-source work
  (bash, downloads, log reads, saving JPEG frames).
- The staged WindowMixin.java matches the `sed` output the agent printed at 19:26.
- A retry loop in the replay re-ran some cells. Edits were made idempotent. Only `zGeLoC` hit this, and its result matches.

## Uncertain / missing

- The transcripts end at 19:28Z, in the middle of hidden-window testing. Later edits (if any) are lost.
- Binary files are lost: `examples/*.jpg` and the built jar from the Linux VM. The jar was rebuilt on the M4.
- The last Linux Gradle build/test (18 tests passed) was before the hidden-window edits. The M4 build includes them
  and also passes 18 tests.
- The original README said measurements were "recorded below" but nothing followed. Numbers the agent reported in messages
  are in the section below. Later measurements are in `RENDERERS.md`.
- `build.gradle` has a Linux-style dev `runDir` (`~/lamo-run`) and a `-PtestServer` option (quickplay to
  localhost:25575). Only used by `runClient`, which was never run on the M4.
- VulkanMod and Sodium paths were never tested in the transcripts (only vanilla GL on llvmpipe).
- `renderer` in /health reads `RenderSystem.getDevice()` plus VulkanMod `driverInfo` by reflection.

## API

The API recovered here was small (`/health`, `/frame`, `/input`, `/stats`). It has grown a lot since: `/screen`, `/height-grid`, `/crosshair`, `/entities`, `/chat`, clicks, `hold_ms`, timing headers and the viewer feed. `README.md` is the reference.

## Hidden window mode (historical; now `-Dlamo.hidden=true`, see README)

What the transcripts show:
1. `WindowMixin` sets `GLFW_VISIBLE=false` before `glfwCreateWindow`, passes monitor 0 (no fullscreen), blocks `toggleFullScreen`.
   On macOS, `MacActivation` sets the NSApp activation policy to Accessory (no Dock icon, never frontmost), and
   `ClefBridge` sets `GLFW_COCOA_MENUBAR=false` before init. The macOS parts were only compile-checked. No Mac was available.
2. Linux test (Xvfb + llvmpipe, vanilla): `xwininfo` still reported `Map State: IsViewable` (1280x720). Cause (agent's finding):
   vanilla `Window.setMode()` ends in `glfwSetWindowMonitor`, and GLFW's X11 backend maps the window there
   even when `GLFW_VISIBLE` is false. So the hint alone does not keep it hidden.
3. Fix tried: `setMode` HEAD injection that cancels the call when hidden (sets fullscreen flags false). It is in the source.
   The transcript ends before a clear "not mapped" result. Last checks show the X window still listed;
   the agent's later input test (inventory, movement) ran in hidden mode, but map state after the fix is not recorded.
   That was the state when this was recovered. Hidden mode has since been checked on the client machine under the guard (`RENDERERS.md`, `../RUNBOOK.md`).

## Measurements the agent reported (Linux VM, llvmpipe, not M4 numbers)

Vanilla: warm 640x360 JPEG `/frame` mean 7.77 ms, p95 13.67 ms. A saturating pull (1285 requests/10 s) cut render
from 27.7 to 22.4 FPS (about 19%).
