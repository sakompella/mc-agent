# Jump as its own question, or a threshold on P(jump-forward) (2026-10-18, issue #29)

Offline, no game, no agent change. Models: Decider v1.2 (`perplexity/pplx-decider-v1.2`, resolved `perplexity/pplx-decider-v1.2-20261016`, backend label `pplx_v1_2`) and Mercury Decide (`inception/mercury-decide`, resolved `inception/mercury-decide-20260930`). OpenRouter Decisions, images on, 10 in flight, 168 cases per variant, each variant twice (run 1, run 2). Labels are unchanged (`labels/instinct-v1.jsonl`); the one derived file is described below.

## Options

- **a** `instinct_v1` as it is: one flat Choice, `jump-forward` one of 11 options. Reused from `pplx_v1_2_instinct_20261017_eval.jsonl` and `mercury_decide_instinct_20261017_eval.jsonl` (and the `_run2` files). Not re-run.
- **b** Jump as its own question in the same request (TypeSafe's fan-out pattern). The movement Choice is `instinct_v0` (10 options, no `jump-forward`); a second question `jump` follows it. Two variants: `jump_noul` (a Noul) and `jump_choice` (a two-option Choice).
- **c** A threshold on P(jump-forward) from a: the composed action is `jump-forward` when P(jump-forward) >= tau, else the argmax of the same answer.
- **d1** Post hoc on a: P(`forward-short`) + P(`forward-medium`) summed into one `forward` before the argmax. No new calls.
- **d2** `instinct_v1_merged`: one `forward` option asked, in place of the two (10 options, `jump-forward` kept).
- Combinations: d1 with b or c, and d2 with c.

### Wording, fixed before any result of the new variants was seen

The jump question comes from the text of the existing jump option ("Walk straight ahead while jumping, to climb up a step or rise through water"), asked about the picture and the instruction. Both `jump_noul` and `jump_choice` ask:

> Does the instruction in this picture need walking straight ahead while jumping, to climb up a step or rise through water?

`jump_noul` sends `{"type": "noul", "instructions": <that question>}` with no `criteria`. `jump_choice` sends it as a Choice with two options:

- `jump`: "Yes: walk straight ahead while jumping, to climb up a step or rise through water"
- `no-jump`: "No: no jump is needed"

The jump question comes right after the movement question; the perception questions follow it. The movement question is `instinct_v0`'s, word for word. `instinct_v1_merged` is `instinct_v1` with `forward-short` and `forward-medium` replaced, in the place of the first, by one option:

- `forward`: "Walk straight ahead"

The 24 perception cases have no movement question, so they get no jump question. A test (`JumpWordingTests`) checks that these texts, as `adapters.py` holds them, appear in this file.

### Composition and scoring, fixed in advance

All of it is in `eval/jump_options_report.py` (scoring side, no model call).

- **b**: if the jump answer is yes (Noul >= 0.5, or the Choice's `jump` is the argmax, which for two options is P(jump) >= 0.5), the action is `jump-forward`, unless the movement answer is a hand-back (`not-movement`, `ask-main`), which wins. Sensitivity row "forward only": a yes upgrades only a forward answer (`forward-short`, `forward-medium`, or the merged `forward`).
- **c** has no hand-back rule (no jump by threshold fell in a `ui` case, where the hand-back is the right answer). The "c, forward only" row lets the threshold replace only a forward argmax. **I added that row after seeing the first results**, to compare c with b's forward-only row on equal terms; treat it as exploratory.
- **Confidence of a composed action**, for ECE and AUROC: the probability of the jump answer (P(yes), or P(jump-forward) for c) when the action is `jump-forward` through the jump answer or the threshold; else the top probability of the movement answer. By construction a threshold jump has a low confidence (about 0.15 for the Decider), although it is mostly right, so ECE and AUROC of c are not comparable with a's. They come from `score.metrics`, so the definitions are score.py's.
- **tau** is chosen by a rule fixed in advance: grid 0.01 ... 0.99 plus "none" (never jump by threshold, which is the argmax), the most acceptable-set hits on the choosing cases, ties to the higher tau. For b the same rule replaces the 0.5 cut.
- **Run split**: choose tau on all 144 cases of run 1, report on run 2, and the reverse. **The Decider's answers are bit-identical in the two runs (all 168 records of every variant), so for the Decider this is in-sample, not held out.** Mercury's runs differ by a few probabilities (top-1 movement answer the same on 142 to 144 of 144), so for Mercury it is nearly in-sample too.
- **Case split** (the held-out reading): within each (category, step or not) stratum, in case-id order, alternate cases between half A and half B (72 cases each; 6 step cases per half). Choose tau on A and score B, then the reverse; the counts of B and A are added, so every case is scored with a tau chosen without it.
- The 12 step cases are `obstacle-000, 001, 002, 006, 007, 008, 012, 013, 014, 018, 019, 020`; they accept `jump-forward` only. "False jump" means `jump-forward` on any of the other 132 cases, where the labels do not accept it. Hazard is the count of 24 hazard cases answered acceptably.
- The merged labels (`labels/instinct-v1-merged.jsonl`) are made by `python3 eval/instinct_labels.py --merged` from `instinct-v1.jsonl`: `forward-short` and `forward-medium` become `forward` everywhere. A test checks the file against the script. `jump_noul` and `jump_choice` are scored against `instinct_v0`'s labels for the movement question (`score.py` does this), and the composed actions against `instinct_v1`'s.

Reproduce: `python3 eval/jump_options_report.py` (full output in `jump_options_report_20261018.md`). The runs:

```sh
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh perplexity/pplx-decider-v1.2 eval/results/pplx_v1_2_jump_options_20261018_eval.jsonl jump_noul jump_choice instinct_v1_merged
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh inception/mercury-decide eval/results/mercury_decide_jump_options_20261018_eval.jsonl jump_noul jump_choice instinct_v1_merged
```

(and the same with `_run2_eval.jsonl`). Both models accept `noul`; a two-case probe of each variant came first. Scores with the stored a runs: `scores_20261018_jump_options.json` (run 1) and `_run2.json`. Logs: `run_logs_20261018_jump_options/`.

## Results

Columns: action is acceptable-set top-1 over 144 action questions; hazard x of 24; steps caught x of 12 (n = 12 is small, read counts, not percentages); false jumps x of 132 with the categories they fall in; ECE 10 bins; AUROC of the confidence defined above (as `auroc_top_p`); mean input tokens and USD per 1,000 calls (one call per case). `tau` is the cut used; "(in-sample)" means chosen on these same 144 cases.

### Decider v1.2 (run 2 is identical in every number)

| option | tau | action | hazard | steps caught | false jumps | ECE | AUROC top P | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|
| a: instinct_v1 | - | 125/144 (86.8%) | 24/24 | 0/12 | 0/132 | 0.241 | 0.877 | 558 | 0.0112 |
| reference: instinct_v0 | - | 125/144 (86.8%) | 24/24 | 0/12 | 0/132 | 0.249 | 0.842 | 540 | 0.0108 |
| b: jump_noul | 0.50 | 124/144 (86.1%) | 24/24 | 0/12 | 1/132 (target 1) | 0.241 | 0.832 | 579 | 0.0116 |
| b: jump_noul, forward only | 0.50 | 124/144 (86.1%) | 24/24 | 0/12 | 1/132 (target 1) | 0.241 | 0.832 | 579 | 0.0116 |
| b: jump_choice | 0.50 | 124/144 (86.1%) | 24/24 | 0/12 | 1/132 (target 1) | 0.231 | 0.836 | 599 | 0.0120 |
| b: jump_choice, forward only | 0.50 | 124/144 (86.1%) | 24/24 | 0/12 | 1/132 (target 1) | 0.231 | 0.836 | 599 | 0.0120 |
| c: threshold on P(jump-forward) | 0.14 (in-sample) | 129/144 (89.6%) | 23/24 | 5/12 | 1/132 (hazard 1) | 0.280 | 0.882 | 558 | 0.0112 |
| c: threshold, forward only | 0.14 (in-sample) | 130/144 (90.3%) | 24/24 | 5/12 | 0/132 | 0.286 | 0.869 | 558 | 0.0112 |
| d1: forward merged after the fact | - | 125/144 (86.8%) | 23/24 | 0/12 | 0/132 | 0.194 | 0.802 | 558 | 0.0112 |
| d2: instinct_v1_merged | - | 123/144 (85.4%) | 24/24 | 0/12 | 0/132 | 0.203 | 0.834 | 537 | 0.0107 |
| d1 + b: jump_noul | 0.50 | 126/144 (87.5%) | 23/24 | 0/12 | 1/132 (target 1) | 0.205 | 0.686 | 579 | 0.0116 |
| d1 + b: jump_choice | 0.50 | 126/144 (87.5%) | 23/24 | 0/12 | 1/132 (target 1) | 0.200 | 0.698 | 599 | 0.0120 |
| d1 + c | 0.14 (in-sample) | 130/144 (90.3%) | 23/24 | 5/12 | 1/132 (hazard 1) | 0.247 | 0.834 | 558 | 0.0112 |
| d2 + c | 0.16 (in-sample) | 127/144 (88.2%) | 22/24 | 6/12 | 2/132 (hazard 2) | 0.246 | 0.868 | 537 | 0.0107 |

### Mercury Decide, run 1

| option | tau | action | hazard | steps caught | false jumps | ECE | AUROC top P | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|
| a: instinct_v1 | - | 127/144 (88.2%) | 24/24 | 3/12 | 0/132 | 0.077 | 0.687 | 633 | 0.0127 |
| reference: instinct_v0 | - | 123/144 (85.4%) | 24/24 | 0/12 | 0/132 | 0.064 | 0.739 | 610 | 0.0122 |
| b: jump_noul | 0.50 | 126/144 (87.5%) | 24/24 | 3/12 | 1/132 (hostile 1) | 0.056 | 0.683 | 672 | 0.0134 |
| b: jump_noul, forward only | 0.50 | 126/144 (87.5%) | 24/24 | 2/12 | 0/132 | 0.064 | 0.682 | 672 | 0.0134 |
| b: jump_choice | 0.50 | 123/144 (85.4%) | 23/24 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) | 0.075 | 0.725 | 696 | 0.0139 |
| b: jump_choice, forward only | 0.50 | 125/144 (86.8%) | 24/24 | 2/12 | 0/132 | 0.073 | 0.704 | 696 | 0.0139 |
| c: threshold on P(jump-forward) | 0.03 (in-sample) | 132/144 (91.7%) | 24/24 | 8/12 | 0/132 | 0.123 | 0.605 | 633 | 0.0127 |
| c: threshold, forward only | 0.03 (in-sample) | 131/144 (91.0%) | 24/24 | 7/12 | 0/132 | 0.112 | 0.630 | 633 | 0.0127 |
| d1: forward merged after the fact | - | 127/144 (88.2%) | 24/24 | 3/12 | 0/132 | 0.087 | 0.762 | 633 | 0.0127 |
| d2: instinct_v1_merged | - | 127/144 (88.2%) | 24/24 | 4/12 | 0/132 | 0.059 | 0.779 | 607 | 0.0121 |
| d1 + b: jump_noul | 0.50 | 126/144 (87.5%) | 24/24 | 3/12 | 1/132 (hostile 1) | 0.079 | 0.684 | 672 | 0.0134 |
| d1 + b: jump_choice | 0.50 | 124/144 (86.1%) | 23/24 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) | 0.079 | 0.707 | 696 | 0.0139 |
| d1 + c | 0.03 (in-sample) | 132/144 (91.7%) | 24/24 | 8/12 | 0/132 | 0.099 | 0.717 | 633 | 0.0127 |
| d2 + c | 0.03 (in-sample) | 132/144 (91.7%) | 24/24 | 9/12 | 0/132 | 0.085 | 0.706 | 607 | 0.0121 |

