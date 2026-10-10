# Clef client instances (Minecraft 1.21.11, Fabric loader 0.19.5)

Files only. Nothing here launches the client.

| Instance | Port | Mods |
|---|---|---|
| `sodium-min` | 8766 | Sodium 0.8.15-beta.1, Lithium 0.21.4, Fabric Language Kotlin 1.14.2, clef-bridge |
| `vulkan-min` | 8767 | VulkanMod 0.6.8, Lithium 0.21.4, Fabric Language Kotlin 1.14.2, clef-bridge |
| `sodium-full` | 8768 | sodium-min + Fabric API, Cloth Config, FerriteCore, ImmediatelyFast, Entity Culling, More Culling, ScalableLux, Krypton, C2ME, ModernFix, BadOptimizations, ZFastNoise, Better Block Entities |

clef-bridge is written in Kotlin and needs Fabric Language Kotlin in every instance. Sodium bundles the Fabric API modules it needs. Fabric API is only in `sodium-full` (Entity Culling needs it).
Lithium does not need it. `vulkan-min` has no Sodium: Sodium declares `breaks vulkanmod`.

## Layout
- `main/` shared game dir (versions, libraries, assets). Installed with `portablemc start --dry`. Git-ignored.
- `<instance>/` work dir: `mods/`, `config/`, `options.txt`. Mods are git-ignored.
- `mods.json` mod URLs and sha512. `setup_instances.py` downloads, verifies and builds the instances.
- `options.template.txt` shared options (854x480, low render settings, sound 0).
- `make_launch_cmd.py` builds the java command from the version JSONs. `launch_cmd.txt` is the template.
- `check_mods.py` checks `depends`, `breaks` and `conflicts`, including nested jars.

## Launch (later, by hand)
Replace `<WORK_DIR>` and `<SERVER>` in `launch_cmd.txt` with the instance path and the server address, or run `python3 client/make_launch_cmd.py sodium-min`.
Auto-join comes from `--quickPlayMultiplayer`, set to `MC_SERVER_HOST:MC_SERVER_PORT` in `run/site.env` (the server runs in the VM, see `RUNBOOK.md`; default `127.0.0.1:25565`). Add your own JVM flags. Username is the one line in `player_name.txt` (`lamo`), offline.

## Notes
- `graphicsPreset` is `custom`, with each fast setting written out. 1.21.11 has no `graphicsMode` key.
  Clouds use `renderClouds:"off"`.
- Version choices: pack pins, except where `_research/mods.md` has a newer 1.21.11 build. Sodium, ScalableLux and C2ME newer builds are beta or alpha.
  Stable Sodium is 0.8.14.
- Pack `c2me.toml` is not copied: it targets C2ME 0.3.7.
