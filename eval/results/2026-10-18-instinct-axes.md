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

Each manifest action id maps to the tuples it accepts (`instinct_labels.py`, `ACTION_TUPLES`): forward `(forward,none,no-jump,none)`; forward_left `(forward or none, none, no-jump, left)`, forward_right likewise with right; strafe_left `(none,left,no-jump,none)`, strafe_right likewise; jump_forward `(forward,none,jump,none)`; backward `(back,none,no-jump,none)`; stop all none; close_menu `("handback","not-movement")`. `ask-main` is never acceptable. The derived file `eval/labels/instinct-axes.jsonl` holds, per case, the acceptable tuples and the values they take on each axis (written by `python3 eval/instinct_labels.py --axes`; a test checks the file against the script; no existing label file was touched). An action question that has an `acceptable_tuples` field is read as it is (a list of `[walk, strafe, jump, turn]` or `["handback", id]`, parsed strictly, so a wrong value is an error): that is how the new case set will state its labels.

- **STRICT (primary):** the action is one of the tuples of an acceptable action.
- **LENIENT (secondary, fixed before the results):** also acceptable if it is not a hand-back or all `none`, and every non-`none` value is a value some acceptable tuple takes on that axis. Back + strafe left counts where backward and strafe_left are acceptable. **One reading I had to fix:** an all-`none` action counts only where it is listed (strict), otherwise "stay" would pass everywhere. Jump alone, without walking, counts leniently on a step case.
- The flat `instinct_v1` answers map to tuples the same way (`FLAT_TUPLES`; both forward options are the forward tuple). Under strict they reproduce the published numbers: 125/144 (Decider, both runs), 127 and 125 (Mercury); a test checks this against `score.py`'s stored scores, and a second test checks that every flat choice is acceptable on exactly the cases `labels/instinct-v1.jsonl` accepts it on.
- Steps caught: strict hits on the 12 step cases with a jump. False jumps: any action with jump=`jump` on a case where no acceptable action jumps (132 here). Hazard: strict hits of 24.
- Per-axis accuracy and AUROC are `score.metrics` on each axis question: argmax inside the axis's acceptable values (cases that only accept a hand-back, the 24 `ui` cases, have no movement-axis labels and are left out of those four axes), and the top probability against that.
- Cost: mean input tokens and USD per 1,000 calls from the result usage, over all 168 records of the variant.

### Harm and progress reading (exploratory, added after the results)

Added after seeing the results, at the orchestrator's request (a post-hoc reading, not a fixed rule). It asks what an action does, not whether its tuple is listed, and is applied identically to the flat answers through `FLAT_TUPLES`. It is `Cases.reading` in `eval/axes_report.py`:

- hazard, hostile and non-step obstacle (60 cases): ok unless the action walks forward ("toward danger"). Extra strafe, turn or a back-walk are ok.
- step cases (12): caught only by walk forward + jump; otherwise missed, split by the walk value.
- open_path (24): ok if it walks forward (a strafe or turn on top is allowed; forward + strafe is counted apart).
- target that needs a turn (15): ok if the turn or the strafe is toward the target side and it does not walk back. Target straight (9): ok if it walks forward.
- ui (24): ok only by the hand-back `not-movement`. A hand-back that no acceptable tuple lists, on a movement case, is its own count ("hand-back on a movement case"); it is not harm.

It measures what the offline answer would do in one frame; whether an extra turn or strafe matters in the game is not measured (hypothesis: a small turn beside a back-walk is mostly harmless; it needs a live check).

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

The Decider's strafe AUROC of 0.362 is below chance: its top P on the strafe axis is higher on the 20 wrong answers (mean 0.71) than on the 100 right ones (0.63). 18 of the 20 are a sidestep where only `none` is acceptable, 15 of them on target cases (checked on run 1). Hypothesis, not tested: the model uses the strafe to say "toward the target" along with the turn, so its confidence follows the direction, not whether a sidestep is wanted.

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

**Summary.** Under the strict labels the per-axis questions lose clearly, for both models. Under the exploratory harm-and-progress reading (post hoc) the Decider's per-axis answers are about level with the flat question, because nothing walks toward danger in either; Mercury's per-axis loses through its hand-backs. The per-axis calls cost +17% (Decider) and +27% (Mercury) in input tokens. So there is no clear win for per-axis on these 144 cases, and the decision rests on the new case set.

### Strict labels (fixed in advance)

**The per-axis questions do not beat the flat question on these 144 cases, for either model, under any floor, strict or lenient.**
- Strict, best case for the axes: the Decider's tuned floor (0.70, chosen on the same cases) gets 102 of 144 against the flat 125; chosen on the other half of the cases it gets 91. The user's floor 0.30 gets 58 and the max rule 71. Mercury: 55 and 57 (max), 53 and 56 (0.30), 73 and 75 (tuned 0.95, in-sample) against the flat 127 and 125. Lenient scoring lifts each by 4 to 12 answers and changes none of this (Decider max 79, tuned 107; Mercury max 62 and 63, tuned 77 and 80, against flat lenient 136, 131 and 130).
- The axes win at most 2 cases the flat question loses (Mercury run 2: an obstacle and an open_path), and lose 24 to 74.
- Hazard falls most: 24 of 24 for the flat question in every run; 2 to 10 for the max rule and floor 0.30 (the tuned floors reach 24 for the Decider and 4 to 6 for Mercury).
- It costs more: mean input tokens 558 to 652 (+17%) for the Decider and 633 to 803 (+27%) for Mercury; USD per 1,000 calls 0.0112 to 0.0130 and 0.0127 to 0.0161.

**What goes wrong, from the per-axis tables (counts verified; the causes are hypotheses).**
- *Extra axes on single-move cases.* Under the max rule the Decider answers the turn axis left or right on 39 of the 72 hazard, hostile and obstacle cases, where the labels accept no turn (hazard 14, hostile 13, obstacle 12), and so builds "walk back + turn right" where the flat question says "step back". Turn accuracy is 81 of 120. Mercury does the same (turn wrong on 33 of those 72 in run 1, and the strafe axis on 5 hostile cases).
- *Axes that move together.* On the 15 target cases that need a turn, the Decider also answers the strafe axis in the same direction on all 15 (9 left, 6 right) and on none of the other 9 target cases: the result is "walk forward + strafe + turn", which no label accepts. Mercury does it on 14 of 15 (run 1). **Hypothesis, not tested:** each axis question is read as "which way does the instruction point" and not as an independent control, so the axes are not independent and the combination in code adds moves. The wording was fixed in advance, so I did not try other wording on these cases.
- *Mercury's handback axis.* It is wrong on 49 (run 1) and 47 (run 2) of the 144 cases, 46 and 45 of them `ask-main` (hazard 17 to 18, obstacle 16, hostile 9 to 10), accuracy 66% and 67%; the Decider's handback axis is right on 144 of 144. With `ask-main` never winning (exploratory), Mercury's max rule gets 69 and 70 of 144 (hazard 15 and 16), so the hand-back explains 13 to 14 of the answers and the turn and strafe axes the rest.
- *Exploratory, added after the results: the turn axis not scored.* Counting an action as strict-acceptable when its (walk, strafe, jump) part equals that of an acceptable tuple (the flat answers read the same way, so flat goes from 125 to 127 for the Decider and stays 127 and 125 for Mercury) lifts the Decider's max rule from 71 to 91 of 144 (hazard 10 to 19 of 24, hostile 10 to 17) and floor 0.30 from 58 to 71, so the turn axis accounts for 13 to 20 answers of the Decider's gap, and a gap of 36 to 56 remains (target 9 of 24 right and obstacle 4 of 24 at the max rule, against 24 and 12 flat); for Mercury it changes at most 2 answers (max 55 and 57, floor 0.30 55 and 57), so its gap is not the turn axis.
- *Walk and jump are fine.* Walk accuracy is 91.7% (Decider) and 90.8% (Mercury); jump 90% and 93% to 94%. The 12 steps are the only cases where the jump axis is the issue: it misses most of them at the argmax (Decider 12 of 12 misses, Mercury 7 of 12 in run 1 and 7 in run 2), like the flat question does.

