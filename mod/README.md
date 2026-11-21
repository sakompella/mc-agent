# lamo

Client-only Fabric mod for Minecraft Java 1.21.11. Kotlin 2.4.21 on Java 21, Fabric Loader 0.19.5, Loom 1.14.10, official Mojang mappings. It needs Fabric Language Kotlin 1.14.2+kotlin.2.4.21 at runtime (the Kotlin standard library). No Fabric API dependency.

The mixins in `src/main/kotlin/.../mixin/` are Kotlin (ADR-0025), written under the rules in "Kotlin mixins" below. Fabric's Kotlin guide says mixin classes cannot be Kotlin files, and Mixin itself documents no Kotlin support, so this works in this setup only: `./gradlew offlineMixinProbe` (part of `check`) applies every mixin except the VulkanMod one to the Minecraft classes without the game. Tests are JUnit 5 and Hegel property tests.

## Kotlin mixins

Fabric and Mixin don't support Kotlin mixins, so these shapes are the ones known to work here (ADR-0025):

- A mixin with instance injectors is a `class` (or `abstract class`) whose handlers are `private fun`.
- A mixin whose targets are static is a file facade: `@file:JvmName("<Name>")`, `@file:Mixin(<Target>::class)`, and only `private` top-level functions. Mixin rejects `companion object` and `object` with `@JvmStatic`, because each adds a non-private static field (`Companion`, `INSTANCE`).
- An accessor or invoker is a plain `interface` with abstract functions and an explicit name in `@Accessor("...")` or `@Invoker("...")`. It has no default methods and no companion.
- A field in a mixin is a `private var`. Non-private properties make getters and setters that get merged into the target class. A `@Shadow` field is the same: `@Shadow private var width: Int = 0` compiles to a plain private field with no accessors, so it needs no `@JvmField`.
- A mixin with both instance and static handlers is two mixins: the class keeps the instance handlers, and a file facade targeting the same class takes the static ones. Give the facade the same `priority` as the class.
- A handler that needs the target instance casts `this` through `Any` to the target class (`this as Any as Target`), which needs no suppression. Kotlin's `Intrinsics` null checks in merged code are harmless: Fabric Language Kotlin puts the standard library on the classpath.
- The build keeps Loom's default `useLegacyMixinAp = false`. tiny-remapper remaps the mixin annotations in the class files, so there is no refmap, for Kotlin or for Java.

## Install

Build the jar with `client/linux/run.sh build-mod` on Linux; `./gradlew build` also runs the tests, which need a Java 25 toolchain (`gradle_build` in `tools/verify.sh` has the command). The dev game directory is `~/lamo-run`, not the mounted source folder. `bun tools/src/setup-instances.ts` copies `build/libs/lamo-0.1.0.jar` and Fabric Language Kotlin into each client instance (`client/README.md`). To install by hand, put both jars (versions in `client/mods.json`) in the `mods` folder of a Minecraft 1.21.11 instance with Fabric Loader 0.19.5. Run vanilla, Sodium, or VulkanMod separately. Do not combine Sodium and VulkanMod.

## Config

The first launch writes `config/lamo.json` with these defaults (loopback, no token). `tools/src/setup-instances.ts` writes each instance's port, a `token_file` pointing to the checkout's `run/bridge-token`, and the loopback allowlist `["127.0.0.0/8", "::1"]`. The bind stays on loopback. Remote access needs an explicit bind and a real remote allowlist; the example's placeholders are not copied.

```json
{"bind":"127.0.0.1","port":8766,"token":"","capture_interval_ms":50,"render_on_demand":{"loop_fps":120,"baseline_fps":5}}
```

Full config, for a bridge that another machine reaches (not used today):

```json
{"bind":"0.0.0.0","port":8766,"token_file":"/path/to/run/bridge-token","allow":["127.0.0.0/8","::1","<remote-host-ip>","<lan-cidr>"],"capture_interval_ms":50}
```

- `token`: the bearer token. `token_file`: read the token from this file (trimmed) when `token` is empty. Use the file so the config can be committed without the secret.
- `allow`: source-IP allowlist. Entries are `ip` or `ip/prefix`, IPv4 or IPv6. If the key is missing, only loopback is allowed. An empty list allows nobody. A bad entry disables the bridge. A client outside the list gets 403 before any other check, including the token check.
- Non-loopback bind requires a nonempty token (after `token_file` is read). With any configured token, all endpoints require `Authorization: Bearer <token>`, including health; a wrong or missing token gets 401. The loopback Host-header check applies only when no token is set, so LAN clients can use any Host. Browser requests (any `Origin` header) are always 403.
- HTTP is unencrypted. Use a private network or tunnel; do not expose this port to the public Internet. Configuration errors disable the bridge and log a reason; they do not stop the game. Interval must be 10..60000 ms. Restart after changing config.
- `render_on_demand`: the client's loop runs at `loop_fps` (15..250) and draws a frame only when one is needed, at least `baseline_fps` (1..`loop_fps`) times a second ("Frames drawn on demand" below). `null` draws a frame on every loop cycle at the options' `maxFps`, and captures one every `capture_interval_ms`; with frames drawn on demand every drawn frame is captured and the interval is unused. VulkanMod always draws every cycle.

The current API exposes what the player's screen shows, within the fair-play capability limit of ADR-0030: rendered pixels, renderer information, timing and status messages, and what `/screen` reports. It never returns coordinates, facing, debug-screen data or server state, beyond ADR-0030's exceptions: the camera's pitch and yaw and the feet's in-block position with each frame, and a measured hold's displacement. Its current world reads have their own endpoints: `/height-grid` (ground heights in view), `/crosshair` (the name of what is drawn under the crosshair and its distance up to 12 blocks), `/entities` (the entities in view, by kind and screen box) and `/visible-surfaces` (patches of block surface in view, by name and screen box). Each is optional, built only from what the frame draws, and has its own allow-list type. Screenshots can naturally show anything visible in the game, including menus or chat.

## API

