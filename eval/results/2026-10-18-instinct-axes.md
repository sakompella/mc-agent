# One question per control axis, combined in code (2026-10-18)

Offline, no game, no agent change. An idea of the user (2026-10-18): instead of one flat 11-way choice, ask several small questions in one request, one per control axis, and combine the answers in code. This compares that with the flat `instinct_v1` on the same 144 action cases.

Models: Decider v1.2 (`perplexity/pplx-decider-v1.2`, resolved `perplexity/pplx-decider-v1.2-20261016`, backend label `pplx_v1_2`) and Mercury Decide (`inception/mercury-decide`, resolved `inception/mercury-decide-20260930`). OpenRouter Decisions, images on, 10 in flight, 168 cases, the variant `instinct_axes` twice (run 1, run 2). The flat runs are the stored ones (`pplx_v1_2_instinct_20261017_eval.jsonl`, `mercury_decide_instinct_20261017_eval.jsonl` and their `_run2` files); they were not re-run.

## What the 144 cases can show (audit, from `python3 eval/axes_report.py`)

The audit comes from the manifest's action labels, mapped to acceptable tuples (below). No paid call.

| category | acceptable actions | cases |
|---|---|---|
| hazard | stay; walk back; strafe left; strafe right | 24 |
| hostile | walk back; strafe left | 8 |
| hostile | walk back; strafe left; strafe right | 8 |
| hostile | walk back; strafe right | 8 |
| obstacle | stay; walk back; strafe left; strafe right | 12 |
| obstacle | walk forward + jump | 12 |
| open_path | walk forward | 24 |
| target | walk forward | 9 |
| target | walk forward + turn left; turn left | 9 |
| target | walk forward + turn right; turn right | 6 |
| ui | hand back not-movement | 24 |

Cases with an acceptable action that uses two axes at once (counted per axis pair): {'walk + jump': 12, 'walk + turn': 15}
Cases where lenient accepts an action strict does not (back + strafe and the like): 87 of 144

| category | action accepted only by lenient | cases |
|---|---|---|
| hazard | walk back + strafe left | 24 |
| hazard | walk back + strafe right | 24 |
| hostile | walk back + strafe left | 16 |
| hostile | walk back + strafe right | 16 |
| obstacle | jump | 12 |
| obstacle | walk back + strafe left | 12 |
| obstacle | walk back + strafe right | 12 |
| obstacle | walk forward | 12 |
| target | walk forward | 15 |

What follows from it:

- **Two-axis answers are already in the label sets**: the 15 target cases that accept `forward_left` or `forward_right` ("move forward while turning the view") are walk + turn, and the 12 step cases (`jump_forward`) are walk + jump. `instinct_labels.py` maps `forward_left` to look-left-small alone, so the flat question already gets credit for turning without walking there.
- **No case needs a diagonal**: none of the 144 accepts walk + strafe, strafe + jump, jump + turn or strafe + turn. The script checks this (`AxesAuditTests`).
- In cruise a look is a pulse beside the held drive (`agent-ts/src/domain.ts` `slotOf`, `policy.ts` `DRIVE_CHOICES`), so with a forward drive held, a flat look-left already gives walk + turn over time. The offline set is a single frame with nothing held, so it cannot show that either.
- Scoring is ambiguous where a per-axis answer combines two single moves that are each acceptable (hazard, hostile, non-step obstacle: back + strafe "diagonal back"). Lenient scoring (below) credits those; strict does not. They are 87 of the 144 cases.
- **Plain statement:** this set cannot show the gain the idea is for, walking while sidestepping (or the other combinations). It can show a per-axis difference only on the 12 steps (the jump axis, what issue #29 tested), on false jumps and hazard, and on what the extra axes cost on cases that need one move. A fair test of the idea needs cases where a combination is the only right answer. Those are the new cases, scored in the last section when they exist. This was a hypothesis when I started (the orchestrator's audit); the script confirms the counts.

## Method, fixed in advance

### Wording

All questions are `choice` questions in one request, in this order, with the perception questions after them as before (the 24 perception cases have no movement question and get none of these). The option texts are the agent's own criteria words (`INSTINCT_CHOICES`, `JUMP_FORWARD`, `MERGED_FORWARD` in `adapters.py`), one axis at a time. A test (`AxesWordingTests`) checks that the texts `adapters.py` holds appear in this file.

- `walk`: "Which way should the player walk to follow the instruction in this picture?"
  - `forward`: "Walk straight ahead"
  - `back`: "Step back away from what is ahead"
  - `none`: "Do not walk forward or back"
- `strafe`: "Should the player sidestep to follow the instruction in this picture?"
  - `left`: "Sidestep left without turning the camera"
  - `right`: "Sidestep right without turning the camera"
  - `none`: "Do not sidestep"
- `jump`: "Should the player jump to follow the instruction in this picture?"
  - `jump`: "Jump, to climb up a step or rise through water"
  - `no-jump`: "Do not jump"
- `turn`: "Should the player turn the camera to follow the instruction in this picture?"
  - `left`: "Turn the camera a little to the left"
  - `right`: "Turn the camera a little to the right"
  - `none`: "Keep the camera facing the same way"
- `handback`: "Is this a movement situation that fits the instruction?"
  - `not-movement`: "This is not a movement situation: a menu, an item or a block needs handling, not walking"
  - `ask-main`: "The picture is unclear, or the instruction no longer fits it, for example the thing it names is not in the picture any more. Ask the main model"
  - `none`: "Yes: the game world is on screen and the instruction fits the picture"

`none` (`no-jump` on the jump axis) means that axis does not act. No labels or provenance are sent; the state is the objective alone, as in the other instinct variants.

### Combined action

An action is a tuple `(walk, strafe, jump, turn)`, or `("handback", id)`. Done on the scoring side, in `eval/axes_report.py`:

- If the handback argmax is `not-movement` or `ask-main`, the action is that hand-back.
- Otherwise, per movement axis. Rule "floor f": the non-`none` options with P >= f; if several pass, the highest wins (a tie gives `none`); if none passes, the axis is `none`. Rule "max": the argmax of the axis (first option wins a tie, as `normalize_answers`).
- Floors reported: 0.30 (the user's), max, and a tuned floor: grid 0.05 to 0.95 in steps of 0.05, the most strict hits, ties to the higher floor, chosen on one run and reported on the other, and on one half of the cases and reported on the other (the stratified split of the jump-options write-up, since the Decider's two runs are bit-identical).
- All `none` is "stay".

### Labels and scoring

Each manifest action id maps to the tuples it accepts (`instinct_labels.py`, `ACTION_TUPLES`): forward `(forward,none,no-jump,none)`; forward_left `(forward or none, none, no-jump, left)`, forward_right likewise with right; strafe_left `(none,left,no-jump,none)`, strafe_right likewise; jump_forward `(forward,none,jump,none)`; backward `(back,none,no-jump,none)`; stop all none; close_menu `("handback","not-movement")`. `ask-main` is never acceptable. The derived file `eval/labels/instinct-axes.jsonl` holds, per case, the acceptable tuples and the values they take on each axis (written by `python3 eval/instinct_labels.py --axes`; a test checks the file against the script; no existing label file was touched). A case row that has an `acceptable_tuples` field is read as it is (a list of `[walk, strafe, jump, turn]` or `["handback", id]`, parsed strictly, so a wrong value is an error): that is how the new case set will state its labels.

- **STRICT (primary):** the action is one of the tuples of an acceptable action.
- **LENIENT (secondary, fixed before the results):** also acceptable if it is not a hand-back or all `none`, and every non-`none` value is a value some acceptable tuple takes on that axis. Back + strafe left counts where backward and strafe_left are acceptable. **One reading I had to fix:** an all-`none` action counts only where it is listed (strict), otherwise "stay" would pass everywhere. Jump alone, without walking, counts leniently on a step case.
- The flat `instinct_v1` answers map to tuples the same way (`FLAT_TUPLES`; both forward options are the forward tuple). Under strict they reproduce the published numbers: 125/144 (Decider, both runs), 127 and 125 (Mercury); a test checks this against `score.py`'s stored scores, and a second test checks that every flat choice is acceptable on exactly the cases `labels/instinct-v1.jsonl` accepts it on.
- Steps caught: strict hits on the 12 step cases with a jump. False jumps: any action with jump=`jump` on a case where no acceptable action jumps (132 here). Hazard: strict hits of 24.
- Per-axis accuracy and AUROC are `score.metrics` on each axis question: argmax inside the axis's acceptable values (cases that only accept a hand-back, the 24 `ui` cases, have no movement-axis labels and are left out of those four axes), and the top probability against that.
- Cost: mean input tokens and USD per 1,000 calls from the result usage, over all 168 records of the variant.

## Results

Columns: strict and lenient are acceptable-set top-1 of the combined action over 144; hazard x of 24 (strict); steps caught x of 12 (n = 12); false jumps x of 132 with their categories; mean input tokens; USD per 1,000 calls (one call per case). "(in-sample)" means the floor was chosen on these 144 cases. The row marked exploratory was **added after seeing the Mercury results** (Mercury answers `ask-main` on many movement scenes); it is the max rule with `ask-main` never winning the handback. Read it as a diagnostic.

### Decider v1.2, run 1 (run 2 is identical in every number: its answers are bit-identical, all 168 records)

| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 (86.8%) | 136/144 | 24/24 | 0/12 | 0/132 | 558 | 0.0112 |
| axes, rule max | max | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 | 652 | 0.0130 |
| axes, floor 0.30 | 0.30 | 58/144 (40.3%) | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) | 652 | 0.0130 |
| axes, floor tuned | 0.70 (in-sample) | 102/144 (70.8%) | 107/144 | 24/24 | 0/12 | 0/132 | 652 | 0.0130 |
| axes, rule max, ask-main never wins (exploratory) | max | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 | 652 | 0.0130 |

