# mcsdk

The SDK agent-written programs import inside the sandbox (ADR-0042). It talks only to the broker, on `/run/broker.sock` (or `MCSDK_BROKER`), over one connection per process, opened at the first call: that connection is the process's execution, which ends when the process ends. Its `hello` names the span in `MCSDK_PARENT`, if set, and the program bun runs, with its source as it was when the SDK was first imported: before any of the program's own code runs if its entry file imports `mcsdk`, so the program rewriting its file later does not change it. Like the rest of `hello` it is a claim, kept as evidence for people. The launcher mounts the run's copy of this directory read-only at `/node_modules/mcsdk`, beside the libraries it vendors ("Libraries" below). Each run's workspace starts with a copy of this README at `/work/docs/README.md`; the types, with their doc comments, are in `src/public.ts`. The host installs the libraries with `bun install --frozen-lockfile` in `mcsdk/`; nothing is installed in the container. The host broker installs its own dependencies in `sandbox/` as described in `sandbox/README.md`.

```ts
import { mcsdk } from "mcsdk";
```

`mcsdk` is one frozen object. `core` is the plumbing, `waitFor` is the supplied predicate waiter, `reflex` is the supplied fast controller, and `ai` holds the three AI APIs: `generate`, `decide` and `fork`.

## Results

Every call returns a promise of a better-result `Result`: an `Ok` with its `value`, or an `Err` with its `error`. `isOk()` and `isErr()` tell them apart, as does `status` (`"ok"` or `"error"`); `map`, `andThen`, `match`, `unwrap` and `Result.gen` are better-result's own. An expected failure is an `Err`; a call throws only for a bug in the SDK or a broker that speaks another protocol.

A game action (`move`, `look`, `interact`, `gui.click`, `say`, `stop`) resolves with `Applied`, `{ command, appliedAt, ended?, turn? }`: the input went out and the client applied it. `appliedAt` is milliseconds on the broker's clock. `ended` says how a hold (a move or a held button) ended: `duration`, `replaced` by a newer hold, or `stopped`. `turn` is the turn a `look` made, `{ yaw, pitch }` in relative degrees to a hundredth: the client stops pitch at straight up and straight down (±90 from level), so a turn past either is applied only up to it and `turn.pitch` is less than asked. A game client whose mod predates this reports no turn: `turn` is then absent, which says nothing about how far the camera turned. No result says anything about the game's response to the input.

`error` is a `PlumbingError` with a `kind` and the `phase` it failed in:

| kind | phase | when |
|---|---|---|
| `BadArgument` | validation | an argument is out of its range; `field` names it |
| `ReadOff` | validation | `observe` asked for a helper read this run has off; `message` names the reads that are on |
| `NoControl` | ownership | this execution does not hold control |
| `StaleCommand` | ownership | the broker refused the input as older than its fence |
| `StaleScreen` | application | the screen a `gui.click` was chosen on is gone |
| `ScreenNotClickable` | application | the open screen takes no click there: only item menus take clicks, the death screen none: the runtime respawns the player itself. Do not retry it |
| `Busy` | dispatch | the input could not be sent in time, or this execution exceeded the refusal rate limit |
| `ClientGone` | dispatch | the game client or the broker does not answer |
| `ApplicationUnknown` | application | the input may or may not have been applied; `command` names it |
| `Cancelled` | ownership | another execution took control (`preempted`) or this one lost it (`control-lost`) |

Each execution permits 32 refusals in a fixed 1000 ms window. The next request in that window returns `Busy`, disconnects the execution and releases its control. Protocol refusals and failed game action outcomes count alike. The SDK does not reconnect; all later calls return `ClientGone`. Other executions are unaffected.

Only one execution holds control at a time: the one that took it last with `core.takeControl()`. Nothing holds control until a program takes it. Losing control, to another taker, by `core.releaseControl()` or by the holder ending, ends the holder's input in flight and releases its keys; its later game actions are `NoControl`. `say` holds no key and needs no control. While the run is paused for a model rate limit, no execution holds control: the holder's input in flight ends and its keys are released, its game actions are `NoControl`, and control comes back to it when the pause ends.