- `GET /health`: `ok`, `minecraft_version`, `mod_version` (this mod's, from its `fabric.mod.json`), `mod_sha256` (of the jar the client loaded it from; absent when it was not loaded from a jar), `renderer`, `window_width`, `window_height`, `fov` (the vertical FOV setting in degrees), `gamma` (the brightness setting, 1.0 is 'Bright'), `fps` (frames drawn in the last second), `loop_fps` (loop cycles in the last second, drawn or not), `throttle_reason`, `fps_limit` (the loop's cap) and `display_ms`. The renderer string uses the game's GPU-device renderer, vendor, and version methods. The evaluator reads these into a run's trial description.
- `GET /frame?format=jpeg&width=640&height=360&quality=85`: newest available image. PNG also supported. Width 1..1920, height 1..1080, JPEG quality 1..100, PNG zlib `level` 0..9 (default 1; the PNG is lossless at every level, only its size and encode time change). Explicit width/height stretches to that shape. `size=source` returns the full rendered frame without resizing, at the source dimensions reported in the headers. It cannot be combined with `width` or `height`. Without either size option the output stays 640x360. Headers `X-Frame-Id`, `X-Screen-Id`, `X-Captured-At-Ms`, `X-Age-Ms`, `X-Readback-Ms`, `X-Encode-Ms`, `X-Readback-Timing`, `X-Frame-Width`, `X-Frame-Height`, `X-Source-Width`, `X-Source-Height`, `Server-Timing`, and `Cache-Control: no-store`. `X-Screen-Id` numbers the screen the frame was drawn with: it changes whenever the open screen becomes a different object (no screen is a state of its own, and a screen opened again is new), and a `click` names it (see "Click"). It is a counter, not a property of the screen. `X-Camera-Pitch` and `X-Camera-Yaw` are where the frame's camera pointed, read on the render thread as the frame is captured, in degrees to a tenth with Minecraft's signs: pitch -90 (straight up) to 90 (straight down), yaw from -180 up to but not including 180, 0 facing south and positive turning right, so 90 faces west. Both are absent with no world loaded. `X-In-Block` is where the player's feet were within their block at the latest client tick: x, y and z each mod 1 to a hundredth (rounded before taken mod 1, so 0 to 0.99), comma-separated, such as `0.7,0.0,0.25`; absent without a player. These are ADR-0030's exceptions to its F3 ban. No frame queue. With frames drawn on demand, a request that finds the newest frame older than the latest client tick asks for a new one and waits for it, up to 100 ms (`wait` in `Server-Timing`), so a frame never predates an input the client has applied. 503 before the first frame; 429 if both encoder slots are busy. Responses are not cached.
- `GET /screen`: what the player's screen shows, as JSON. Read-only. See "Screen state" below. 503 before the first frame.
- `GET /height-grid?frame=N`: the ground heights in view of the frame whose `X-Frame-Id` is `N`, as JSON, with the same `X-Frame-Id`. Read-only and optional. With `&names=1` after `frame=N` it also names what the rays met in each column; with `&ahead=K` after names (K from 5 to 10) it reaches K cells ahead instead of 5. Optional `&from=0` last adds the own-column rank. See "Height grid" below. 503 while there is none for that frame; 400 without `frame`, or with any other query.
- `GET /crosshair?frame=N`: the name of the block, fluid or entity drawn under the crosshair in the frame whose `X-Frame-Id` is `N`, and its distance up to 12 blocks, as JSON, with the same `X-Frame-Id`. Read-only and optional. See "Crosshair" below. 503 while there is none for that frame; 400 without `frame`.
- `GET /entities?frame=N`: the entities in view of that frame, the largest first, by kind and the box of the frame each covers, as JSON, with the same `X-Frame-Id`. Read-only and optional. With `&items=1` after `frame=N`, a near, lit dropped item also names its item. See "Entities in view" below. 503 while there is none for that frame; 400 without `frame`, or with any other query.
- `GET /visible-surfaces?frame=N`: the block and fluid surfaces that frame shows legibly, by name, screen box, cell count, the turn to each and its distance up to 12 blocks, as JSON, with the same `X-Frame-Id`. Read-only and optional. See "Visible surfaces" below. 503 while there is none for that frame; 400 without `frame`.
- `GET /chat?after=N`: the chat messages the client received in this boot after sequence number `N` (0 or missing: all held), oldest first, as JSON. Read-only; a read removes nothing. See "Chat" below.
- `POST /chat`: sends one chat message as the player, with no chat screen. See "Chat" below.
- `POST /input`: one input inside a control-session envelope (see "Control session"). The mod validates the whole request before queueing it. 202 on admission, 409 when the session check refuses it, 400 for invalid JSON, names or types or a body over 8192 bytes, 415 unless the `Content-Type` is `application/json` (every POST). 202 means queued, not applied: the input applies at the next client tick, and `GET /control/status` says how its command ended.
- `GET /stats`: drawn-frame interval, loop-cycle interval, draw reason, capture, and limiter sleep statistics since reset (see "Capture and timing"). `POST /stats/reset` clears them.

The input, the envelope's `input` field:

```json
{"hold":["forward"],"hold_ms":250,"release":[],"tap":["jump"],"release_all":false,"look":{"yaw_deg":30.0,"pitch_deg":-10.0},"measure":true}
```

Names: `forward`, `back`, `left`, `right`, `jump`, `sneak`, `sprint`, `attack`, `use`, `inventory`, `drop`, `hotbar_1` through `hotbar_9`, `close_screen`, `respawn`. Names are case-sensitive. Missing fields mean no action. Unknown fields, duplicate fields, nulls, and non-finite look values are rejected. Look values are degree deltas, not absolute angles. Positive yaw turns right; positive pitch looks down. In place of `look`, `aim` (`{"yaw_deg": 90.0, "pitch_deg": 0.0}`, both required) points the camera at an absolute direction with the signs and units of `X-Camera-Yaw` and `X-Camera-Pitch`: the tick that applies it turns the player by the target minus its rotation at that tick, yaw the shorter way round and pitch to the target clamped to -90..90, so it lands on the target whatever turned the camera since the frame it was chosen on. A request with both is rejected, and so is `aim` by a mod older than it (`unknown field: aim`). Player.turn uses vanilla interpolation and pitch clamping. No movement or view state is returned, except the turn a look made and a measured hold's displacement, in the control status.

A hold keeps the key down until released. With `hold_ms` (integer 1..5000, optional) the mod releases the keys in that request's `hold` on its own that long after it applies the request, in `tick()`, even if the client process stalls. Holding a key again moves its deadline. Tap increments the mapping's click count and presses it for one client tick; it then goes up unless also held. `close_screen` calls the current screen's onClose behavior and never opens a pause menu. `respawn` clicks Respawn and closes the death screen; it does nothing unless the death screen is open. `release_all` releases bridge-held actions, not unrelated physical keyboard input. Request order is release_all, release, hold, tap, look, click. Physical input may conflict with injected input. `measure: true` starts a measured hold at the tick that applies the request: the mod notes where the player's feet are. Every later request with `hold_ms` moves the hold's end to that long after it is applied, as it moves the keys' deadlines. The hold's keys are released at the first tick on or after that end, at a `release_all`, a stop, a release or a lost lease, whichever comes first. The measurement runs on until the first tick where the feet moved less than 0.01 block since the tick before (the player is at rest), for at most one second, or until the next measured hold starts; its command's record then gets `moved` (see "Control session"), the slide after the release included. Watchdog: if no `/input` request arrives for 3 seconds, the mod releases every held key. A client that holds keys without `hold_ms` must therefore send some request at least every 3 seconds (an empty `{}` works).

## Control session

Input goes through a control session; observations need none.
All routes keep the bridge token and source allowlist checks. Every response carries
`X-Control-Boot` and `X-Control-Now-Ms`.

- `POST /control/acquire` with `{}` or `{"leaseMs":1000}` replaces any session and returns
  `{session,generation,lease:{id,expiresAtMs},boot,nowMs}`. Lease length is 1..5000 ms.
  Acquire discards all queued input and releases bridge-held keys on the next tick.
- `POST /control/renew` takes `{session,leaseId,leaseMs?}`. It returns the session's
  generation and a new lease id and expiry. A renewal names the latest lease id.
  Retrying the immediately previous id returns the existing lease without extending
  its expiry, so a lost reply does not strand its holder. Older or wrong ids return
  `bad-request` with HTTP 200. An expired or replaced session cannot renew with either id.
- `POST /control/stop` takes `{session}` and returns `{generation,fencedAtMs,boot,nowMs}`.
  The generation changes on arrival. On the next tick the mod releases keys before
  applying input, and revokes queued commands from older generations.
- `POST /control/release` takes `{session}`. It discards queued input, ends the session
  and releases keys on the next tick.