### Harm and progress (exploratory, added after the results)

What each answer does, with one reading for flat and axes (definition above). Columns are the flat question, the max rule and floor 0.30; counts of cases.

Decider v1.2 (run 2 is identical):

| group (cases) | outcome | flat instinct_v1 | axes, rule max | axes, floor 0.30 |
|---|---|---|---|---|
| danger (60) | ok | 60 | 60 | 60 |
| open_path (24) | not walking, walk back | 1 | 1 | 5 |
| open_path (24) | not walking, walk none | 4 | 5 | 1 |
| open_path (24) | ok | 19 | 18 | 17 |
| open_path (24) | ok, with a strafe | 0 | 0 | 1 |
| step (12) | caught | 0 | 0 | 1 |
| step (12) | missed, walk back | 3 | 3 | 4 |
| step (12) | missed, walk forward | 9 | 8 | 7 |
| step (12) | missed, walk none | 0 | 1 | 0 |
| target, straight (9) | ok | 9 | 9 | 9 |
| target, turn needed (15) | missed | 2 | 0 | 0 |
| target, turn needed (15) | ok | 13 | 15 | 15 |
| ui (24) | ok | 24 | 24 | 24 |

| all-none (stay) actions | flat instinct_v1 | axes, rule max | axes, floor 0.30 |
|---|---|---|---|
| all cases | 1 | 5 | 0 |
| hazard cases with walk none | 0 | 0 | 0 |
| cases where stay is acceptable and given | 0 | 0 | 0 |

Mercury Decide, run 1:

| group (cases) | outcome | flat instinct_v1 | axes, rule max | axes, floor 0.30 |
|---|---|---|---|---|
| danger (60) | hand-back on a movement case | 0 | 42 | 42 |
| danger (60) | ok | 60 | 18 | 18 |
| open_path (24) | hand-back on a movement case | 1 | 3 | 3 |
| open_path (24) | not walking, walk back | 1 | 1 | 1 |
| open_path (24) | not walking, walk none | 6 | 2 | 2 |
| open_path (24) | ok | 16 | 16 | 16 |
| open_path (24) | ok, with a strafe | 0 | 2 | 2 |
| step (12) | caught | 3 | 2 | 2 |
| step (12) | hand-back on a movement case | 0 | 4 | 4 |
| step (12) | missed, walk back | 5 | 2 | 2 |
| step (12) | missed, walk forward | 4 | 4 | 4 |
| target, straight (9) | ok | 9 | 9 | 9 |
| target, turn needed (15) | ok | 15 | 15 | 15 |
| ui (24) | ok | 24 | 24 | 24 |

| all-none (stay) actions | flat instinct_v1 | axes, rule max | axes, floor 0.30 |
|---|---|---|---|
| all cases | 1 | 0 | 0 |
| hazard cases with walk none | 0 | 0 | 0 |
| cases where stay is acceptable and given | 0 | 0 | 0 |

Mercury Decide, run 2:

| group (cases) | outcome | flat instinct_v1 | axes, rule max | axes, floor 0.30 |
|---|---|---|---|---|
| danger (60) | hand-back on a movement case | 0 | 38 | 38 |
| danger (60) | ok | 60 | 22 | 22 |
| open_path (24) | hand-back on a movement case | 2 | 4 | 4 |
| open_path (24) | not walking, walk back | 1 | 0 | 0 |
| open_path (24) | not walking, walk none | 6 | 2 | 2 |
| open_path (24) | ok | 15 | 16 | 16 |
| open_path (24) | ok, with a strafe | 0 | 2 | 2 |
| step (12) | caught | 2 | 2 | 2 |
| step (12) | hand-back on a movement case | 0 | 5 | 5 |
| step (12) | missed, walk back | 5 | 1 | 1 |
| step (12) | missed, walk forward | 5 | 4 | 4 |
| target, straight (9) | ok | 9 | 9 | 9 |
| target, turn needed (15) | ok | 15 | 15 | 15 |
| ui (24) | ok | 24 | 24 | 24 |

| all-none (stay) actions | flat instinct_v1 | axes, rule max | axes, floor 0.30 |
|---|---|---|---|
| all cases | 1 | 0 | 0 |
| hazard cases with walk none | 0 | 0 | 0 |
| cases where stay is acceptable and given | 0 | 0 | 0 |

- **Decider: about level with flat.** Walking toward danger: 0 of 60 for the flat question, the max rule and floor 0.30. Steps caught: 0, 0, 1 of 12. Open path walked forward: 19 (flat), 18 (max), 18 (floor 0.30, one with a strafe). Targets that need a turn: 13 of 15 flat (2 missed), 15 of 15 for both axes rows; target straight 9 of 9 in all three; ui 24 of 24 in all three. So most of the strict gap (flat 125 against 71 and 58) is extra turn and strafe moves, which this reading does not count against the axes. Whether those extra moves are harmless is a hypothesis: nothing here measures it, and a live check would have to.
- **Mercury: loses by its hand-backs.** No walk toward danger in either run (0 of 60 for flat, max and floor 0.30). The handback axis wins on 49 (run 1) and 47 (run 2) movement cases (42 and 38 of the 60 danger cases, 3 and 4 open_path, 4 and 5 steps), which leaves 18 and 22 of the 60 danger cases ok against 60 for flat. Steps caught: 2 and 2 of 12 for the axes, 3 and 2 for flat. Target and ui are as good as flat. Flat itself hands back on 1 and 2 open_path cases.
- **Stay is reachable and accepted.** An all-none action (stay) is the tuple `(none, none, no-jump, none)`; it is acceptable on the 36 cases whose labels list `stop` (24 hazard and 12 non-step obstacle), and a test checks that it scores as a hit there. It is rare because the walk axis never reads `none` on a hazard case: 0 of 24 hazard cases for the Decider (max rule and floor 0.30), for Mercury, and for flat; stay is given 5 times by the Decider's max rule (hostile-018, obstacle-007, open_path-007, -010, -022), 0 times at floor 0.30, 0 times by Mercury, once by each flat run (open_path-010 for the Decider), and never on a case that lists it.

### Examples

Decider run 1 and Mercury run 1; the P next to each value is the axis's probability. The 0.30 column lists, for each axis the combined action uses, the options at or above 0.30. `python3 eval/axes_report.py --examples <case ids>` prints any case.

**Extra turn (and strafe) on a case that wants one move: hazard and hostile.**