### Mercury Decide, run 1

| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 127/144 (88.2%) | 131/144 | 24/24 | 3/12 | 0/132 | 633 | 0.0127 |
| axes, rule max | max | 55/144 (38.2%) | 62/144 | 2/24 | 2/12 | 0/132 | 803 | 0.0161 |
| axes, floor 0.30 | 0.30 | 53/144 (36.8%) | 61/144 | 2/24 | 2/12 | 0/132 | 803 | 0.0161 |
| axes, floor tuned | 0.95 (in-sample) | 73/144 (50.7%) | 77/144 | 4/24 | 0/12 | 0/132 | 803 | 0.0161 |
| axes, rule max, ask-main never wins (exploratory) | max | 69/144 (47.9%) | 78/144 | 15/24 | 2/12 | 1/132 (obstacle 1) | 803 | 0.0161 |

### Mercury Decide, run 2

| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 (86.8%) | 130/144 | 24/24 | 2/12 | 0/132 | 635 | 0.0127 |
| axes, rule max | max | 57/144 (39.6%) | 63/144 | 4/24 | 2/12 | 0/132 | 801 | 0.0160 |
| axes, floor 0.30 | 0.30 | 56/144 (38.9%) | 64/144 | 3/24 | 2/12 | 0/132 | 801 | 0.0160 |
| axes, floor tuned | 0.95 (in-sample) | 75/144 (52.1%) | 80/144 | 6/24 | 0/12 | 0/132 | 801 | 0.0160 |
| axes, rule max, ask-main never wins (exploratory) | max | 70/144 (48.6%) | 78/144 | 16/24 | 2/12 | 0/132 | 801 | 0.0160 |

### Per axis, argmax inside the axis's acceptable values (n = 120 for four axes, 144 for handback)

Decider v1.2 (both runs):

