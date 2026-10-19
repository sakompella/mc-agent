# testbots

Scripted [mineflayer](https://github.com/PrismarineJS/mineflayer) bots that act as other players in live tests (ADR-0026). They exist only for testing. They live apart from the agent, may read any game state they like, and never feed what they read to the agent's models. The agent sees a bot only as it appears on screen and in chat.

A bot's name starts with `tb_`, is whitelisted for the test, and is never scored as `lamo`.

## Use

```sh
cd testbots
bun install          # applies patches/mineflayer@4.39.0.patch
bun run check        # tsc --noEmit
bun test             # offline tests against a local protocol server, no game needed
```

### Live check

A live check joins the real server as a bot, says one line, waits to receive a chat line (its own echo or another player's), and leaves.

```sh
python3 bench/rcon.py "whitelist add tb_alpha"        # once per bot name, from the repo root; RCON host and port come from run/site.env
cd testbots && bun run live-check --name tb_alpha     # --logs DIR changes where the run directory goes
python3 bench/rcon.py "whitelist remove tb_alpha"     # when the test is over
```

The command reads `MC_SERVER_HOST` and `MC_SERVER_PORT` from `run/site.env` at the repo root. Environment variables of the same name override the file, and with neither set it targets a local server on `127.0.0.1:25565`. It reads no other key and prints only the host and the port. `run/site.env` is not in git, so run the check from a checkout that has it.

Every check writes `logs/testbots/<UTC timestamp>-<name>/` at the repo root, whether it passes or not:

- `events.jsonl` has one line per event: `join`, `chat_sent`, `chat_received` (every line the bot hears, system lines too), `kicked`, `error` and `end`.
- `summary.json` has the host, port, version, start and end time, `outcome` (`ok` or `failed`), the failure reason, the line sent, the line received and the event count.

The exit code is 0 for `ok` and 1 for `failed`.

### Chat driver

`bun run chat-driver --events FILE [--name tb_alpha]` joins the real server and then reads commands from stdin, one per line: `say <text>` (the text after the first space, as it is) and `leave`. Closing stdin leaves too. It appends one JSON line per event to `FILE`: `joined`, `said`, `heard` (`position` and `text`, every line it hears, its own echo and system lines too), `kicked`, `error` and `ended`, each with a UTC time `t`. It exits 0 once the bot has left or been disconnected, and 1 if it could not join. `liveeval/chat.py` (`python -m liveeval chat`) drives it, so it chooses when each message goes out. That command whitelists the bot itself and removes it afterwards if it added it.

## Script API

```ts
import { joinServer, parseBotName } from "./src/index.ts";

const name = parseBotName("tb_alpha").unwrap();
const bot = (await joinServer({ host: "127.0.0.1", port: 25565 }, name)).unwrap();

bot.say("hello");
const heard = await bot.waitForChat((line) => line.text.includes("hello"), 5_000);
await bot.walkTo({ x: 10, y: 64, z: 4 });
await bot.blockPath({ from: playerPosition, to: targetPosition });
bot.standStill();
await bot.leave();
```

| Call | What it does |
| --- | --- |
| `parseBotName(raw)` | Returns a `BotName` or an `InvalidBotName` error. A name must be `tb_` plus 1 to 13 letters, digits or underscores. `joinServer` takes only a `BotName`, so a name without the prefix cannot reach `createBot`. |
| `joinServer(server, name, timeoutMs?)` | Connects as `1.21.11` in offline mode and resolves when the bot has spawned. Returns a `JoinFailed` error if it is refused, kicked, or does not spawn in time. |
| `bot.say(text)` | Sends a chat line. |
| `bot.waitForChat(matches, timeoutMs)` | Resolves with the first received line the predicate accepts, a `TimedOut` error, or a `ConnectionLost` error as soon as the bot is kicked or disconnected (the message carries the kick reason). A line is `{ position, text }`, where `position` is `chat`, `system` or `game_info`. |
| `bot.onEvent(listener)` | Streams `chat`, `kicked`, `error` and `ended` events. Returns a function that unsubscribes. |
| `bot.walkTo(point, { within?, timeoutMs? })` | Looks at the point and holds `forward` until the bot is within `within` blocks (default 0.3), then clears the controls. It uses `setControlState` and `lookAt`, no pathfinder. |
| `bot.blockPath({ from, to })` | Walks to the point halfway between two positions and stays there. |
| `bot.standStill()` | Clears every control state. |
| `bot.leave()` | Quits and resolves when the connection has ended. |
| `bot.bot` | The raw mineflayer bot, for reading any game state. |

Fallible calls return a `better-result` `Result`. Bugs still throw.

Two rules from the vendoring notes:

- Pass `version: "1.21.11"` to every `createBot`. The `MINECRAFT_VERSION` constant in `src/version.ts` is the one place it is written. Without it mineflayer would pick 26.1.
- Never call `bot.denyResourcePack()`. It sends a second `resource_pack_receive` packet without a `uuid`. The server sends no pack, so the call is never needed.

## Pins

`package.json` pins mineflayer, minecraft-protocol, minecraft-data and the prismarine packages to exact versions, with `overrides` for the ones mineflayer only depends on indirectly. The versions come from `_research/mineflayer_vendoring.md` (local only). Check what resolved with `bun pm ls --all`.

| Package | Version |
| --- | --- |
| mineflayer | 4.39.0 |
| minecraft-protocol | 1.68.0 |
| minecraft-data | 3.117.0 |
| prismarine-registry | 1.12.0 |
| prismarine-chunk | 1.41.0 |
| prismarine-block | 1.23.0 |
| prismarine-entity | 2.6.0 |
| prismarine-physics | 1.11.1 |
| prismarine-chat | 1.13.0 |
| prismarine-item | 1.18.0 |
| prismarine-windows | 2.10.0 |

## The knockback patch

**Problem.** Since Minecraft 1.21.9, `entity_velocity` and `spawn_entity` packets carry velocity as `lpVec3`, already in blocks per tick. mineflayer 4.39.0 still divides it by 8000, so a hit moves a bot by about nothing. This is [mineflayer#4167](https://github.com/PrismarineJS/mineflayer/issues/4167). On 2026-10-15 it was still open with no linked pull request, and 4.39.0 (published 2026-09-06) was the latest release.

**What the patch changes.** `patches/mineflayer@4.39.0.patch` edits `lib/plugins/entities.js`. It adds `velocityFromPacket(velocity)`, which returns the raw vector when `bot.supportFeature("entityVelocityIsLpVec3")` is true and the old `fromNotchVelocity` conversion otherwise. The `spawn_entity` and `entity_velocity` handlers use it. `spawn_entity_living` is left alone, because that packet does not exist on 1.21.11. minecraft-data already has the `entityVelocityIsLpVec3` feature flag; mineflayer never checks it.

`bun install` applies the patch through `patchedDependencies` in `package.json`. A comment on #4167 (2026-10-05) says `use_entity` also reads an lpVec3 from some version on. Our bots do not use that packet, so the patch does not touch it.

**When to drop it.** Drop the patch when a mineflayer release checks `entityVelocityIsLpVec3` in `entities.js` or closes #4167.

1. Bump the `mineflayer` pin.
2. Delete `patches/mineflayer@4.39.0.patch` and the `patchedDependencies` entry, then run `bun install`.
3. Run `bun test test/knockback.test.ts`. It passes without the patch only if upstream fixed the bug.

The knockback test fails without the patch and passes with it. If it still fails after the bump, upstream has not fixed the bug: redo the patch for the new version with `bun patch mineflayer` and `bun patch --commit node_modules/mineflayer`, which writes a patch file named for that version.

## Tests

The tests use a local `minecraft-protocol` server on `127.0.0.1` (`test/local-server.ts`): version `1.21.11`, offline mode, an ephemeral port, one stone chunk to stand on. Nothing leaves the machine. They cover joining, chat in both directions, leaving, walking, standing still, blocking a path, knockback, the bot-name rules, `run/site.env` parsing, and the live check against the local server.

mineflayer fires `spawn` only on the first `update_health` packet, so the local server sends one after the position, as a real server does.

Not covered: chat commands (a server that checks signed chat can kick on the last-seen counter, [node-minecraft-protocol#1541](https://github.com/PrismarineJS/node-minecraft-protocol/issues/1541)), pathfinding on 1.21.11 (#3911, #3913; the bots do not use a pathfinder) and container windows.
