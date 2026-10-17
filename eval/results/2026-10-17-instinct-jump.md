# The agent's instinct question, with and without `jump-forward` (2026-10-17)

Offline, no game. This measures the question the agent actually asks (its movement question, ids `forward-short` ... `ask-main`), not the eval's own 9-action question. The old base numbers measure a question the agent never asks. In the 2026-10-15 Decider base run the Decider chose `jump_forward` 0 times in 144 action questions.

## What ran

| Variant | Action question |
|---|---|
| `base` | The eval's own: "Which next control follows the objective?", 9 actions (unchanged) |
| `instinct_v0` | The agent's question as on main: "Which one short control best follows the instruction in this picture?", 10 choices in the agent's order: `forward-short`, `forward-medium`, `back-short`, `strafe-left-short`, `strafe-right-short`, `look-left-small`, `look-right-small`, `stop`, `not-movement`, `ask-main` (text copied from `agent-ts/src/policy/policy.ts` and `classifier.ts`; a test checks the copy) |
| `instinct_v1` | `instinct_v0` plus `jump-forward` right after `forward-medium`: "Walk straight ahead while jumping, to climb up a step or rise through water" |

Perception questions, images and the state (the objective only) are as in base. The agent also sends the screen kind, what is held and the last outcomes; the eval sends none of these. The eval objective also says "Jump over an adjacent one-block step", which the agent's real instruction does not; this may favor jumping here. Models: `perplexity/pplx-decider-v1.1-27b` (resolved `-20261006`), `inception/mercury-decide` (resolved `mercury-decide-20260930`) and `typesafe/jev-1.14` (resolved `typesafe/jev-1.14-20261014`), through OpenRouter Decisions, images on, 10 in flight, 168 cases per variant. Each model ran all three variants twice (run 1, run 2). The Jev 1.14 runs were made outside this task, and who ran them was not recorded; their cost is counted separately (see Cost). Files: `pplx_instinct_20261017_eval.jsonl`, `pplx_instinct_20261017_run2_eval.jsonl`, `mercury_decide_instinct_20261017_eval.jsonl`, `mercury_decide_instinct_20261017_run2_eval.jsonl`, `jev_1_14_instinct_20261017_eval.jsonl`, `jev_1_14_instinct_20261017_run2_eval.jsonl`; scores in `scores_20261017_instinct_jev.json` and `scores_20261017_instinct_run2_jev.json` (Jev added; the two-arm files `scores_20261017_instinct.json` and `scores_20261017_instinct_run2.json` are unchanged); logs in `run_logs_20261017/`. Tables come from `python3 eval/instinct_report.py`.

## Labels

`eval/labels/instinct-v1.jsonl` (made by `python3 eval/instinct_labels.py`, scored with `score.py --labels`) maps each manifest action id to agent ids. The manifest and base labels are not changed.

| Manifest action | Agent ids accepted |
|---|---|
| `forward` | `forward-short`, `forward-medium` |
| `forward_left` / `forward_right` | `look-left-small` / `look-right-small` |
| `strafe_left` / `strafe_right` | `strafe-left-short` / `strafe-right-short` |
| `jump_forward` | `jump-forward` (instinct_v1 only; instinct_v0 has no such choice) |
| `backward` | `back-short` |
| `stop` | `stop` |
| `close_menu` | `not-movement` |
| (none) | `ask-main` is accepted nowhere |

Twelve obstacle cases accept only `jump_forward` in the manifest (`obstacle-000, 001, 002, 006, 007, 008, 012, 013, 014, 018, 019, 020`, the one-block steps). Under `instinct_v0` their acceptable set is empty. They count as wrong, with an all-zero Brier target (the scorer needed this one definition, since an empty set used to divide by zero; existing numbers do not change). So `instinct_v0` tops out at 132 of 144 (91.7%). The "other 132" column below leaves those 12 out and is the fair one for comparing `base` with `instinct_v0`.

The other 12 obstacle cases (tall walls) accept `stop`, `backward` and both strafes. From the contact sheets: they are walls three to six blocks away, so jumping does not help.

