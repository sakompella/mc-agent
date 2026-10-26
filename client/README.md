# Client instances (Minecraft 1.21.11, Fabric loader 0.19.5)

Instance files, plus the Linux launcher in `linux/`. On the M4 `tools/mc.sh up` launches the client, under the guard (`../RUNBOOK.md`). On a Linux host `linux/run.sh` does, with no guard (below).

| Instance | Port | Mods |
|---|---|---|
| `sodium-min` | 8766 | Sodium 0.8.15-beta.1, Lithium 0.21.4, Fabric Language Kotlin 1.14.2, lamo, spark 1.10.170, Fabric API |
| `vulkan-min` | 8767 | VulkanMod 0.6.8, Lithium 0.21.4, Fabric Language Kotlin 1.14.2, lamo, spark 1.10.170, Fabric API |
| `sodium-full` | 8768 | sodium-min + Fabric API, Cloth Config, FerriteCore, ImmediatelyFast, Entity Culling, More Culling, ScalableLux, Krypton, C2ME, ModernFix, BadOptimizations, ZFastNoise, Better Block Entities |

The bridge ports above are taken. The viewer feed (`../docs/VIEWER_FEED.md`) and the viewer page (`../viewer/README.md`) use 8769 and 8770 by default.

The lamo mod is written in Kotlin and needs Fabric Language Kotlin in every instance. Sodium bundles the Fabric API modules it needs. Every instance also installs Fabric API for spark's command API dependency.
Lithium does not need it. `vulkan-min` has no Sodium: Sodium declares `breaks vulkanmod`.

`sodium-min` is the default Mac instance (`tools/mc_client_loop.py`). Named Mac sets use an isolated `run/client/<player>/instance/` with their own port, token and player. `tools/mc.sh --set NAME start-client` and `stop-client` control only that client. See the third-set instructions in `../RUNBOOK.md`. `python3 client/setup_instances.py` builds all three, but `sodium-min`'s mods, config and `options.txt` are git-ignored, so a fresh checkout has no tracked `sodium-min` directory. `sodium-full` and `vulkan-min` keep a tracked `options.txt` and some config. Each instance's `config/lamo.json` includes its port, an absolute `token_file` pointing to the repository's `run/bridge-token`, and an `allow` list of `127.0.0.0/8` and `::1`. The bridge keeps its loopback bind default and requires the token. Setup neither reads nor creates the token file; it must exist before the client starts. `lamo.example.json` shows the extra bind and allowlist settings for a bridge that other machines reach; setup does not copy its placeholder addresses.

## Layout
- `main/` shared game dir (versions, libraries, assets). Installed with `portablemc start --dry`. Git-ignored.
- `<instance>/` work dir: `mods/`, `config/`, `options.txt`. Mods are git-ignored.
- `mods.json` mod URLs and sha512. `setup_instances.py` downloads, verifies and builds the instances.
- `options.template.txt` shared options (854x480, FOV 90, 30 FPS, no AFK throttle, low render settings, sound 0).
- `make_launch_cmd.py` builds the java command from the version JSONs. Running it without arguments generates the ignored `launch_cmd.txt` template.
- `check_mods.py` checks `depends`, `breaks` and `conflicts`, including nested jars.

## Launch

Both launchers use `-Xms500M -Xmx2560M`. These are Java heap bounds, not a process RSS floor or cap. Native libraries, graphics buffers and thread stacks use memory outside the heap. Render and simulation distance stay 6. The multiplayer server controls simulation.

`tools/mc.sh up` starts the client. To see the java command, run `python3 client/make_launch_cmd.py sodium-min`, or fill `<WORK_DIR>` and `<SERVER>` in `launch_cmd.txt`. Run a hidden client only through `tools/run_hidden_client.py`, which wraps it in the guard. Named launchd client loops run at niceness 10; the default Mac client keeps its original priority. Shutdown signals the guard and its own game process group, never a name-matched process.
Auto-join comes from `--quickPlayMultiplayer`, set to `MC_SERVER_HOST:MC_SERVER_PORT` in `run/site.env` (the server host, see `../RUNBOOK.md`; default `127.0.0.1:25565`). Add your own JVM flags. Username is the one line in `player_name.txt` (`lamo`), offline.

## Visible human client on macOS

With `client/main/` installed, launch a separate offline player:

```sh
python3 client/human.py --server HOST:PORT
```

The default name is `human_a`. `--username` changes it and `--instance` changes
its separate game directory, `~/lamo/human-client/instance`. The launcher copies
the agent's options on first use, including FOV 90, render distance 6 and an
854x480 window. Later option changes are kept. It downloads and verifies the
pinned Sodium jar, and refuses other mods in this instance. There is no bridge,
`-Dlamo.hidden` or guard. Logs stay in the human instance, not `run/`.
Close the game window to quit.

For a scored human task, start the evaluator first and then launch this client.
See [A human player](../docs/LIVE_TESTS.md#a-human-player). Use a throwaway test
name because the evaluator clears its inventory and advancements.

## Linux launcher

The options template sets `inactivityFpsLimit:"minimized"`. Idle clients keep the configured 30 FPS cap. Minecraft still limits iconified windows, but cage does not iconify the game. The hidden-mode throttle mixin applies only to launches with `-Dlamo.hidden=true`, not the Linux cage launcher.

`linux/run.sh` starts one client under `cage` (headless Wayland, XWayland) on a render node of server-box, detached with a pid file and logs, and stops it again. It takes the player name, bridge port, token file and render node per set, so several clients can run side by side, one per card: `run.sh start --name lamo_a --port 8767 --node 129 --server HOST:PORT`. `--world NAME` joins a singleplayer world instead. Other commands: `setup`, `build-mod`, `stop`, `status`, `health`. `RUNBOOK.md` ("Client on server-box") has the setup, the pinned nixpkgs, and `tools/mc.sh`'s `MC_CLIENT_*` keys.

- Each set gets its own instance in `run/client/<name>/instance/`, built by `setup_instances.py --instance sodium-min --dest ... --port ... --token-file ...` (the same mods, config and `options.txt` as `sodium-min`) and rebuilt on every start. The token file is `run/client/<name>/bridge-token`, made on the first start.
- `client/main/` is shared, and holds Linux natives on the Linux host. `in_cage.sh` is what runs inside cage: it sets the output to 854x480, points the JVM at the system Mesa and focuses the game window, which XWayland input needs.
- Not on Linux: the guard and `-Dlamo.hidden` (macOS only). `make_launch_cmd.py` is the M4's command (macOS JDK path and natives); the Linux client is launched through portablemc.

## Notes
- `graphicsPreset` is `custom`, with each fast setting written out. 1.21.11 has no `graphicsMode` key.
  Clouds use `renderClouds:"false"`.
- Version choices: pack pins, except where `_research/mods.md` has a newer 1.21.11 build. Sodium, ScalableLux and C2ME newer builds are beta or alpha.
  Stable Sodium is 0.8.14. The user decided on 2026-10-19 to keep 0.8.15-beta.1: no glaring issues, so no need for the release.
- Pack `c2me.toml` is not copied: it targets C2ME 0.3.7.
