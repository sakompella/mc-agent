# Paper config

Paper 1.21.11 build 132. Goal: match vanilla gameplay and mechanics. Keep Paper's fixes for bugs, exploits and crashes. Fast redstone. No anti-xray.

Sources: https://docs.papermc.io/paper/vanilla and https://gist.github.com/Earthcomputer/2296da33b8cc91dba81b48103c0e1fe3.

## Location

The server runs in the Linux VM `mac-b-vm` (on the M5), not on the M4. Layout and operation are in `RUNBOOK.md`.

- Files: `~/clef-server/server/` on the VM's own disk. The jar, worlds, `config/`, `plugins/`, `spigot.yml` and `bukkit.yml` were copied from the M4 on 2026-10-09. The Paper jar sha256 matches `PAPER_SHA256` in `run.sh`. Same seed (424242), same config and same flags.
- Process: systemd user unit `clef-mc.service` (`server/clef-mc.service`), restarts on a crash. Control it with `tools/mc.sh`.
- Network: offline mode, so `server-ip` is the VM's Tailscale IP only (never `0.0.0.0`) for both the game port 25565 and RCON 25575. Whitelist on and enforced for `lamo` and `owner_player`. `server.properties` is not in git; the RCON password is only there and in `run/site.env` on the M4.
- Differences from the M4 copy: `server-ip`, `white-list`, `enforce-whitelist`, `rcon.password`, and the spark background profiler is off (`plugins/spark/config.json`). With it on, OpenJDK 21.0.12.1 on aarch64 crashed with SIGSEGV in the profiler.
- The old M4 `server/` copy is a rollback. It runs only when `run/site.env` has no `MC_SERVER_SSH` (RUNBOOK.md, "Server on the M4"); it then needs `server-ip=127.0.0.1` and the whitelist, RCON password and spark settings above.

## JVM

`run.sh` passes Aikar's flags to the paper variant, with `-Xms256M -Xmx3G` (owner's choice; Aikar recommends Xms=Xmx). Java 21 accepts every flag. The VM runs OpenJDK 21.0.12.1 (apt `openjdk-21-jre-headless`, build 21.0.12.1+1-1~26.04.4).

## Redstone

`misc.redstone-implementation: ALTERNATE_CURRENT`. It is the fastest option. **It changes update order compared with vanilla.** Some quasi-connectivity and update-order contraptions can behave differently. `alternate-current-update-order` stays at the default `HORIZONTAL_FIRST_OUTWARD`.

## Changed keys

