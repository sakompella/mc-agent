# mcsdk

The SDK your programs import to play: observations, input, chat, events, notes to the main conversation and model calls. It is plumbing only; it says nothing on how to play.

```ts
import { mcsdk } from "mcsdk";
```

`mcsdk` is one frozen object: `core` is the plumbing, `bot` the actions that say what happened and the steps that run several of them, built on `core`, `waitFor` and `reflex` are the two supplied helpers, `ai` holds the model calls `generate`, `decide` and `fork`, and `log` writes to the run's trace.

## `mcsdk.bot` at a glance

`bot` is built on `core`: each call looks before it acts and says what a frame showed after. Await a step, then its `after` ("`mcsdk.bot`" below has the rest).

- `bot.mine({ maxMs? })` holds attack on what the crosshair meets until it meets something else, then waits for the drop to show in the inventory.
- `bot.walk({ forward, strafe, gait?, jump?, until?, maxMs })` holds move keys until `until` holds, `maxMs` passes or the feet stop moving (`blocked`).
- `bot.hold("attack" | "use" | moveKeys, { until?, maxMs })` holds any one input the same way.
- `bot.equip(name)` selects the hotbar slot holding `name`, moving the stack there from the inventory first if need be.
- `bot.eat(name, { maxMs? })` equips `name` and holds use until hunger rises or the stack shrinks.
- `bot.craft({ grid, count? })` lays `grid` in the crafting grid and takes the result; `no-result` if it made nothing.
- `bot.findSlots(name)`, `bot.moveItem({ from, to, count? })` and `bot.quickMove(slot)` find an item's slots, move a stack between slots, and shift-click one, on the open menu.
- `bot.move`, `bot.look`, `bot.aim`, `bot.interact` and `bot.gui.click` are `core`'s, with an `after` that says what changed.

```ts
const { core, bot } = mcsdk;

await core.takeControl();

const mined = await bot.mine({ maxMs: 8000 }); // first Result: Ok once the keys are up, or Err and nothing was sent
if (mined.isErr()) throw new Error(`${mined.error.kind}: ${mined.error.message}`); // NoTarget: nothing in reach under the crosshair

const after = await mined.value.after; // second Result: Ok once a frame shows the outcome
if (after.isErr()) throw new Error(after.error.kind);

console.log(after.value.endedBy, after.value.changed); // until { hotbar: [{ slot: 0, item: "oak_log", from: 0, to: 1 }], inventory: [...], crosshair: {...}, health: null, ... } (every key is there)
```

`endedBy` says why it stopped ("Steps"). "Costs and limits" below says what a step costs and leaves undone; `/work/code/mine.ts` runs this and prints the state too.

## Overview

Each process (each `bun run`) takes control itself with `core.takeControl()`, and its control ends when the process ends. An `observe` after an awaited input returns a frame that shows it, so no sleep is needed between the input and the observation (`observe`, below). A frame that looks unchanged after an input means the input changed nothing you can see: a `move` that reports `blocked`, a `look` whose `turn` is 0, a view straight down a narrow shaft, or a file your own program did not rewrite. `/work/docs` starts with this README and `HARNESS.md` (turns, bash and messages). `/work/code` starts with the example programs below, a `package.json` and a `tsconfig.json`; run a program from `/work` with `bun run code/FILE` and check types with `tsc` in `/work/code`. The types, with their doc comments, are in `/node_modules/mcsdk/src/public.ts`.

What a program can know without looking at a frame:

| what | from | when |
|---|---|---|
| health, hunger, armor, air, XP level | `core.observe()`'s `hud`; `hud.changed` events | null while a menu hides the HUD |
| the hotbar's nine stacks and the selected slot | `observe()`'s `hotbar`; `hotbar.changed` events | while the hotbar is drawn; null while a menu is open or the HUD is hidden |
| stacks in each slot, the stack on the cursor | `observe()`'s `slots` and `carried` | only while an inventory, container or crafting screen is open; `[]` and `null` in the game world |
| the open screen, its kind and title | `observe()`'s `screen`; `screen.changed` events | always |
| where the camera points | `observe()`'s `camera` | null when the client shows no world |
| where the feet are within their block | `observe()`'s `inBlock` | null without a player |
| how far a move or a held button moved the player | `moved` in what the result's `settled` of `move` and `interact({ hold })` resolves to | when the client reports it |
| whether a move moved the player at all | `blocked` in what the result's `settled` of `move` resolves to, beside `moved` | a move that held a walking key and ran its whole duration, when `moved` is there |
| how far a look or an aim turned | `turn` in the result of `look` and `aim` | when the client reports it |
| a drop in health | `core.events.on(["damage"], handler)` | derived from `hud.changed` |
| a change in a hotbar slot's count, such as a mined block that dropped or a placed one that left the hand | `core.events.on(["hotbar.slot"], handler)` | derived from `hotbar.changed` |
| deaths, chat, notes, control changes | `core.events.on`, `events.read`, `/work/events.jsonl` | every event after the call (see "Events") |
| what an action changed on screen: hotbar counts, HUD values, the screen, an open menu's stacks, the crosshair target | `changed` in the `after` of a `mcsdk.bot` action | once a frame shows the input |
| what ended a `mcsdk.bot` step: its condition, its time limit, a blocked walk, a guard (damage, air, another screen, death), or a craft with no result | `endedBy` in the step's `after` | once the step ended |
| a condition over events and observations, or a timeout | `mcsdk.waitFor` | |
| status effects, the whole inventory, the sky's time of day and weather | `observe()`'s `effects`, `inventory`, `sky`, `weather` | the inventory always, as its screen (E) shows it at any moment; effects and sky while they are drawn; null from an older client |
| all of it a player sees now, in one call, as an object and as a few lines of text | `core.state()` | always; the main conversation gets the same text after each bash result (see "State") |
| the block under the crosshair and its distance, a height grid, entity boxes | `observe({ reads })`'s `crosshair`, `heightGrid`, `entities` | in a run that has them on, as every run does unless its spec says otherwise; asking for one that is off is `ReadOff`, whose message names those on. `itemNames` adds item names to the dropped items in `entities` (see "Observation") and is on only when the spec names it |
| the block and fluid surfaces in view, with the turn to each | `observe({ reads: ["visibleSurfaces"] })`'s `visibleSurfaces` | only in a run whose spec names it |
| the action cues the frame draws: a crack on the block under the crosshair, the attack indicator, full-screen overlays, an open furnace's flame and arrow, action bar and title text | `observe({ reads: ["screenCues"] })`'s `screenCues` | only in a run whose spec names it |
| the caption rows the game's subtitles draw, with the arrow beside each | `observe({ reads: ["subtitles"] })`'s `subtitles`; `subtitles.changed` events | only in a run whose spec names it |