## `mcsdk.core`

- `observe({ reads?, pixels? })` returns the newest frame (`frame`, its name, and `png`, its bytes in base64), `capturedAt` (UTC), the open `screen` (`id`, `kind`, `title`; `id` numbers the open screen and changes whenever another screen opens, the game world included) and the `hud` (health, hunger, armor, air, XP level), and on an open inventory, container or crafting screen its visible `slots` and the `carried` stack on the mouse cursor (otherwise `[]` and `null`), and the `camera`, where the frame's camera pointed: `{ pitch, yaw }` in degrees to a tenth, with the signs of `look`, pitch from -90 (straight up) to 90 (straight down) and yaw from -180 up to but not including 180, 0 facing south, 90 west, -90 east and -180 north; `null` when the client shows no world; and `inBlock`, where the player's feet were within their block: `{ x, y, z }`, each coordinate mod 1 to a hundredth, from 0 to 0.99; `null` without a player. A slot is `{ group, index, item }`: `item` is `{ name, count }` or null when empty, and `group` is the part of the menu it belongs to, named the same in every menu: `hotbar` (0 to 8) and `inventory` (0 to 26, row by row) for the player's own inventory, `armor` (0 feet to 3 head), `offhand`, `crafting` (a crafting grid, row by row), `result` (a result slot), and `container` for any other container (a chest, a furnace), each counted in that container's own order. `reads` names helper reads (`heightGrid`, `crosshair`, `entities`); every one is off in the base environment. Which reads a run has on is fixed when the run starts (`agent --reads`, on the host) and cannot be changed from inside the run, by code or otherwise; asking for one that is off is `ReadOff`, whose `message` lists the reads that are on. An observation includes only requested helpers, as `heightGrid`, `crosshair` and `entities`; a requested helper is null when no read is available for that frame. `heightGrid` has `turn`, `rows` and optional `names`; `crosshair` is `{ kind: "nothing" }` or `{ kind: "target", name, blocks }`; `entities` is a largest-first array of `{ kind, box: { left, top, right, bottom } }` in source-frame pixels. Entities are listed as far as the frame draws them, and a box must be at least 8 pixels on its smaller side; the read never gives their distance. With `pixels: true` it adds `pixels`, the frame decoded by the broker: `{ width, height, rgba }`, where `rgba` is a `Uint8Array` of 4 bytes per pixel (red, green, blue, alpha), row by row from the top left. The PNG and decoded pixels use the full source frame rendered by the client, 854x480 at the default window size, with that frame's id. A frame the broker cannot decode is `ClientGone`.
- `move({ forward, strafe, gait?, jump?, durationMs })` holds keys for `durationMs` (1 to 30 000) and resolves when the hold ends. `forward` and `strafe` are -1, 0 or 1 (back or forward, left or right). `gait` is `walk` (the default), `sprint` (needs `forward` 1) or `sneak`. A newer move replaces the running one. The broker renews the hold in leases, so the keys are released within one lease if the program dies. It resolves with `moved`, how far the player's feet moved from the client tick that applied the move until the player was at rest after its keys were released (one second at most), so the slide to a stop is in it, and `move` resolves then: `{ dx, dy, dz }` in blocks to a tenth along the world's axes, `dx` east, `dy` up and `dz` south (so with `camera.yaw` 0, walking forward is `dz` > 0); a held button (`interact` with `hold`) reports it too. A move issued while one runs replaces it and ends it at the tick the new one starts, so the two leave no gap and the slide belongs to the new one. One issued after the running move resolved starts after the slide, with the keys up in between: for continuous walking, send one long move or the next before the last resolves. Movement outside any move, such as being pushed or falling for more than a second after one, is in none, and summed displacements also gather each one's rounding. `inBlock` corrects both: the whole blocks of the summed displacements plus the change of `inBlock` between two observations give where the player went, to a hundredth, as long as the sum is within half a block of it. `moved` is absent when the client did not report it.
- `look({ yaw, pitch })` turns the camera by relative degrees, yaw -180 to 180 (positive turns right), pitch -90 to 90 (positive looks down), and resolves when the client applied the turn, with the turn it made as `turn`. It resolves when the input is applied, not when a frame shows the new view.
- `interact(input)` takes one of `{ click: "attack" | "use" }`, a button clicked once; `{ hold: "attack" | "use", durationMs }`, a button held for `durationMs` (1 to 10 000), which is a hold like a move: it replaces the running hold and is replaced by a newer one, the broker renews it in leases, and it resolves when it ends; or `{ key }`, one key pressed: `inventory`, `close-screen`, `drop`, `respawn` or `hotbar-1` to `hotbar-9`. A click or a key resolves when the client applied it.
- `gui.click({ target, button?, shift?, screen })` clicks the open screen as a mouse does. `target` is a slot, `{ group, index }`, or a point, `{ x, y }` in fractions 0 to 1 of the frame from its top left. `button` is `left` (the default) or `right`; `shift` holds shift for the click. `screen` is the `screen.id` of the observation the click was chosen on; if another screen is open by then, the click is `StaleScreen` and lands nowhere. A click the open screen does not take is `ScreenNotClickable`: only item menus take clicks. A slot the screen does not show is `BadArgument` at `target`. It resolves when the client applied the click.
- `say(text)` sends one chat message as the player: 1 to 256 characters, not blank, no control characters or section sign. It needs no control. Chat has no command and no tool of its own: code calls `say`.
- `stop()` ends this execution's hold and turn, refuses its input still in flight, and resolves when the keys are released.
- `takeControl()` makes this execution the holder of control, the newest taker, and resolves with `{ held }` once the old holder's input in flight is refused and its keys are released. `held` is false only while the run is paused; control comes back when the pause ends.
- `releaseControl()` lets go of control if this execution holds it: its input in flight ends, its keys are released, and no one holds control. It resolves with `{ held: false }`.
- `events.read({ cursor, waitMs? })` returns `{ cursor, events }`. The cursor is the last sequence read, starting at 0. A null cursor returns the head cursor with no events or wait. A cursor past the head is refused as `BadArgument`. A read removes nothing. `waitMs` defaults to 0 and is an integer from 0 to 5000. It waits only when no newer event is available.
- `events.stream({ cursor? })` is an async generator of event outcomes. It starts at cursor 0 by default and stops after a plumbing error.
- `send(request)` sends one request of any kind the broker takes, `{ kind, ...args }`, and resolves with the broker's answer as it is: `Ok` with its result, or `Err` with its refusal, `{ code, message, field?, reason? }`. A game action's result is its outcome as JSON, `{ ok, value }` or `{ ok, error }`, and an observation's pixels stay base64. `BrokerRequests` in `src/public.ts` lists every kind with its arguments and result; the calls above are built on them. The broker checks a sent request as it checks every other.

