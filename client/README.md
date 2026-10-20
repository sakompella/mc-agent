# Client instances (Minecraft 1.21.11, Fabric loader 0.19.5)

Files only. Nothing here launches the client. `tools/mc.sh up` does, under the guard (`../RUNBOOK.md`).

| Instance | Port | Mods |
|---|---|---|
| `sodium-min` | 8766 | Sodium 0.8.15-beta.1, Lithium 0.21.4, Fabric Language Kotlin 1.14.2, lamo |
| `vulkan-min` | 8767 | VulkanMod 0.6.8, Lithium 0.21.4, Fabric Language Kotlin 1.14.2, lamo |
| `sodium-full` | 8768 | sodium-min + Fabric API, Cloth Config, FerriteCore, ImmediatelyFast, Entity Culling, More Culling, ScalableLux, Krypton, C2ME, ModernFix, BadOptimizations, ZFastNoise, Better Block Entities |

The bridge ports above are taken. The viewer feed (`../docs/VIEWER_FEED.md`) and the viewer page (`../viewer/README.md`) use 8769 and 8770 by default.

The lamo mod is written in Kotlin and needs Fabric Language Kotlin in every instance. Sodium bundles the Fabric API modules it needs. Fabric API is only in `sodium-full` (Entity Culling needs it).
Lithium does not need it. `vulkan-min` has no Sodium: Sodium declares `breaks vulkanmod`.

`sodium-min` is the instance the stack runs (`tools/mc_client_loop.py`). `python3 client/setup_instances.py` builds all three, but `sodium-min`'s mods, config and `options.txt` are git-ignored, so a fresh checkout has no tracked `sodium-min` directory. `sodium-full` and `vulkan-min` keep a tracked `options.txt` and some config. Each instance's `config/lamo.json` includes its port, an absolute `token_file` pointing to the repository's `run/bridge-token`, and an `allow` list of `127.0.0.0/8` and `::1`. The bridge keeps its loopback bind default and requires the token. Setup neither reads nor creates the token file; it must exist before the client starts. `lamo.example.json` shows the extra bind and allowlist settings for a bridge that other machines reach; setup does not copy its placeholder addresses.

## Layout
- `main/` shared game dir (versions, libraries, assets). Installed with `portablemc start --dry`. Git-ignored.
- `<instance>/` work dir: `mods/`, `config/`, `options.txt`. Mods are git-ignored.
- `mods.json` mod URLs and sha512. `setup_instances.py` downloads, verifies and builds the instances.
- `options.template.txt` shared options (854x480, FOV 90, low render settings, sound 0).
- `make_launch_cmd.py` builds the java command from the version JSONs. `launch_cmd.txt` is the template.
- `check_mods.py` checks `depends`, `breaks` and `conflicts`, including nested jars.

## Launch
`tools/mc.sh up` starts the client. To see the java command, run `python3 client/make_launch_cmd.py sodium-min`, or fill `<WORK_DIR>` and `<SERVER>` in `launch_cmd.txt`. Run a hidden client only through `tools/run_hidden_client.py`, which wraps it in the guard.
Auto-join comes from `--quickPlayMultiplayer`, set to `MC_SERVER_HOST:MC_SERVER_PORT` in `run/site.env` (the server host, see `../RUNBOOK.md`; default `127.0.0.1:25565`). Add your own JVM flags. Username is the one line in `player_name.txt` (`lamo`), offline.

## Notes
- `graphicsPreset` is `custom`, with each fast setting written out. 1.21.11 has no `graphicsMode` key.
  Clouds use `renderClouds:"false"`.
- Version choices: pack pins, except where `_research/mods.md` has a newer 1.21.11 build. Sodium, ScalableLux and C2ME newer builds are beta or alpha.
  Stable Sodium is 0.8.14. The user decided on 2026-10-19 to keep 0.8.15-beta.1: no glaring issues, so no need for the release.
- Pack `c2me.toml` is not copied: it targets C2ME 0.3.7.