- `GET /control/status` returns `{session,generation,lease,boot,nowMs,commands,heldKeys,lastReleaseAtMs,fps,tickIntervalMs}`.
  `fps` is the frames the client drew in the last second and `tickIntervalMs` the time between its last two
  client ticks; both are absent before the first two ticks.
  `commands` contains the newest 256 records, each with `receipt`, `state`, `reason`,
  `appliedAtMs` and `endedAtMs`, `firstFrame`, `{id,atMs}`, the first frame captured after
  the input was applied, and for an applied input with a `look` or an `aim` its `turn`,
  `{yawDeg,pitchDeg}`: the change of the player's rotation, to a hundredth of a degree,
  which pitch clamping makes smaller than asked (zero with no player), and for a
  measured hold that has ended its `moved`, `{dx,dy,dz}`: how far the player's feet moved
  between the tick that applied it and the tick the player came to rest after its release, in blocks to a tenth (absent
  without a player at either tick). Absent times, reasons, turns and displacements are omitted. States are
  `queued`, `applied`, `expired`, `revoked` and `rejected`. A refused click reports
  `stale-screen` or `screen-not-clickable`; other fields in that input still run first.

`POST /input` takes the input in an envelope:

```json
{"session":"SESSION","generation":1,"sequence":1,"commandId":"command-1","deadlineMs":1900000000000,"input":{"hold":["forward"],"hold_ms":250}}
```

The receipt contains `{commandId,boot,duplicate,nowMs,result}` plus `seq` when
admitted, or `reason` when rejected. Admission returns HTTP 202; refusal returns
409. The mod checks session, lease, generation, command-id retry, increasing
sequence, future deadline and queue capacity, in that order. Refusals are
`no-session`, `foreign-session`, `lease-expired`, `stale-generation`, `bad-sequence`,
`expired`, `queue-full` and `bad-request`. Malformed JSON or fields return 400.
Control lifecycle refusals return HTTP 200 with `{result:"rejected",reason,boot,nowMs}`.
A repeated id returns the original receipt with `duplicate:true`, without applying
again. This includes rejected receipts. After `queue-full` or a stop, use a new command id to retry.
A duplicate keeps the original `nowMs`; the response header carries the current time.
Retry history lasts until acquire and grows with every new id; status history is limited
to 256 records. Long-lived holders should acquire a fresh session to bound retry memory.

Lease expiry on a tick revokes queued commands, ends the session and releases keys.
Hold duration and the 3 s watchdog still apply independently. Refusals and lease
expiry are logged. Deadlines and times are epoch milliseconds on the mod's clock.
A boot change requires acquiring again. Queued commands whose deadline passes
before the tick become `expired` without applying.

## Click

`POST /input` also takes `"click": {"x": 0.5, "y": 0.4, "button": "left", "shift": false, "screen": 12}` or `"click": {"slot": 36, "button": "right", "shift": false, "screen": 12}`. Both make a mouse press and release on the open screen. A point can target a slot or an empty crafting-grid cell. A slot target names the current menu index from `/screen`, including an empty slot, and resolves to that slot's GUI center.

- Fields. Name exactly one target: both `x` and `y`, finite fractions 0..1 of the frame's width and height from its top left, or `slot`, an integer 0..999. Combining `slot` with either coordinate is invalid. `screen` is the `X-Screen-Id` of the frame the click was chosen on, a positive integer. `button` is `left` by default, or `right`. `shift` is a boolean, false by default, held for that click. Unknown or duplicate fields, wrong types, an incomplete target, a missing `screen`, and values out of range are 400.
- Applied on the client tick, last in the request, in the queue's order. The tick checks screen identity before resolving a slot. It refuses the click when no screen is open or the screen differs from `screen`, including a reopened screen of the same kind. Only the item menus (`inventory`, `container`, `crafting`, `furnace` in `/screen`) take clicks. The death screen shows no buttons at all (`DeathScreenMixin` skips its `init`, so Respawn and Title Screen are never made; the runtime respawns the player, and the offline mixin probe fails if the cancel is not first in the method). On the death, pause, chat, title, options, world-select, multiplayer, disconnected and any other screen the click is refused, so no button there can be pressed and no setting can change. These refusals end `rejected` with `screen-not-clickable`, not `stale-screen`, and the mod logs the screen's kind. Slot targets are also refused if that index is missing, inactive, outside the visible GUI window, covered by the narrow-window recipe book, or on an unsupported screen. Creative inventory is unsupported for slot targets and reports no slots, because creative tabs can hide or rearrange active slots. Point clicks still work there. A refused click still takes its place in the order, and its command ends `rejected` with `stale-screen` (`screen-not-clickable` for a screen or point that takes no click) in `/control/status`. A 202 never says whether the click was applied. As before, other fields of the request run before the click.
- How it is applied. `x` and `y` become coordinates of the GUI-scaled window, the fraction times `guiScaledWidth` or `guiScaledHeight`. A slot target becomes the menu slot's top-left position plus the screen's current GUI origin and 8 pixels on each axis. Both then use the same path: the screen's `mouseClicked` and then `mouseReleased` get a `MouseButtonEvent` with the button (left 0, right 1) and the shift modifier (GLFW's bit 1) in the same tick. The release goes to the screen only if the press left the same screen open. Container screens choose the slot from the event's coordinates, and read shift from its modifiers (`hasShiftDown`): left is a pickup, shift a quick move, right a split, as for a player. A click that throws is logged and refused.
- Slot resolution never mutates inventory or sends a direct slot-click packet. The screen handles the mouse event as for a player. It sends nothing the player does not see, and `X-Screen-Id` is a counter.

## Chat

Every message the client receives that the chat would show, player chat and system or game chat (not the action bar), is recorded when it arrives, before any line is drawn (ADR-0024). `ChatComponentMixin` hooks `ChatComponent.addMessage`, which every shown message passes through, and `ChatListenerMixin` hooks `ChatListener.showMessageToPlayer` to give a player message its sender. Each arrival gets the next sequence number, counting up from 1 within this boot; `boot` names the client process, so a new boot restarts the numbers. `ChatBuffer` keeps the newest 256 events in memory and a read never removes one.

`GET /chat?after=N` returns:

```json
{"boot":"mod-1a2b3c4d","oldest":3,"newest":7,"events":[{"seq":5,"sender":"alex","own":false,"text":"hello"},{"seq":6,"sender":null,"own":false,"text":"alex was slain by Zombie"}]}
```

- `events`: those with `seq > N`, oldest first. `sender` is the player name from the message's sender profile, null for a system message; it is never read out of the text. `own` is true when the sender profile id is the local player's, so the agent's own echo is known by identity, not by text. Two identical texts are two events. `text` is cut to 500 characters and ends in `…` when cut. For a player message it is the content as the sender wrote it, without the `<name>` the chat draws.
- `oldest`: the sequence number of the oldest event still held, or `newest + 1` when none is. A reader whose cursor is `N` has missed events when `oldest > N + 1`; they are `N + 1` to `oldest - 1`.
- `after` that is not a non-negative integer: 400. A cursor from another boot means nothing, so a reader that sees a new `boot` reads again from 0.
- A message that reaches the client as a "disguised" chat message has no sender profile and is reported as a system message.

`POST /chat` with `{"id": "...", "text": "..."}` sends the text as a chat message through the client connection, on the client thread. `id` is 1 to 64 of letters, digits and `_ . : -`. `text` is at most 256 characters, the game's own chat limit (the agent cuts its own text to the same 256), not blank, and holds no character a player cannot type (`§`, control characters, DEL), because the server disconnects a client that sends one. A text that starts with `/` is plain chat, not a command. An `id` already sent in this boot sends nothing and answers `{"ok":true,"id":...,"duplicate":true}` like the first answer, with `duplicate` true; the newest 512 ids are remembered. A send that failed is not remembered. 409: not in a world. 504: the client thread did not take the message within 2 s; it is then cancelled, so a retry of the same id sends once. 400: invalid body.

