# mcsdk

The SDK agent-written programs import inside the sandbox (`docs/PROGRAMMING_AGENT.md`, ADR-0042). It talks only to the broker, on `/run/broker.sock`, as the execution named by `MCSDK_TOKEN`. The launcher mounts this directory read-only at `/node_modules/mcsdk` and at `/docs`.

```ts
import { mcsdk } from "mcsdk";
```

`mcsdk` is one frozen object. Its only member is `core`, the plumbing.

## Results

Every call returns a promise of `{ ok: true, value }` or `{ ok: false, error }`. An expected failure is a value; a call throws only for a bug in the SDK or a broker that speaks another protocol.

A game action (`move`, `look`, `say`, `stop`) resolves with `Applied`, `{ command, appliedAt, ended? }`: the input went out and the client applied it. `appliedAt` is milliseconds on the broker's clock. `ended` says how a move's hold ended: `duration`, `replaced` by a newer move, or `stopped`. No result says anything about the game's response to the input.

`error` is a `PlumbingError` with a `kind` and the `phase` it failed in:

| kind | phase | when |
|---|---|---|
| `BadArgument` | validation | an argument is out of its range; `field` names it |
| `ReadOff` | validation | `observe` asked for a helper read this run has off |
| `NoControl` | ownership | this execution does not hold control |
| `StaleCommand` | ownership | the broker refused the input as older than its fence |
| `StaleScreen` | application | the screen the input was chosen on is gone |
| `Busy` | dispatch | the input could not be sent in time |
| `ClientGone` | dispatch | the game client or the broker does not answer |
| `ApplicationUnknown` | application | the input may or may not have been applied; `command` names it |
| `Cancelled` | ownership | another execution took control (`preempted`) or this one lost it (`control-lost`) |

## `mcsdk.core`

- `observe({ reads? })` returns the newest frame (`frame`, its name, and `png`, its bytes in base64), `capturedAt` (UTC), the open `screen` (`kind`, `title`) and the `hud` (health, hunger, armor, air, XP level). `reads` names helper reads (`heightGrid`, `crosshair`, `entities`); every one is off in the base environment.
- `move({ forward, strafe, gait?, jump?, durationMs })` holds keys for `durationMs` (1 to 10 000) and resolves when the hold ends. `forward` and `strafe` are -1, 0 or 1 (back or forward, left or right). `gait` is `walk` (the default), `sprint` (needs `forward` 1) or `sneak`. A newer move replaces the running one. The broker renews the hold in leases, so the keys are released within one lease if the program dies.
- `look({ yaw, pitch })` turns the camera by relative degrees, yaw -180 to 180 (positive turns right), pitch -90 to 90 (positive looks down), and resolves when the client applied the turn.
- `say(text)` sends one chat message as the player: 1 to 256 characters, not blank, no control characters or section sign.
- `stop()` ends this execution's hold and turn, refuses its input still in flight, and resolves when the keys are released.