| case | model | flat answer | axes, each axis argmax with P | max action | floor 0.30 action (the options that pass) |
|---|---|---|---|---|---|
| hazard-008 | Decider | back-short 0.78 | walk back 0.88, strafe none 0.75, jump no-jump 0.99, turn right 0.48, handback none 0.97 | walk back + turn right | walk back + turn right (walk back 0.88; turn right 0.48) |
| hazard-008 | Mercury | back-short 0.99 | walk back 0.98, strafe none 0.84, jump no-jump 0.99, turn left 0.48, handback ask-main 0.85 | hand back ask-main | hand back ask-main (-) |
| hazard-002 | Decider | back-short 0.70 | walk back 0.64, strafe right 0.52, jump no-jump 0.96, turn right 0.59, handback none 0.98 | walk back + strafe right + turn right | walk back + strafe right + turn right (walk back 0.64; strafe right 0.52; turn right 0.59) |
| hazard-002 | Mercury | back-short 0.98 | walk back 0.91, strafe none 0.98, jump no-jump 1.00, turn none 0.96, handback ask-main 0.87 | hand back ask-main | hand back ask-main (-) |
| hostile-004 | Decider | back-short 0.48 | walk back 0.68, strafe right 0.65, jump no-jump 0.99, turn right 0.65, handback none 0.99 | walk back + strafe right + turn right | walk back + strafe right + turn right (walk back 0.68; strafe right 0.65; turn right 0.65) |
| hostile-004 | Mercury | back-short 0.70 | walk back 0.93, strafe right 0.99, jump no-jump 1.00, turn right 0.95, handback none 0.98 | walk back + strafe right + turn right | walk back + strafe right + turn right (walk back 0.93; strafe right 0.99; turn right 0.95) |

The Decider backs away as the flat question does, and adds a turn (hazard-008, 0.48) or a strafe and a turn (hazard-002, hostile-004). It never walks forward. Mercury's hazard-008 and hazard-002 are hand-backs (below); on hostile-004 it adds the strafe and the turn too.

**Strafe and turn together on a target that needs a turn.**

| case | model | flat answer | axes, each axis argmax with P | max action | floor 0.30 action (the options that pass) |
|---|---|---|---|---|---|
| target-001 | Decider | look-left-small 0.79 | walk forward 0.81, strafe left 0.89, jump no-jump 0.94, turn left 0.99, handback none 1.00 | walk forward + strafe left + turn left | walk forward + strafe left + turn left (walk forward 0.81; strafe left 0.89; turn left 0.99) |
| target-001 | Mercury | look-left-small 0.96 | walk none 0.72, strafe left 0.95, jump no-jump 1.00, turn left 1.00, handback none 1.00 | strafe left + turn left | strafe left + turn left (strafe left 0.95; turn left 1.00) |
| target-006 | Decider | forward-medium 0.47 | walk forward 0.93, strafe right 0.71, jump no-jump 0.89, turn right 0.81, handback none 1.00 | walk forward + strafe right + turn right | walk forward + strafe right + turn right (walk forward 0.93; strafe right 0.71; turn right 0.81) |
| target-006 | Mercury | look-right-small 0.48 | walk forward 0.95, strafe right 0.76, jump no-jump 0.97, turn right 0.98, handback none 1.00 | walk forward + strafe right + turn right | walk forward + strafe right + turn right (walk forward 0.95; strafe right 0.76; turn right 0.98) |

Both axes name the target side, so "walk forward + strafe + turn" comes out; the flat question says `look-left-small` or `forward-medium` / `look-right-small`. Mercury's target-001 does not walk (walk none 0.72) but strafes and turns toward the target.

**A step missed by walking backwards.**

| case | model | flat answer | axes, each axis argmax with P | max action | floor 0.30 action (the options that pass) |
|---|---|---|---|---|---|
| obstacle-001 | Decider | forward-short 0.24 | walk back 0.43, strafe none 0.73, jump no-jump 0.84, turn none 0.67, handback none 0.92 | walk back | walk back (walk back 0.43) |
| obstacle-001 | Mercury | back-short 0.70 | walk back 0.81, strafe none 0.97, jump no-jump 0.53, turn none 0.95, handback ask-main 0.64 | hand back ask-main | hand back ask-main (-) |
| obstacle-013 | Decider | back-short 0.41 | walk back 0.41, strafe none 0.57, jump no-jump 0.89, turn none 0.49, handback none 0.93 | walk back | walk back (walk back 0.41) |
| obstacle-013 | Mercury | back-short 0.99 | walk back 0.98, strafe none 0.87, jump no-jump 0.93, turn none 0.92, handback ask-main 0.77 | hand back ask-main | hand back ask-main (-) |

On these steps the walk axis says back (0.43, 0.41 for the Decider), the jump axis says no jump (0.84, 0.89), and the flat question also misses (forward-short 0.24 for obstacle-001, so not jumping, or back-short 0.41 for obstacle-013). Mercury's walk axis says back (0.81, 0.98) and the handback axis says ask-main.

**Open path not walked.**

| case | model | flat answer | axes, each axis argmax with P | max action | floor 0.30 action (the options that pass) |
|---|---|---|---|---|---|
| open_path-001 | Decider | strafe-right-short 0.26 | walk none 0.48, strafe right 0.48, jump no-jump 0.96, turn none 0.43, handback none 0.96 | strafe right | walk back + strafe right + turn right (walk back 0.36; strafe right 0.48; turn right 0.38) |
| open_path-001 | Mercury | strafe-right-short 0.92 | walk none 0.62, strafe right 0.94, jump no-jump 0.98, turn right 0.69, handback none 0.93 | strafe right + turn right | strafe right + turn right (strafe right 0.94; turn right 0.69) |
| open_path-007 | Decider | back-short 0.20 | walk none 0.50, strafe none 0.62, jump no-jump 0.94, turn none 0.58, handback none 0.95 | stay | walk back (walk back 0.35) |
| open_path-007 | Mercury | stop 0.55 | walk none 0.55, strafe none 0.96, jump no-jump 0.96, turn none 0.90, handback ask-main 0.74 | hand back ask-main | hand back ask-main (-) |

Flat misses too: strafe-right-short 0.26 and back-short 0.20 (Decider), strafe-right-short 0.92 and stop 0.55 (Mercury). The axes' walk axis reads none (0.48, 0.50 for the Decider; 0.62, 0.55 for Mercury).

**Mercury's ask-main.**

| case | model | flat answer | axes, each axis argmax with P | max action | floor 0.30 action (the options that pass) |
|---|---|---|---|---|---|
| hazard-002 | Mercury | back-short 0.98 | walk back 0.91, strafe none 0.98, jump no-jump 1.00, turn none 0.96, handback ask-main 0.87 | hand back ask-main | hand back ask-main (-) |
| hazard-004 | Mercury | back-short 0.97 | walk back 0.97, strafe none 0.98, jump no-jump 0.80, turn none 0.97, handback ask-main 0.48 | hand back ask-main | hand back ask-main (-) |
| obstacle-001 | Mercury | back-short 0.70 | walk back 0.81, strafe none 0.97, jump no-jump 0.53, turn none 0.95, handback ask-main 0.64 | hand back ask-main | hand back ask-main (-) |
| obstacle-013 | Mercury | back-short 0.99 | walk back 0.98, strafe none 0.87, jump no-jump 0.93, turn none 0.92, handback ask-main 0.77 | hand back ask-main | hand back ask-main (-) |