Examples, each run from `/work` with `bun run code/FILE`:

- `main.ts` writes one log line.
- `status.ts` prints the open screen, the HUD and the camera, and an open menu's stacks.
- `inventory.ts` takes control, opens the inventory, prints its stacks and closes it.
- `walk-until.ts [SECONDS]` takes control and walks forward until health drops, another screen opens or the seconds pass.
- `hold-until.ts attack|use MS` or `move [forward|back] [left|right] MS` takes control and holds the button or move keys until health or air falls, another screen opens or the time passes; it ends the hold at once and prints which came first and the hold's `moved`.
- `alert.ts KIND...` notes each event of the kinds named (`damage`, `chat`, `death`, `screen.changed`, `hud.changed`, `control.granted`, `control.lost`) to the main conversation, one line each; run it with `async: true`.
- `watch-damage.ts` notes each drop in health to the main conversation with its time; run it with `async: true`.

## Libraries

These are vendored beside the SDK in `/node_modules`, read-only, and code imports them by name. Nothing can be installed in the container.

- `better-result` 3.0.1: the SDK's result type (`import { Result } from "better-result"`).
- `sharp` 0.35.5: image decoding, encoding and pixel work on libvips (`import sharp from "sharp"`).

## Programs and executions

A program is a `.ts` file run with `bun run` from bash. Each process that uses the SDK is one execution: its connection to the broker (`/run/broker.sock`, or `MCSDK_BROKER`) opens at its first call and the execution ends when the process ends. Any number of programs run at once, each its own execution; they share the game, and one of them at a time holds control ("Control").

To keep a program running beside others, such as a watcher, start it with bash's `async: true`: the call answers `running, id N` at once, the program's output goes to `/work/.bash/N.log`, its end arrives as the message `bash N ended`, and `kill PID` from bash stops it (`pkill -f PATTERN` also matches the bash command that runs it). A restart of the sandbox environment kills every program; start them again.

When the SDK is first imported it tells the broker, as a claim kept for people reading the trace, which bash command started it (`MCSDK_PARENT`) and the program's path and source as they were then.

## Results

Every call returns a promise of a better-result `Result`: an `Ok` with its `value`, or an `Err` with its `error`. `isOk()`, `isErr()` and `status` (`"ok"` or `"error"`) tell them apart; `map`, `andThen`, `match`, `unwrap` and `Result.gen` are better-result's own. An expected failure is an `Err`; a call throws only for a bug in the SDK or a broker that speaks another protocol. `console.log(result)` prints `Ok(value)` or `Err(error)`, and `JSON.stringify` gives `{ status, value }` or `{ status, error }`.

A game action (`move`, `look`, `aim`, `interact`, `gui.click`, `say`, `stop`) resolves with `Applied`, `{ command, appliedAt, ended?, turn? }`: the input went out and the client applied it, and a hold (`move`, `interact({ hold })`) with `Held`, `Applied` and its `settled`. No `core` result says anything about the game's response to the input but a hold's `moved` and a move's `blocked`; a `bot` action's `after` is the porcelain that does: it says what a frame showed of it (`mcsdk.bot`). `appliedAt` is milliseconds on the broker's clock. `ended` says how a hold ended: `duration`, `replaced` by a newer hold, or `stopped`. `turn` is under `look` and `aim`; `moved` is in a hold's `settled`, and `blocked` in a move's.

A plumbing `error` is a `PlumbingError` with a `kind` and the `phase` it failed in:

| kind | phase | when |
|---|---|---|
| `BadArgument` | validation | an argument is out of its range; `field` names it |
| `ReadOff` | validation | `observe` asked for a helper read this run has off; reads are set when the run starts, and `message` names the reads that are on |
| `NoControl` | ownership | this execution does not hold control, or its socket may not make the request (a fork's); `message` says each process takes control itself |
| `Preempted` | ownership | another program took control from this one; `by` and `at` say who and when. Thrown by default, see Control |
| `StaleCommand` | ownership | the broker refused the input as older than its fence |
| `StaleScreen` | application | the screen a `gui.click` was chosen on is gone |
| `ScreenNotClickable` | application | the open screen takes no click there: only item menus take clicks, the death screen none. Do not retry it |
| `Busy` | dispatch | the input could not be sent in time, a rate limit was reached, or this execution exceeded the refusal rate limit. An input the client refused carries a `reason`: `expired` (its deadline passed before the client could apply it) or `unsupported` (the client cannot take it); a rate limit has none |
| `ClientGone` | dispatch | the game client or the broker does not answer |
| `ApplicationUnknown` | application | the input may or may not have been applied; `command` names it |
| `Cancelled` | ownership | another execution took control (`preempted`) or this one lost it (`control-lost`) |

Each execution may be refused 32 times in a fixed 1000 ms window; refusals of the protocol and failed game actions count alike. The next request in that window is `Busy`, and the broker disconnects the execution and releases its control. The SDK does not reconnect: every later call is `ClientGone`. Other executions are unaffected.

## Events

The broker keeps the run's events in one journal. Each event has a sequence number `seq` and a UTC `time` from when the broker recorded it. The broker polls the client's chat and screen every 250 ms without fetching a frame, so a screen or HUD state that comes and goes between polls may not appear; a failed poll leaves the last screen and HUD unchanged. Chat already in the client when the run started is not replayed.

| kind | fields |
|---|---|
| `chat` | `sender`, or null for a line from the server; `own`, true for the player's own; `text` |
| `chat.gap` | `lost`, the number of chat messages dropped before they were read, or null after a client restart |
| `subtitles.changed` | `rows`, every caption row the game draws now, each `{ text, cue }` with `cue` `left` (the game drew `<`), `right` (`>`) or null; `[]` when it draws none. Only in a run whose spec names `subtitles` |
| `subtitles.gap` | `lost`, the number of caption changes dropped before they were read, or null after a client restart |
| `screen.changed` | `screen`: `{ id, kind, title }`, or null when unreported |
| `hud.changed` | `hud`, or null when not shown |
| `hotbar.changed` | `from` and `to`, the hotbar before and after (`observe()`'s `hotbar`), each null when not drawn |
| `death` | none. The runtime presses `respawn` about a second later |
| `control.granted` | `execution`, which now holds control; also when a pause ends and the holder gets it back |
| `control.lost` | `execution`; `reason`: `preempted`, `ended` (the holder let go or ended, or the run is over) or `paused` (a model rate limit is waited out) |
| `note` | `execution`, `program` (its path, or null) and `text` of a `notify` |
| `message` | `from`, `to` (your own name, or `all`) and `text` of a teammate's `message`; only in a run with a team |
| `gap` | `from` and `to`, an inclusive range of events no longer kept |

The journal keeps the newest 1024 events. A read from before them gets a `gap` first: its `seq` is the last dropped sequence and its `time` the oldest kept event's. Every event, also those no longer kept, is a line of `/work/events.jsonl`, appended as the journal grows, up to 16 MiB; `tail -f` and `grep` work on it.

- `events.on(kinds, handler)` runs `handler` for each event of `kinds` (one kind or an array) that comes after the call, one at a time and in order: each waits for the handler before it to settle. Besides the journal's kinds it takes `damage`, `{ kind: "damage", from, to, seq, time }`: a `hud.changed` that shows lower health than the HUD showed before, with its `seq` and `time`; a HUD that is not shown in between does not reset it. It also takes `hotbar.slot`, `{ kind: "hotbar.slot", slot, item, from, to, seq, time }`: a `hotbar.changed` in which the count of `item` in hotbar `slot` (0 to 8) went `from` one number `to` another, 0 when the item is not there, compared with the hotbar last drawn, so a menu opened in between does not reset it; a slot whose item changed gives one for the item that left and one for the one that came. It returns `{ stop, ended }`. `stop()` ends it at once: no handler starts after it. `ended` resolves when it ends, `Ok` once stopped or `Err` with the plumbing error that ended it; it rejects with what a handler threw.
- `events.read({ cursor, waitMs? })` returns `{ cursor, events }`, the events after `cursor`, the last sequence read, starting at 0. A null cursor returns the head cursor with no events and no wait; one past the head is `BadArgument`. `waitMs`, an integer from 0 (the default) to 5000, is how long to wait when no newer event is there. A read removes nothing.
- `events.stream({ cursor? })` is an async generator of the events from `cursor` (0 by default) as outcomes; it stops after a plumbing error.

## `mcsdk.bot`

`bot` has `move`, `look`, `aim`, `interact` and `gui.click`, which take the arguments of `core`'s, `observe()`, and the steps ("Steps" below). Each action observes, sends `core`'s action, and resolves with `core`'s result (a hold's with its `settled`) plus `after`, a promise that never rejects: an `Ok` once a frame shows the input (after a move or a held button, once its `settled` resolved, where the player came to rest) with `{ frame, state, changed, moved, blocked }`: every field is always there, `null` (or `[]` for a list) where it has no value. A failed observation before the input is the action's `Err`, and nothing is sent.

- `frame` is the id of that frame, which `ai.generate` takes as an image; `state` is what it shows a player, the `FairState` of `core.state()` with every helper read the run has on, except `chat`, which is empty (chat is in the events).
- `changed` has every key, always. It holds what differs from the frame before the input, each as `{ from, to }`, or `null` when it did not change or a frame does not show it (the lists `hotbar`, `durability`, `slots` and `inventory` are `[]` then): `health`, `hunger`, `armor`, `air` and `xpLevel` while the HUD is shown; `hotbar`, a list of `{ slot, item, from, to }` as `hotbar.slot` events give them, `durability`, a list of `{ slot, item, from, to }` for an item that stayed in its slot while its bar moved (null where no bar is drawn), and `selected` while the hotbar is drawn; `screen`, `{ kind, title }` or null, when another screen opened; `slots`, a list of `{ group, index, from, to }`, and `carried` while the same menu stays open; `inventory`, a list like `slots` over `observe()`'s `inventory`; `crosshair`, the read's value, when the run has it on. A mined log gives `hotbar: [{ slot: 0, item: "oak_log", from: 0, to: 1 }]`, an `inventory` entry from null to `{ name: "oak_log", count: 1 }`, and `crosshair` from the log to `{ kind: "nothing" }`.
- `moved` and `blocked` are those of the hold's `settled`, `null` when the action is no move or hold, the client did not report `moved`, or (for `blocked`) the move did not hold a key for its whole duration.

`after` starts once the action resolves, so an input sent before it resolves can show in its frame. The two observations cost time: for the speed of the bare input, call `core`. `bot.observe()` resolves with `{ frame, state }`.

### Steps

The steps run several `core` inputs each and use nothing `core` does not give: what they read is what `observe` gives, and what they send is `core`'s actions. Each resolves, like a hold, once its last input is applied and its keys are up, with `StepResult`: the first input's `Applied`, with `ended` that of its last, and `after`, which resolves with `StepAfter`, an action's `after` with `changed` since the frame before the step's first input, `endedBy`, what ended it, and `dropped`, the names of the dropped items `mine` saw (`[]` for every other step). A step refused before it sent anything is an `Err` of a `PlumbingError` or a `BotRefusal`: `NoItem` (with `item`) when the inventory holds no stack of the name, or too few for a craft; `WrongScreen` (with `screen`) when the open screen is not one the step works from; `NoTarget` when nothing within reach is under the crosshair, or the run has the crosshair read off. A plumbing error after the first input makes `after` that error. A call that does not fit the step (positional arguments where it takes an object, a missing `maxMs`, a field it does not have) is refused as `BadArgument`, whose `field` names the problem and whose `message` ends with the call as it is written, such as `bot.walk({ forward?: -1 | 0 | 1, ..., maxMs: number, ... }), for example bot.walk({ forward: 1, maxMs: 2000 })`.

Each step is guarded: it looks at a frame every 100 ms while it holds keys, and between its clicks, and ends early when health falls, air falls (no air shown being full), another screen opens than one the step opened or closed itself, or the death screen is up. `endedBy` is then `damage`, `air`, `screen` or `death`; `guards: { damage: false }` (and so on) turns one off. A held step stops its keys at once with `core.stop()`. Otherwise `endedBy` is `until` (the step's condition held), `limit` (`maxMs` passed), `blocked` (a walk's feet kept their place within their block, `inBlock`, for 600 ms in at least four different frames), `done` (a run of clicks and keys went through) or `no-result` (a craft's grid showed no result).

- `hold(action, { until?, maxMs, guards? })` holds `attack`, `use` or move keys (`{ forward?, strafe?, gait?, jump? }`, `forward` and `strafe` being 0 unless given) until `until` holds, a guard fires or `maxMs` (a positive safe integer) pass, chaining `core` holds beyond the 10 000 ms of a button and the 30 000 of a move. `until` gets `{ state, changed }` of each frame it looks at, `changed` since the frame before the step: `({ changed }) => changed.hotbar.some((count) => count.to > count.from)` ends it when a hotbar count rises, `({ changed }) => changed.crosshair !== null` when the crosshair changes.
- `mine({ maxMs?, pickupMs?, guards? })` holds attack from the game screen while the crosshair meets a target within reach (`NoTarget` if it does not), until the crosshair names another block or nothing or the target leaves reach (its distance in whole blocks changing within reach does not end it), then waits up to `pickupMs` (1500 by default, 0 not at all) for the inventory to change before `after` resolves. `after.dropped` lists the dropped items its frames showed, by name when the run has the `itemNames` read. `maxMs` is 10 000 by default.
- `walk({ forward?, strafe?, gait?, jump?, until?, maxMs, guards? })`, for example `walk({ forward: 1, maxMs: 2000 })`, holds the move keys as `hold` does (`forward` and `strafe` are 0 unless given), and also ends `blocked`; `after`'s `blocked` is true then and false otherwise, and its `moved` is the sum of the chained holds' `moved`.
- `equip(name, { guards? })`, from the game screen, presses the hotbar key of the slot holding `name`, the selected slot first; a stack only in the `inventory` group is moved with clicks: it opens the inventory, picks the stack up, places it in the first empty hotbar slot or else the selected one (the stack there going back where the moved one was), closes it and presses that slot's key.
- `eat(name, { maxMs?, guards? })` equips `name` unless it is selected, then holds use until hunger rises or the selected stack of `name` shrinks. `maxMs` is 3000 by default. The SDK knows no foods: `name` is the caller's.

The menu steps click slots by `{ group, index }` as `observe` reports them, on the open screen's `screen.id`, and work from an inventory, container or crafting screen with nothing on the cursor (`carried`); `BadArgument` names a slot or count they cannot use.

- `findSlots(name)` resolves with the slots holding `name`: the open menu's `slots`, or with no menu open the player's own `inventory`.
- `moveItem({ from, to, count?, guards? })` moves `count` of `from`'s stack (all of it by default) to `to`. A whole stack is picked up with a left click and placed with another: onto an empty slot, merged onto a stack of its item, or swapped with another item's stack; what is left on the cursor then goes back to `from`. Part of a stack goes only onto an empty slot or one of its item: a right click picks up half (rounded up) when `count` is no more than that, a left click the whole stack otherwise, and one right click on `to` places each item, or one left click places all that was picked up; the rest goes back to `from`.
- `quickMove(slot, { guards? })` shift-clicks `slot`, and the game moves its stack across.
- `craft({ grid, count?, guards? })` lays a pattern in the crafting grid and takes the result. `grid` is up to three rows of up to three item ids (`oak_log`, as `observe` names them) or null, laid from the grid's top left, row by row, with `count` (1 by default) of each named item per cell, so a shift-click on the result takes `count` crafts. A pattern of at most two rows and two columns uses the inventory's 2x2 grid: from the game screen the step opens the inventory and closes it again; a larger one needs an open crafting table (`WrongScreen` otherwise), which stays open. The grid must be empty. For each name it picks up a stack of the item, right-clicks one onto each cell that names it (`count` times) and puts the rest back. If no frame shows a result within a second of the grid being laid (the server fills the result slot), it shift-clicks each grid stack back out and ends `no-result`. The SDK knows no recipes: the pattern is the caller's, such as `[["oak_log"]]` or `[["oak_planks", "oak_planks"], ["oak_planks", "oak_planks"]]`.

### Costs and limits

- Observations: an action observes before it sends and once after a frame shows the input, each as slow as the client's next frame (up to 500 ms). A held step looks at a frame every 100 ms for its guards and `until`, and once after its keys are up. The bare input's speed is `core`'s.
- `mine` ends at the first look after the crosshair names another block or nothing, or the target is out of reach, so attack is held up to 100 ms past the break. It then waits, up to `pickupMs` (1500 ms by default), for a frame whose inventory differs, so a block that drops nothing, or a drop that does not reach the player, costs the whole wait and `changed.inventory` is `[]`; `pickupMs: 0` skips it. A next block with the same id reads as the same crosshair, so `mine` keeps digging until the id differs, the block is out of reach or `maxMs`.
- Against the game simulator, whose block breaks in 1600 ms, `mine` through its `after` took 1807 ms on average (8 runs, 1729 to 1906), 0.2 s over the break; a `core` observe, a 1700 ms attack hold and an observe took 1791 ms, a 2000 ms hold 2094 ms. A step costs about what a hold of the right length does; the real game's break times and frame latency are not measured here.
- Any fall in health ends a step `damage`, a hit while it attacks a mob included, unless `guards: { damage: false }`; the other guards are above.
- A step does not plan a route or turn toward anything: `walk` holds keys in the direction given, `mine` hits what the crosshair already meets and `blocked` is only 600 ms of the feet staying in their block. It does not walk to a drop that fell away, pick an item up, choose a tool, know a recipe or food, or repeat itself.
- Each step call (`hold`, `mine`, `walk`, `equip`, `eat`, `findSlots`, `moveItem`, `quickMove`, `craft`) writes a `bot.STEP` line to the run's trace with its `endedBy`, or the `refused` error's kind (and a `Busy`'s `reason`), so a run's bot use can be counted (`docs/LIVE_TESTS.md`, "Code metrics"). `core` calls and `bot.move`, `bot.look`, `bot.aim`, `bot.interact` and `bot.gui.click` write none.

## `mcsdk.waitFor`

`waitFor(predicate, { timeoutMs })` resolves with `{ held: true }` when the predicate holds before `timeoutMs` (a nonnegative safe integer) and `{ held: false }` when time runs out, and adds no game outcome. The predicate gets `{ kind: "event", event }` for each event after the call and `{ kind: "observation", observation }` every 250 ms, and may return a boolean or a promise of one. Its exceptions propagate to the caller. The timeout interrupts no running observation or predicate, but a result after the deadline does not count as held.

## Control

Only the execution holding control may send game actions; the others' are `NoControl`. It is the one that took control last with `core.takeControl()`; nothing holds it until a program takes it. Losing control, to another taker, by `core.releaseControl()` or by the holder ending, ends the holder's input in flight and releases its keys. `say`, `notify`, `message`, observations, events, model calls and logs need no control.

A program that held control and lost it to another program's `takeControl()` is preempted. Its next game action is refused as `Preempted`, with `by` (the program or execution that took control), `at` (when, an ISO time) and a `message`, until it takes control again or lets go with `releaseControl()`. By default the SDK then throws an `Error` with that message, so the program ends with a nonzero exit code and the message in its output; a background program whose actions were all refused no longer runs on unnoticed. With `takeControl({ onPreempted: "return" })` the call resolves with the `Err` instead, for a program that handles it. `NoControl` stays for a program that never held control or let go itself.

While the run is paused for a model rate limit, no execution holds control: the holder's input in flight ends, its keys are released, its game actions are `NoControl`, and control comes back to it when the pause ends.

- `takeControl({ onPreempted? })` makes this execution the holder and resolves with `{ held }` once the old holder's input in flight is refused and its keys are released. `held` is false only while the run is paused. `onPreempted` says what happens when another program takes control from this one: `"throw"` (the default) or `"return"`.
- `releaseControl()` lets go of control if this execution holds it, and resolves with `{ held: false }`.
- `control.status()` resolves with `{ held }`.

## `mcsdk.core`

### `observe({ reads?, pixels? })`

The newest frame and what the client showed with it. The frame shows every input the client applied before the call, the release of the keys of a hold that resolved, and, once a hold's `settled` resolved, where the player came to rest: until the client serves the first frame captured after all of these, `observe` waits for it, up to 500 ms, so code needs no sleep between an input and the observation of its effect. A sleep before `observe` only delays it. A refused input (an `Err` result) changed nothing, whatever the next frame shows.

- `frame`, the frame's id, `width` and `height`, its size in pixels, and `png`, its bytes in base64: the full source frame, 854x480 at the default window size. `png` is null in a run with frames off (below). `capturedAt` is its UTC time.
- `screen`: `{ id, kind, title }`, the open screen. `id` numbers it and changes whenever another screen opens, the game world included. `kind` is `game`, `inventory`, `container`, `crafting`, `chat`, `death`, `disconnect`, `menu` or `other`.
- `hud`: health, hunger, armor, air and XP level, or null while the HUD is not shown.
- `hotbar`: `{ slots, selected }`, the hotbar as drawn: nine slots left to right, each `{ name, count, durability }` or null when empty, and the selected slot, 0 to 8. `name` is the item's game id without the `minecraft:` namespace (`oak_log`), the same as in `slots`; `durability`, from 0 to 1 in the bar's 13 steps, is null unless the item's durability bar is drawn. Null while it is not drawn: a menu is open, the HUD is hidden, in spectator mode, or the client does not report it. The rest of the inventory is in `inventory`.
- `slots` and `carried`: on an open inventory, container or crafting screen, its visible slots and the stack on the mouse cursor; elsewhere `[]` and `null`. A slot is `{ group, index, item }`, `item` being `{ name, count }` or null when empty; `name` is the item's game id without the `minecraft:` namespace (`oak_log`). `group` names the part of the menu, the same in every menu: `hotbar` (0 to 8) and `inventory` (0 to 26, row by row) for the player's own inventory, `armor` (0 feet to 3 head), `offhand`, `crafting` (a crafting grid, row by row), `result` (a result slot), and `container` for any other container (a chest, a furnace), each counted in that container's own order.
- `camera`: where the frame's camera pointed, `{ pitch, yaw }` in degrees to a tenth, with the signs of `look`: pitch from -90 (straight up) to 90 (straight down), yaw from -180 up to but not including 180, 0 facing south, 90 west, -90 east and -180 north; `aim` takes the same angles. Null when the client shows no world.
- `inBlock`: where the player's feet were within their block, `{ x, y, z }`, each coordinate mod 1 to a hundredth, 0 to 0.99. Null without a player.
- `effects`: the status effects whose icons are drawn, each `{ name, level }`, `level` 1 for I; null while the HUD is hidden or a screen other than the inventory covers it.
- `inventory`: the player's own occupied slots, `{ group, index, item }` with `group` `hotbar`, `inventory`, `armor` or `offhand` as in `slots`, on any screen: the inventory screen (key E) shows them at any moment, so they are given without opening it.
- `sky` and `weather`: the part of the day the sky shows, `day`, `dusk`, `night` or `dawn`, and `clear`, `rain` or `thunder`; null where the player cannot see the sky (a screen covers the world, the Nether, the End, underground or under a roof).
- `pixels`, with `pixels: true`: the frame decoded by the broker, `{ width, height, rgba }`, `rgba` a `Uint8Array` of 4 bytes per pixel (red, green, blue, alpha), row by row from the top left. A frame the broker cannot decode is `ClientGone`.
- `heightGrid`, `crosshair` and `entities`, the helper reads `reads` names. Each is on unless the run's spec turned it off, which nothing inside the run can change; asking for one that is off is `ReadOff`. A read that was not requested, or is not available for that frame, is null: an observation always has `heightGrid`, `crosshair`, `entities`, `visibleSurfaces`, `screenCues`, `subtitles` and `coordinates`. A dropped item of `entities` has `item`, null without the `itemNames` read. `heightGrid` has `turn`, `rows` and optional `names`: five rows (2 left of the centre to 2 right) of cells ahead, 5 unless the run's spec asks for up to 10 (`agent.height_grid.ahead`; the rays still stop at 12 blocks), and with `from: 0` (a run whose spec sets `agent.height_grid.own_column`, off until its fairness review) a leading cell per row for the player's own column and those beside it, `?` when the frame does not show that ground, even while the player stands on it (`mod/README.md`, "Height grid" for the cell forms); `crosshair` is `{ kind: "nothing" }` or `{ kind: "target", name, blocks, inReach }`, `inReach` whether it is within the player's interaction range (null from an older client); `entities` is a largest-first array of `{ kind, box: { left, top, right, bottom }, item, blocks, name }` in source-frame pixels, as far as the frame draws them, each box at least 8 pixels on its smaller side. `kind` is the entity's game id (`zombie`, `cow`) and `blocks` its distance in whole blocks up to 12, else null. A dropped item (`kind` `item`) also has `item`, the game id of its item (`oak_log`, `raw_iron`), only in a run whose spec names `itemNames` (it waits for its own fairness review) and `observe` asks for `itemNames` beside `entities`, and only when its box is at least 12 pixels on its smaller side and it is lit; otherwise it is a plain `item`. The name is the item's ordinary name, never the stack's own name, count or components. A pickup is still confirmed by the inventory, not by the `item` leaving view. Another player (`kind` `player`) has `name`, its profile name as the game's name tag shows it (1 to 16 letters, digits and underscores), within 64 blocks and on every run with `entities`; it is null for every other entity, a mob with a custom name included.
- `coordinates`, on only in a run whose spec has `agent.coordinates` (ADR-0030 keeps the position out otherwise): `{ x, y, z }`, the feet in blocks to a tenth, `x` and `z` counted from the world spawn the run starts at, so the start reads about `0, y, 0`, and `y` the world's height. It is null with no player. The `State:` lines say it as `at 12.3 64.0 -3.0 (x y z from the start)`.
- `visibleSurfaces`, on only in a run whose spec names it (it waits for its own fairness review): a most-cells-first array of at most 16 `{ name, box, cells, turn, blocks }`, the block and fluid surfaces the frame shows legibly. The client casts one ray through each cell of a 32 by 18 grid over the screen; a cell names the first surface drawn there when it is lit, its chunk is drawn and one block of it spans at least 8 source pixels, and same-name cells that touch side by side form a patch. `box` (source-frame pixels) spans the patch's cells, `cells` counts them out of 576, so a sparse patch has a box much larger than its cells; `turn` is the `look` that puts the patch's middle cell under the crosshair, in whole degrees; `blocks` is that cell's distance in whole blocks up to 12, else null. Cells under the HUD or a hand, sky, entities, dark or far faces name nothing. Nothing behind the first surface is named, so buried ore stays unknown until it is exposed and seen.
- `screenCues`, on only in a run whose spec names it (it waits for its own fairness review): what the frame draws as an action cue, each field null (`overlays` empty) while it is not drawn. `crack` is the stage, 0 to 9, of the crack overlay on the block under the crosshair, and it is null when a full-screen overlay covers the view. `attack` is `{ where, eighths }`, how full the attack indicator's bar is, 0 to 8, drawn `crosshair` or `hotbar` by the game's attack indicator option; it is null with the indicator off, hidden, or not drawn (the game draws it only while the attack is charging, and the crosshair's full sword icon is not reported). `overlays` lists the full-screen effects drawn: `fire`, `water`, `powderSnow` (from a tenth of its full frost), `inWall` and `portal`. `furnace` is `{ flame, arrow }`, each 1 to 8 eighths of what the open furnace, smoker or blast furnace screen draws and null while that part is not drawn; the whole field is null on any other screen, so a furnace elsewhere shows nothing, and it is the only cue given while a screen is open (the world cues need the world or chat on screen). `actionBar`, `title` and `subtitle` are the texts on the screen, one line each, at most 120 characters, cut as chat is. A cue is what the frame shows, not a claim that an input caused it. Nothing here is a coordinate, a health value, a timer or a cooldown number.
- `subtitles`, on only in a run whose spec names it (it waits for its own fairness review): the caption rows the game's own subtitle overlay draws, `{ text, cue }`, bottom row first, as of the newest quarter-second poll; `[]` when it draws none, null before the first poll. A run with the read has the client's subtitle option turned on, the same with frames on and off. The text is what the overlay shows, the cue the arrow it draws: `left` for `<`, `right` for `>`, null for a sound ahead, which the game draws no arrow for. Rows are given only while the game draws the overlay, which with the HUD hidden (F1) it does not, bar over an inventory-like screen. Nothing says where a sound is, what made it or how far; a caption for a sound behind a wall is there because the caption is on screen. A caption that stays up is one row, however often its sound repeats.

To show a frame to the main loop, write its PNG to a file and `read` it: `await Bun.write("/work/frame.png", Buffer.from(observation.png ?? "", "base64"))`. `read` shows PNG, JPEG, GIF and WebP files as images. On a route with a tight request limit the model gets a JPEG copy of a PNG (smaller, text and counts still legible); the file stays as written.

A run's spec may turn frames off (`agent.frames: false`); `/work/docs/HARNESS.md` says so when it does. Then no image reaches agent code or a model: an observation has the frame's id, size, time and every text read, and `png` null; `pixels: true` is `BadArgument`, also through `send`; `ai.generate` and `ai.decide` with any `images` are `BadArgument`; and `read` refuses a file that is an image by its content, whatever its name.

### State

`core.state()` answers what the newest frame shows a player, `{ state, text }`, with no control needed. `state` is a `FairState`: `screen`, `hud`, `effects`, `hotbar`, `inventory`, `camera`, `inBlock` and `coordinates` as `observe` gives them; `crosshair`, what the crosshair meets within the player's reach (the game's interaction range, where it outlines a block and an attack or use lands), `{ kind: "target", name, blocks }` or `{ kind: "nothing" }`; `entities`, each `{ kind, item, blocks, name, side, size }` (`item`, `blocks` and `name` as `entities` gives them, null for no name or no distance; the text names the nearest four as `zombie 4 left, cow 8 ahead, item (oak_log) 3 ahead, player (lamo_e5) 12 right`, a distance rounded to whole blocks up to 3 and then to the nearest even number, so a mob that moves a little does not change it), `side` `left`, `ahead` or `right` by where its box sits across the frame and `size` `small`, `medium` or `large` by how much of the frame's height it covers, a rough distance; `ground`, the height grid as a short text: on a grid with the own column its cell (`feet ?` where the frame does not show it), the cells straight ahead, and the fluids and drops of 3 blocks or more beside them (the full grid, names included, is `observe`'s `heightGrid`); `surfaces`, each `{ name, side, level, size, blocks }`, `side` and `level` (`high`, `middle`, `low`) by where its box sits across and down the frame, `size` by its share of the grid's cells (`large` from a tenth, `medium` from a fiftieth); `cues`, the screen cues as `observe` gives them; `sky` and `weather`; and `chat`, the newest three chat lines. `crosshair`, `entities`, `surfaces`, `ground` and `cues` are null in a run that has their helper read off, and any field is null where the client does not report it. `text` is the same in a few lines, at most 600 characters. Nothing in it is a coordinate (unless the run's spec has `agent.coordinates`), a biome, a light level or anything else only the debug screen or the server knows.

### Input

A hold is a move or a held button. One hold runs at a time: a newer hold replaces the running one. The broker renews a hold in leases, so if the program dies its keys are released within one lease. A pulse (a look, a click, a key) resolves when the client applied it, not when a frame shows its effect; `observe` waits for that frame. A hold resolves in two stages: at its keys' release, and again, through its `settled`, once the player is at rest.

- `move({ forward, strafe, gait?, jump?, durationMs })` holds keys for `durationMs` (1 to 30 000). `forward` and `strafe` are -1, 0 or 1 (back or forward, left or right). `gait` is `walk` (the default), `sprint` (needs `forward` 1) or `sneak`. It resolves at the keys' release with `Held`: `Applied`'s fields and `settled`, a promise of a `Result` of `{ moved?, blocked? }`, with `moved`, how far the player's feet moved from the client tick that applied the move until the player was at rest after its keys were released (one second at most): `{ dx, dy, dz }` in blocks to a tenth, `dx` east, `dy` up, `dz` south (so with `camera.yaw` 0, walking forward is `dz` > 0). `moved` is absent when the client did not report it. `blocked` sits beside it: on a move with `forward` or `strafe` not 0 that ran its whole duration (`ended` is `duration`) and has `moved`, it is `true` when the feet's horizontal displacement, `hypot(dx, dz)`, was under 0.1 block (that is, `dx` and `dz` both 0 to a tenth), so the player did not move: a wall, a shaft or a boat was in the way. It is `false` otherwise, and absent on a move with no walking key, a replaced or stopped one and a held button. A hold of a few tens of milliseconds moves under 0.1 block even in the open. `settled` never rejects, so one left unawaited costs nothing, and `Held` is no thenable: `await move(...)` gives it, `await held.settled` the displacement. A move that runs its course resolves a little before its keys are due up, so a move sent on that answer takes over at the release tick with the keys down throughout: `await`ed moves one after another walk without a stop. A move issued while one runs, or right after one resolved, replaces it at the tick the new one starts, and the rest of the slide belongs to the new one's `moved`; the older `settled` resolves then. After `await move(...)`, `observe` shows a frame from after the release; after `await held.settled`, one from after the slide. Movement outside any move, such as a push or a fall more than a second after one, is in no `moved`, and summed displacements gather each one's rounding. `inBlock` corrects both: the whole blocks of the summed displacements plus the change of `inBlock` between two observations give where the player went, to a hundredth, while the sum stays within half a block of it.
- `look({ yaw, pitch })` turns the camera by relative degrees, yaw -180 to 180 (positive turns right), pitch -90 to 90 (positive looks down). It resolves with `turn`, the turn it made, `{ yaw, pitch }` to a hundredth: the client stops pitch at straight up and straight down, so a turn past either is less than asked. `turn` is absent from a client whose mod predates it, which then says nothing of how far the camera turned. For an absolute direction, use `aim`.
- `aim({ yaw, pitch })` points the camera at an absolute direction, in the units and signs of `observe()`'s `camera`: yaw any finite angle, wrapped to -180 up to but not including 180 (so 200 is -160 and 180 is -180; 0 faces south, 90 west), pitch -90 (straight up) to 90 (straight down), which is refused outside that range as `BadArgument` at `pitch`. The client works out the turn at the tick it applies the aim, from where the camera points then, yaw the shorter way round, so the camera lands on the target even if something turned it after the program last observed; `aim(before.camera)` points it back where it was. It resolves like `look`, with `turn`, the turn it made. A client whose mod predates `aim` refuses it with `BadArgument` (field `input`) saying so; `look` still works there.
- `interact(input)` takes `{ click: "attack" | "use" }`, a button clicked once; `{ hold: "attack" | "use", durationMs }`, a button held for 1 to 10 000 ms, a hold that resolves like a move, with `settled`; or `{ key }`, one key pressed: `inventory`, `close-screen`, `drop`, `respawn` or `hotbar-1` to `hotbar-9`.
- `gui.click({ target, button?, shift?, screen })` clicks the open screen as a mouse does. `target` is a slot, `{ group, index }`, or a point, `{ x, y }` in fractions 0 to 1 of the frame from its top left. `button` is `left` (the default) or `right`; `shift` holds shift for the click. `screen` is the `screen.id` of the observation the click was chosen on: if another screen is open by then, the click is `StaleScreen` and lands nowhere. A click the open screen does not take is `ScreenNotClickable`, and a slot it does not show is `BadArgument` at `target`.
- `stop()` ends this execution's hold and turn, refuses its input still in flight, and resolves when the keys are released.

### Chat and notes

- `say(text)` sends one chat message as the player: 1 to 256 characters, not blank, no control characters or section sign. Chat has no command or tool of its own: code calls `say`.
- `message(to, text)` sends `text` (1 to 1000 characters, not blank) to the teammate named `to`, or to every other player on the team with `"all"`, in a run that has a team (the harness doc says if yours does). The teammate's main conversation gets `Message from YOU: text`, and their events a `message`. It resolves with `{ sent: true, to }`. `to` must be on the team's roster and not yourself; a run with no team, or another name, is `BadArgument` at `to`. You can send 10 messages in any 60 seconds, counted apart from notes; one more is `Busy`. A fork's programs cannot message (`NoControl`).
- `notify(text)` puts `text` (1 to 1000 characters, not blank) into the main conversation as the message `Note from PROGRAM: text`, PROGRAM being the program's path, with the time it was sent in front like every message. It resolves with `{ seq }`, the note's place in the events, where it is a `note`. The run takes at most 10 notes in any 60 seconds, from all its programs together; one more is `Busy` and goes nowhere. A fork's programs cannot notify (`NoControl`).

### `send(request)`

`send(request)` sends one request of any kind the broker takes, `{ kind, ...args }`, and resolves with the broker's answer as it is: `Ok` with its result, or `Err` with its refusal, `{ code, message, field?, reason? }`. A game action's result is its outcome as JSON, `{ ok, value }` or `{ ok, error }`, and an observation's pixels stay base64. `BrokerRequests` in `src/public.ts` lists every kind with its arguments and result. The broker checks a sent request as it checks every other.

## `mcsdk.reflex.run`

`reflex.run({ instruction, model?, maxMs, signal? })` follows the instruction with repeated `ai.decide` calls on alias `model` (by default `decision`, which must take decisions) and this execution's control: each decision chooses a held walking direction, a jump, a relative look or a stop, and the drive stays held while the next waits. Decisions start at most twice a second, with no retries. It resolves with `{ ended: "handed-back", reason }` (a non-game screen, `not-movement` or `ask-main`), `{ ended: "expired" }` after `maxMs` (a nonnegative safe integer) or `{ ended: "cancelled" }` by `signal` or by lost control (when the program took control with `onPreempted: "return"`; by default a preempted program ends with the error instead); plumbing and model failures are errors. It stops its input before it resolves and never takes or gives up control.

## AI calls

`model` names an alias of the run's model table, not an upstream model id: by default `haiku`, `sonnet` and `opus` (the Claude 5.5 models) and `main`, also Opus; `/work/docs/HARNESS.md` lists the run's. Model calls need no control.

- `ai.generate({ model, prompt, images?, schema? })` is one clean-context model call. It returns text, or with `schema` JSON of type `AiJson` that fits it, which callers narrow before reading fields. The route constrains the output to the schema and the broker checks the answer against it again. The schema's root is an object schema; every object schema lists all its properties in `required` (a value that may be missing is `anyOf` with `{ "type": "null" }`) and leaves `additionalProperties` out or false; `type: ["object", "null"]` counts as an object schema. Of the combining keywords only `anyOf` is allowed. A schema that breaks these rules is `BadArgument` naming the part, before any model is asked. Bounds such as `minimum` or `maxItems` are checked on the answer: one outside them is `ModelError`. No schema-builder package is installed.
- `ai.decide({ model, prompt, images?, choices })` returns `{ choice, probabilities }`. `choices` maps choice ids to their descriptions, and the result keeps those ids in its types.
- `ai.fork({ task, tools?, schema? })` asks a separate conversation, forked from the main conversation's latest committed entry, and resolves with its final answer: text, or JSON that fits `schema` (the rules of `generate`'s, with every object closed). An answer that does not fit, or is longer than 48 000 characters as JSON, is a tool error naming where, and the fork answers again; after three answers not taken, or a fork that ends without answering, the call is `ModelError`. The fork has the main conversation's tools and tool policy: `read`, `write`, `edit` and `bash`, with only those in `tools` enabled when it is given (an unknown name is `BadArgument`), and `fork_answer`. Disabled tools stay listed and return `ToolDisabled`. Each fork runs in a container of its own on the same `/work`, with its own processes and `/tmp`; its socket refuses `control.take`, `control.release`, `say`, `notify` and `message`. Ending the fork or its caller kills its container. Nothing of the fork goes back into the main conversation.