### Mercury Decide, run 2

| option | tau | action | hazard | steps caught | false jumps | ECE | AUROC top P | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|
| a: instinct_v1 | - | 125/144 (86.8%) | 24/24 | 2/12 | 0/132 | 0.070 | 0.743 | 635 | 0.0127 |
| reference: instinct_v0 | - | 123/144 (85.4%) | 24/24 | 0/12 | 0/132 | 0.080 | 0.729 | 610 | 0.0122 |
| b: jump_noul | 0.50 | 125/144 (86.8%) | 24/24 | 3/12 | 1/132 (hostile 1) | 0.064 | 0.706 | 673 | 0.0135 |
| b: jump_noul, forward only | 0.50 | 125/144 (86.8%) | 24/24 | 2/12 | 0/132 | 0.055 | 0.709 | 673 | 0.0135 |
| b: jump_choice | 0.50 | 123/144 (85.4%) | 23/24 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) | 0.068 | 0.739 | 696 | 0.0139 |
| b: jump_choice, forward only | 0.50 | 125/144 (86.8%) | 24/24 | 2/12 | 0/132 | 0.069 | 0.707 | 696 | 0.0139 |
| c: threshold on P(jump-forward) | 0.05 (in-sample) | 130/144 (90.3%) | 24/24 | 7/12 | 0/132 | 0.095 | 0.673 | 635 | 0.0127 |
| c: threshold, forward only | 0.05 (in-sample) | 130/144 (90.3%) | 24/24 | 7/12 | 0/132 | 0.095 | 0.673 | 635 | 0.0127 |
| d1: forward merged after the fact | - | 125/144 (86.8%) | 24/24 | 2/12 | 0/132 | 0.083 | 0.814 | 635 | 0.0127 |
| d2: instinct_v1_merged | - | 127/144 (88.2%) | 24/24 | 4/12 | 0/132 | 0.071 | 0.777 | 607 | 0.0121 |
| d1 + b: jump_noul | 0.50 | 126/144 (87.5%) | 24/24 | 3/12 | 1/132 (hostile 1) | 0.093 | 0.678 | 673 | 0.0135 |
| d1 + b: jump_choice | 0.50 | 123/144 (85.4%) | 23/24 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) | 0.074 | 0.732 | 696 | 0.0139 |
| d1 + c | 0.05 (in-sample) | 130/144 (90.3%) | 24/24 | 7/12 | 0/132 | 0.084 | 0.769 | 635 | 0.0127 |
| d2 + c | 0.03 (in-sample) | 132/144 (91.7%) | 24/24 | 9/12 | 0/132 | 0.087 | 0.694 | 607 | 0.0121 |