| File | Key | Old | New | Reason |
|---|---|---|---|---|
| `config/paper-world-defaults.yml` | `chunks.delay-chunk-unloads-by` | `10s` | `0s` | vanilla |
| `config/paper-world-defaults.yml` | `chunks.max-auto-save-chunks-per-tick` | `24` | `200` | vanilla |
| `config/paper-world-defaults.yml` | `collisions.allow-player-cramming-damage` | `false` | `true` | vanilla |
| `config/paper-world-defaults.yml` | `collisions.max-entity-collisions` | `8` | `2147483647` | vanilla |
| `config/paper-world-defaults.yml` | `entities.behavior.cooldown-failed-beehive-releases` | `true` | `false` | vanilla |
| `config/paper-world-defaults.yml` | `entities.behavior.only-merge-items-horizontally` | `false` | `true` | vanilla |
| `config/paper-world-defaults.yml` | `entities.behavior.phantoms-do-not-spawn-on-creative-players` | `true` | `false` | vanilla |
| `config/paper-world-defaults.yml` | `entities.behavior.phantoms-only-attack-insomniacs` | `true` | `false` | vanilla |
| `config/paper-world-defaults.yml` | `entities.behavior.stuck-entity-poi-retry-delay` | `200` | `disabled` | vanilla |
| `config/paper-world-defaults.yml` | `entities.spawning.max-arrow-despawn-invulnerability` | `200` | `disabled` | vanilla |
| `config/paper-world-defaults.yml` | `entities.spawning.count-all-mobs-for-spawning` | `false` | `true` | vanilla |
| `config/paper-world-defaults.yml` | `entities.spawning.per-player-mob-spawns` | `true` | `false` | vanilla |
| `config/paper-world-defaults.yml` | `hopper.cooldown-when-full` | `true` | `false` | vanilla |
| `config/paper-world-defaults.yml` | `misc.allow-remote-ender-dragon-respawning` | `false` | `true` | vanilla |
| `config/paper-world-defaults.yml` | `misc.redstone-implementation` | `VANILLA` | `ALTERNATE_CURRENT` | owner request (fast redstone) |
| `config/paper-world-defaults.yml` | `scoreboards.use-vanilla-world-scoreboard-name-coloring` | `false` | `true` | vanilla |
| `config/paper-world-defaults.yml` | `unsupported-settings.disable-world-ticking-when-empty` | `false` | `true` | vanilla |
| `config/paper-global.yml` | `commands.suggest-player-names-when-null-tab-completions` | `true` | `false` | vanilla |
| `config/paper-global.yml` | `commands.time-command-affects-all-worlds` | `false` | `true` | vanilla |
| `spigot.yml` | `world-settings.default.merge-radius.exp` | `-1.0` | `0.5` | vanilla |
| `spigot.yml` | `world-settings.default.max-tnt-per-tick` | `100` | `-1` | vanilla |
| `spigot.yml` | `world-settings.default.entity-activation-range.animals` | `32` | `0` | vanilla |
| `spigot.yml` | `world-settings.default.entity-activation-range.monsters` | `32` | `0` | vanilla |
| `spigot.yml` | `world-settings.default.entity-activation-range.raiders` | `64` | `0` | vanilla |
| `spigot.yml` | `world-settings.default.entity-activation-range.misc` | `16` | `0` | vanilla |
| `spigot.yml` | `world-settings.default.entity-activation-range.water` | `16` | `0` | vanilla |
| `spigot.yml` | `world-settings.default.entity-activation-range.villagers` | `32` | `0` | vanilla |
| `spigot.yml` | `world-settings.default.entity-activation-range.flying-monsters` | `32` | `0` | vanilla |
| `config/paper-global.yml` | `unsupported-settings.allow-headless-pistons` | `false` | `true` | vanilla (owner: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.allow-permanent-block-break-exploits` | `false` | `true` | vanilla (owner: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.allow-piston-duplication` | `false` | `true` | vanilla (owner: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.allow-unsafe-end-portal-teleportation` | `false` | `true` | vanilla (owner: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.skip-tripwire-hook-placement-validation` | `false` | `true` | vanilla (owner: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `unsupported-settings.fix-invulnerable-end-crystal-exploit` | `true` | `false` | vanilla (owner: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `fixes.disable-unloaded-chunk-enderpearl-exploit` | `true` | `false` | vanilla (owner: leave exploits exploitable) (build file already false) |
| `config/paper-world-defaults.yml` | `entities.spawning.filter-bad-tile-entity-nbt-from-falling-blocks` | `true` | `false` | vanilla (owner: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `maps.item-frame-cursor-limit` | `128` | `2147483647` | vanilla (owner: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `entities.spawning.filtered-entity-tag-nbt-paths` | `[Pos, Motion, sleeping_pos]` | `[]` | vanilla (owner: leave exploits exploitable) |

Already at the target value, so unchanged:

- `config/paper-world-defaults.yml` `anticheat.anti-xray.enabled` = `false` (owner request (already false))
- `spigot.yml` `world-settings.default.merge-radius.item` = `0.5` (vanilla (already 0.5))
- `server.properties` `pause-when-empty-seconds` = `60` (vanilla). The file is gitignored (it holds RCON secrets), so it is not copied here.
- `anticheat.anti-xray.enabled` is `false` in `paper-world-defaults.yml`. The per-world `paper-world.yml` files hold no overrides.

## Decisions: exploits and fixes

Owner rule: gameplay exploits stay exploitable, as in vanilla. Plain bugs with no gameplay use stay fixed. Crash and DoS protection stays on.

Set to vanilla (exploitable): piston duplication, headless pistons, permanent block-break exploits, unsafe end portal teleport, tripwire hook placement validation skip, invulnerable end crystal exploit fix off, unloaded-chunk ender pearl exploit fix off, falling-block NBT filter off, entity tag NBT path filter empty, item-frame cursor limit off.

Kept at Paper's defaults:

- `entities.spawning.duplicate-uuid.mode: SAFE_REGEN` (plain bug fix)
- `fix-entity-position-desync` (plain bug fix, MC-4). Not in this build's file, so Paper's built-in behavior applies.
- `item-validation.*` limits and `resolve-selectors-in-books: false` (crash protection)
- `packet-limiter`, `spam-limiter`, `misc.max-joins-per-tick: 5` (DoS protection)
- `unsupported-settings.perform-username-validation: true` (not a gameplay exploit)
- `unsupported-settings.oversized-item-component-sanitizer` (crash protection)
- `unsupported-settings.update-equipment-on-player-actions: true` and `skip-vanilla-damage-tick-when-shield-blocked: false`. They were not in the owner's exploit list, so they stay at Paper's defaults.

## Keys not found in this build

The docs list these, but the generated files do not have them. Nothing was invented.

- `paper-global` `time.affects-all-worlds`. The build's key is `commands.time-command-affects-all-worlds`, which was set.
- `paper-global` `commands.fix-target-selector-tag-completion`
- `paper-global` `misc.fix-entity-position-desync`
- `paper-global` `unsupported-settings.allow-grindstone-overstacking`
- `paper-world-defaults` `chunks.min-chunk-unload-count`
- `paper-global` `misc.max-tracking-combat-entries`

## Notes

- Paper's `max-tnt-per-tick` vanilla value is `-1` (docs). The gist says `0`. Docs value used.
- `entity-activation-range.*: 0` follows the docs vanilla value.
- Config files are not gitignored, so they are committed in place (`server/config/*.yml`, `server/spigot.yml`). Paper rewrites them on start.