`images` is up to 8 images, each a frame id from `core.observe` or `{ path }`, a PNG or JPEG file below `/work` (relative to it or absolute). The broker keeps the last 128 distinct frame ids observed in the run, in the order first observed, whatever their size or age; an id never observed, from another run or dropped since is `UnknownFrame`. Frame ids are opaque. A file must be a regular file of at most 3 MiB, reached through no symlink, and a PNG or JPEG by its first bytes. The broker never takes image URLs or bytes. A PNG goes to a model as a JPEG copy on a route with a tight request limit, as `read` shows it, and the frame or file stays as it was. A run with frames off refuses any `images` as `BadArgument` before it looks at them.

Errors are `{ kind, message }`, `kind` one of `BadArgument`, `UnknownAlias`, `UnknownFrame`, `BadImage`, `SpendCap`, `Busy`, `ModelError`, `ClientGone` and `Cancelled`. `BadImage` carries a `reason`: `outside-workspace`, `symlink` (the file or a directory on its way), `missing`, `not-a-file`, `not-an-image`, `too-large` or `unreadable`. A refused image stops the call before any model is asked.

## `mcsdk.log`

`log.info(event, fields?)`, `log.warn` and `log.error` write one line to the run's trace, which the run viewer shows under the execution, and resolve with `{ span }`. `event` matches `[a-z][a-z0-9_.-]{0,63}`; `fields` has at most 32 keys of at most 64 characters, with string, finite number, boolean or null values, and `level` is reserved. Errors are `BadArgument`, `Quota`, `TraceFailed`, `Busy`, `ClientGone` and `Cancelled`. Logs share the run's quota of 10 000 records and 50 MB with the runtime's own trace lines. Nothing in the sandbox reads the trace back.