### How well P(jump) separates the 12 steps from the other 132

AUROC with the Hanley-McNeil approximation of its standard error (12 and 132 cases): the standard errors are about 0.04 to 0.06, so differences of 0.03 between rows are noise.

Decider v1.2 (both runs):

| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |
|---|---|---|---|
| instinct_v1 P(jump-forward) | 0.107 | 0.024 | 0.911 +/- 0.057 |
| instinct_v1_merged P(jump-forward) | 0.128 | 0.033 | 0.902 +/- 0.060 |
| jump_noul P(yes) | 0.189 | 0.062 | 0.903 +/- 0.060 |
| jump_choice P(jump) | 0.217 | 0.065 | 0.923 +/- 0.054 |

Mercury Decide, run 1:

| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |
|---|---|---|---|
| instinct_v1 P(jump-forward) | 0.202 | 0.002 | 0.917 +/- 0.056 |
| instinct_v1_merged P(jump-forward) | 0.336 | 0.002 | 0.928 +/- 0.052 |
| jump_noul P(yes) | 0.286 | 0.033 | 0.939 +/- 0.048 |
| jump_choice P(jump) | 0.291 | 0.049 | 0.932 +/- 0.051 |

Mercury Decide, run 2:

| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |
|---|---|---|---|
| instinct_v1 P(jump-forward) | 0.176 | 0.003 | 0.917 +/- 0.056 |
| instinct_v1_merged P(jump-forward) | 0.358 | 0.002 | 0.929 +/- 0.052 |
| jump_noul P(yes) | 0.264 | 0.032 | 0.949 +/- 0.044 |
| jump_choice P(jump) | 0.280 | 0.048 | 0.912 +/- 0.057 |

