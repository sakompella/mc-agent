# Client instances (Minecraft 1.21.11, Fabric loader 0.19.5)

Instance files, plus the Linux launcher in `linux/`. On a Mac `tools/mc.sh up` launches the client, under the guard (`../RUNBOOK.md`). On a Linux host `linux/run.sh` does, with no guard (below).

| Instance | Port | Mods |
|---|---|---|
| `sodium-min` | 8766 | Sodium 0.8.15-beta.1, Lithium 0.21.4, Fabric Language Kotlin 1.14.2, lamo, spark 1.10.170, Fabric API |

Port 8766 is the default set's bridge; other sets take their own (`../RUNBOOK.md`).

The lamo mod is written in Kotlin and needs Fabric Language Kotlin. Sodium bundles the Fabric API modules it needs. The instance also installs Fabric API for spark's command API dependency; Lithium does not need it.

`sodium-min` is the default Mac instance (`tools/src/client-loop.ts`). Named Mac sets use an isolated `run/client/<player>/instance/` with their own port, token and player. `tools/mc.sh --set NAME start-client` and `stop-client` control only that client. See the third-set instructions in `../RUNBOOK.md`. `bun tools/src/setup-instances.ts` builds it. Its mods, config and `options.txt` are git-ignored, so a fresh checkout has no tracked `sodium-min` directory. Each instance's `config/lamo.json` includes its port, an absolute `token_file` pointing to the repository's `run/bridge-token`, and an `allow` list of `127.0.0.0/8` and `::1`. The bridge keeps its loopback bind default and requires the token. Setup neither reads nor creates the token file; it must exist before the client starts. `lamo.example.json` shows the extra bind and allowlist settings for a bridge that other machines reach; setup does not copy its placeholder addresses.

## Layout
- `main/` shared game dir (versions, libraries, assets). Installed with `portablemc start --dry`. Git-ignored.
- `<instance>/` work dir: `mods/`, `config/`, `options.txt`. Mods are git-ignored.
- `mods.json` mod URLs and sha512. `tools/src/setup-instances.ts` downloads, verifies and builds the instance.
- `options.template.txt` shared options (854x480, FOV 90, brightness 'Bright', a 30 FPS cap for a client that draws every loop cycle, no AFK throttle, low render settings, sound 0).
- `tools/src/make-launch-cmd.ts` builds the java command from the version JSONs. Running it without arguments generates the ignored `launch_cmd.txt` template.
- `tools/src/check-mods.ts` checks `depends`, `breaks` and `conflicts`, including nested jars.
- `tools/src/game-files.ts` copies the game's data and assets from `main/`'s client jar (portablemc keeps it as `versions/fabric-1.21.11-0.19.5/fabric-1.21.11-0.19.5.jar`) into the ignored `run/game-files/`, with the data generator's reports. Tools that need the game's files read them there; none is committed.

## Launch

Both launchers use the same JVM flags (`CLIENT_JVM`, docs/STACK.md): a heap of at most 640 MiB, the parallel collector with two threads, the C1 compiler only, and native-heap trimming every 5 s. The heap bounds are not a process RSS floor or cap. Native libraries, graphics buffers and thread stacks use memory outside the heap. Render and simulation distance stay 6. The multiplayer server controls simulation.

`tools/mc.sh up` starts the client. To see the java command, run `bun tools/src/make-launch-cmd.ts sodium-min`, or fill `<WORK_DIR>` and `<SERVER>` in `launch_cmd.txt`. Run a hidden client only through `tools/src/hidden-client.ts`, which wraps it in the guard. Named launchd client loops run at niceness 10; the default Mac client keeps its original priority. Shutdown signals the guard and its own game process group, never a name-matched process.
Auto-join comes from `--quickPlayMultiplayer`, set to `MC_SERVER_HOST:MC_SERVER_PORT` in `run/site.env` (the server host, see `../RUNBOOK.md`; default `127.0.0.1:25565`). Add your own JVM flags. Username is the one line in `player_name.txt` (`lamo`), offline.

## Visible human client on macOS

With `client/main/` installed, launch a separate offline player:

```sh
bun tools/src/human-client.ts --server HOST:PORT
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

The options template sets `inactivityFpsLimit:"minimized"`. Idle clients keep their loop rate: 120 cycles a second, drawing frames on demand (`mod/README.md`, "Frames drawn on demand"). Minecraft still limits iconified windows, but cage does not iconify the game. The hidden-mode throttle mixin applies only to launches with `-Dlamo.hidden=true`, not the Linux cage launcher.

`linux/run.sh` starts one client under `cage` (headless Wayland, XWayland) on a render node of a Linux host, detached with a pid file and logs, with its own player name, bridge port, token file and render node per set. With `--renderer llvmpipe` (`MC_CLIENT_RENDERER=llvmpipe`) it needs no render node: the game draws with the pinned Mesa's software OpenGL, for a CPU-only host. `RUNBOOK.md` ("Client on a Linux host") has the commands, the pinned nixpkgs and `tools/mc.sh`'s `MC_CLIENT_*` keys.

- Each set gets its own instance in `run/client/<name>/instance/`, built by `setup-instances.ts --instance sodium-min --dest ... --port ... --token-file ...` (the same mods, config and `options.txt` as `sodium-min`) and rebuilt on every start. The token file is `run/client/<name>/bridge-token`, made on the first start; for the default set (the player in `client/player_name.txt`) it is `run/bridge-token`.
- `client/main/` is shared, and holds Linux natives on the Linux host. `in_cage.sh` is what runs inside cage: it sets the output to 854x480, points the JVM at the system Mesa (or, with `--renderer llvmpipe`, the pinned Mesa's llvmpipe) and focuses the game window, which XWayland input needs.
- Not on Linux: the guard and `-Dlamo.hidden` (macOS only). `make-launch-cmd` is the Mac's command (macOS JDK path and natives); the Linux client is launched through portablemc.

## Notes
- `graphicsPreset` is `custom`, with each fast setting written out. 1.21.11 has no `graphicsMode` key.
  Clouds use `renderClouds:"false"`.
- Version choices: pack pins, except where a newer 1.21.11 build exists. Sodium stays on the 0.8.15-beta.1 beta rather than the stable 0.8.14, by the user's choice: the beta shows no glaring issues.
