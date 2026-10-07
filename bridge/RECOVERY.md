# clef-bridge recovery notes

Client-side Fabric mod for Minecraft 1.21.11 (Loader 0.19.5, Loom 1.14.10, Mojang mappings, Java 21).
It serves the newest rendered frame and takes input over HTTP. Source was rebuilt from agent transcripts
(written 2026-10-07 on a Linux VM, then deleted). Rebuilt by replaying every file write and `edit` call.

## Layout

- `build.gradle`, `settings.gradle`, `gradle.properties`, `src/` - the Gradle project (was `clef_bridge/`).
- `README.md` - the original agent README (API, options.txt, hidden window). Measurements section was never written.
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
- README says measurements are "recorded below" but nothing follows. Numbers the agent reported in messages
  are in the section below.
- `build.gradle` has a Linux-style dev `runDir` (`~/clef-bridge-run`) and a `-PtestServer` option (quickplay to
  localhost:25575). Only used by `runClient`, which was never run on the M4.
- VulkanMod and Sodium paths were never tested in the transcripts (only vanilla GL on llvmpipe).
- `renderer` in /health reads `RenderSystem.getDevice()` plus VulkanMod `driverInfo` by reflection.

## API (default http://127.0.0.1:8766)

Config file `config/clef-bridge.json` (created with defaults on first start):
`bind` ("127.0.0.1"), `port` (8766), `token` (""), `capture_interval_ms` (50, range 10..60000). (`hidden_window` was removed; hidden mode is `-Dclef.hidden=true`, see README.)
- A non-loopback `bind` needs a non-empty `token`. Otherwise the bridge disables itself (logs an error).
- With a token set, send `Authorization: Bearer <token>`. Missing or wrong -> 401.
- With no token on loopback, the `Host` header must be localhost/127.0.0.1/[::1] with the port (DNS rebinding guard).
- Any request with an `Origin` header -> 403. POST needs `Content-Type: application/json` (else 415).

Endpoints:
- `GET /health` -> `{ok, minecraft_version, renderer, window_width, window_height, fps}`. `{"ok":false}` until the first frame.
- `GET /frame?format=jpeg|png&width=640&height=360&quality=85` -> newest frame only. Width 1..1920, height 1..1080, quality 1..100.
  Headers: `X-Frame-Id, X-Captured-At-Ms, X-Age-Ms, X-Readback-Ms, X-Encode-Ms, X-Frame-Width, X-Frame-Height`.
  503 before the first frame. 429 if both encoders are busy.
- `POST /input` body `{"hold":[], "release":[], "tap":[], "release_all":false, "look":{"yaw_deg":0,"pitch_deg":0}}`.
  Actions: forward back left right jump sneak sprint attack use inventory drop hotbar_1..hotbar_9 close_screen.
  Unknown names/fields, non-finite or non-numeric values -> 400. Body max 8192 bytes. 202 on success, 429 if queue full (128).
  Applied on the client tick. While a screen is open, key presses are ignored except `close_screen`.
- `GET /stats` -> frames, wall seconds, mean fps, frame-time p50/p95/p99/max, 1% low, `dropped_samples`, plus
  `capture_submit_*` and `capture_calls`. `POST /stats/reset`.
- Never returns coordinates, entities, blocks, inventory or server data.

## Hidden window mode (historical; now `-Dclef.hidden=true`, see README)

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
   Treat hidden mode as unverified, and on macOS as untested.

## Measurements the agent reported (Linux VM, llvmpipe, not M4 numbers)

Vanilla: warm 640x360 JPEG `/frame` mean 7.77 ms, p95 13.67 ms. A saturating pull (1285 requests/10 s) cut render
from 27.7 to 22.4 FPS (about 19%).