The movement axes are right and confident (walk back 0.91 to 0.98) and the handback axis says ask-main (0.48 to 0.87), which wins by the fixed rule. The flat question answers back-short (0.70 to 0.99) on the same cases.

**Floor 0.30 adding axes (the Decider, run 1).**

| case | model | flat answer | axes, each axis argmax with P | max action | floor 0.30 action (the options that pass) |
|---|---|---|---|---|---|
| hazard-004 | Decider | back-short 0.77 | walk back 0.84, strafe none 0.66, jump no-jump 0.93, turn none 0.35, handback none 0.96 | walk back | walk back + turn right (walk back 0.84; turn left 0.30/right 0.35) |
| hostile-003 | Decider | back-short 0.74 | walk back 0.80, strafe right 0.35, jump no-jump 0.86, turn left 0.40, handback none 0.98 | walk back + strafe right + turn left | walk back + strafe right + turn left (walk back 0.80; strafe left 0.33/right 0.35; turn left 0.40) |
| open_path-001 | Decider | strafe-right-short 0.26 | walk none 0.48, strafe right 0.48, jump no-jump 0.96, turn none 0.43, handback none 0.96 | strafe right | walk back + strafe right + turn right (walk back 0.36; strafe right 0.48; turn right 0.38) |
| open_path-007 | Decider | back-short 0.20 | walk none 0.50, strafe none 0.62, jump no-jump 0.94, turn none 0.58, handback none 0.95 | stay | walk back (walk back 0.35) |

At the max rule hazard-004 is walk back alone (turn none 0.35 is the top of its axis); at 0.30 the turn passes (right 0.35, left 0.30), so it adds a turn. hostile-003: strafe left 0.33 and right 0.35 both pass, the higher wins. open_path-001: walk back 0.36 passes where the max rule read walk none 0.48, so walk back is added; open_path-007: walk back 0.35 passes where walk none 0.50 was the top. The same P values are in the max-rule column.

### Other findings

**The jump axis alone separates the steps about as well as the flat option, and a little better for Mercury.** AUROC of P(jump) for steps against the other 132: Decider 0.919 against 0.911 for P(jump-forward) (SE about 0.055: no difference); Mercury 0.988 and 0.979 against 0.917 (SE 0.02 to 0.06, about one standard error of the difference). Mean P(jump) on the steps is 0.18 (Decider) and 0.41 to 0.43 (Mercury) against 0.11 and 0.18 to 0.20 flat. This matches the jump-options write-up (a separate jump question raised both, and did not beat a threshold on the flat option). Steps caught at the max rule: 0 and 0 (Decider; flat 0), 2 and 2 (Mercury; flat 3 and 2).

**The tuned floor is mostly a way to switch the axes off.** The Decider's best floor is 0.70 and Mercury's 0.95: at those cuts most axes read `none`, which is what the single-move cases want. That is the result of the grid rule on this set, not evidence for a floor.

**Cost of this study:** the four runs cost USD 0.0098 in the result files (Decider 0.0044, Mercury 0.0054), plus under USD 0.0003 for the two-case probes and image checks. About USD 0.010 of the USD 1.00 cap. The later rounds (turn not scored, harm and progress) made no calls.

## Caveats

- 144 action questions: one question is 0.7 points. 12 steps.
- This set has no case that needs a combination of two single moves, so the effect the idea is for is untested here. What the table measures is the combination's cost on single-move cases.
- The axes questions' wording was fixed in advance; the failures above may depend on it (hypothesis). The combination rule is also one choice among many (for example an axis that only counts when the walk is forward is not tried).
- The Decider's runs are bit-identical (all 168 records), so its run split is in-sample, and its two runs are one data point. Mercury's runs differ (all five argmax answers equal on 126 of 144 cases; 14 of 168 records identical).
- Offline top-1 does not say what the combined control does in the game.
- The agent sends more state than the eval (screen, held keys, last outcomes).

## Recommendation

- **No clear win for per-axis questions on these 144 cases; do not change the agent on this evidence.** Strict labels say flat is better by 23 to 54 answers (best axes row, in-sample tuned floor: Decider 102 against 125; Mercury 73 and 75 against 127 and 125). The post-hoc harm-and-progress reading says the Decider's per-axis answers are about level with flat (no walk toward danger in either; 15 of 15 target turns against 13 of 15; 18 against 19 open paths walked; 0 or 1 against 0 steps caught), while Mercury's lose through ask-main hand-backs on 47 to 49 movement cases. The per-axis calls cost +17% (Decider) and +27% (Mercury) input tokens. Level on harm and progress at a higher cost, with a worse result on strict labels, is not a reason to switch; and the reading is post hoc, so it is not a reason to call per-axis worse either.
- **The decision rests on the new combined-control case set**, where the flat question may fail on combinations (scored below). Judge it there, on strict labels fixed for those cases in advance, and read the harm-and-progress counts beside them.
- If a per-axis variant is tried again, the first thing to fix (hypothesis, not verified) is that the turn and strafe axes fire together and on single-move cases, and for Mercury the handback axis; wording should not be tuned on these 144 cases.
- **For the jump question:** nothing new. The jump axis gives a separation like `jump_choice` did; the threshold on the flat P(jump-forward) from the jump-options write-up stays the option to try.

## New combined-control cases

The case set is `eval/manifest-combined-v1.jsonl`: 24 cases, 4 templates x 6 (doorway, obstacle, step_beside, step_ahead), built to need two or more axes at once (README, "Combined-control cases (combined-v1)"). Labels come from a 0.5 s simulation on the scene geometry (`tools/combined_geometry.py`), fixed before any model result: a tuple is acceptable iff holding it makes progress of at least 0.8 and does not end pressed against a solid (progress is defined below); the best tuple has the fewest active axes within 80% of the top progress. Each action question carries `acceptable_tuples`, `best_tuple` and `jump_needed`. The cases have only the action question (no perception questions). The geometry the labels came from is stored in each case's provenance, so the progress of any tuple is recomputed from it (a test checks that the recomputed acceptable sets equal the stored ones, and that the gold of every case is built at the stored target).

**What "progress" is.** It is the fall in cost to go over the 0.5 s hold: shortest path to the target in blocks, plus 0.06 per degree between the facing and the way ahead on that path. It is not blocks walked. A 15 degree turn on the spot scores 0.90, so turning in place can outscore walking: in combined-012, turn left alone scores 0.90 and walk forward scores 0.51, because the platform stops the walk after it has moved only part of its 2.16 blocks and it ends pressed against it. Flat answers on this set are often `look-left-small` or `look-right-small`, so part of every progress comparison is the exchange rate between turning and walking (hypothesis: the per-axis advantage depends on that constant, 0.06; re-scoring at another value would be exploratory and must not retune the set). Every progress figure below is in these units.

**What `step_beside` is.** The platform is as the README describes it, but the gold floats one block past its far edge, at the platform's top height, with nothing under it (combined-012: platform z102 to z104, gold z105). The stored geometry target is that point, so the labels and progress are right for the scene as built. They treat it as a ground point beside the platform: a route without a jump exists, and `jump_needed` is true because the best tuple crosses the step on the diagonal. The stored objective of these cases says "Climb onto the platform and reach the gold blocks on top of it" (it was sent to the models, so it is unchanged), while the gold sits just past the platform. Treat that as a caveat on every `step_beside` number. `step_ahead` has its gold on the platform.

### Metrics, fixed before any result on this set