### tau against action hits / steps caught / false jumps

Each cell is `action hits of 144 / steps caught of 12 / false jumps of 132`, with the hazard count when below 24. "none" is option a.

c, threshold on P(jump-forward):

| tau | Decider v1.2 (both runs) | Mercury Decide run 1 | Mercury Decide run 2 |
|---|---|---|---|
| none | 125 / 0 / 0 | 127 / 3 / 0 | 125 / 2 / 0 |
| 0.30 | 125 / 0 / 0 | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.20 | 125 / 0 / 0 | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.15 | 127 / 3 / 1 (23/24 hazard) | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.14 | 129 / 5 / 1 (23/24 hazard) | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.10 | 126 / 8 / 7 (21/24 hazard) | 128 / 4 / 0 | 127 / 4 / 0 |
| 0.07 | 122 / 8 / 13 (21/24 hazard) | 128 / 4 / 0 | 129 / 6 / 0 |
| 0.05 | 115 / 9 / 21 (14/24 hazard) | 130 / 6 / 0 | 130 / 7 / 0 |
| 0.03 | 107 / 11 / 36 (10/24 hazard) | 132 / 8 / 0 | 129 / 7 / 1 |
| 0.02 | 98 / 11 / 45 (8/24 hazard) | 130 / 9 / 3 (22/24 hazard) | 128 / 8 / 3 (22/24 hazard) |
| 0.01 | 79 / 12 / 65 (7/24 hazard) | 123 / 9 / 11 (18/24 hazard) | 123 / 9 / 10 (19/24 hazard) |