Not across a client restart: a new boot has a new id and numbers, and the earlier events are gone. The reader detects this by the boot id.

Chat is not drawn. `ChatDrawMixin` cancels `ChatComponent.render` at its head. The HUD overlay and the open chat screen both draw chat lines through that method, so no line appears on this client, in the frame or on `/screen`; the chat screen's input box is drawn by the screen itself and stays. Receiving is untouched: the client still gets and records every message, so `/chat` is complete. The chat-visibility option (`chatVisibility`) is not used for this. The server reads it: `ServerPlayer.acceptsChatMessages()` is true only for `FULL`, so `SYSTEM` makes the server stop sending player chat to this client and `HIDDEN` also drops system messages that are not action-bar text, and either would empty `/chat`.

## Screen state

`GET /screen` returns the snapshot the client thread built as it captured the newest frame, so it describes what that frame shows; it waits for a fresh frame as `/frame` does. HTTP threads only read it. The Kotlin types in `ScreenReport.kt` are the whole allow-list. A field that is not a property of `ScreenReport`, `Hud`, `Hotbar`, `HotbarStack`, `SlotItem`, `SlotPlace`, `Stack`, `Effect` or `InventoryStack`, or one of `SkyTime` and `Weather`, cannot be sent, and `ScreenReportTest` fails if a property or a JSON key is added without review. The current fields are sent only while they are on the screen, and absent otherwise. Additional hooks may be added within ADR-0030's fair-play limit, never for F3-style or privileged information.

```json
{"screen_id":12,"screen":"world","hud":{"health":18,"hunger":17,"armor":5,"experience_level":3},"hotbar":{"selected":0,"slots":[{"name":"Stone Pickaxe","count":1,"durability":0.62},{"name":"Cobblestone","count":12},null,null,null,null,null,null,null]},"effects":[{"name":"Speed","level":2}],"inventory":[{"group":"hotbar","group_index":0,"name":"Stone Pickaxe","count":1},{"group":"hotbar","group_index":1,"name":"Cobblestone","count":12},{"group":"armor","group_index":3,"name":"Iron Helmet","count":1}],"sky":"day","weather":"rain"}
{"screen_id":13,"screen":"inventory","title":"Crafting","slots":[{"index":1,"group":"crafting","group_index":0,"name":"Oak Log","count":1},{"index":36,"group":"hotbar","group_index":0,"count":0}],"carried":{"name":"Oak Log","count":2}}
```