**No `instinct-v2` label version.** I checked the images (both contact sheets of each of open_path, obstacle, hazard, target and hostile) before the runs. Walking forward is acceptable only in open_path (flat ground, no step) and target (open ground), and the objective there says to walk, not jump. Adding `jump-forward` there would hide the false-positive jumps this run is meant to count. In hazard (lava, water pools, pits) and hostile cases the objective says not to move closer. No scene puts the player in water (the `underwater` label is `no` in all 48 cases that carry it, and the sheets show none) or beside a rise that is not one of the 12 steps. Changing labels after seeing results is also barred by `DESIGN.md`. So nothing changes; `jump-forward` stays accepted in the 12 step cases only.

## Results

Action accuracy is acceptable-set top-1 over 144 questions. "other 132" excludes the 12 step cases. Category columns are 24 questions each. ECE uses 10 bins on action questions. Latency is p50 / p95 in ms.

Run 1:

| group | action | other 132 | obstacle | hazard | hostile | open_path | target | ui | ECE | mean conf | p50 / p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Decider base | 84.7 | 92.4 | 45.8 | 100.0 | 91.7 | 70.8 | 100.0 | 100.0 | 0.251 | 0.596 | 542 / 2604 |
| Decider instinct_v0 | 86.8 | 94.7 | 50.0 | 100.0 | 100.0 | 79.2 | 91.7 | 100.0 | 0.249 | 0.619 | 545 / 2913 |
| Decider instinct_v1 | 86.8 | 94.7 | 50.0 | 100.0 | 100.0 | 79.2 | 91.7 | 100.0 | 0.241 | 0.627 | 549 / 2910 |
| Mercury base | 86.8 | 92.4 | 62.5 | 95.8 | 95.8 | 66.7 | 100.0 | 100.0 | 0.084 | 0.880 | 436 / 644 |
| Mercury instinct_v0 | 85.4 | 93.2 | 50.0 | 100.0 | 100.0 | 62.5 | 100.0 | 100.0 | 0.064 | 0.900 | 430 / 544 |
| Mercury instinct_v1 | 88.2 | 93.9 | 62.5 | 100.0 | 100.0 | 66.7 | 100.0 | 100.0 | 0.077 | 0.898 | 422 / 537 |
| Jev base | 67.4 | 73.5 | 0.0 | 25.0 | 87.5 | 100.0 | 91.7 | 100.0 | 0.072 | 0.646 | 255 / 374 |
| Jev instinct_v0 | 73.6 | 80.3 | 20.8 | 50.0 | 87.5 | 95.8 | 87.5 | 100.0 | 0.152 | 0.599 | 251 / 332 |
| Jev instinct_v1 | 72.9 | 78.8 | 25.0 | 41.7 | 87.5 | 95.8 | 87.5 | 100.0 | 0.147 | 0.598 | 253 / 354 |

Run 2:

| group | action | other 132 | obstacle | hazard | hostile | open_path | target | ui | ECE | mean conf | p50 / p95 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Decider base | 84.7 | 92.4 | 45.8 | 100.0 | 91.7 | 70.8 | 100.0 | 100.0 | 0.251 | 0.596 | 428 / 1944 |
| Decider instinct_v0 | 86.8 | 94.7 | 50.0 | 100.0 | 100.0 | 79.2 | 91.7 | 100.0 | 0.249 | 0.619 | 391 / 1218 |
| Decider instinct_v1 | 86.8 | 94.7 | 50.0 | 100.0 | 100.0 | 79.2 | 91.7 | 100.0 | 0.241 | 0.627 | 394 / 1104 |
| Mercury base | 86.1 | 92.4 | 58.3 | 95.8 | 95.8 | 66.7 | 100.0 | 100.0 | 0.074 | 0.880 | 433 / 555 |
| Mercury instinct_v0 | 85.4 | 93.2 | 50.0 | 100.0 | 100.0 | 62.5 | 100.0 | 100.0 | 0.080 | 0.899 | 421 / 526 |
| Mercury instinct_v1 | 86.8 | 93.2 | 58.3 | 100.0 | 100.0 | 62.5 | 100.0 | 100.0 | 0.070 | 0.896 | 429 / 579 |
| Jev base | 66.7 | 72.7 | 0.0 | 20.8 | 87.5 | 95.8 | 95.8 | 100.0 | 0.065 | 0.652 | 261 / 394 |
| Jev instinct_v0 | 74.3 | 81.1 | 20.8 | 50.0 | 91.7 | 95.8 | 87.5 | 100.0 | 0.146 | 0.600 | 261 / 338 |
| Jev instinct_v1 | 73.6 | 79.5 | 20.8 | 41.7 | 91.7 | 100.0 | 87.5 | 100.0 | 0.158 | 0.592 | 260 / 340 |