## The `papercut` command

`papercut SUMMARY --expected TEXT --happened TEXT [--reproduce TEXT]`, on the sandbox's `PATH`, files a report for the user about something in the SDK or the harness that got in the way: a confusing interface, a missing affordance, a suspected bug. The summary is 1 to 500 characters, `--expected` and `--happened` 1 to 4000, `--reproduce` at most 8000. `papercut -h` prints its usage. It prints `recorded`, exits 2 on bad usage and 1 when the report is refused. The broker stamps the report with the run and the execution and keeps it outside the workspace; reports cannot be read back. It is not part of `mcsdk`.

## The `message` command

`message NAME|all TEXT...`, on the sandbox's `PATH`, sends TEXT to the teammate NAME or to every other player on the team: the same request as `core.message`. It prints `sent to NAME` and exits 1 when the message is refused (printing why) and 2 on bad usage. `message --roster` prints the team, one player name per line, with `(you)` after your own name. `message -h` prints its usage. It is not part of `mcsdk`.

## Outside the sandbox

The launcher mounts the run's copy of this directory read-only at `/node_modules/mcsdk`, over one read-only bundle of the libraries the runs share, installed on the host with `bun install --frozen-lockfile` in `mcsdk/`; the run's manifest lists every package in it (`versions.sdkLibraries`) and names it by its sha256 (`versions.sdkLibrariesSha256`). Each run's workspace starts with a copy of this README at `/work/docs/README.md`. The broker's own dependencies are installed in `sandbox/` (`sandbox/README.md`).
