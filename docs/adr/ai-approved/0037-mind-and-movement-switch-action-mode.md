# 0037. The mind and movement can switch the action mode; movement looks in on cruise

- Status: accepted
- Date: 2026-10-18
- Approved by: Agent, 2026-10-18, for issue #13 (not yet approved by the user). The review cadence of 5 s and running the review beside instinct's call are defaults the user may change.

## Context

ADR-0021 puts a mind over two action modes, and ADR-0022 says the harness adds no rule about when to switch. Until now nothing changed the mode after the first boot. Movement is the careful-mode layer, yet issue #13 asks both layers to switch both ways. A movement controller that only runs in careful can leave careful (it can say `cruise`) but cannot ask for careful while cruise drives, because it makes no request then.

## Decision

- **One reducer event orders every switch.** `switch` comes from the mind's `mode` tool and `movement-switch` from movement's answer. `control.actionMode` stays the one value; nothing copies it. A switch to the mode in force changes nothing.
- **A switch is a revoke.** With an instruction standing, the game screen shown and the GUI controller not owning the input, a switch moves the fence and ends both input slots as `cancelled (mode)`, as a new instruction does. Going to careful, the held drive's keys let go at once and its lease is not renewed. Going to cruise, the running bounded move ends and instinct starts from released; no initial drive is invented. The instruction stands whole (text, revision, end time, anchor, pending news) and the owner stays movement. While the GUI controller owns the input a switch only sets the mode, and the new mode's path follows the instruction when the game screen returns. A switch starts the failure streak again, since the streak counted the other path's calls.
- **Stale requests are refused by identity, not by abort.** Every request of instinct, movement or its review that started before a switch is refused when it returns: the fence moved, and the mode recorded when it started no longer matches. This holds after a switch back too. The shell asks those calls to abort, as a hint to save cost, and never the GUI controller's call.
- **The mind's tool.** `mode` (`cruise` or `careful`) is an async tool that touches the game. Its reply says the mode now in force and that the instruction stands, or that the mode already was in force. The mind learns the mode otherwise from the status line of every notice and the compaction summary (ADR-0035). The `move` tool, the `mode` tool and that line describe the layers in one wording, kept in `describe.ts`.
- **Movement switches from careful by an answer.** `{"action":"cruise","why":"..."}` hands the instruction to instinct. It passes the same gate as every reply. The mind gets a notice (not urgent, with the picture): movement switched, its why, the instruction stands, and the mode line.
- **Movement looks in during cruise.** While cruise follows an instruction on the game screen, movement gets a review request at most once per `reviewMinIntervalMs` (default 5000 ms), counted from the later of the last review's start, the instruction's start and the switch to cruise. The request is careful's (same model and `--movement`, same picture and packet text) under its own system text with two answers: `keep`, or `take-over` with a why, which asks for careful. It cannot propose input and holds no motor grant. Its basis is movement's path under cruise; a switch answer is admitted only if that basis is still current (acting mode, safety revision, fence, instruction revision, owner, action mode), so the mind wins over a review that started before its own switch, a new instruction or a stop.
- **The review runs beside instinct's call**, in its own inflight slot and call handle. Instinct's launch does not wait for a review and a review does not wait for instinct's call, so instinct's updates cannot starve it and it does not slow instinct. The GUI controller waits for every call, the review included. Instinct's paid calls stay one at a time.
- **A failed review changes nothing.** It is recorded (`calls.jsonl`, `events.jsonl`) and counts toward no failure streak, no backoff and no notice to the mind. A `keep` only frees the slot.
- **A review is told the damage since the last review, once, and consumes no other news** (#27). Instinct clears the news at every launch, so a review that read instinct's pending damage would almost never see it, and one that only carried it would repeat it. The instruction keeps a second record of the same health drops, `pendingReviewDamage`, that only a review's start clears; the review's request shows it as the line careful's request already uses. The mind's direct actions still reach neither the review nor instinct. Careful movement's request and instinct's request stay as they were.
- **Nothing triggers a switch except these.** No switch on damage, failure, a hand-back, budget or time (ADR-0022). The run's `--mode` is still the starting mode, and `manifest.json` records it as `action_mode` whatever happens later.

## Consequences

- After a switch the new mode's path waits until the old path's unresolved call settles, because one call of instinct or movement is out at a time. A real call that was asked to abort returns quickly; one that cannot be cancelled holds the new path back until it returns, even after the 8 s limit has given up on it.
- A review costs one more movement-model call per 5 s of cruise. With the default Sonnet it counts against the endpoint's rate limit.
- A request that is refused after a switch is recorded with its reason (`stale-basis` or `wrong-mode`) like any refused reply.

## Evidence

`agent-ts/test/mode-switch.test.ts` (reducer events, simulated sessions switching each way while moving, and a Hegel property over both starting modes, the three sources of a switch, latencies, failures and a stand-in that ignores abort), `agent-ts/test/adapters.test.ts`, `docs/CONTROL_CONTRACT.md` rule 6.