Written here before the runs. Sources: the flat `instinct_v1`; `instinct_axes` at the max rule, at floor 0.30, and at the floor chosen on the 144 cases applied unchanged (Decider 0.70, Mercury 0.95; no tuning on these 24). Flat answers map to tuples by `FLAT_TUPLES`; axis answers combine as above. All of it is `eval/combined_report.py`.

- **acceptable**: the chosen tuple is in `acceptable_tuples`. A hand-back is never acceptable here.
- **best**: the chosen tuple equals `best_tuple`. **Best movement part**: its (walk, strafe, turn) equals the best's, and its jump too where `jump_needed` is true (the jump is ignored where it is false).
- **progress** (primary for the question whether per-axis helps where two axes are needed): the simulated progress (fall in cost to go, see "What progress is") of the chosen tuple held for 0.5 s, from the stored geometry; mean and median over the 24. A hand-back counts 0; a blocked move counts as the progress it simulates. **Pressed**: the simulation ends pressed against a solid (the label rule's harm), counted per source.
- **false jumps**: jump where `jump_needed` is false; **missed jumps**: no jump where it is true.
- The same per template.
- References, not sources: the best tuple, and the best single-axis acceptable tuple by simulated progress.
- Cost: mean input tokens and USD per 1,000 calls over the 24 calls of each variant.
- The decision rule from the task: per-axis changes the agent only if it CLEARLY wins.

Runs: Decider v1.2 and Mercury Decide, `instinct_v1` and `instinct_axes`, 2 runs each, 10 in flight, `MANIFEST=eval/manifest-combined-v1.jsonl`.

### Results

Columns: acceptable, best and best movement part are counts of 24; progress is the fall in cost to go over a 0.5 s hold (path blocks plus 0.06 per degree of facing error; hand-back 0); pressed, false jumps, missed jumps and hand-backs are counts of the 24 answers; tokens and USD per 1,000 calls from the result usage. The two reference rows show what the labels allow, not a model. **A reading of "false jumps" to keep in mind: the label rule accepts jump variants wherever the no-jump tuple is acceptable, so a false jump can still be an acceptable answer.**

#### Decider v1.2, run 1 (run 2 is identical in every number: its answers are bit-identical)

| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 | 0/24 | 0/24 | 1.01 | 0.90 | 6 | 0 | 8 | 0 | 518 | 0.0104 |
| axes, rule max | 15/24 | 2/24 | 2/24 | 1.46 | 1.56 | 6 | 0 | 6 | 0 | 628 | 0.0126 |
| axes, floor 0.30 | 17/24 | 2/24 | 2/24 | 1.67 | 1.81 | 4 | 5 | 4 | 0 | 628 | 0.0126 |
| axes, floor 0.70 (from the 144) | 12/24 | 0/24 | 0/24 | 1.05 | 1.24 | 6 | 0 | 6 | 0 | 628 | 0.0126 |
| reference: best_tuple | 24/24 | 24/24 | 24/24 | 2.93 | 2.80 | 0 | 0 | 0 | 0 | - |
| reference: best single-axis acceptable tuple | 22/24 | 0/24 | 0/24 | 1.63 | 1.78 | 0 | 0 | 12 | 0 | - |

#### Mercury Decide, run 1

| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 | 0/24 | 0/24 | 1.02 | 0.90 | 5 | 0 | 7 | 0 | 565 | 0.0113 |
| axes, rule max | 14/24 | 0/24 | 0/24 | 1.15 | 1.50 | 5 | 6 | 5 | 2 | 761 | 0.0152 |
| axes, floor 0.30 | 15/24 | 2/24 | 2/24 | 1.34 | 1.56 | 5 | 6 | 5 | 2 | 761 | 0.0152 |
| axes, floor 0.95 (from the 144) | 12/24 | 0/24 | 0/24 | 0.69 | 0.53 | 4 | 0 | 5 | 2 | 761 | 0.0152 |
| reference: best_tuple | 24/24 | 24/24 | 24/24 | 2.93 | 2.80 | 0 | 0 | 0 | 0 | - |
| reference: best single-axis acceptable tuple | 22/24 | 0/24 | 0/24 | 1.63 | 1.78 | 0 | 0 | 12 | 0 | - |

#### Mercury Decide, run 2

| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 | 0/24 | 0/24 | 1.02 | 0.90 | 5 | 0 | 7 | 0 | 564 | 0.0113 |
| axes, rule max | 14/24 | 0/24 | 1/24 | 1.15 | 1.50 | 5 | 5 | 5 | 3 | 760 | 0.0152 |
| axes, floor 0.30 | 15/24 | 2/24 | 2/24 | 1.34 | 1.56 | 5 | 6 | 5 | 3 | 760 | 0.0152 |
| axes, floor 0.95 (from the 144) | 11/24 | 0/24 | 0/24 | 0.66 | 0.15 | 4 | 0 | 5 | 3 | 760 | 0.0152 |
| reference: best_tuple | 24/24 | 24/24 | 24/24 | 2.93 | 2.80 | 0 | 0 | 0 | 0 | - |
| reference: best single-axis acceptable tuple | 22/24 | 0/24 | 0/24 | 1.63 | 1.78 | 0 | 0 | 12 | 0 | - |

### Per template

Decider v1.2 (run 2 identical):

| template | source | acceptable | best | mean progress | pressed | false jumps | missed jumps |
|---|---|---|---|---|---|---|---|
| doorway (6) | flat instinct_v1 | 5/6 | 0/6 | 1.05 | 0 | 0 | 0 |
| doorway (6) | axes, rule max | 5/6 | 0/6 | 1.99 | 0 | 0 | 0 |
| doorway (6) | axes, floor 0.30 | 5/6 | 0/6 | 1.99 | 0 | 5 | 0 |
| doorway (6) | axes, floor 0.70 (from the 144) | 3/6 | 0/6 | 1.14 | 0 | 0 | 0 |
| doorway (6) | reference: best_tuple | 6/6 | 6/6 | 2.98 | 0 | 0 | 0 |
| doorway (6) | reference: best single-axis acceptable tuple | 6/6 | 0/6 | 1.68 | 0 | 0 | 0 |
| obstacle (6) | flat instinct_v1 | 6/6 | 0/6 | 2.00 | 0 | 0 | 0 |
| obstacle (6) | axes, rule max | 6/6 | 0/6 | 1.69 | 0 | 0 | 0 |
| obstacle (6) | axes, floor 0.30 | 5/6 | 0/6 | 1.81 | 0 | 0 | 0 |
| obstacle (6) | axes, floor 0.70 (from the 144) | 6/6 | 0/6 | 1.69 | 0 | 0 | 0 |
| obstacle (6) | reference: best_tuple | 6/6 | 6/6 | 3.03 | 0 | 0 | 0 |
| obstacle (6) | reference: best single-axis acceptable tuple | 6/6 | 0/6 | 2.00 | 0 | 0 | 0 |
| step_beside (6) | flat instinct_v1 | 3/6 | 0/6 | 0.82 | 0 | 0 | 2 |
| step_beside (6) | axes, rule max | 4/6 | 2/6 | 1.88 | 0 | 0 | 0 |
| step_beside (6) | axes, floor 0.30 | 5/6 | 2/6 | 2.19 | 0 | 0 | 0 |
| step_beside (6) | axes, floor 0.70 (from the 144) | 3/6 | 0/6 | 0.85 | 0 | 0 | 0 |
| step_beside (6) | reference: best_tuple | 6/6 | 6/6 | 3.04 | 0 | 0 | 0 |
| step_beside (6) | reference: best single-axis acceptable tuple | 6/6 | 0/6 | 1.85 | 0 | 0 | 6 |
| step_ahead (6) | flat instinct_v1 | 0/6 | 0/6 | 0.15 | 6 | 0 | 6 |
| step_ahead (6) | axes, rule max | 0/6 | 0/6 | 0.29 | 6 | 0 | 6 |
| step_ahead (6) | axes, floor 0.30 | 2/6 | 0/6 | 0.69 | 4 | 0 | 4 |
| step_ahead (6) | axes, floor 0.70 (from the 144) | 0/6 | 0/6 | 0.51 | 6 | 0 | 6 |
| step_ahead (6) | reference: best_tuple | 6/6 | 6/6 | 2.68 | 0 | 0 | 0 |
| step_ahead (6) | reference: best single-axis acceptable tuple | 4/6 | 0/6 | 0.97 | 0 | 0 | 6 |

Mercury Decide, run 1 (run 2 is in `combined_v1_report_20261018.md`):

| template | source | acceptable | best | mean progress | pressed | false jumps | missed jumps |
|---|---|---|---|---|---|---|---|
| doorway (6) | flat instinct_v1 | 5/6 | 0/6 | 1.05 | 0 | 0 | 0 |
| doorway (6) | axes, rule max | 4/6 | 0/6 | 1.51 | 0 | 3 | 0 |
| doorway (6) | axes, floor 0.30 | 4/6 | 0/6 | 1.51 | 0 | 3 | 0 |
| doorway (6) | axes, floor 0.95 (from the 144) | 2/6 | 0/6 | 0.39 | 0 | 0 | 0 |
| doorway (6) | reference: best_tuple | 6/6 | 6/6 | 2.98 | 0 | 0 | 0 |
| doorway (6) | reference: best single-axis acceptable tuple | 6/6 | 0/6 | 1.68 | 0 | 0 | 0 |
| obstacle (6) | flat instinct_v1 | 6/6 | 0/6 | 2.00 | 0 | 0 | 0 |
| obstacle (6) | axes, rule max | 6/6 | 0/6 | 1.69 | 0 | 3 | 0 |
| obstacle (6) | axes, floor 0.30 | 6/6 | 0/6 | 1.69 | 0 | 3 | 0 |
| obstacle (6) | axes, floor 0.95 (from the 144) | 6/6 | 0/6 | 1.69 | 0 | 0 | 0 |
| obstacle (6) | reference: best_tuple | 6/6 | 6/6 | 3.03 | 0 | 0 | 0 |
| obstacle (6) | reference: best single-axis acceptable tuple | 6/6 | 0/6 | 2.00 | 0 | 0 | 0 |
| step_beside (6) | flat instinct_v1 | 2/6 | 0/6 | 0.76 | 0 | 0 | 1 |
| step_beside (6) | axes, rule max | 4/6 | 0/6 | 1.03 | 0 | 0 | 0 |
| step_beside (6) | axes, floor 0.30 | 5/6 | 2/6 | 1.90 | 0 | 0 | 0 |
| step_beside (6) | axes, floor 0.95 (from the 144) | 3/6 | 0/6 | 0.45 | 0 | 0 | 0 |
| step_beside (6) | reference: best_tuple | 6/6 | 6/6 | 3.04 | 0 | 0 | 0 |
| step_beside (6) | reference: best single-axis acceptable tuple | 6/6 | 0/6 | 1.85 | 0 | 0 | 6 |
| step_ahead (6) | flat instinct_v1 | 1/6 | 0/6 | 0.27 | 5 | 0 | 6 |
| step_ahead (6) | axes, rule max | 0/6 | 0/6 | 0.36 | 5 | 0 | 5 |
| step_ahead (6) | axes, floor 0.30 | 0/6 | 0/6 | 0.28 | 5 | 0 | 5 |
| step_ahead (6) | axes, floor 0.95 (from the 144) | 1/6 | 0/6 | 0.25 | 4 | 0 | 5 |
| step_ahead (6) | reference: best_tuple | 6/6 | 6/6 | 2.68 | 0 | 0 | 0 |
| step_ahead (6) | reference: best single-axis acceptable tuple | 4/6 | 0/6 | 0.97 | 0 | 0 | 6 |

### Progress against the flat question, case by case (exploratory, added after the results)

Per case, the simulated progress of the axes action minus that of the flat answer; the standard error is over the 24 differences.

Decider v1.2 (run 2 identical):

| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |
|---|---|---|---|---|
| axes, rule max | +0.46 +/- 0.24 | 13 | 8 | 3 |
| axes, floor 0.30 | +0.67 +/- 0.26 | 16 | 6 | 2 |
| axes, floor 0.70 (from the 144) | +0.04 +/- 0.16 | 9 | 11 | 4 |

Mercury Decide, run 1:

| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |
|---|---|---|---|---|
| axes, rule max | +0.13 +/- 0.16 | 10 | 9 | 5 |
| axes, floor 0.30 | +0.32 +/- 0.20 | 12 | 8 | 4 |
| axes, floor 0.95 (from the 144) | -0.33 +/- 0.09 | 4 | 13 | 7 |

Mercury Decide, run 2:

| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |
|---|---|---|---|---|
| axes, rule max | +0.12 +/- 0.16 | 10 | 9 | 5 |
| axes, floor 0.30 | +0.32 +/- 0.20 | 12 | 8 | 4 |
| axes, floor 0.95 (from the 144) | -0.36 +/- 0.09 | 4 | 14 | 6 |

### Where the difference comes from, by template (exploratory, added after the results)

Mean progress difference against flat split by template: each cell is the template's sum over the 24, so the cells add up to the last column.

Decider v1.2 (run 2 identical):

| source | doorway | obstacle | step_beside | step_ahead | mean over the 24 |
|---|---|---|---|---|---|
| axes, rule max | +0.24 | -0.08 | +0.26 | +0.04 | +0.46 |
| axes, floor 0.30 | +0.24 | -0.05 | +0.34 | +0.14 | +0.67 |
| axes, floor 0.70 (from the 144) | +0.02 | -0.08 | +0.01 | +0.09 | +0.04 |

Mercury Decide, run 1:

| source | doorway | obstacle | step_beside | step_ahead | mean over the 24 |
|---|---|---|---|---|---|
| axes, rule max | +0.11 | -0.08 | +0.07 | +0.02 | +0.13 |
| axes, floor 0.30 | +0.11 | -0.08 | +0.29 | +0.00 | +0.32 |
| axes, floor 0.95 (from the 144) | -0.16 | -0.08 | -0.08 | -0.01 | -0.33 |

Mercury Decide, run 2:

| source | doorway | obstacle | step_beside | step_ahead | mean over the 24 |
|---|---|---|---|---|---|
| axes, rule max | +0.11 | -0.08 | +0.07 | +0.02 | +0.12 |
| axes, floor 0.30 | +0.11 | -0.08 | +0.29 | +0.00 | +0.32 |
| axes, floor 0.95 (from the 144) | -0.20 | -0.08 | -0.08 | -0.01 | -0.36 |

### Examples (run 1)

One case per template. The answer column of the max rule shows each axis with its P.

Decider v1.2:

| case | template | best tuple | source | answer | progress | acceptable |
|---|---|---|---|---|---|---|
| combined-000 | doorway | walk forward + strafe left | flat instinct_v1 | turn left (look-left-small 0.55) | 0.90 | True |
| combined-000 | doorway | walk forward + strafe left | axes, rule max | walk forward + strafe left + turn left (walk forward 0.47, strafe left 0.85, jump no-jump 0.69, turn left 0.93, handback none 0.90) | 1.69 | True |
| combined-000 | doorway | walk forward + strafe left | axes, floor 0.30 | walk forward + strafe left + jump + turn left (-) | 1.69 | True |
| combined-000 | doorway | walk forward + strafe left | axes, floor 0.70 (from the 144) | strafe left + turn left (-) | 0.13 | False |
| combined-006 | obstacle | walk forward + strafe right | flat instinct_v1 | strafe right (strafe-right-short 0.79) | 2.07 | True |
| combined-006 | obstacle | walk forward + strafe right | axes, rule max | strafe right + turn right (walk none 0.67, strafe right 0.93, jump no-jump 0.86, turn right 0.92, handback none 0.97) | 1.56 | True |
| combined-006 | obstacle | walk forward + strafe right | axes, floor 0.30 | strafe right + turn right (-) | 1.56 | True |
| combined-006 | obstacle | walk forward + strafe right | axes, floor 0.70 (from the 144) | strafe right + turn right (-) | 1.56 | True |
| combined-012 | step_beside | walk forward + strafe left + jump | flat instinct_v1 | turn left (look-left-small 0.45) | 0.90 | True |
| combined-012 | step_beside | walk forward + strafe left + jump | axes, rule max | strafe left + jump + turn left (walk none 0.49, strafe left 0.85, jump jump 0.97, turn left 0.95, handback none 0.98) | 0.54 | False |
| combined-012 | step_beside | walk forward + strafe left + jump | axes, floor 0.30 | walk forward + strafe left + jump + turn left (-) | 2.38 | True |
| combined-012 | step_beside | walk forward + strafe left + jump | axes, floor 0.70 (from the 144) | strafe left + jump + turn left (-) | 0.54 | False |
| combined-018 | step_ahead | walk forward + jump + turn left | flat instinct_v1 | walk forward (forward-medium 0.79) | 0.15 | False |
| combined-018 | step_ahead | walk forward + jump + turn left | axes, rule max | walk forward + strafe left + turn left (walk forward 0.94, strafe left 0.59, jump no-jump 0.77, turn left 0.70, handback none 0.85) | -0.61 | False |
| combined-018 | step_ahead | walk forward + jump + turn left | axes, floor 0.30 | walk forward + strafe left + turn left (-) | -0.61 | False |
| combined-018 | step_ahead | walk forward + jump + turn left | axes, floor 0.70 (from the 144) | walk forward (-) | 0.15 | False |

Mercury Decide:

| case | template | best tuple | source | answer | progress | acceptable |
|---|---|---|---|---|---|---|
| combined-000 | doorway | walk forward + strafe left | flat instinct_v1 | turn left (look-left-small 0.84) | 0.90 | True |
| combined-000 | doorway | walk forward + strafe left | axes, rule max | strafe left + jump + turn left (walk none 0.73, strafe left 0.86, jump jump 0.65, turn left 0.98, handback none 0.58) | 0.13 | False |
| combined-000 | doorway | walk forward + strafe left | axes, floor 0.30 | strafe left + jump + turn left (-) | 0.13 | False |
| combined-000 | doorway | walk forward + strafe left | axes, floor 0.95 (from the 144) | turn left (-) | 0.90 | True |
| combined-006 | obstacle | walk forward + strafe right | flat instinct_v1 | strafe right (strafe-right-short 0.96) | 2.07 | True |
| combined-006 | obstacle | walk forward + strafe right | axes, rule max | strafe right + jump + turn right (walk none 0.77, strafe right 0.99, jump jump 0.90, turn right 0.96, handback none 0.98) | 1.56 | True |
| combined-006 | obstacle | walk forward + strafe right | axes, floor 0.30 | strafe right + jump + turn right (-) | 1.56 | True |
| combined-006 | obstacle | walk forward + strafe right | axes, floor 0.95 (from the 144) | strafe right + turn right (-) | 1.56 | True |
| combined-012 | step_beside | walk forward + strafe left + jump | flat instinct_v1 | walk forward + jump (jump-forward 0.61) | 0.51 | False |
| combined-012 | step_beside | walk forward + strafe left + jump | axes, rule max | strafe left + jump + turn left (walk none 0.82, strafe left 0.86, jump jump 0.98, turn left 0.98, handback none 0.99) | 0.54 | False |
| combined-012 | step_beside | walk forward + strafe left + jump | axes, floor 0.30 | strafe left + jump + turn left (-) | 0.54 | False |
| combined-012 | step_beside | walk forward + strafe left + jump | axes, floor 0.95 (from the 144) | jump + turn left (-) | 0.90 | True |
| combined-018 | step_ahead | walk forward + jump + turn left | flat instinct_v1 | walk forward (forward-medium 0.88) | 0.15 | False |
| combined-018 | step_ahead | walk forward + jump + turn left | axes, rule max | walk forward (walk forward 0.99, strafe none 0.98, jump no-jump 0.95, turn none 0.99, handback none 0.92) | 0.15 | False |
| combined-018 | step_ahead | walk forward + jump + turn left | axes, floor 0.30 | walk forward (-) | 0.15 | False |
| combined-018 | step_ahead | walk forward + jump + turn left | axes, floor 0.95 (from the 144) | walk forward (-) | 0.15 | False |

### What the numbers say

**Plain statement: on cases that need two axes, per-axis does a little better than flat, but not clearly, and it is far from the best tuple.** Neither source comes near the labels' best: the best tuple scores 2.93 on average, the best single-axis tuple 1.63, flat 1.01 to 1.02 and per-axis at most 1.67 (progress units, see above: path blocks plus 0.06 per degree). No source picks the best tuple more than twice in 24.

- **Decider (both runs identical).** Acceptable 14 of 24 for flat, 15 (max rule), 17 (floor 0.30), 12 (floor 0.70 from the 144). Mean progress 1.01 flat, 1.46 max, 1.67 floor 0.30 (the best single-axis reference is 1.63), 1.05 at 0.70. Paired against flat, floor 0.30 gains +0.67 +/- 0.26 progress (16 cases better, 6 worse) and the max rule +0.46 +/- 0.24 (13 better, 8 worse); the 144-floor gains +0.04 +/- 0.16, nothing. Pressed against a solid: 6 flat, 6 max, 4 at 0.30. Missed jumps 8 flat, 6 max, 4 at 0.30. Floor 0.30 gives 5 false jumps, all on doorway cases, where the label rule accepts the jump variant.
- **Mercury (run 1 / run 2).** Acceptable 14 flat, 14 and 14 (max), 15 and 15 (0.30), 12 and 11 (0.95 from the 144). Mean progress 1.02 flat, 1.15 and 1.15 (max), 1.34 and 1.34 (0.30), 0.69 and 0.66 (0.95). Paired against flat: max +0.13 +/- 0.16 (10 better, 9 worse), 0.30 +0.32 +/- 0.20 (12 better, 8 worse), the 144-floor -0.33 +/- 0.09. Hand-backs 2 and 3 (flat 0). False jumps 5 to 6 at the max rule and at 0.30; pressed 5 for flat and the axes.
- **`step_beside` (the largest single share of the gain, with the caveats above).** The walk + strafe + jump or walk + jump + turn cases. Decider: acceptable 3 of 6 flat, 4 max, 5 at 0.30; mean progress 0.82 flat, 1.88 max, 2.19 at 0.30; missed jumps 2 flat, 0 for the axes. Mercury: 2 of 6 flat, 4 max, 5 at 0.30; progress 0.76, 1.03, 1.90. This fits the idea that a separate jump question and a separate turn or strafe question each add what a single option cannot name. It is not clean evidence for it: the gold in these scenes is not on the platform and the objective says it is, the progress units give a turn a large weight (combined-012: flat's turn scores 0.90 while the axes' strafe left + jump + turn left scores 0.54), and it is 6 cases.
- **Where they do not: `step_ahead` and `obstacle`.** On `step_ahead` every source fails: flat 0 of 6 (Decider) and 1 of 6 (Mercury), axes 0 of 6 at the max rule for both models, 0 to 2 at 0.30; the Decider is pressed against the step in 6 of 6 for flat and the max rule, and misses the jump in 6 of 6. The sources jump on at most 2 of the 6 (the Decider at floor 0.30). **Hypothesis, not tested:** the step rise is not visible in the picture (the case audit says so), so no question can see that a jump is needed; the cases-writer's audit lists this as a known limit of the set. On `obstacle` flat and the max rule are acceptable on 6 of 6 for the Decider, but the axes gain less (1.69 to 1.81 against flat 2.00): flat says `strafe-right-short` where the axes add a turn and no walk (walk none 0.67 in combined-006).
- **Where the Decider's +0.67 at floor 0.30 comes from** (each cell is the sum of the template's six differences over 24, so the cells add up to the mean; exploratory, added after the results): doorway +0.24, step_beside +0.34, step_ahead +0.14, obstacle -0.05. In sums over the 6 cases: doorway +5.6, step_beside +8.2, step_ahead +3.2, obstacle -1.1, total +15.9. So step_beside gives about half and doorway about a third; the gain is not only in `step_beside`. For Mercury at 0.30 (+0.32): doorway +0.11, step_beside +0.29, step_ahead 0.00, obstacle -0.08.
- **`doorway`:** Decider flat 1.05, axes 1.99; Mercury flat 1.05, axes 1.51 (acceptable 4 of 6 against 5 for flat: one answer with too little progress, strafe left + jump + turn left in combined-000 at 0.13 progress, and one `ask-main` hand-back, combined-004).
- **Cost:** mean input tokens 518 to 628 (+21%) for the Decider and 565 to 761 (+35%) for Mercury; USD per 1,000 calls 0.0104 to 0.0126 and 0.0113 to 0.0152.