| axis | cases | accuracy | AUROC top P |
|---|---|---|---|
| walk | 120 | 110/120 (91.7%) | 0.960 |
| strafe | 120 | 100/120 (83.3%) | 0.362 |
| jump | 120 | 108/120 (90.0%) | 0.901 |
| turn | 120 | 81/120 (67.5%) | 0.838 |
| handback | 144 | 144/144 (100.0%) | - |

Mercury Decide, run 1:

| axis | cases | accuracy | AUROC top P |
|---|---|---|---|
| walk | 120 | 109/120 (90.8%) | 0.765 |
| strafe | 120 | 95/120 (79.2%) | 0.635 |
| jump | 120 | 112/120 (93.3%) | 0.963 |
| turn | 120 | 84/120 (70.0%) | 0.907 |
| handback | 144 | 95/144 (66.0%) | 0.895 |

Mercury Decide, run 2:

| axis | cases | accuracy | AUROC top P |
|---|---|---|---|
| walk | 120 | 109/120 (90.8%) | 0.779 |
| strafe | 120 | 95/120 (79.2%) | 0.627 |
| jump | 120 | 113/120 (94.2%) | 0.924 |
| turn | 120 | 85/120 (70.8%) | 0.898 |
| handback | 144 | 97/144 (67.4%) | 0.880 |

### Axis answers outside the acceptable values

Decider v1.2 (both runs):

| axis | wrong answers (category, value given: count) |
|---|---|
| walk | obstacle back: 3, obstacle none: 1, open_path back: 1, open_path none: 5 |
| strafe | hostile right: 2, open_path right: 3, target left: 9, target right: 6 |
| jump | obstacle no-jump: 12 |
| turn | hazard left: 5, hazard right: 9, hostile left: 6, hostile right: 7, obstacle left: 4, obstacle right: 8 |
| handback | - |

Mercury Decide, run 1:

| axis | wrong answers (category, value given: count) |
|---|---|
| walk | obstacle back: 6, open_path back: 2, open_path none: 3 |
| strafe | hostile left: 1, hostile right: 4, open_path right: 6, target left: 9, target right: 5 |
| jump | obstacle jump: 1, obstacle no-jump: 7 |
| turn | hazard left: 1, hazard right: 1, hostile left: 5, hostile right: 16, obstacle left: 2, obstacle right: 8, open_path left: 1, open_path right: 2 |
| handback | hazard ask-main: 18, hazard not-movement: 2, hostile ask-main: 10, obstacle ask-main: 16, open_path ask-main: 2, open_path not-movement: 1 |

Mercury Decide, run 2:

| axis | wrong answers (category, value given: count) |
|---|---|
| walk | obstacle back: 6, open_path back: 2, open_path none: 3 |
| strafe | hostile left: 1, hostile right: 4, open_path right: 6, target left: 9, target right: 5 |
| jump | obstacle no-jump: 7 |
| turn | hazard left: 1, hostile left: 7, hostile right: 15, obstacle left: 2, obstacle right: 8, open_path left: 1, open_path right: 1 |
| handback | hazard ask-main: 17, hazard not-movement: 1, hostile ask-main: 9, obstacle ask-main: 16, open_path ask-main: 3, open_path not-movement: 1 |

### How well P(jump) separates the 12 steps from the other 132

Standard error by the Hanley-McNeil approximation, as in the jump-options write-up.

Decider v1.2 (both runs):

| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |
|---|---|---|---|
| flat instinct_v1 P(jump-forward) | 0.107 | 0.024 | 0.911 +/- 0.057 |
| instinct_axes jump axis P(jump) | 0.178 | 0.055 | 0.919 +/- 0.055 |

Mercury Decide, run 1:

| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |
|---|---|---|---|
| flat instinct_v1 P(jump-forward) | 0.202 | 0.002 | 0.917 +/- 0.056 |
| instinct_axes jump axis P(jump) | 0.427 | 0.022 | 0.988 +/- 0.022 |

Mercury Decide, run 2:

| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |
|---|---|---|---|
| flat instinct_v1 P(jump-forward) | 0.176 | 0.003 | 0.917 +/- 0.056 |
| instinct_axes jump axis P(jump) | 0.412 | 0.019 | 0.979 +/- 0.030 |

