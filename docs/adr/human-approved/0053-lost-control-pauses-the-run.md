# 0053. A lost control session pauses the run; only a long outage fails it

- Status: accepted
- Date: 2026-11-29
- Approved by: Aditya, 2026-11-29 ("yes for all"), with the 120 s total; written by the lease-pause worker on his "act on this and go" (2026-11-29) for the improvement review's resumable lease (root-causes issue #3, #257)

## Context

The broker holds the bridge's control session by a lease it renews every 300 ms (ADR-0013). Before this decision a lost lease ended the run as an infrastructure failure, and the broker never took control again. On 2026-11-21/22 that failed 24 runs, 145 minutes of play, mostly because one renewal answer came back a little after the lease expired, through a slow tunnel or a loaded machine. The lease has two jobs: it releases held keys when the broker dies, and it decided whether the run lives. The first job does not need the second. A lapsed lease still releases every key and revokes queued input, and the mod's `hold_ms` deadlines and 3 s watchdog release keys on their own.

## Decision

- **A loss pauses the run.** When the control session is lost, the run is paused as a rate limit pauses it (ADR-0042): input is held back, so the holder's input in flight ends and its keys are released, and its game actions are `NoControl` (ADR-0044). Conversations wait, and play time and bash timeouts stand still. The evaluator freezes the server.
- **The broker takes control back.** It tries at once, then after 250, 500, 1000 and then every 2000 ms. A try first reads the bridge's control status, and takes a new session only if the bridge holds none or still holds the lost one. If another sender holds the bridge, its acquire wins, and the run fails. The new session has a new generation, so nothing sent under the lost session can apply under it. Once control is back, the pause ends.
- **A bounded total.** The outages of a run may last 120 s together, recorded in the manifest's limits. Past that, the run fails as a `control-lost` infrastructure failure, as before. So does a loss whose lease worker itself failed, since no session could be kept again.
- **Recorded.** Each outage writes `control-lost`, then `control-regained` or `control-give-up`, to the run's pause events file (`records/rate-limits.jsonl`), and `control.lost` and `control.regained` to its trace. The run's availability is computed from these lines.
- A loss after game input closed for the post-run turn is only noted, as before.

## Consequences

- A slow renewal costs a pause of about a second, not the run. Only a bridge that does not come back within the limit, or one another sender took, fails a run.
- The lease length stays the safety bound on how long a dead broker's keys stay down. It no longer decides whether a run lives.
- A program sees an outage as a pause: `control.lost` with reason `paused`, then `control.granted` when control is back.