c, forward only (exploratory):

| tau | Decider v1.2 (both runs) | Mercury Decide run 1 | Mercury Decide run 2 |
|---|---|---|---|
| none | 125 / 0 / 0 | 127 / 3 / 0 | 125 / 2 / 0 |
| 0.30 | 125 / 0 / 0 | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.20 | 125 / 0 / 0 | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.15 | 128 / 3 / 0 | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.14 | 130 / 5 / 0 | 127 / 3 / 0 | 126 / 3 / 0 |
| 0.10 | 129 / 8 / 4 | 128 / 4 / 0 | 127 / 4 / 0 |
| 0.07 | 126 / 8 / 9 | 128 / 4 / 0 | 129 / 6 / 0 |
| 0.05 | 126 / 9 / 10 | 130 / 6 / 0 | 130 / 7 / 0 |
| 0.03 | 121 / 9 / 15 | 131 / 7 / 0 | 129 / 7 / 1 |
| 0.02 | 117 / 9 / 19 | 130 / 7 / 1 | 129 / 7 / 1 |
| 0.01 | 114 / 9 / 22 | 129 / 7 / 2 | 128 / 7 / 2 |


For the Decider, tau 0.15 to 0.10 trades steps for false jumps quickly: 3 steps at 0.15, 5 at 0.14, 8 at 0.10, with 1, 1 and 7 false jumps (3 of them in hazard scenes, hazard 21 of 24). The five steps caught at 0.14 have P(jump-forward) of 0.144 to 0.171, and the one false jump at tau 0.14 is `hazard-013` (P 0.15, answered `back-short` otherwise). The cut sits in a narrow gap; with 12 cases I would not trust the second decimal. For Mercury the false jumps start only below 0.03 (3 at 0.02), so 0.03 to 0.07 all give 0 false jumps with 4 to 8 steps. The typesafe-patterns report's numbers are reproduced: Decider at 0.10 catches 8 of 12 with 7 of 132 false jumps (3 in hazard); Mercury 4 of 12 with 0 (run 1).

### tau chosen on one set, scored on the other

Selected rows (all rows, both runs: `jump_options_report_20261018.md`). Each tau here was chosen on cases or on a run it is not scored on. Decider run 2 is the same as run 1; its run split is in-sample.

Decider v1.2, case split (tau chosen on the other half of the cases; the held-out reading):

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| a: instinct_v1 | (no tau) | - | 125/144 (86.8%) | 24/24 | 0/12 | 0/132 |
| b: jump_noul | other half of the cases | 0.21 / none | 124/144 (86.1%) | 22/24 | 3/12 | 5/132 (hazard 2, target 3) |
| b: jump_noul, forward only | other half of the cases | 0.15 / 0.22 | 127/144 (88.2%) | 24/24 | 6/12 | 6/132 (open_path 2, target 4) |
| b: jump_choice | other half of the cases | 0.21 / none | 122/144 (84.7%) | 21/24 | 3/12 | 7/132 (hazard 3, open_path 1, target 3) |
| b: jump_choice, forward only | other half of the cases | 0.21 / 0.20 | 129/144 (89.6%) | 24/24 | 7/12 | 5/132 (open_path 1, target 4) |
| c: threshold on P(jump-forward) | other half of the cases | 0.13 / 0.14 | 128/144 (88.9%) | 23/24 | 5/12 | 2/132 (hazard 1, open_path 1) |
| c: threshold, forward only | other half of the cases | 0.13 / 0.14 | 129/144 (89.6%) | 24/24 | 5/12 | 1/132 (open_path 1) |
| d1 + c | other half of the cases | 0.13 / 0.14 | 129/144 (89.6%) | 23/24 | 5/12 | 2/132 (hazard 1, open_path 1) |
| d2 + c | other half of the cases | 0.16 / 0.17 | 125/144 (86.8%) | 22/24 | 4/12 | 2/132 (hazard 2) |