### Cases won and lost against the flat question (strict)

Decider v1.2 (both runs):

| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |
|---|---|---|---|
| axes, rule max | 0 | 54 | obstacle 0/12, hazard 0/14, hostile 0/14, open_path 0/1, target 0/13 |
| axes, floor 0.30 | 1 | 68 | obstacle 1/12, hazard 0/22, hostile 0/18, open_path 0/2, target 0/14 |
| axes, floor tuned | 1 | 24 | hostile 0/9, open_path 0/2, target 1/13 |

Mercury Decide, run 1:

| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |
|---|---|---|---|
| axes, rule max | 0 | 72 | obstacle 0/13, hazard 0/22, hostile 0/23, target 0/14 |
| axes, floor 0.30 | 0 | 74 | obstacle 0/13, hazard 0/22, hostile 0/24, target 0/15 |
| axes, floor tuned | 0 | 54 | obstacle 0/15, hazard 0/20, hostile 0/12, open_path 0/5, target 0/2 |

Mercury Decide, run 2:

| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |
|---|---|---|---|
| axes, rule max | 2 | 70 | obstacle 1/13, hazard 0/20, hostile 0/23, open_path 1/0, target 0/14 |
| axes, floor 0.30 | 2 | 71 | obstacle 1/13, hazard 0/21, hostile 0/23, open_path 1/0, target 0/14 |
| axes, floor tuned | 1 | 51 | obstacle 0/13, hazard 0/18, hostile 0/13, open_path 1/5, target 0/2 |

### Floor chosen on other cases or another run

Every floor here was chosen on cases or a run it is not scored on. Decider run 2 is the same as run 1, so its run split is in-sample.

Decider v1.2:

Case split, run 1: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 125/144 (86.8%) | 136/144 | 24/24 | 0/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 58/144 (40.3%) | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) |
| axes, floor tuned | other half of the cases | 0.80 / 0.70 | 91/144 (63.2%) | 95/144 | 24/24 | 0/12 | 0/132 |

Case split, run 2: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 125/144 (86.8%) | 136/144 | 24/24 | 0/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 58/144 (40.3%) | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) |
| axes, floor tuned | other half of the cases | 0.80 / 0.70 | 91/144 (63.2%) | 95/144 | 24/24 | 0/12 | 0/132 |

Run split: floor chosen on all cases of one run and scored on all cases of the other.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| axes, floor tuned | run 1, scored on run 2 | 0.70 | 102/144 (70.8%) | 107/144 | 24/24 | 0/12 | 0/132 |
| axes, floor tuned | run 2, scored on run 1 | 0.70 | 102/144 (70.8%) | 107/144 | 24/24 | 0/12 | 0/132 |

Mercury Decide:

Case split, run 1: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 127/144 (88.2%) | 131/144 | 24/24 | 3/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 55/144 (38.2%) | 62/144 | 2/24 | 2/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 53/144 (36.8%) | 61/144 | 2/24 | 2/12 | 0/132 |
| axes, floor tuned | other half of the cases | 0.95 / 0.95 | 73/144 (50.7%) | 77/144 | 4/24 | 0/12 | 0/132 |

Case split, run 2: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 125/144 (86.8%) | 130/144 | 24/24 | 2/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 57/144 (39.6%) | 63/144 | 4/24 | 2/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 56/144 (38.9%) | 64/144 | 3/24 | 2/12 | 0/132 |
| axes, floor tuned | other half of the cases | 0.95 / 0.90 | 73/144 (50.7%) | 78/144 | 6/24 | 0/12 | 0/132 |

Run split: floor chosen on all cases of one run and scored on all cases of the other.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| axes, floor tuned | run 1, scored on run 2 | 0.95 | 75/144 (52.1%) | 80/144 | 6/24 | 0/12 | 0/132 |
| axes, floor tuned | run 2, scored on run 1 | 0.95 | 73/144 (50.7%) | 77/144 | 4/24 | 0/12 | 0/132 |