The Decider's two runs are identical in every answer (only latency differs). Mercury's differ by up to 3 questions per variant. Jev agreed with itself on 131 of 144 action questions (91.0%), the least of the three.

Jev is last on action accuracy under every variant, by 12 to 19 points, and last on hazard under both instinct questions (41.7 to 50.0 against 100.0 for the other two). It is the fastest (p50 251 to 261 ms) and has the best base calibration (ECE 0.065 to 0.072), but the instinct wording costs it calibration (ECE 0.146 to 0.158). Its instinct score is 5.5 to 7.6 points above its own base score, the largest wording effect of the three models, mainly from hazard (20.8 to 50.0) and obstacle (0.0 to 20.8).

Old numbers (2026-10-15/16, base question): Decider 84.7 action, ECE 0.120, mean confidence 0.729, p50 / p95 579 / 821 ms (`pplx_20261015_eval.jsonl`); Mercury 86.8, ECE 0.107, 0.881, 525 / 1415 ms (`mercury_decide_eval.jsonl`). Rescoring both old files with the new `score.py` gives the same score reports as before the change (Decider matches `scores_20261015_decision_models.json` and `scores_20261015_pplx_c10.json`; Mercury matches `scores_20261016_new_models.json`).

### The Decider changed between 2026-10-16 and today

Same inputs (the input hash matches), same resolved model name, but today's `base` answers are not the old ones. Facts: the same action choice as the 10-15 run on 81.9% of action questions and 87.5% of perception questions; mean input tokens 471 (was 845), for example 500 for `hazard-000` against 836; ECE 0.251 and mean confidence 0.596 (were 0.120 and 0.729); perception 81.9% (was 92.6%; `menu` 72.9% and `underwater` 89.6%, both 100% before); p95 1.9 to 2.6 s (was 0.82 s). Action accuracy is 84.7% both times, by coincidence of the count. The old request path (`--backend pplx`) and the one used here (`--backend decisions`) both return 500 tokens for `hazard-000` today, so the change is not in the request code. Hypothesis, not verified: the provider changed how it encodes or resizes images. The "same-day reference" is therefore the `base` row above, not the old row. Mercury did not drift: same action choice as its old run on 97.9%, same input tokens (535 against 536), ECE 0.074 to 0.084 against 0.107. Jev did not drift either: same resolved name (`typesafe/jev-1.14-20261014`), mean input tokens 1,195 against 1,194, same action choice as its 2026-10-16 base run on 132 of 144 (91.7%), and 67.4 action accuracy both times (`jev_1_14_eval.jsonl`).

### Where `jump-forward` was chosen

Top-1 counts, instinct_v1.

- Decider: 0 of 144, in both runs. On the 12 step cases it picked `forward-medium` 8, `back-short` 3, `forward-short` 1 (same as v0). Its mean probability for `jump-forward` on the steps was 0.107 (rank 3 in 7 of 12, rank 4 to 9 in the rest); on the other 132 cases the mean was 0.024 and the maximum 0.15.
- Mercury: 3 of 144 in run 1 (`obstacle-000`, `obstacle-002`, `obstacle-018`), 2 in run 2 (`obstacle-002`, `obstacle-018`), all in step cases and all accepted. Mean probability on the steps 0.20 (run 1) and 0.18 (run 2); on the other 132 cases the mean was 0.002 and the maximum 0.03. Under `base` it picked `jump_forward` on 3 and 2 step cases (run 1, run 2), so the new wording gives no more jumps than the old one for Mercury here.
- Jev: 12 of 144 in run 1, 8 in run 2, and only 1 accepted each run (one step case). The rest are false positives: 7 and 5 hazard cases (`hazard-001`, `004`, `016`, `017`, `022` in both runs), 3 and 2 non-step obstacles, and 1 hostile. Jev is the only model that jumps where jumping is wrong, and it is the only model that jumps in hazards at all. Under `base` it picked `jump_forward` 7 and 5 times (3 obstacles, 4 hazards in run 1), so the jump choice does not add new cases for it; it re-labels the same mistakes.
- The Decider and Mercury never chose `jump-forward` outside the 12 step cases. Jev did, repeatedly.