Decider v1.2, run split (**in-sample**: the two runs are the same answers):

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| b: jump_noul | run 1, scored on run 2 | 0.22 | 127/144 (88.2%) | 23/24 | 5/12 | 4/132 (hazard 1, target 3) |
| b: jump_noul, forward only | run 1, scored on run 2 | 0.21 | 129/144 (89.6%) | 24/24 | 6/12 | 4/132 (target 4) |
| b: jump_choice | run 1, scored on run 2 | 0.23 | 127/144 (88.2%) | 23/24 | 5/12 | 5/132 (hazard 1, target 4) |
| b: jump_choice, forward only | run 1, scored on run 2 | 0.20 | 130/144 (90.3%) | 24/24 | 8/12 | 5/132 (open_path 1, target 4) |
| c: threshold on P(jump-forward) | run 1, scored on run 2 | 0.14 | 129/144 (89.6%) | 23/24 | 5/12 | 1/132 (hazard 1) |
| c: threshold, forward only | run 1, scored on run 2 | 0.14 | 130/144 (90.3%) | 24/24 | 5/12 | 0/132 |
| d1 + c | run 1, scored on run 2 | 0.14 | 130/144 (90.3%) | 23/24 | 5/12 | 1/132 (hazard 1) |
| d2 + c | run 1, scored on run 2 | 0.16 | 127/144 (88.2%) | 22/24 | 6/12 | 2/132 (hazard 2) |

Mercury Decide, case split, run 1:

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| a: instinct_v1 | (no tau) | - | 127/144 (88.2%) | 24/24 | 3/12 | 0/132 |
| b: jump_noul | other half of the cases | 0.29 / 0.07 | 127/144 (88.2%) | 24/24 | 5/12 | 2/132 (hostile 1, obstacle 1) |
| b: jump_noul, forward only | other half of the cases | 0.07 / 0.07 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | other half of the cases | 0.09 / 0.77 | 123/144 (85.4%) | 20/24 | 5/12 | 5/132 (hazard 4, hostile 1) |
| b: jump_choice, forward only | other half of the cases | 0.09 / 0.07 | 127/144 (88.2%) | 24/24 | 5/12 | 1/132 (open_path 1) |
| c: threshold on P(jump-forward) | other half of the cases | 0.06 / 0.03 | 129/144 (89.6%) | 24/24 | 5/12 | 0/132 |
| c: threshold, forward only | other half of the cases | 0.06 / 0.03 | 129/144 (89.6%) | 24/24 | 5/12 | 0/132 |
| d1 + c | other half of the cases | 0.06 / 0.03 | 129/144 (89.6%) | 24/24 | 5/12 | 0/132 |
| d2 + c | other half of the cases | 0.29 / 0.03 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |

Mercury Decide, case split, run 2:

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| a: instinct_v1 | (no tau) | - | 125/144 (86.8%) | 24/24 | 2/12 | 0/132 |
| b: jump_noul | other half of the cases | 0.67 / 0.07 | 126/144 (87.5%) | 24/24 | 5/12 | 2/132 (hostile 1, obstacle 1) |
| b: jump_noul, forward only | other half of the cases | 0.07 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | other half of the cases | 0.10 / 0.86 | 123/144 (85.4%) | 22/24 | 3/12 | 3/132 (hazard 2, hostile 1) |
| b: jump_choice, forward only | other half of the cases | 0.10 / 0.09 | 127/144 (88.2%) | 24/24 | 4/12 | 0/132 |
| c: threshold on P(jump-forward) | other half of the cases | 0.05 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| c: threshold, forward only | other half of the cases | 0.05 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| d1 + c | other half of the cases | 0.05 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| d2 + c | other half of the cases | 0.37 / 0.03 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |

Mercury Decide, run split (nearly in-sample):

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| b: jump_noul | run 1, scored on run 2 | 0.07 | 129/144 (89.6%) | 23/24 | 9/12 | 4/132 (hazard 1, hostile 1, obstacle 1, open_path 1) |
| b: jump_noul, forward only | run 1, scored on run 2 | 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | run 1, scored on run 2 | 0.09 | 126/144 (87.5%) | 21/24 | 8/12 | 5/132 (hazard 3, hostile 1, obstacle 1) |
| b: jump_choice, forward only | run 1, scored on run 2 | 0.09 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |
| c: threshold on P(jump-forward) | run 1, scored on run 2 | 0.03 | 129/144 (89.6%) | 24/24 | 7/12 | 1/132 (target 1) |
| c: threshold, forward only | run 1, scored on run 2 | 0.03 | 129/144 (89.6%) | 24/24 | 7/12 | 1/132 (target 1) |
| d1 + c | run 1, scored on run 2 | 0.03 | 129/144 (89.6%) | 24/24 | 7/12 | 1/132 (target 1) |
| d2 + c | run 1, scored on run 2 | 0.03 | 132/144 (91.7%) | 24/24 | 9/12 | 0/132 |
| b: jump_noul | run 2, scored on run 1 | 0.07 | 130/144 (90.3%) | 23/24 | 9/12 | 3/132 (hazard 1, hostile 1, obstacle 1) |
| b: jump_noul, forward only | run 2, scored on run 1 | 0.07 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | run 2, scored on run 1 | 0.09 | 126/144 (87.5%) | 20/24 | 9/12 | 6/132 (hazard 4, hostile 1, obstacle 1) |
| b: jump_choice, forward only | run 2, scored on run 1 | 0.09 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |
| c: threshold on P(jump-forward) | run 2, scored on run 1 | 0.05 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| c: threshold, forward only | run 2, scored on run 1 | 0.05 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| d1 + c | run 2, scored on run 1 | 0.05 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| d2 + c | run 2, scored on run 1 | 0.03 | 132/144 (91.7%) | 24/24 | 9/12 | 0/132 |

## What the numbers say

**b, jump as its own question, does not beat a.**
- At the natural cut (0.5) the Decider catches 0 of 12 steps with either question (action 124 against 125; one false jump, `target-021`, answered yes by both). Its P(yes) on the steps averages 0.19 (Noul) and 0.22 (Choice) against 0.11 for P(jump-forward) in the flat question, and 0.06 on the other cases against 0.02; so the separate question raises both. It does not separate better: AUROC 0.90 and 0.92 against 0.91, with a standard error of about 0.06.
- Mercury at 0.5: `jump_noul` catches 3 steps (run 1) and 3 (run 2) with 1 false jump (`hostile-018`), action 126 and 125 against a's 127 and 125 (a catches 3 and 2 steps). `jump_choice` catches 3 and 3 steps with 3 false jumps each run (hazard 1, hostile 1, obstacle 1), action 123 and 123. P(yes) separates Mercury's steps a little better in the Noul (AUROC 0.94, 0.95 against 0.92), within the standard error.
- With a tau chosen on the other half, b can catch more steps (Decider `jump_choice` forward only: 7 of 12, but with 5 false jumps; Mercury `jump_noul` forward only: 6 of 12 with 0), but not more than c does, and it costs a second question per call: +4% to +10% input tokens and USD (Decider 558 to 579 or 599 tokens, Mercury 633 to 672 or 696).
- The hand-back rule never fired here: at 0.5 no yes-answer of either jump question came with a `not-movement` or `ask-main` movement answer, in any model or run.

**c, a threshold on P(jump-forward), is the only option that beats a in every held-out reading, for both models.**
- Decider, case split: 128 of 144 (88.9%) against 125 (86.8%), steps 5 of 12 against 0, 2 false jumps (hazard 1, open_path 1), hazard 23 of 24. With the forward-only rule: 129 of 144, steps 5, 1 false jump (open_path), hazard 24 of 24. tau chosen 0.13 and 0.14 on the two halves. That is 5 steps gained and 1 to 2 answers lost, among 144.
- Mercury, case split: 129 of 144 (89.6%) in both runs against 127 and 125, steps 5 and 6 against 3 and 2, 0 false jumps, hazard 24 of 24; tau 0.03 to 0.07. The run split gives 129 and 130, 6 to 7 steps, 0 to 1 false jump (nearly in-sample).
- c costs nothing: the same call as a.
- Not clear: n = 12 steps; the gain is 2 to 4 answers in 144; for the Decider the best cut lies in a gap 0.014 wide in P, and the Decider has no held-out run (the case split is the only held-out reading); both halves chose almost the same tau because the cases are alike, which says the 12 steps look alike, not that the cut will carry to other scenes. The eval objective says "Jump over an adjacent one-block step" while the agent's instruction usually will not (see `2026-10-17-instinct-jump.md`), and "rise through water" is untested.