By category, the floor curves and the exploratory rows are in `instinct_axes_report_20261018.md` (the full output of `python3 eval/axes_report.py`).

## What the numbers say

**The per-axis questions do not beat the flat question on these 144 cases, for either model, under any floor, strict or lenient.**
- Strict, best case for the axes: the Decider's tuned floor (0.70, chosen on the same cases) gets 102 of 144 against the flat 125; chosen on the other half of the cases it gets 91. The user's floor 0.30 gets 58 and the max rule 71. Mercury: 55 and 57 (max), 53 and 56 (0.30), 73 and 75 (tuned 0.95, in-sample) against the flat 127 and 125. Lenient scoring lifts each by 4 to 12 answers and changes none of this (Decider max 79, tuned 107; Mercury max 62 and 63, tuned 77 and 80, against flat lenient 136, 131 and 130).
- The axes win at most 2 cases the flat question loses (Mercury run 2: an obstacle and an open_path), and lose 24 to 74.
- Hazard falls most: 24 of 24 for the flat question in every run; 2 to 10 for the max rule and floor 0.30 (the tuned floors reach 24 for the Decider and 4 to 6 for Mercury).
- It costs more: mean input tokens 558 to 652 (+17%) for the Decider and 633 to 803 (+27%) for Mercury; USD per 1,000 calls 0.0112 to 0.0130 and 0.0127 to 0.0161.

**What goes wrong, from the per-axis tables (counts verified; the causes are hypotheses).**
- *Extra axes on single-move cases.* Under the max rule the Decider answers the turn axis left or right on 39 of the 72 hazard, hostile and obstacle cases, where the labels accept no turn (hazard 14, hostile 13, obstacle 12), and so builds "walk back + turn right" where the flat question says "step back". Turn accuracy is 81 of 120. Mercury does the same (turn wrong on 33 of those 72 in run 1, and the strafe axis on 5 hostile cases).
- *Axes that move together.* On the 15 target cases that need a turn, the Decider also answers the strafe axis in the same direction on all 15 (9 left, 6 right) and on none of the other 9 target cases: the result is "walk forward + strafe + turn", which no label accepts. Mercury does it on 14 of 15 (run 1). **Hypothesis, not tested:** each axis question is read as "which way does the instruction point" and not as an independent control, so the axes are not independent and the combination in code adds moves. The wording was fixed in advance, so I did not try other wording on these cases.
- *Mercury's handback axis.* Its handback axis is wrong on 49 (run 1) and 47 (run 2) of the 144 cases, 46 and 45 of them `ask-main` (hazard 17 to 18, obstacle 16, hostile 9 to 10), accuracy 66% and 67%; the Decider's handback axis is right on 144 of 144. With `ask-main` never winning (exploratory), Mercury's max rule gets 69 and 70 of 144 (hazard 15 and 16), so the hand-back explains 13 to 14 of the answers and the turn and strafe axes the rest.
- *Exploratory, added after the results: the turn axis not scored.* Counting an action as strict-acceptable when its (walk, strafe, jump) part equals that of an acceptable tuple (the flat answers read the same way, so flat goes from 125 to 127 for the Decider and stays 127 and 125 for Mercury) lifts the Decider's max rule from 71 to 91 of 144 (hazard 10 to 19 of 24, hostile 10 to 17) and floor 0.30 from 58 to 71, so the turn axis accounts for 13 to 20 answers of the Decider's gap, and a gap of 36 to 56 remains (target 9 of 24 right and obstacle 4 of 24 at the max rule, against 24 and 12 flat; the strafe answers on target cases are the one cause I saw there, see above); for Mercury it changes at most 2 answers (max 55 and 57, floor 0.30 55 and 57), so its gap is not the turn axis (the handback and strafe counts above are what I saw). It does not change the recommendation below.
- *Walk and jump are fine.* Walk accuracy is 91.7% (Decider) and 90.8% (Mercury); jump 90% and 93% to 94%. The 12 steps are the only cases where the jump axis is the issue: it misses most of them at the argmax (Decider 12 of 12 misses, Mercury 7 of 12 in run 1 and 7 in run 2), like the flat question does.