### Events

Every event has a sequence number `seq` and a UTC `time` assigned when the broker records it. The broker polls `/chat` and `/screen` every 250 ms without fetching a frame. Failed screen reads leave the last screen and HUD unchanged. Screen or HUD states that change between polls may not appear.

| kind | fields |
|---|---|
| `chat` | `sender` or null for system chat, `own`, `text` |
| `chat.gap` | `lost`, the number of dropped bridge messages, or null after a client restart |
| `screen.changed` | `screen`, with native screen `id`, `kind`, `title`, or null when unreported |
| `hud.changed` | `hud`, or null when not shown |
| `death` | no additional fields. The runtime presses `respawn` about a second later |
| `control.granted` | `execution`; also when a pause ends and the holder gets control back |
| `control.lost` | `execution`, `reason` of `preempted`, `ended` (the holder let go or ended, or the run is over and game input closed) or `paused` (the run is paused while a model service's rate limit is waited out; the holder gets control back with a `control.granted` when it ends) |
| `gap` | inclusive dropped sequence range `from`, `to` |

The journal retains 1024 events per run. Reading a dropped range returns a `gap` before the retained events. A gap's `seq` is the last dropped sequence; its `time` is the oldest retained event's time, not the time of the drop. Bridge chat already present at broker startup is not replayed. Control events name the execution whose control changed; reading events does not require control.

## `mcsdk.waitFor`

`waitFor(predicate, { timeoutMs })` returns an outcome containing only `{ held: true }` when the predicate holds before the timeout, or `{ held: false }` when time runs out. `timeoutMs` is a nonnegative safe integer. Plumbing failures return an error outcome.

The predicate receives `{ kind: "event", event }` for each new event after the call starts, and `{ kind: "observation", observation }` for observations taken at 250 ms intervals. It may return a boolean or a promise of one. Predicate exceptions propagate to the caller. The predicate gets only the events and observations available through `core`; the result adds no game outcome. A running observation or predicate is not interrupted by the timeout, but a result returned after the deadline cannot count as held.

## AI calls

- `mcsdk.ai.generate({ model, prompt, images?, schema? })` makes one clean-context model call. It returns text, or parsed JSON checked against the optional plain JSON Schema object. The route constrains the model's output to the schema, and the broker checks the answer against it again. The schema's root is an object schema, and every object schema lists all its properties in `required` (use `anyOf` with `{ "type": "null" }` for a value that may be missing) and leaves `additionalProperties` out or sets it to false. `type: ["object", "null"]` counts as an object schema. Of the combining keywords only `anyOf` is allowed; `allOf`, `oneOf`, `not` and `if`/`then`/`else` are not. Otherwise the call returns `BadArgument` naming the part, before any model is asked. Bounds such as `minimum` or `maxItems` are checked after the answer; an answer outside them is `ModelError`. A schema result has type `AiJson`; callers narrow it before reading fields. No schema-builder package is installed in the container.
- `mcsdk.ai.decide({ model, prompt, images?, choices })` returns `{ choice, probabilities }`. `choices` maps choice ids to their descriptions. The result preserves those ids in its type and probability map.

`model` is an alias from the run's model table, not an upstream model id. `images` is an array of at most 8 images, each a frame id returned by `core.observe` or `{ path }`, a PNG or JPEG file in the workspace (relative to `/work` or absolute below it). The broker retains the last 128 distinct frame ids returned by observations in this run, in insertion order, regardless of PNG size or elapsed time. Observing the same id again does not refresh its retention position. An id never observed, from another run, or evicted by later distinct observations returns `UnknownFrame` with no image; frame ids are opaque, not predictable counters.

The broker reads a file from the host side of the workspace, and only a regular file of at most 3 MiB below the workspace, reached through no symlink; a PNG or JPEG is told by its first bytes, not its name. The broker never accepts image URLs or bytes in an AI request.

Both calls return a `Result` whose error is `{ kind, message }`. Error kinds are `BadArgument`, `UnknownAlias`, `UnknownFrame`, `BadImage`, `SpendCap`, `Busy`, `ModelError`, `ClientGone` and `Cancelled`. `BadImage` carries a `reason`: `outside-workspace`, `symlink` (the file or a directory on its way), `missing`, `not-a-file`, `not-an-image`, `too-large` or `unreadable`. A refused image stops the call before any model is asked. Model calls do not require control of the player.

## `mcsdk.log`

`log.info(event, fields?)`, `log.warn(event, fields?)` and `log.error(event, fields?)` write structured events through the broker. They require no game control. Each event is traced with its execution and appears in the run viewer.

An event name matches `[a-z][a-z0-9_.-]{0,63}`. Fields contain at most 32 keys of at most 64 characters, with string, finite number, boolean or null values. `level` is reserved for the severity in the trace. Calls return `{ span }` or an `Err` with `BadArgument`, `Quota`, `TraceFailed`, `Busy`, `ClientGone` or `Cancelled`. Logs share the run's 10,000-record and 50 MB quota with runtime-submitted spans.

The default model aliases for `ai.generate` are `haiku`, `sonnet` and `opus`, the Claude 5.5 models. `main` also names Opus. A run may supply a different alias table.

## Libraries

These libraries are vendored beside the SDK in `/node_modules`, pinned in `package.json` and `bun.lock`, and code imports them by name. They are mounted read-only from one bundle the runs share; the run's manifest lists every package in it with its version (`versions.sdkLibraries`) and names it by its sha256 (`versions.sdkLibrariesSha256`).

- `better-result` 3.0.1: the SDK's result type (`import { Result } from "better-result"`).
- `sharp` 0.35.5: image decoding, encoding and pixel work on libvips (`import sharp from "sharp"`), with its prebuilt Linux x64 binaries.

## The `papercut` command

`papercut SUMMARY --expected TEXT --happened TEXT [--reproduce TEXT]` is on the sandbox's `PATH` (`commands/papercut.ts`, run by its `#!/usr/bin/env bun` shebang). It files a papercut report for the user: something in the SDK or the harness got in the way (a confusing interface, a missing affordance, a suspected bug). The summary is 1 to 500 characters, `--expected` and `--happened` 1 to 4000, `--reproduce` at most 8000. It prints `recorded`, exits 2 on bad usage and 1 when the report is refused. The broker stamps the report with the run and its execution, records the bash command it claims to come from (`MCSDK_PARENT`) as a claim, and keeps it outside the workspace; reports cannot be read back. It is not part of `mcsdk`.

## Images for the main loop

The main loop's `read` shows a PNG, JPEG, GIF or WebP file as an image. A frame becomes one by writing an observation's `png` to a file: `await Bun.write("/work/frame.png", Buffer.from(observation.png, "base64"))`.

## `mcsdk.reflex.run`

`reflex.run({ instruction, model?, maxMs, signal? })` follows the instruction with repeated `ai.decide` calls and the caller's `core` calls. `model` defaults to the alias `decision`. The alias must support decisions. It chooses a held walking direction, a jump, a relative look or a stop. The drive stays held while a decision waits. Decisions start at most twice a second. It supplies no retries.

It returns an outcome containing `{ ended: "handed-back", reason }`, `{ ended: "expired" }` or `{ ended: "cancelled" }`. A non-game screen, `not-movement` or `ask-main` hands back. `maxMs` is a nonnegative safe integer. The optional AbortSignal cancels the loop. Lost control cancels it; plumbing and model failures return error outcomes. It stops its input before resolving and never grants or revokes control. The calling execution still holds control if it held it throughout.

## `mcsdk.ai.fork`

`ai.fork({ task, tools?, schema? })` returns an AI outcome containing the fork's final answer: text, or with `schema` JSON that fits it. `schema` follows the strict rules of `generate`'s schema (an object at the root, every object closed with every property required, no combining keyword but `anyOf`); a schema that breaks them returns `BadArgument` at its pointer before a fork starts. Every object in it is closed, whether the schema says `additionalProperties: false` or not. An answer that does not fit, or that is longer than 48000 characters as JSON, is a tool error naming where, and the fork answers again; after three answers that were not taken the fork ends and the call returns `ModelError`. The runtime creates a separate durable conversation from the main conversation's latest committed entry. Later main messages and fork messages stay separate. The broker holds the SDK request open until the runtime sends `fork.answer`, after the fork calls `fork_answer`. A fork that ends without that call returns `ModelError`.

The fork inherits the main conversation's tool policy. Disabled tools remain listed and return `ToolDisabled` without side effects. `tools` is an optional array of inherited tool names; only selected tools are enabled. Fork tools are `read`, `write`, `edit` and `bash`, from the same registry as the main conversation. File tools use the fork's container environment. An unknown tool name returns `BadArgument` before a fork starts. `fork_answer` is always available. Each fork gets a separate container on the same `/work`. Its `bash` processes and `/tmp` are separate from the main conversation's. The broker socket mounted into that container refuses `control.take`, `control.release` and `say`, including raw JSON requests. Observations and model calls remain available. Ending the fork or its caller kills the fork container and every process in it. No transcript is merged back into the main conversation.
