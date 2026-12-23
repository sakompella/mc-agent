# Paper config

Paper 1.21.11 build 132. Goal: match vanilla gameplay and mechanics. Keep Paper's fixes for bugs, exploits and crashes. Fast redstone. No anti-xray.

Sources: https://docs.papermc.io/paper/vanilla and https://gist.github.com/Earthcomputer/2296da33b8cc91dba81b48103c0e1fe3.

## Location

The server runs on the server host that `run/site.env` names (which machine: `RUNBOOK.md`), started over ssh with `server/run.sh`, or by its boot unit after a reboot (`RUNBOOK.md`, "Boot units"). It can also run on the client machine. Layout and operation are in `RUNBOOK.md` ("Set up a server", "Server on a Linux host").

- Files: all inputs are in git. `tools/mc.sh sync-server` builds a server directory from them: the pinned Paper jar (sha256 matches `PAPER_SHA256` in `run.sh`), `server.properties` from `server.properties.template` plus `run/site.env`, `whitelist.json` from `whitelist.txt`, `config/`, `spigot.yml`, `eula.txt`, and `plugin-config/` (spark profiler off, bStats on as ADR-0003 says). It installs the pinned, sha256-checked CoreProtect CE 24.1 jar with SQLite storage in `plugins/CoreProtect/`. CoreProtect data is evaluator-only; map resets archive it as described in `RUNBOOK.md`. It also builds the `lamo-telemetry` plugin and installs its jar in `plugins/` (`../server-plugin/lamo-telemetry/README.md`). Seed 424242, same flags on every host.
- Process: `server/run.sh start` detaches; `tools/mc.sh up` and `down` drive it, over ssh when `MC_SERVER_SSH` is set. `server/run.sh run` is the server in the foreground for the boot unit, which restarts it after a crash. Spigot's own `restart-on-crash` is off in `spigot.yml`: its restart script does not exist.
- Network: offline mode, so `server-ip` is `MC_SERVER_HOST`: the server host's Tailscale IP (never `0.0.0.0`), or `127.0.0.1` when the server runs on the client machine. A server in an Apple Container (`MC_SERVER_RUNTIME`) has `0.0.0.0`, the container's own interfaces, and its ports are published on `MC_SERVER_HOST` only. Game port `MC_SERVER_PORT` and RCON `MC_RCON_PORT`. Whitelist on and enforced: `lamo` from `server/whitelist.txt`, other names added over RCON. `server.properties` is not in git because it holds the RCON password; the template is, and the password lives only in `run/site.env`.
- The spark background profiler is off (`plugin-config/spark/config.json`). With it on, OpenJDK 21.0.12.1 on aarch64 crashed with SIGSEGV in the profiler.
- `server.properties.template` lists only the keys that differ from Paper's defaults: server address and ports, RCON, `online-mode=false`, whitelist on and enforced, `level-seed=424242`, `max-players` (4, or the set's `MC_MAX_PLAYERS`), `motd`, `pause-when-empty-seconds=60` (Paper's default is off), `player-idle-timeout=0`, `simulation-distance=6`, `view-distance=6`, `spawn-protection=0`. A server made from it matched the running `server.properties` of the time, when the server ran on the client machine, key for key (checked for issue #38, apart from ports and secrets).

## JVM

`run.sh` passes Aikar's flags, with `-Xms256M -Xmx1536M` (the user's choice, ADR-0003; Aikar recommends Xms=Xmx). Java 21 accepts every flag. On Linux with Nix `run.sh` builds a pinned `jdk21_headless` (OpenJDK 21.0.12.1) from a fixed nixpkgs revision, so every host runs the same build. Linux without Nix uses `java` from the PATH; a Mac uses its JDK 21. A server in an Apple Container (`MC_SERVER_RUNTIME`) runs Eclipse Temurin's 21.0.9 JRE from the image `SERVER_IMAGE` pins.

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
| `config/paper-world-defaults.yml` | `misc.redstone-implementation` | `VANILLA` | `ALTERNATE_CURRENT` | user request (fast redstone) |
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
| `config/paper-global.yml` | `unsupported-settings.allow-headless-pistons` | `false` | `true` | vanilla (user: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.allow-permanent-block-break-exploits` | `false` | `true` | vanilla (user: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.allow-piston-duplication` | `false` | `true` | vanilla (user: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.allow-unsafe-end-portal-teleportation` | `false` | `true` | vanilla (user: leave exploits exploitable) |
| `config/paper-global.yml` | `unsupported-settings.skip-tripwire-hook-placement-validation` | `false` | `true` | vanilla (user: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `unsupported-settings.fix-invulnerable-end-crystal-exploit` | `true` | `false` | vanilla (user: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `fixes.disable-unloaded-chunk-enderpearl-exploit` | `true` | `false` | vanilla (user: leave exploits exploitable) (build file already false) |
| `config/paper-world-defaults.yml` | `entities.spawning.filter-bad-tile-entity-nbt-from-falling-blocks` | `true` | `false` | vanilla (user: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `maps.item-frame-cursor-limit` | `128` | `2147483647` | vanilla (user: leave exploits exploitable) |
| `config/paper-world-defaults.yml` | `entities.spawning.filtered-entity-tag-nbt-paths` | `[Pos, Motion, sleeping_pos]` | `[]` | vanilla (user: leave exploits exploitable) |

Already at the target value, so unchanged:

- `config/paper-world-defaults.yml` `anticheat.anti-xray.enabled` = `false` (user request (already false))
- `spigot.yml` `world-settings.default.merge-radius.item` = `0.5` (vanilla (already 0.5))
- `server.properties` `pause-when-empty-seconds` = `60` (vanilla; Paper's own default is `-1`, so the template sets it).
- `anticheat.anti-xray.enabled` is `false` in `paper-world-defaults.yml`. The per-world `paper-world.yml` files hold no overrides.

## Decisions: exploits and fixes

User rule: gameplay exploits stay exploitable, as in vanilla. Plain bugs with no gameplay use stay fixed. Crash and DoS protection stays on.

Set to vanilla (exploitable): piston duplication, headless pistons, permanent block-break exploits, unsafe end portal teleport, tripwire hook placement validation skip, invulnerable end crystal exploit fix off, unloaded-chunk ender pearl exploit fix off, falling-block NBT filter off, entity tag NBT path filter empty, item-frame cursor limit off.

Kept at Paper's defaults:

- `entities.spawning.duplicate-uuid.mode: SAFE_REGEN` (plain bug fix)
- `fix-entity-position-desync` (plain bug fix, MC-4). Not in this build's file, so Paper's built-in behavior applies.
- `item-validation.*` limits and `resolve-selectors-in-books: false` (crash protection)
- `packet-limiter`, `spam-limiter`, `misc.max-joins-per-tick: 5` (DoS protection)
- `unsupported-settings.perform-username-validation: true` (not a gameplay exploit)
- `unsupported-settings.oversized-item-component-sanitizer` (crash protection)
- `unsupported-settings.update-equipment-on-player-actions: true` and `skip-vanilla-damage-tick-when-shield-blocked: false`. They were not in the user's exploit list, so they stay at Paper's defaults.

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
- Config files are not gitignored, so they are committed in place (`server/config/*.yml`, `server/spigot.yml`). Paper rewrites them on start (with the same content, checked for issue #38). `tools/src/setup-server.ts` copies them into any other server directory.
