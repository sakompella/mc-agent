# Runbook: Minecraft on the M4

Server and hidden client run as user LaunchAgents (`dev.clef.mc.server`, `dev.clef.mc.client`) in `gui/$(id -u)`. The Clef model runs on another Mac; only frames and inputs cross the network. Minecraft never runs there.

## Commands

```sh
tools/mc.sh up       # server (if needed) -> wait for Done -> RCON scene -> hidden client -> wait for /health
tools/mc.sh down     # stop client, RCON stop the server, boot out the agents
tools/mc.sh status   # launchd state, bridge /health, client RSS, latest guard events, any breach
tools/mc.sh logs [-f] [server|client|guard]
```

`up` is safe to repeat. It sets noon, clear weather, `spawn_mobs false`, `advance_time false`, `advance_weather false`.

## Server variant

The default server is Paper 1.21.11, build 132 (`server/paper-1.21.11-132.jar`, 54846016 bytes).

- sha256: `5ffef465eeeb5f2a3c23a24419d97c51afd7dbb4923ff42df9a3f58bba1ccfba`
- Source: `https://fill-data.papermc.io/v1/objects/<sha256>/paper-1.21.11-132.jar` (PaperMC downloads service, `/v3/projects/paper/versions/1.21.11/builds/latest`).
- `server/run.sh` pins the build and the hash. It downloads the jar when missing and refuses a jar with a different hash. To change builds, edit `PAPER_BUILD` and `PAPER_SHA256` in `server/run.sh`.
- Java 21 (temurin), heap `-Xms1G -Xmx3G`, same `server.properties`, seed, port and RCON as before.
- On first start Paper moves the nether and end into `world_nether` and `world_the_end`. Back up `server/world*` before switching variants.
- `server/run.sh start|run lithium` or `vanilla` still runs Fabric. The launchd plist passes `paper`, set in `tools/mc_plists.py`.
- The hidden client stays Fabric 1.21.11 with Sodium and clef-bridge.

## Ports and files

| What | Where |
| --- | --- |
| Bridge (HTTP, token) | `0.0.0.0:8766`, e.g. `http://<m4-lan-ip>:8766` (LAN), `http://<m4-tailnet-ip>:8766` (Tailscale) |
| Minecraft server | `127.0.0.1:25565` only |
| RCON | `127.0.0.1:25575` only; password in `server/.rcon-password` |
| Bridge token | `run/bridge-token` (mode 600, gitignored) |
| Bridge config | `client/sodium-min/config/clef-bridge.json`, not in git. Copy `client/clef-bridge.example.json` there and fill in `token_file` and `allow`. |
| LaunchAgent plists | `run/launchd/` (symlinked into `~/Library/LaunchAgents` while up) |
| Logs | `run/logs/server.out`, `run/logs/client.log` (rotated, 3 x 10 MB), `run/logs/client-rss.log`, `logs/hidden-client/guard-world-*.jsonl` |

Call the bridge: `curl -H "Authorization: Bearer $(cat run/bridge-token)" http://<m4-lan-ip>:8766/health`. API: see `bridge/README.md`.

Source IPs allowed: loopback, `<m5-lan-ip>` (M5), `<vm-tailnet-ip>` (the Linux VM), `<lan-cidr>`. Others get 403. Edit `allow` in the bridge config, then restart the client. Both machines use DHCP: if the M4 address changes, the URL changes, not the allowlist (unless the M5 address changes too).

## Rotate the token

```sh
tools/mc.sh down
python3 -c 'import secrets; print(secrets.token_urlsafe(32))' > run/bridge-token && chmod 600 run/bridge-token
tools/mc.sh up
```

Then give the new token to the Clef worker on the M5.

## Guard and restarts

The client runs under `tools/guard/guard` with no deadline (`--deadline-ms 0`) and a 20 ms tick. It still kills the game at once if the game is frontmost (exit 30), shows an on-screen window (31), the sampler fails (32), or the handshake is missing (33). Guard log lines are capped at 20 MB, with a heartbeat every 5 minutes.

- After a guard breach (30-34): no relaunch. `run/guard-breach.json` records the code and log tail; `status` shows it. Find the cause, then `tools/mc.sh up` (it moves the record aside).
- Other client crashes: relaunched by `tools/mc_client_loop.py`, at most 3 times, 10 s apart.
- Server: launchd restarts it only if it crashes (killed by a signal). A clean stop does not restart it. After a server restart, run `tools/mc.sh down && tools/mc.sh up`; the client does not rejoin by itself.

## Long runs

- Server `player-idle-timeout=0`: no idle kick. The client has no AFK limiter: the bridge forces the frame limit to NONE (`throttle_reason` in `/health`).
- Client heap is capped at 2 GB (`-Xmx2G`). RSS of the whole client tree is sampled to `run/logs/client-rss.log`; check it for growth.
- `run/logs/server.out` is moved to `server.out.1` on each `up`.

## Reset and end-to-end check
- `tools/mc.sh reset` teleports the player (`client/player_name.txt`) back to the fixed open-plains spawn (900.5 77 101.5, yaw 0). `up` does this too.
- `tools/check_live.sh [seconds]` needs `run/site.env` to set `M5_SSH`, a command that runs one shell command on the Clef Mac. It runs the whole chain: stack status, a Clef loop on the M5 (`~/sandbox/clef-minecraft-bench/run_loop.sh`), the player's position before and after, and a check that the M5 runs no java. Exit 0 means every check passed.