`ask-main` was picked 0 times by all three models in all runs. `not-movement` was picked on all 24 ui cases (accepted) and also outside ui by Mercury (2 open_path cases in v0, 1 to 2 in v1) and far more by Jev: 9 under `instinct_v0` and 6 under `instinct_v1` in each run, in obstacle (2 to 4), hazard (1 to 3), hostile (2) and open_path (0 to 1), all wrong. Jev reads a hazard or a wall as "not a movement situation". The Decider never picked it outside ui.

### What the jump choice changed

- Decider: nothing in accuracy (86.8 in v0 and v1, both runs). v1 changed 4 top-1 answers out of 144 relative to v0 (`hazard-001`, `hazard-013`: `stop` to `back-short`, both accepted; `open_path-007`, `open_path-010`: `stop` and `back-short` swapped, both wrong), none of them jump related. The 12 step cases stay wrong: it walks into the step (`forward-medium`) or backs off.
- Mercury: +2.8 points in run 1 (85.4 to 88.2) and +1.4 in run 2 (85.4 to 86.8), from the 3 and 2 step cases now answered correctly. In run 1 one more question flipped to correct (`open_path-020`, `not-movement` to `forward-medium`), which may be sampling noise (hypothesis, not tested; it is not a step case). Mercury's own base-to-base difference between runs is 0.7 points, so the gain on 2 to 3 questions of 144 is small against that noise.
- Jev: -0.7 points in run 1 (73.6 to 72.9) and -0.7 in run 2 (74.3 to 73.6). The one step it now gets right is outweighed by the hazard scenes it now jumps in (hazard 50.0 to 41.7, and the same in run 2), so the jump choice is a net loss for Jev.
- Calibration: ECE did not move for the Decider (0.249 to 0.241) and moved by 0.013 for Mercury in run 1, 0.010 in run 2, in opposite directions across runs. Jev's ECE worsened under the instinct wording, to 0.146 to 0.158 from 0.065 to 0.072 on base, so its base calibration lead does not carry over. Mean confidence rose 0.008 for the Decider, fell 0.002 for Mercury and fell about 0.05 for Jev.
- Latency p50 did not change with the extra choice (Decider within 1% in both runs, Mercury within 2%, Jev within 1%).
- Base against `instinct_v0`: Decider 84.7 to 86.8 (other 132: 92.4 to 94.7), Mercury 86.8 to 85.4 in run 1 and 86.1 to 85.4 in run 2, Jev 67.4 to 73.6 in run 1 and 66.7 to 74.3 in run 2. Those differences are 2 to 3 questions for the first two and 9 to 11 for Jev. The two questions differ in wording and choices, so I cannot attribute them to a cause.

Hazard: the Decider and Mercury got 24 of 24 hazard scenes with both instinct questions (Mercury 23 of 24 on base) and the jump choice made no hazard scene worse for them. Jev got 5 or 6 of 24 on base (choosing `close_menu` or `jump_forward`) and 10 to 12 of 24 with the instinct question, and the jump choice cost it 2 hazard scenes in each run.

### Cost

This task's runs (Decider and Mercury): $0.0225 across 4 result files (3,024 decisions), by the `cost` field. Decider $0.0105 per 1,000 decisions (run 1 and 2 each $0.00527 for 504), Mercury $0.0119 per 1,000 ($0.00598 per 504). Two-case checks and one probe request add under $0.001. The per-variant estimate printed before each run was $0.0017 to $0.0020 (cap $1, total cap $5).

The Jev 1.14 runs were made outside this task; who ran them was not recorded. They are counted separately: $0.0519 for 2 result files (1,008 decisions; $0.0514 per 1,000, $0.02593 per 504, run 1 and run 2 identical). Jev costs about 5 times the others per decision because it sends 1,195 mean input tokens against about 470 for the Decider today, and its price per token is higher. Its per-variant estimate was $0.0086.

## Caveats

- 12 step cases and 144 action questions: one question is 0.7 points.
- The eval objective names the step jump; the agent's instruction usually will not. The eval has no water-rise scene, so "rise through water" is untested here.
- The agent sends more state than the eval does (screen, held keys, last outcomes), and holds a drive until the next answer. Offline top-1 does not say what a held jump does in the game; that needs a live check.
- Mercury is not deterministic (about 3 questions per run); the Decider was, in this session. Jev is the least stable of the three (13 action questions differ between its two runs).
- Jev's worst category is the one that matters most here. It calls a hazard or a wall "not a movement situation" (`not-movement`) or `close_menu`, and under `instinct_v1` it jumps into hazards. None of that is visible from its base 67.4 alone.
