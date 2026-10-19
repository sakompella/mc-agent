# Viewer

A browser page that draws `lamo`'s world in 3D from the mod's viewer feed (ADR-0027, docs/VIEWER_FEED.md). It is for the user only. The agent never sees it.

- Blocks are meshed by three files lifted from prismarine-viewer (`vendor/prismarine-viewer/`, pinned commit and patches in its `UPSTREAM.md`). Textures and models are built from the real 1.21.11 client jar.
- Blocks the mesher cannot draw get a box in the block's map colour: names with no blockstate in the jar (other namespaces, unknown names), and blocks whose models have no faces because the game draws them as entities (chests, signs, beds, banners, heads, shulker boxes, decorated pots). A block with no map colour (0) gets no box.
- Entities are labelled boxes. `lamo` is a yellow box with a red arrow from the eye along the look direction.
- The camera follows `lamo`. Drag to orbit, scroll to zoom, untick "Follow lamo" to stop following.

## Use

```sh
cd viewer
bun install
bun run assets   # textures and models from the 1.21.11 client jar into generated/ (gitignored)
bun run build    # the page into dist/
bun run serve    # http://127.0.0.1:8768/ (the same number as the bridge port of the `sodium-full` instance; pass `--port` if you run that one)
```

`bun run assets` takes the jar from `--jar <path>`, or from `~/Library/Application Support/minecraft/versions/1.21.11/1.21.11.jar`, or downloads it from Mojang. It refuses any jar whose sha1 is not `ba2df812c2d12e0219c489c4cd9a5e1f0760f5bd`. It prints how many blockstates resolved and fails on any unresolved model or missing texture.

`bun run serve` reads the mod's feed config, `client/sodium-min/config/lamo-viewer-feed.json` by default (`--config <path>` for another; `sodium-min` is the instance the stack runs, and you create the file by hand), and the token file it names. Turn the feed on as `docs/VIEWER_FEED.md` says. Each page connection opens its own `GET /observe` to the mod on 127.0.0.1 and relays the bytes over a WebSocket; the browser never sees the token. The mod serves one viewer at a time, so keep one page open: a second one replaces the first, which then reconnects and replaces the second.

## Mojang's assets stay on loopback or the tailnet

`generated/` holds files from the client jar. Never commit them or serve them anywhere else. The server binds `127.0.0.1` by default. `--host` accepts only a loopback address (127.0.0.0/8, ::1) or a tailnet address (100.64.0.0/10, fd7a:115c:a1e0::/48) and refuses anything else; open the page by that IP. The feed WebSocket accepts only the server's own origins, so another web page cannot read the feed through the browser.

## Without the game

```sh
bun run fake-feed                                                  # writes /tmp/lamo-fake-feed/lamo-viewer-feed.json, serves 127.0.0.1:8777
bun run serve --config /tmp/lamo-fake-feed/lamo-viewer-feed.json
bun run shot --fake --out /tmp/viewer-shots                        # PNGs of the page in headless Chromium
```

The fake feed follows the mod's rules (no `Origin` header, Bearer token) and streams a test scene: every blockstate in a grid, stairs and slabs in several states, water and lava at each level, grass and leaves in four biomes, boxes for blocks the mesher cannot draw, moving entities, a moving `lamo`, and a block that comes and goes every 3 s.

`bun run shot` waits until the snapshot is in and nothing is left to mesh, then saves `follow.png` and `lamo.png`, and with `--fake` close-ups of the test scene. It uses Playwright's cached `chromium_headless_shell-1243` (`--chrome <path>` for another) with software WebGL.

## Checks

```sh
bun run check   # svelte-check and tsc, strict
bun test        # feed frames and section packing (Hegel), block state parsing, host allowlist and feed config
```

`bun run lint` at the repo root covers `viewer/` except `vendor/`, `dist/` and `generated/`.