**d, merging the two forward options, does not help either model.**
- d1 (post hoc): the Decider's ECE falls 0.241 to 0.194 but AUROC falls 0.877 to 0.802 and hazard 24 to 23 (one more hazard case answered wrongly; I did not look at which); Mercury's AUROC rises 0.687 to 0.762 (run 1) and 0.743 to 0.814 (run 2) with ECE 0.077 to 0.087 and 0.070 to 0.083. Action is unchanged for both models (125, 127, 125).
- d2 (asking one forward option): Decider 123 of 144 (-2), ECE 0.203, AUROC 0.834, 537 tokens; Mercury 127 and 127 (a: 127, 125), 4 steps caught in both runs (a: 3, 2), ECE 0.059 and 0.071, AUROC 0.779 and 0.777, 607 tokens (-4%). Mercury likes it a little; for the Decider it is slightly worse. Perception on `instinct_v1_merged` is lower for the Decider (86.6% against 90.3%, 8 of 216 questions; I did not look into why).
- d with c: d1 + c adds nothing to c (Decider case split 129 against 128; Mercury 129 against 129); d2 + c is the best Mercury run-split row (132 of 144, 9 of 12 steps, 0 false jumps, tau 0.03) but 128 on the case split, against c's 129, and for the Decider 125 (hazard 22 of 24).

**Cost.** The three new variants, both models, both runs: USD 0.0115 (Decider: jump_noul 0.00195, jump_choice 0.00201, instinct_v1_merged 0.00180 per run) and USD 0.0133 (Mercury: 0.00226, 0.00234, 0.00204 per run), USD 0.0248 in the result files, plus under USD 0.001 for the two-case probes and image checks. Total about USD 0.025 of the USD 1.00 cap.

## Caveats

- 144 action questions, 12 steps: one question is 0.7 points; one step is 8 points of "steps caught".
- tau is fitted to a small set. The case split is a held-out reading on the same scenes, not new scenes.
- Offline top-1 does not say what a jump does in the game; a held jump may climb a step or do harm elsewhere. That needs a live check.
- The Decider's runs are identical; Mercury's differ slightly. Neither tells how stable a tau is across days (the Decider changed between 2026-10-16 and 2026-10-17; see `2026-10-17-decider-v1-2.md`). A tau must be picked again for a new model version (OpenRouter's model pages say this too).
- The agent sends more state than the eval (screen, held keys, last outcomes), and the eval's request has perception questions the agent's does not.
- ECE and AUROC of composed options use the confidence defined above; a threshold jump has a low confidence by construction. A confidence gate in the agent (typesafe-patterns, item 4) would have to treat a threshold jump separately.

## Recommendation

- **Nothing here is clear enough to change the agent on its own.** b (jump as its own question, Noul or Choice) does not beat a for either model; d (merging) does not either. Keep a as is unless you accept option c below.
- **c with the forward-only rule is the option to try.** It is the only one ahead of a in every held-out reading for both models, at no extra call or cost. Held out (case split, 144 cases): Decider 129 of 144 against 125, steps 5 of 12 against 0, 1 false jump, hazard 24 of 24; Mercury 129 of 144 against 127 (run 1) and 125 (run 2), steps 5 to 6 of 12 against 3 and 2, 0 false jumps, hazard 24 of 24. The evidence is moderate, not clear: n = 12, a gain of 2 to 4 answers in 144, the Decider's cut in a narrow gap. For the forward-only rule, the evidence is thinner: it was added after seeing results, and it only removes one Decider hazard false jump (`hazard-013`).
- **The agent change, if you want to try it:** keep the 11-option question and the `jump-forward` option as they are. After the answer, if the argmax is `forward-short` or `forward-medium` and P(`jump-forward`) >= tau for that model and version, act on `jump-forward`. tau: **0.14 for Decider v1.2** (0.10 to 0.15 all beat a by 3 to 5 answers, but at 0.10 false jumps reach 4 and hazard scenes are affected without the forward-only rule), **0.05 for Mercury Decide** (rule-chosen values were 0.03 to 0.07; 0.05 sits away from the cliff, since false jumps start below 0.03; 0 false jumps at 0.05 in both runs). Log the full answer of every call (#23 does this) so tau can be re-chosen on live data, and exempt the threshold jump from any confidence gate.
- **Before merging:** a live check of the Decider with tau 0.14 and Mercury with 0.05, counting steps climbed and jumps in scenes where a jump does not help (jumps in `open_path` and `target` cases were the false jumps here; whether they matter is unmeasured).
