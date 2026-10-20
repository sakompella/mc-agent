# 0019. Instinct chooses a decision model by latency, quality and cost

- Status: accepted
- Date: 2026-10-10
- Approved by: the user, 2026-10-20

## Context

Cruise needs frequent decisions while the held drive keeps running. No model is required forever. Offline accuracy, live movement, latency and paid cost can point in different directions.

## Decision

Cruise's instinct uses whichever decision model gives the best trade-off of latency, decision quality and cost. This is a choice based on evidence, not a strict model requirement. The current default is pinned Decider v1.2, `perplexity/pplx-decider-v1.2-20261016`; Mercury Decide is the backup.

A production switch needs offline screening and paired live runs under ADR-0017. Paid spend stays within campaign caps and is logged per request. Decision models may use OpenRouter; Claude and GPT calls use their own endpoints under ADR-0007. A Sonnet-only setup remains available, and stand-ins may test the harness without claiming evidence about a decision model's play.

The capability and information limits are ADR-0030. Every model's actions use the same input control path.

## Options as of 2026-10-20

These results screen candidates; they do not substitute for paired live runs. HTTP concurrency and local timing boundaries differ.

| Option | Evidence and role today |
|---|---|
| Pinned Decider v1.2 | Current default. 125/144 acceptable `instinct_v1` actions in each stored run; p50/p95 0.48/0.60 s in the stored concurrency-10 HTTP run. |
| Mercury Decide | Backup. 127/144 and 125/144; p50/p95 0.42/0.54 s in the stored HTTP run. |
| d1-ultra | 124/144, with four added hazard-forward errors. Best measured perception in this comparison, hostile AUROC 0.982 and hazard 96/96 with no false alarms. About 4x Decider's input-token price; p50/p95 0.67/1.33 s. Not yet a replacement. |
| Decider Flash v1.2 | Cheap and fast, about half Decider's price and 320 ms p50, but weak moves: 63.2 to 64.6% on instinct questions; its six jump choices were hazards. |
| Local small models | Not viable now. Qwen3-VL-2B and decider-2b-vision each got 38/144 and took 7 to 11 s per frame on the CPU host. The DINOv2 probe was fast but failed its hazard gate, 74/96, and is not a movement policy. |
| Mercury 2 / 2.5 / 3 chat | Text-only on OpenRouter when checked 2026-10-19; image requests returned HTTP 404. Not visual instinct candidates. Mercury Decide is a different service. |

## Evidence

`eval/DECISION_MODELS.md`, `eval/results/2026-10-19-local-policy-exp1.md` and `.audit/ticket-program/reports/local-policy-exp1.md`.