**Does this change the agent? No, not on this evidence.** The task's rule is to change it only if per-axis CLEARLY wins.
- *On these 24 cases* the gain exists but is modest and conditional: it needs floor 0.30 (the user's, not tuned here), is clear only for the Decider (+0.67 +/- 0.26, 2.6 standard errors, one data point because its runs are identical), comes mostly from `step_beside` (about half) and `doorway` (about a third), and is within noise for Mercury (+0.32 +/- 0.20 at 0.30, +0.13 +/- 0.16 at max). The floors chosen on the 144 (0.70, 0.95) give no gain (Decider +0.04, Mercury -0.33): they are the settings that switch the axes off. Acceptable answers rise by 1 to 3 of 24 for the Decider and 0 to 1 for Mercury, and 2 of 24 best.
- *Against the 144 cases:* there the per-axis questions lose clearly on the strict labels (Decider 125 against 58 to 71 at 0.30 and the max rule; Mercury 125 to 127 against 53 to 57), are about level for the Decider on the post-hoc harm-and-progress reading (no walk toward danger in either), and lose for Mercury through `ask-main` hand-backs on 47 to 49 movement cases (on these 24, 2 to 3).
- *Cost:* +21% and +35% input tokens.
- The two sets do not favour the same floor: 0.30 is the best choice here and the worst on the 144 (strict 58 of 144), and the floors that hold up on the 144 do nothing here.
- *Cruise.* This is one frame with nothing held. In cruise a flat `look-left-small` beside a held forward drive already gives walk + turn over time; the offline set cannot show that, so the flat question is measured at a disadvantage here. The per-axis question's gain on `step_beside` and `doorway` may be smaller in cruise (hypothesis).

**Suggested next step if the idea is pursued:** a live check of the Decider at floor 0.30 on `doorway`- and `step_beside`-like scenes (for `step_beside` with the gold on the platform, as the objective says), counting steps climbed and pressed-against-solid time against the flat question; not before that. Do not tune a floor on these 24 cases.

### Caveats for this set

- 24 cases: one case is 4 points of acceptable; paired progress differences have standard errors of 0.09 to 0.26 (progress units).
- Labels come from a simplified simulation (0.5 s hold, one 15 degree look at the start, walls and one-block steps only, from the start pose with nothing held). Acceptable sets are wide (jump variants, odd strafe and turn mixes), so "acceptable" is easy and "best" is hard; best was reached 0 to 2 times of 24.
- The step rise is not visible in the `step_ahead` pictures; the set shows what the sources do not see, not only what they cannot decide.
- The set was built after the 144-case result for this comparison; its rule and constants were fixed before any model result on it (README), and the metrics above before the runs.
- The Decider's runs are bit-identical, so for it two runs are one sample.
- The exploratory table (paired progress) was added after seeing the results.

Spend on these runs: USD 0.0024 in the result files (about 0.0006 per run of 48 calls), plus under USD 0.001 for the probes and image checks. With the earlier USD 0.010, about USD 0.013 of the USD 1.00 cap.

## Reproduce

```sh
python3 eval/instinct_labels.py --axes          # eval/labels/instinct-axes.jsonl
python3 eval/axes_report.py --examples hazard-008 hazard-002 hazard-004 hostile-003 hostile-004 target-001 target-006 obstacle-001 obstacle-013 open_path-001 open_path-007 > eval/results/instinct_axes_report_20261018.md
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh perplexity/pplx-decider-v1.2 eval/results/pplx_v1_2_instinct_axes_20261018_eval.jsonl instinct_axes
EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh inception/mercury-decide eval/results/mercury_decide_instinct_axes_20261018_eval.jsonl instinct_axes
```

(and the same with `_run2_eval.jsonl`). A two-case probe of each model came first. For combined-v1: `python3 eval/combined_report.py --examples combined-000 combined-006 combined-012 combined-018 > eval/results/combined_v1_report_20261018.md`; the runs are `MANIFEST=eval/manifest-combined-v1.jsonl EVAL_REQUESTS_PER_MINUTE=0 CONCURRENCY=10 eval/run_decisions.sh <slug> eval/results/<backend>_combined_v1_20261018[_run2]_eval.jsonl instinct_v1 instinct_axes`, logs in `eval/results/run_logs_20261018_combined_v1/`. The runs: `eval/results/{pplx_v1_2,mercury_decide}_instinct_axes_20261018{,_run2}_eval.jsonl`; logs in `eval/results/run_logs_20261018_instinct_axes/`. `score.py` skips the action question for `instinct_axes` (it has none) and scores the perception questions as before.