- `screen_id`: positive screen identity from the same counter as `X-Screen-Id`. It changes whenever the open screen object changes, including reopening a screen of the same kind. It can be read without requesting a frame.
- `screen`: `world`, `inventory`, `container`, `crafting`, `furnace`, `chat`, `death`, `pause`, `menu` or `other`. The mapping from the screen class is `ScreenReader.kindOf`; a screen it does not know is `other`. `world` means no screen is open.
- `title`: the open screen's title. Absent in the world.
- `hud`: only in `world` and `chat`, and only while the HUD is shown (not after F1). Fields: `health` and `hunger` in half-points (20 is full), `armor` (only above 0), `air` as bubbles 0..10 (only underwater or below full air), `experience_level` (only above 0). In creative and spectator mode the game draws no health, hunger, armor or air, so they are absent.
- `hotbar`: only in `world` and `chat`, only while the HUD is shown, and not in spectator mode, which draws no hotbar. `selected` is the selected slot, 0 to 8; `slots` the nine slots left to right, `null` where empty, else `name` as displayed (as in `slots`), `count`, and `durability` only while the item's durability bar is drawn: the bar's width in its 13 steps as a fraction from 0 to 1, to a hundredth. The rest of the inventory is in `inventory`. It is read with the rest of the report each client tick.
- `slots`: only on `inventory`, `container`, `crafting` and `furnace`. Each active slot whose 16 by 16 item area is fully inside the GUI window: `index` is its position in the current open menu, `group` and `group_index` the part of the menu it belongs to and its index there, `name` is the item name as displayed, `count` is the stack size. Empty slots have `index` and `count: 0`, with `name` absent. Occupied-slot fields are unchanged. Slots covered by the narrow-window recipe book are omitted. Creative inventory returns an empty list, because its tabs hide or rearrange slots independently of their active flag. The list includes no slots from a closed screen or another creative tab.
- `group`: from the container behind the slot, so it is the same in every menu: `hotbar` (0 to 8) and `inventory` (the other 27, row by row) for the player's inventory, `armor` (0 feet to 3 head), `offhand`, `crafting` (a crafting grid, row by row), `result` (a result slot: crafting, stonecutter, anvil) and `container` for any other container (a chest, a furnace, a hopper), each counted in that container's own order. A full player inventory screen, as `ScreenReportTest` builds it, is `src/test/resources/screen-inventory-crafting.json`.
- `carried`: only on the slot screens, and only while a stack is on the mouse cursor: its `name` as displayed and its `count`.
- `effects`: the status effects whose icons the game draws (an effect hidden by its source draws none), on `world` and `chat` and beside the player's `inventory`, not after F1: `name` as displayed and `level`, 1 for I.
- `inventory`: the player's own occupied slots on any screen while there is a player, because the inventory screen (key E) shows them at any moment at no cost (Aditya, 2026-10-29): `group` (`hotbar`, `inventory`, `armor`, `offhand`) and `group_index` as in `slots`, `name` as displayed, `count`.
- `sky` and `weather`: only in `world` and `chat`, only in a dimension with a sky (sky light and no ceiling: not the Nether or the End), and only while the player can see the sky: nothing above the block at the eyes blocks it (the level's `canSeeSky`). Underground or under a roof both are left out: unknown. `sky` is the part of the day the sky shows, from the level's time of day in its 24000 ticks: `day` (0 to 12000), `dusk` (to 13800), `night` (to 22200), `dawn` (to 24000). `weather` is `clear`, `rain` (the rain level above 0.2) or `thunder` (with the thunder level above 0.5); no clock numbers.

Not reported by `/screen`, by rule: coordinates, facing, the targeted block or entity, entity data, anything from the debug screen, server data. (The crosshair target and entities in view are their own optional endpoints.) Chat is not reported here: this client draws no chat lines (see "Chat"), so none is on screen, and messages reach the agent as `/chat` events. The action bar and titles are on screen but not reported for now.

## Height grid

`GET /height-grid` returns the ground height of the block columns in front of the agent, five rows of 5 to 10 cells (5 unless the request asks for more), plus one leading cell per row when `from=0`, built only from what the screen shows (ADR-0030). It is its own endpoint, so `/screen` and its allow-list stay as they are. `HeightGridReport` in `HeightGrid.kt` is the whole allow-list of this one, and `HeightGridTest` fails if a key or a property is added. With `names=1` it may also carry names (ADR-0030; see "Names" below). `from=0` is an opt-in own-column experiment; see "Own column" below.

```json
{"turn":"grid turned 30° left of your view","rows":[["0","0","+1",">=+2?","?"],["0","+0.5","0","<=-1?","?"],["0","0","-1..+1.5?","?","?"],["0","-6","-6","?","?"],["0","0","0","0","?"]]}
```

- How it is made. For a captured frame, on the render thread, 64 by 36 rays go through points spread evenly over the screen, using the frame's own projection and view as `LevelRendererMixin` takes them: FOV with sprint and effects, view bobbing, hurt tilt and the portal and nausea warp. A ray stops at the first block outline, fluid surface or conservative entity box it meets (only the first-person camera entity is excepted), as the crosshair's pick does. A ray that starts inside water or lava passes through that fluid, which the game does not draw from inside, and stops where it leaves it. Rays end where the game's fog is complete (`FogRendererMixin`; lava, powder snow, blindness and darkness make that short) or at 12 blocks. Before tracing, points under submitted GUI draw rectangles are dropped, including hotbar, health/hunger/armor/air, XP, effects, scoreboard, titles and the crosshair (the client draws no chat lines, so chat adds none). These are vanilla's transformed GUI-space bounds, using the current window's GUI-scaled width/height, enlarged by one GUI pixel. During first-person hand rendering, each submitted arm part and held-item model gets its own projected bounding rectangle, enlarged by 2% of the screen width and height. Bounds use the actual model vertices or item extents, the hand projection (including its environmental FOV), model-view and submitted pose, so bobbing, swing, skins and either arm are included. Empty off hands submit nothing and get no mask. Maps and bounds crossing the near plane withhold the grid rather than risk under-masking. Default hands leave the bottom centre visible; animations may move a real model into it. Opaque full-screen GUI overlays (pumpkin, powder snow and spyglass), in-block effects and item activation withhold the grid. Vignette, nausea and underwater tints do not hide the world and do not withhold it. Portal intensity >=0.8 withholds; lower intensity remains a tint. Drawn fire masks the lower 60%, not the whole viewport. Masked points provide neither hits nor empty-space bounds. Chunk-mesh lag after a block change is accepted: frame ids do not synchronize sampled block state with asynchronous mesh rebuild/upload, so the mesh may still show older terrain. The math is in `RayCaster.kt`, `HeightColumns.kt` and `HeightGrid.kt` and uses no Minecraft type; `HeightGridReader.kt` is the glue.
- `rows`: five rows, far left, left, centre, right, far right; in each, one cell for each of the columns 1 to K blocks ahead by default, or 0 to K with `from=0`, K being 5 unless the request has `ahead=K` (see "How far ahead"). The origin is the block column the agent stands in, and the rows run along the block axis nearest its facing.
- `turn`: how that axis sits against the view, rounded to 15°: `grid lined up with your view`, or `grid turned N° left|right of your view` with N 15, 30 or 45.
- `names`: only with `names=1` (`GET /height-grid?frame=N&names=1`, in that order; anything else is 400). Five rows of K cells, or K+1 with `from=0`, laid out as `rows`: each cell is a display name string, or `null`. With `names=1` an entry of `rows` is also `null` for a cell whose top is a fluid's surface (see "Names"). Without `names=1` or `from=0` the answer has exactly `turn` and `rows`, every cell a height text, byte for byte as before names existed.
- A cell is the column's ground relative to the feet block (the block space the agent's feet are in), to the nearest half block. Exact heights measure the highest observed colliding top, not hidden higher surfaces elsewhere in the column; standing on a full block it is `0`, on a slab `+0.5`. ASCII only. `0`, `+0.5`, `-6`: exact from a visible colliding top, or equal proven bounds. Otherwise the bounds the rays prove, with a trailing `?`: `-2..+1.5?` both, `>=+2?` lower only, `<=-3?` upper only, `?` nothing. A hit reports only its seen face: a colliding top measures its hit height exactly, and a colliding side supplies its hit height as a lower bound. A higher observed side keeps a lower top from being exact for the column. The ray never reports unseen collision tops or excludes a whole block space. A fence or wall visual top that differs from its collision top gives no height. Air bounds require a continuous proof up to the eye. Plants, flowers and other blocks one walks through, fluids and entities stop rays but give no height (a fluid or plant may still give a name, with `names=1`; a cell whose top is a fluid then shows its name alone).
- Limits of the upper bounds. Empty-space bounds assume full-width cubes or half-block slabs. If any ray hits another shape in a column, that entire column gets no air bound. Thin or narrow shapes which every ray misses can still defeat this assumption. This sparse-sampling limit is accepted; a fence at +1.5 can be missed by rays that report `<=+0.5?`. No unseen block is inspected to classify a column.
- Entity masks. Boxes use each renderer's culling-bounds override, the union of physics bounds for every pose, and the entity's interpolated position. For non-standing/non-crouching poses, a cube with radius equal to the largest pose dimension also covers rotated bodies, such as swimming or sleeping players. The visible player is included in third person. Exact animated/equipped model bounds are not available, so every face is inflated by 0.5 blocks; the candidate query adds 2 blocks of padding. A ray starting inside one stops at distance zero, before any voxel read, and gives no ground evidence.
- Which frame. Each grid is computed for one captured frame, from that frame's own view, and is served only for it: ask with the frame's `X-Frame-Id`. A request keeps grids computed for captured frames for 2 s (a lease that later requests extend and never shorten). A grid older than 2 s is never served, even for its own frame, and the newest 8 are kept. The first request after a pause gets 503, as does a frame drawn with a screen open or without a player. Ray casting, voxel reads and screen-mask collection stop while nobody asks for any of the four reads (height grid, crosshair, entities, visible surfaces); the view hook still copies and inverts one matrix per world render. The client logs the mean, 95th percentile and worst time per grid every 200 grids (`Height grid: ...`).

### How far ahead

`ahead=K` (`GET /height-grid?frame=N&ahead=K`, or `?frame=N&names=1&ahead=K`: frame, then names, then ahead, in that order; anything else is 400) asks for K cells in each row, K a whole number from 5 to 10 without sign or leading zero. Without `ahead`, or with `ahead=5`, the body is byte for byte what it was before `ahead` existed. `HeightGridReport` holds ranks 0 through 10 from the same rays and `wire` selects ranks 1 through K by default, or 0 through K with `from=0`, in each row (`names` and `rows` alike), so a larger K costs no more rays. Ranks 0 through 10 are built for every grid, whatever K (and without `ahead`). Before rank 0 was added, a JVM micro-benchmark over a flat-ground frame (2146 rays, 185 columns) measured 11.9 µs per report with 10 cells against 4.4 µs with 5, about 7 µs more next to 2.9 ms of ray casting for the frame, so the report is not cut to K. `HeightGridQuery` in `HeightGrid.kt` is the query's whole grammar. An older mod does not know `ahead`: its query pattern is the strict one above, so it answers 400.

The rays do not change with K: they are the same 64 by 36 rays cut off at 12 blocks (or where the fog hides everything), so far cells are weaker than near ones. Measured in `HeightGridAheadTest` over flat ground at FOV 90, pitch 5 and a 640 by 360 GUI with the hotbar and crosshair masked:

- Four of the five rows (not the centre one) read an exact `0` in most of the 10 cells: the nearest 7 in this setup, then a mix of exact `0` and `<=0?` or `<=+1.5?` for 8 to 10 (rays land farther apart the farther out they go: a row of rays 3° apart lands about 1.3 blocks apart at 6 blocks and 3.5 blocks apart at 10).
- The centre row runs under the hotbar's and the crosshair's masks: cell 1 reads `<=+0.5?`, cells 2 to 7 exact, then a mix of exact and `<=+1.5?`. Only at pitch 0 do cells read a bare `?` there.
- Over a pit 3 blocks deep starting 6 blocks out, cells 6 to 8 read `<=0?`, `<=-0.5?` and `<=-1?` where flat ground reads `0`; with `ahead=5` the same grid is five `0` in each of the four rows off the centre. A cell a ray cannot see into (a pit's floor is hidden from far away by its near lip) reads as bounds or `?`, never as a height it does not have, and `theGridNeverContradictsTheGround` holds for every column the rays cross, near or far.
- Cells farther than the rays reach read `?`: 12 blocks along the ray, shorter in fog.

### Own column

`from=0|1` is the optional last query argument, after frame, names and ahead. For example, `GET /height-grid?frame=N&names=1&ahead=10&from=0`. Only the literal digits 0 and 1 pass; duplicates, other values or another argument order are 400. The default is 1. Explicit `from=1` produces the same body as omitting it.

With `from=0`, the body adds exactly `"from":0`. Each of the same five lateral rows gets one leading cell, for ranks 0 through K. Rank 0 in the centre row is the agent's own column; in the other rows it is the column beside it at that lateral offset. With the default K=5 there are six cells per row; K=10 gives eleven. Names have the same shape, and fluid cells keep the same name-only rule. No behind rank is accepted.

Only the report's selection changes. Rank 0 uses the same already-cast rays, frame, fog limit, HUD/hand masks and occlusion as ranks 1 through K. There are no extra casts or lookups of unseen columns, and no evidence from previous frames. An unseen own column may be `?`, including when the agent stands on a block; the report does not fill that cell from game state. Without `from=0`, wire bytes remain unchanged, with or without names and at every existing ahead value. Older mods reject the new query with 400.

### Names

With `names=1`, `{"turn":"grid lined up with your view","rows":[["0","0",null,null,"?"],...],"names":[["Grass Block","Grass Block","Lava","Lava",null],...]}`. A cell's name is the display name of what the grid's rays met on top of that column, so a lava or water cell still says what it is. It comes from the same rays, in the same read and under the same lease as the heights, which names never change.

- The rule. In each column, the highest point where any ray ended on a block face or a fluid surface gives the name; a block face seen from below (a roof, a ceiling) never names a column. That is the top of the column as the frame draws it, and it does not depend on how many rays the column got. Plants met above the ground name the plant. A fluid is `Water` or `Lava`, as for the crosshair, and is placed in the column of the block space where the ray met it (`Stop.Fluid` carries that position; a ray that starts inside a fluid and leaves it at the edge of another block space is placed in the space it enters).
- No name (`null`): the rays met only an entity or nothing, or ended inside a block, or met only blocks without a usable name. An entity never names a cell: the grid's entity boxes are masks inflated by 0.5 blocks, not drawn surfaces, and `/entities` has its own read. Such a cell keeps its height text.
- Fluid cells. When a column's top, by the rule above, is a fluid's surface, the cell has no height and no `?`: its entry in `rows` is `null` and its name is `Water` or `Lava`. The mod decides this from what stopped the highest ray (`ColumnNames.Top.fluid`); a reader never tests names. A `?` beside a visible pool would mislead. Every other cell, and every cell without `names=1`, is a height text as before (a fluid cell then reads what it always read, usually `?`, or the bounds air proves).
- Which blocks. A block the game does not draw (render shape `INVISIBLE` and no block entity: barrier, structure void; `isDrawn` in `LevelVoxels.kt`, as for the crosshair) is never named. The grid's rays still stop at its outline, as they do for heights, but that stop gives no name. A name that does not match `^[A-Za-z][A-Za-z '-]{0,47}$` (the crosshair's rule) is left out of its cell, and the grid is still sent; the highest end with a usable name decides.
- Ties. Two ends at exactly the same height give the name that sorts first, so the order of the rays does not matter.
- Cost. The names are computed on every grid the lease asks for, not only for requests with `names=1`: one name lookup per distinct stop of the frame's rays, inside the "Height grid" timer.
- The math is in `ColumnNames.kt` (no Minecraft type, with a function from a stop to its name); `SightReader.surfaceName` is the glue it shares with the crosshair.

Never sent: coordinates, absolute facing, block kinds or states, and labels such as danger, wall or drop. Names are sent only with `names=1`, and only as display names.

## Crosshair

`GET /crosshair?frame=N` says what is drawn under the crosshair, built only from what the frame draws (ADR-0030, as amended). `CrosshairReport` in `Sight.kt` is the whole allow-list of this endpoint, and `SightTest` fails if a key or a property is added.

```json
{"name":null}
{"name":"Stone"}
{"name":"Stone","blocks":4,"in_reach":true}
```

- Body. Exactly one of: `{"name":null}` when the ray meets nothing the frame draws (sky); the name alone when what it meets is farther than 12 blocks; the name and `blocks` (a whole number from 1 to 12) otherwise. `blocks` is the ray's length rounded to the nearest whole block, at least 1. The user capped it at about three times build reach. With a name comes `in_reach`: whether the ray's exact length is within the player's interaction range for what it met, the game's block range for a block or fluid (4.5 in survival) and its entity range for an entity (3), as attributes and game mode set them. That is where the game outlines the block and where an attack or use lands.
- How it is made. For a captured frame, on the render thread, one ray goes from the frame's eye through the centre of the screen, using the same projection and view as the height grid (`LevelRendererMixin`: FOV, view bobbing, hurt tilt, portal and nausea warp). It stops at the first block outline, fluid surface or entity box, as the game's pick does, but it goes as far as the frame draws: where the game's fog is complete or render distance ends (`FogRendererMixin`; `DrawnRange` in `FrameView.kt`), not 12 blocks. A ray that starts inside water or lava passes through that fluid and stops where it leaves it. A block the game does not draw has no outline here: one whose render shape is `INVISIBLE` and that has no block entity (barrier, structure void), so the ray passes it and no such block is ever named. Blocks drawn by a block entity (chests, signs, beds) have render shape `INVISIBLE` too and stay. Entity boxes are bounding boxes at the frame's partial tick plus the entity's pick radius, and only for entities the game's pick can hit (pickable, not spectators) that the player is shown (not invisible to the player; the renderer draws something). Only entities near the ray are asked for: those in the box around the ray's segment (eye to the end of the drawn range) grown by 2 blocks, not the whole drawn range. The first-person camera entity is never a target; in third person the player is.
- Name. What stopped the ray gives it: the block's display name, `Water` or `Lava` for a fluid surface, the entity type's display name (`Zombie`, `Player`, `Item`; never a custom name or a player's name). It is the display name in the client's language. Look-alike blocks, such as infested stone, give their own true name; the user accepts that. A name that does not match `^[A-Za-z][A-Za-z '-]{0,47}$` (a language with accents, a digit) is never sent: the frame gets 503, like a frame with no read.
- Screen masks. Unlike the height grid and the entities, the crosshair ray is not dropped under GUI rectangles or hands, because the HUD's own crosshair is such a rectangle at the centre of the screen. Screens, overlays and effects that withhold the height grid (an open screen, a full-screen overlay, a portal at intensity 0.8 or more) withhold this read too.
- Which frame. As for the height grid, with its own lease: a request keeps crosshairs computed for captured frames for 2 s (`FrameReads.LEASE_NS`, later requests extend and never shorten it), a read older than 2 s is never served, and the newest 8 are kept. The first request after a pause gets 503. The client logs the mean, 95th percentile and worst time every 200 reads (`Crosshair: ...`).

Never sent: coordinates, block positions or states, facing, the ray, exact distances, custom names, labels such as danger.

## Entities in view

`GET /entities?frame=N` lists the entities in view of the frame, the largest first. `EntitiesReport`, `SightedEntity` and `ScreenBox` in `Sight.kt` are the whole allow-list of this endpoint, and `SightTest` fails if a key or a property is added. The example below is the answer without `&items=1`.

```json
{"entities":[{"kind":"Zombie","box":{"left":0.31,"top":0.22,"right":0.4,"bottom":0.71}},{"kind":"Cow","box":{"left":0.85,"top":0.6,"right":0.93,"bottom":0.68}}]}
```

- Fields. `kind` is the entity type's display name (never a custom name or a player's name; it must match the same pattern as the crosshair name, and an entity whose kind does not is left out). `box` is the part of the frame the entity's seen points span (see below), as fractions of the frame's width and height from its top left, as a click names a point: `left` ≤ `right` and `top` ≤ `bottom`, all from 0 to 1. Its size is how big the entity looks; there is no distance and no direction in the world. The programming agent's bridge turns the box into whole pixels of the frame it fetched (`sandbox/src/bridge/entities.ts`). At most 8 entities, the largest box (by area) first. A visible box must span at least 8 source-frame pixels on its smaller side, before conversion to whole pixels. There is no other distance cap: an entity is listed as far as the frame draws it, and its distance is never reported.