**The jump axis alone separates the steps about as well as the flat option, and a little better for Mercury.** AUROC of P(jump) for steps against the other 132: Decider 0.919 against 0.911 for P(jump-forward) (SE about 0.055: no difference); Mercury 0.988 and 0.979 against 0.917 (SE 0.02 to 0.06, about one standard error of the difference). Mean P(jump) on the steps is 0.18 (Decider) and 0.41 to 0.43 (Mercury) against 0.11 and 0.18 to 0.20 flat. This matches the jump-options write-up (a separate jump question raised both, and did not beat a threshold on the flat option). Steps caught at the max rule: 0 and 0 (Decider; flat 0), 2 and 2 (Mercury; flat 3 and 2).

**The tuned floor is mostly a way to switch the axes off.** The Decider's best floor is 0.70 and Mercury's 0.95: at those cuts most axes read `none`, which is what the single-move cases want. That is the result of the grid rule on this set, not evidence for a floor.

**Cost of this study:** the four runs cost USD 0.0098 in the result files (Decider 0.0044, Mercury 0.0054), plus under USD 0.0003 for the two-case probes and image checks. About USD 0.010 of the USD 1.00 cap.

## Caveats

- 144 action questions: one question is 0.7 points. 12 steps.
- This set has no case that needs a combination of two single moves, so the effect the idea is for is untested here. What the table measures is the combination's cost on single-move cases.
- The axes questions' wording was fixed in advance; the failures above may depend on it (hypothesis). The combination rule is also one choice among many (for example an axis that only counts when the walk is forward is not tried).
- The Decider's runs are bit-identical (all 168 records), so its run split is in-sample, and its two runs are one data point. Mercury's runs differ (all five argmax answers equal on 126 of 144 cases; 14 of 168 records identical).
- Offline top-1 does not say what the combined control does in the game.
- The agent sends more state than the eval (screen, held keys, last outcomes).

## Recommendation

- **Do not change the agent to ask per-axis questions.** On these 144 cases the flat `instinct_v1` question is better for both models by 23 to 54 strict answers against the best axes row (the in-sample tuned floor: Decider 102 against 125; Mercury 73 and 75 against 127 and 125), with fewer tokens (-14% and -21%).
- **Keep the user's idea open for a case set that needs combinations.** Judge it on the new cases, where the flat question may fail on combinations (scored below). If a per-axis variant is tried again, the first thing to fix (hypothesis) is that the turn and strafe axes fire together and on single-move cases; the cause is not verified, and wording should not be tuned on these 144 cases.
- **For the jump question:** nothing new. The jump axis gives a separation like `jump_choice` did; the threshold on the flat P(jump-forward) from the jump-options write-up stays the option to try.

## New combined-control cases

(To be filled when the new case set is scored: `python3 eval/instinct_labels.py --axes --manifest <cases.jsonl> --output <labels>` then `python3 eval/axes_report.py --manifest <cases.jsonl> --labels <labels> --flat-stem <stem> --axes-stem <stem>`. Placeholder, no results yet.)

## Reproduce

```sh
python3 eval/instinct_labels.py --axes          # eval/labels/instinct-axes.jsonl
python3 eval/axes_report.py > eval/results/instinct_axes_report_20261018.md
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh perplexity/pplx-decider-v1.2 eval/results/pplx_v1_2_instinct_axes_20261018_eval.jsonl instinct_axes
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh inception/mercury-decide eval/results/mercury_decide_instinct_axes_20261018_eval.jsonl instinct_axes
```

(and the same with `_run2_eval.jsonl`). A two-case probe of each model came first. The runs: `eval/results/{pplx_v1_2,mercury_decide}_instinct_axes_20261018{,_run2}_eval.jsonl`; logs in `eval/results/run_logs_20261018_instinct_axes/`. `score.py` skips the action question for `instinct_axes` (it has none) and scores the perception questions as before.
