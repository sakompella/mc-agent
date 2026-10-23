# 0037. The mind and movement can switch the action mode; movement looks in on cruise

- Status: accepted
- Date: 2026-10-18
- Approved by: the user, 2026-10-20

## Context

ADR-0021 puts a mind over two action modes, and ADR-0022 says the harness adds no rule about when to switch. Until now nothing changed the mode after the first boot. Movement is the careful-mode layer, yet issue #13 asks both layers to switch both ways. A movement controller that only runs in careful can leave careful (it can say `cruise`) but cannot ask for careful while cruise drives, because it makes no request then.

## Decision

- **One reducer event orders every switch.** `switch` comes from the mind's `mode` tool and `movement-switch` from movement's answer. `control.actionMode` stays the one value; nothing copies it. A switch to the mode in force changes nothing.
- **A switch is a revoke.** With an instruction standing, the game screen shown and the GUI controller not owning the input, a switch moves the fence and ends both input slots as `cancelled (mode)`, as a new instruction does. Going to careful, the held drive's keys let go at once and its lease is not renewed. Going to cruise, the running bounded move ends and instinct starts from released; no initial drive is invented. The instruction stands whole (text, revision, end time, anchor, pending news) and the owner stays movement. While the GUI controller owns the input a switch only sets the mode, and the new mode's path follows the instruction when the game screen returns. A switch starts the failure streak again, since the streak counted the other path's calls.
- **Stale requests are refused by identity, not by abort.** Every request of instinct, movement or its review that started before a switch is refused when it returns: the fence moved, and the mode recorded when it started no longer matches. This holds after a switch back too. The shell asks those calls to abort, as a hint to save cost, and never the GUI controller's call.
- **The mind's tool.** `mode` (`cruise` or `careful`) is an async tool that touches the game. Its reply says the mode now in force and that the instruction stands, or that the mode already was in force. The mind learns the mode otherwise from the status line of every notice and the compaction summary (ADR-0035). The `move` tool, the `mode` tool and that line describe the layers in one wording, kept in `describe.ts`.
- **Movement switches from careful by an answer.** `{"action":"cruise","why":"..."}` hands the instruction to instinct. It passes the same gate as every reply. The mind gets a notice (not urgent, with the picture): movement switched, its why, the instruction stands, and the mode line.
- **Movement looks in during cruise.** While cruise follows an instruction on the game screen, movement gets a review request at most once per `reviewMinIntervalMs` (default 5000 ms), counted from the later of the last review's start, the instruction's start and the switch to cruise. The request is careful's (same model and `--movement`, same picture and packet text) under its own system text with two answers: `keep`, or `take-over` with a why, which asks for careful. It cannot propose input and holds no motor grant. Its basis is movement's path under cruise; a switch answer is admitted only if that basis is still current (acting mode, safety revision, fence, instruction revision, owner, action mode), so the mind wins over a review that started before its own switch, a new instruction or a stop.
- **The review runs beside instinct's call**, in its own slot, so neither waits for the other; the GUI controller waits for both. Instinct's paid calls stay one at a time.
- **A failed review changes nothing.** It is recorded and counts toward no failure streak, backoff or notice. A `keep` only frees the slot.
- **Each review hears the health drops since the previous review**, once each. Instinct's requests and cadence stay unchanged, and the mind's direct actions reach neither. Damage never forces a switch; the review decides (ADR-0022).
- **Nothing triggers a switch except these.** No switch on damage, failure, a hand-back, budget or time (ADR-0022). `--mode` is the starting mode; `manifest.json` records it as `action_mode`.

## Consequences

- After a switch the new mode's path waits until the old path's unresolved call settles, since one call is out at a time.
- A review costs one more movement-model call per 5 s of cruise, against the endpoint's rate limit.
- A request refused after a switch is recorded with its reason (`stale-basis` or `wrong-mode`). The details are in `agent-ts/README.md` ("Switching", "Movement's review").

## Evidence

`agent-ts/test/mode-switch.test.ts` (reducer events, simulated sessions switching each way while moving, and a Hegel property over both starting modes, the three sources of a switch, latencies, failures and a stand-in that ignores abort), `agent-ts/test/adapters.test.ts`, `docs/CONTROL_CONTRACT.md` rule 6.