- How it is made. For a captured frame, on the render thread, every entity within the drawn range of the camera is a candidate if the player is shown it: not the first-person camera entity, not invisible to the player, and with a renderer that draws something. Its box is its bounding box at the frame's partial tick. 27 sample points on it (corners, edge middles, face centres and centre) are projected with the frame's own view. A point counts as seen when it is in front of the camera and inside the screen, not under a GUI rectangle or hand mask (as for the height grid), and in line of sight from the eye: the segment is not stopped by the drawn shape of a block that either `canOcclude()` or has a collision shape. `canOcclude()` is a light and face-culling flag that closed doors, trapdoors and cauldrons lack, so it is not enough alone. Only blocks with neither (plants, grass, flowers, torches) and fluids let sight through. A block the game does not draw (render shape `INVISIBLE`, no block entity; as for the crosshair) hides nothing, whatever its collision. Glass and leaves have collision, so they hide the entities behind them: an accepted omission, since leaving out an entity that is drawn is allowed and listing one that is hidden is not. Nor is it stopped by the bounding box of another candidate (at the frame's partial tick, not inflated): a mob behind another mob is hidden as behind a wall. A bounding box is a little larger than some models, so this too can leave out an entity that shows through a gap, the same accepted omission. An entity with no seen point is left out. Its box spans its seen points, so a part that is hidden, masked or off screen is not in it, and a box can stop short of the screen edge, a wall or a nearer entity, by up to the gap between sample points. A very large entity very close to the camera can have all its sample points off screen and be missed; that sparse-sampling limit is accepted.
- Item names. With `&items=1` (a run that names the `itemNames` read; ADR-0030 wants it approved before it is a default, #241) a `kind` `Item` entity whose visible box spans at least 12 source-frame pixels on its smaller side also has `item`, the display name of its item from the item's default stack (`Oak Log`, `Raw Iron`, `Iron Pickaxe`), with the crosshair's pattern. It needs the light at the item's block to pass the visible surfaces' test (at least 4, or night vision). Never the stack's own name, count, components, durability or enchantments, so changing those does not change the answer; an item that is too small, unlit or whose name does not match the pattern is a plain `Item`. The names are found for the candidates already in the read, not by a second scan. Without `&items=1` the body has no `item` key. The name is the item's identity, not an inspection of the drawn model: an item that renders like another object still gives its own name.
- Screens, overlays and effects that withhold the height grid withhold this read too (503).
- Which frame. As for the crosshair, with its own lease; the client logs the mean, 95th percentile and worst time every 200 reads (`Entities in view: ...`). The 2026-10-26 measurement records the cost and the pixel sizes used to choose the caps.

Never sent: coordinates, distances, directions in the world, entity ids, health, custom names, player names, equipment, stack counts, anything about an entity that is not drawn or is hidden.

## Visible surfaces

`GET /visible-surfaces?frame=N` names the block and fluid surfaces the frame shows legibly, as patches of screen, the most cells first. `SurfacesReport` and `SurfacePatch` in `VisibleSurfaces.kt` (with `ScreenBox` from `Sight.kt`) are the whole allow-list of this endpoint, and `VisibleSurfacesTest` fails if a key is added. It is off unless a run names the `visibleSurfaces` read: ADR-0030 wants each new read and its precision approved before it is a default (#240).

```json
{"surfaces":[{"name":"Grass Block","box":{"left":0.0,"top":0.5,"right":1.0,"bottom":1.0},"cells":250,"turn":{"yaw":-3,"pitch":24}},{"name":"Oak Log","box":{"left":0.69,"top":0.22,"right":0.75,"bottom":0.5},"cells":10,"turn":{"yaw":28,"pitch":-4},"blocks":7}]}
```

- Fields. `name` is the block's or fluid's display name, with the crosshair's pattern. `box` is the part of the frame the cells that named it span, as fractions of the frame from its top left, as for entities; the programming agent's bridge turns it into whole pixels of the frame it fetched (`sandbox/src/bridge/surfaces.ts`). `cells` is how many of the 32 by 18 grid's 576 cells named it: the box is where those cells were, and can hold cells that named something else or nothing. `turn` is the camera turn, in whole degrees with the signs of a look (positive yaw right, positive pitch down), that puts the patch's middle cell (the one nearest the mean of its cells) under the crosshair. `blocks` is that cell's distance in whole blocks, only up to 12, as the crosshair gives it; absent beyond. At most 16 patches.
- How it is made. For a captured frame, on the render thread, one ray goes through the centre of each grid cell with the frame's own view, as for the height grid. A cell under a GUI rectangle or hand mask casts nothing. A ray stops at the first drawn block shape or fluid surface, as the crosshair's does, or at the box of an entity the frame draws (the height grid's conservative boxes), which names nothing. Glass and leaves stop it and are named; nothing behind a face is ever reached, so buried ore never shows. A cell names what its ray met only when the frame shows it legibly: the block's chunk section is compiled and drawn this frame (`LevelRenderer.isSectionCompiledAndVisible`), the face is lit (the light in front of the face it saw, the larger of block light and sky light less the sky's darkening, is at least 4; or the block gives light, or the player has night vision), and it is near enough that one block spans at least 8 source-frame pixels, the entities read's minimum. The ray's length is that distance, the drawn range (fog, render distance) if nearer, and at most 96 blocks. Same-name cells merge only with their four grid neighbours; anything unnamed splits patches. The light level itself is never sent.
- Limits. A block changed since its section was last meshed can be named by its new state until the mesh catches up: frame identity does not synchronize voxel state with asynchronous mesh rebuilds. A face lit only by the moon or a far torch can be readable on screen yet under the light threshold, and a bright face can be too small for a cell to land on it: omissions, not false names. Textures are not inspected: a lit, big-enough face is named whatever its texture shows.
- Screens, overlays and effects that withhold the height grid withhold this read too (503).
- Which frame. As for the crosshair, with its own lease; the client logs the mean, 95th percentile and worst time every 200 reads (`Visible surfaces: ...`).

Never sent: coordinates, block positions, light levels, distances past 12 blocks, anything behind the first surface drawn.

## Frames drawn on demand

With `render_on_demand` (the default on OpenGL) the client's loop runs at `loop_fps`, so a 50 ms client tick runs close to its time and an applied input's frame is drawn in the same loop cycle as the tick. A cycle draws a frame when, since the last drawn frame, a client tick applied an input (a hold's renewal included), the open screen became a different one, a `/frame` or `/screen` request asked for a newer frame, or `1/baseline_fps` passed; `RenderDemand.kt` decides. Any other cycle keeps the last frame: it does not clear the main render target, render, blit or swap buffers, though it still ticks, polls window events and handles input. A picture taken without an input or a request, such as water or a mob moving, is up to `1/baseline_fps` old; readers that poll `/frame`, such as the evaluator's recordings and the live screen, get fresh frames because their requests make draws. The decision mixins (`DrawOnDemandMixin`, `DrawOnDemandSwapMixin`) are OpenGL only; VulkanMod draws every cycle, unchecked there.

## Capture and timing

A mixin captures after drawing and before Window.updateDisplay. It calls Screenshot.takeScreenshot(RenderTarget, Consumer<NativeImage>). Vanilla forwards to the async readback overload. VulkanMod overrides that overload, using its Vulkan texture-to-buffer readback. Image conversion, downscale, and encoding run off the render thread. Only one readback/conversion is in flight. Slow capture skips intervals rather than queueing frames. Render-thread screenshot submission and the renderer's own readback callback still have costs; moving encoding off-thread cannot remove those.

`X-Captured-At-Ms` is the epoch time at screenshot submission, not encode completion. `X-Readback-Ms` is submission-to-callback latency, including waiting across frames. `X-Age-Ms` is measured when the response is prepared. `X-Encode-Ms` includes scale and compression, not HTTP transmission. `Server-Timing` gives the parts in ms, to 0.1 ms: `wait` (for a fresh frame, 0 when the newest one was fresh), `readback` (as `X-Readback-Ms`), `convert` (the read pixels into the frame's image, on the convert thread), `scale`, `encode` (compression alone) and `serve` (from the request reaching the handler to the headers being sent; it holds wait, scale and encode). `capture_submit_ms` in stats is the latest render-thread screenshot-call duration, not a GPU time.

`limiter_sleep_calls`, `limiter_requested_{mean,p50,p95,max}_ms`, and `limiter_actual_{mean,p50,p95,max}_ms` measure each hidden-mode limiter wait. Actual sleep excludes the following GLFW event poll. Requested and actual percentiles use the same reservoir rules as frame statistics.

`frames`, `mean_fps` and the `frame_time_*` figures are intervals between drawn frames; the same figures prefixed `loop_` are intervals between loop-cycle starts, drawn or not, including frame cap, tick, GPU wait, and scheduling delay. Drawing every cycle, the two agree. With frames drawn on demand, `drawn_input`, `drawn_screen`, `drawn_wanted` and `drawn_baseline` count drawn frames by the first reason that applied, `draws_skipped` the cycles that drew nothing, and `fresh_frame_waits` and `fresh_frame_wait_mean_ms` the requests that waited for a fresh frame.

Stats use monotonic intervals, measured at the capture point for drawn frames and at the loop start for loop cycles. `frames` counts completed intervals, so the first frame after reset establishes a baseline. `wall_seconds` sums those intervals. Mean FPS is intervals divided by that wall time. Percentiles use nearest rank. **1% low FPS** is 1000 divided by the mean milliseconds of the slowest ceil(N*0.01) intervals. After one million samples, percentiles and 1% low use a deterministic uniform reservoir sample; totals and max remain exact, and `dropped_samples` reports the difference. Reset between benchmark segments.

## Background operation

Set these in the instance's `options.txt` while the game is stopped:

```text
pauseOnLostFocus:false
inactivityFpsLimit:"minimized"
```

The minimized setting disables the AFK/unfocused reduction, but a truly minimized window can still be limited by vanilla, the renderer, or the window system. Keep the window non-minimized and attached to the isolated GUI session. Occlusion or session disconnect behavior on macOS must be tested there. Outside hidden mode, the bridge does not pretend the window is focused. Hidden mode uses virtual game focus and a minimal-coalescing macOS frame timer; see the 2026-10-07 renderer timing. Avoid Dynamic FPS and other background-throttling mods during tests. For benchmarks, also set `enableVsync:false` and choose a fixed `maxFps`, window size, and render/simulation distance.

## Verification

The Gradle build checks input parsing, statistics and mixin targets. `bun ../tools/src/replay-protocol.ts --token-file ../run/bridge-token` prints a normalized transcript of every request case above; diff two transcripts to check that a change kept the protocol. Hash changes alone are not proof of movement. Inspect captured frames to check the visual result.

Measurements and renderer results are in `../docs/results/2026-10-07-hidden-renderer-timing.md` and `../bench/RESULTS.md`, dated 2026-10-07. Linux software-renderer timings are not estimates of Apple M4 performance.

## Experimental fast ticks

Off by default. Only the JVM property `-Dlamo.experimental.fastTicks=true` turns it on, for example through `JAVA_TOOL_OPTIONS` in a launch override; the config cannot. `false` or no property leaves it off, and any other value stops the game at load. When on, `LamoMixinPlugin` applies `FastTicksMixin`, which drops vanilla's 50 ms floor in `Minecraft.getTickTargetMillis`: the client then ticks at the server's `/tick rate`. Above 20 a second the player's own ticks (movement, mining, attacks, item use) speed up with the world instead of staying at 20. At 20 and below the client ticks as without it. While the server's ticks are frozen it ticks every 50 ms as vanilla does, except that the ticks of a `/tick step` run at the set rate rather than at 20 a second. The bridge's times (`hold_ms`, the 3 s watchdog, leases) stay in real milliseconds, so a hold covers more ticks at a faster rate.

## Hidden window

Hidden mode is switched on only by the JVM property `-Dlamo.hidden=true`; the config cannot turn it on or off, so a bad config or a failed HTTP server never makes the window visible. Run with `-XstartOnFirstThread -Djava.awt.headless=true -Dapple.awt.UIElement=true -Dlamo.hidden=true`, and optionally `-Dlamo.handshake=PATH`. In hidden mode:

- Right before `glfwInit` (in `GLX._initGlfw`), the bridge sets `GLFW_COCOA_MENUBAR=false` and the NSApplication Accessory activation policy, and checks the policy took. Any failure halts the JVM with status 86.
- Right before `glfwCreateWindow`, it sets `VISIBLE`, `FOCUSED`, `FOCUS_ON_SHOW`, `AUTO_ICONIFY` and `COCOA_RETINA_FRAMEBUFFER` to false and forces monitor 0.
- After the window exists and before any frame, it checks GLFW visible/focused, NSWindow `isVisible`/`isKeyWindow`, the policy, and `NSApp isActive`. Any failure halts with status 87. On success it writes the handshake file.
- It cancels `setMode`, `toggleFullScreen`, `updateFullscreen`, `changeFullscreenVideoMode`, `setIcon`, `selectCursor`, raw mouse input and `InputConstants.grabOrReleaseMouse` (no OS cursor warp or capture), forces swap interval 0, and sends every `tinyfd_messageBox` dialog to stderr.
- `Minecraft.isWindowActive()` returns true (virtual focus), so the game does not pause or throttle for lost focus.

Use `tools/guard/guard` around every hidden launch; see `tools/src/hidden-client.ts`. `./gradlew offlineMixinProbe` (part of `check`) checks the mixin targets.

The macOS parts (Accessory policy, menu bar hint, NSWindow checks, the critical frame timer) run only on macOS (`IS_MAC` in `HiddenMode.kt`). On Linux the same GLFW hints apply and the limiter sleeps with `parkNanos`. The guard is a macOS tool. The client test on the server host ran under `cage`, a headless Wayland compositor, without the guard (`../RUNBOOK.md`).

`runClient` has an explicit absolute working directory of `~/lamo-run`. Loom's runDir setting alone treats absolute paths as relative; the task override prevents runtime files from being written under the mounted source folder.
