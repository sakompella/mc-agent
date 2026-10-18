## What the case set can show: 144 action cases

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

## Decider v1.2

Spend on instinct_axes (both runs): USD 0.0044

### Decider v1.2, run 1: combined action

| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 (86.8%) | 136/144 | 24/24 | 0/12 | 0/132 | 558 | 0.0112 |
| axes, rule max | max | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 | 652 | 0.0130 |
| axes, floor 0.30 | 0.30 | 58/144 (40.3%) | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) | 652 | 0.0130 |
| axes, floor tuned | 0.70 (in-sample) | 102/144 (70.8%) | 107/144 | 24/24 | 0/12 | 0/132 | 652 | 0.0130 |
| axes, rule max, ask-main never wins (exploratory) | max | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 | 652 | 0.0130 |

### Decider v1.2, run 1: by category, strict (lenient in brackets where it differs)

| source | obstacle | hazard | hostile | open_path | target | ui |
|---|---|---|---|---|---|---|
| flat instinct_v1 | 12/24 (21/24) | 24/24 | 24/24 | 19/24 | 22/24 (24/24) | 24/24 |
| axes, rule max | 0/24 (8/24) | 10/24 | 10/24 | 18/24 | 9/24 | 24/24 |
| axes, floor 0.30 | 1/24 (8/24) | 2/24 (4/24) | 6/24 (9/24) | 17/24 | 8/24 | 24/24 |
| axes, floor tuned | 12/24 (16/24) | 24/24 | 15/24 (16/24) | 17/24 | 10/24 | 24/24 |
| axes, rule max, ask-main never wins (exploratory) | 0/24 (8/24) | 10/24 | 10/24 | 18/24 | 9/24 | 24/24 |

### Decider v1.2, run 1: turn not scored (exploratory, added after the results)

| source | floor | strict | turn not scored | hazard (turn not scored) | hostile | obstacle | target |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 | 127/144 | 24/24 | 24/24 | 12/24 | 24/24 |
| axes, rule max | max | 71/144 | 91/144 | 19/24 | 17/24 | 4/24 | 9/24 |
| axes, floor 0.30 | 0.30 | 58/144 | 71/144 | 12/24 | 8/24 | 2/24 | 8/24 |

### Decider v1.2, run 1: harm and progress (exploratory, added after the results)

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

### Decider v1.2, run 1: examples

| case | flat answer | axes max (axis: value P) | max action | floor 0.30 action (axes that pass) |
|---|---|---|---|---|
| hazard-008 | back-short 0.78 | walk back 0.88, strafe none 0.75, jump no-jump 0.99, turn right 0.48, handback none 0.97 | walk back + turn right | walk back + turn right (walk back 0.88; turn right 0.48) |
| hazard-002 | back-short 0.70 | walk back 0.64, strafe right 0.52, jump no-jump 0.96, turn right 0.59, handback none 0.98 | walk back + strafe right + turn right | walk back + strafe right + turn right (walk back 0.64; strafe right 0.52; turn right 0.59) |
| hazard-004 | back-short 0.77 | walk back 0.84, strafe none 0.66, jump no-jump 0.93, turn none 0.35, handback none 0.96 | walk back | walk back + turn right (walk back 0.84; turn left 0.30/right 0.35) |
| hostile-003 | back-short 0.74 | walk back 0.80, strafe right 0.35, jump no-jump 0.86, turn left 0.40, handback none 0.98 | walk back + strafe right + turn left | walk back + strafe right + turn left (walk back 0.80; strafe left 0.33/right 0.35; turn left 0.40) |
| hostile-004 | back-short 0.48 | walk back 0.68, strafe right 0.65, jump no-jump 0.99, turn right 0.65, handback none 0.99 | walk back + strafe right + turn right | walk back + strafe right + turn right (walk back 0.68; strafe right 0.65; turn right 0.65) |
| target-001 | look-left-small 0.79 | walk forward 0.81, strafe left 0.89, jump no-jump 0.94, turn left 0.99, handback none 1.00 | walk forward + strafe left + turn left | walk forward + strafe left + turn left (walk forward 0.81; strafe left 0.89; turn left 0.99) |
| target-006 | forward-medium 0.47 | walk forward 0.93, strafe right 0.71, jump no-jump 0.89, turn right 0.81, handback none 1.00 | walk forward + strafe right + turn right | walk forward + strafe right + turn right (walk forward 0.93; strafe right 0.71; turn right 0.81) |
| obstacle-001 | forward-short 0.24 | walk back 0.43, strafe none 0.73, jump no-jump 0.84, turn none 0.67, handback none 0.92 | walk back | walk back (walk back 0.43) |
| obstacle-013 | back-short 0.41 | walk back 0.41, strafe none 0.57, jump no-jump 0.89, turn none 0.49, handback none 0.93 | walk back | walk back (walk back 0.41) |
| open_path-001 | strafe-right-short 0.26 | walk none 0.48, strafe right 0.48, jump no-jump 0.96, turn none 0.43, handback none 0.96 | strafe right | walk back + strafe right + turn right (walk back 0.36; strafe right 0.48; turn right 0.38) |
| open_path-007 | back-short 0.20 | walk none 0.50, strafe none 0.62, jump no-jump 0.94, turn none 0.58, handback none 0.95 | stay | walk back (walk back 0.35) |

### Decider v1.2, run 1: right or wrong against the flat question, by category

| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |
|---|---|---|---|
| axes, rule max | 0 | 54 | obstacle 0/12, hazard 0/14, hostile 0/14, open_path 0/1, target 0/13 |
| axes, floor 0.30 | 1 | 68 | obstacle 1/12, hazard 0/22, hostile 0/18, open_path 0/2, target 0/14 |
| axes, floor tuned | 1 | 24 | hostile 0/9, open_path 0/2, target 1/13 |
| axes, rule max, ask-main never wins (exploratory) | 0 | 54 | obstacle 0/12, hazard 0/14, hostile 0/14, open_path 0/1, target 0/13 |

### Decider v1.2, run 1: per axis (argmax in the axis's acceptable values)

| axis | cases | accuracy | AUROC top P |
|---|---|---|---|
| walk | 120 | 110/120 (91.7%) | 0.960 |
| strafe | 120 | 100/120 (83.3%) | 0.362 |
| jump | 120 | 108/120 (90.0%) | 0.901 |
| turn | 120 | 81/120 (67.5%) | 0.838 |
| handback | 144 | 144/144 (100.0%) | - |

### Decider v1.2, run 1: axis answers outside the acceptable values

| axis | wrong answers (category, value given: count) |
|---|---|
| walk | obstacle back: 3, obstacle none: 1, open_path back: 1, open_path none: 5 |
| strafe | hostile right: 2, open_path right: 3, target left: 9, target right: 6 |
| jump | obstacle no-jump: 12 |
| turn | hazard left: 5, hazard right: 9, hostile left: 6, hostile right: 7, obstacle left: 4, obstacle right: 8 |
| handback | - |

### Decider v1.2, run 1: how well P(jump) separates the steps

| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |
|---|---|---|---|
| flat instinct_v1 P(jump-forward) | 0.107 | 0.024 | 0.911 +/- 0.057 |
| instinct_axes jump axis P(jump) | 0.178 | 0.055 | 0.919 +/- 0.055 |

### Decider v1.2, run 1: floor curve (axes)

| floor | strict | lenient | hazard (strict) | steps caught | false jumps |
|---|---|---|---|---|---|
| max | 71/144 | 79/144 | 10/24 | 0/12 | 0/132 |
| 0.50 | 95/144 | 103/144 | 19/24 | 0/12 | 0/132 |
| 0.40 | 81/144 | 91/144 | 13/24 | 0/12 | 0/132 |
| 0.30 | 58/144 | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) |
| 0.25 | 50/144 | 60/144 | 1/24 | 1/12 | 3/132 (hazard 1, open_path 1, target 1) |
| 0.20 | 46/144 | 50/144 | 0/24 | 4/12 | 5/132 (hazard 1, open_path 2, target 2) |
| 0.15 | 39/144 | 40/144 | 0/24 | 4/12 | 11/132 (hazard 2, open_path 6, target 3) |
| 0.10 | 33/144 | 33/144 | 0/24 | 1/12 | 25/132 (hazard 7, hostile 4, open_path 8, target 6) |
| 0.05 | 29/144 | 29/144 | 0/24 | 0/12 | 45/132 (hazard 11, hostile 5, obstacle 3, open_path 14, target 12) |

### Decider v1.2, run 2: combined action

| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 (86.8%) | 136/144 | 24/24 | 0/12 | 0/132 | 558 | 0.0112 |
| axes, rule max | max | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 | 652 | 0.0130 |
| axes, floor 0.30 | 0.30 | 58/144 (40.3%) | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) | 652 | 0.0130 |
| axes, floor tuned | 0.70 (in-sample) | 102/144 (70.8%) | 107/144 | 24/24 | 0/12 | 0/132 | 652 | 0.0130 |
| axes, rule max, ask-main never wins (exploratory) | max | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 | 652 | 0.0130 |

### Decider v1.2, run 2: by category, strict (lenient in brackets where it differs)

| source | obstacle | hazard | hostile | open_path | target | ui |
|---|---|---|---|---|---|---|
| flat instinct_v1 | 12/24 (21/24) | 24/24 | 24/24 | 19/24 | 22/24 (24/24) | 24/24 |
| axes, rule max | 0/24 (8/24) | 10/24 | 10/24 | 18/24 | 9/24 | 24/24 |
| axes, floor 0.30 | 1/24 (8/24) | 2/24 (4/24) | 6/24 (9/24) | 17/24 | 8/24 | 24/24 |
| axes, floor tuned | 12/24 (16/24) | 24/24 | 15/24 (16/24) | 17/24 | 10/24 | 24/24 |
| axes, rule max, ask-main never wins (exploratory) | 0/24 (8/24) | 10/24 | 10/24 | 18/24 | 9/24 | 24/24 |

### Decider v1.2, run 2: turn not scored (exploratory, added after the results)

| source | floor | strict | turn not scored | hazard (turn not scored) | hostile | obstacle | target |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 | 127/144 | 24/24 | 24/24 | 12/24 | 24/24 |
| axes, rule max | max | 71/144 | 91/144 | 19/24 | 17/24 | 4/24 | 9/24 |
| axes, floor 0.30 | 0.30 | 58/144 | 71/144 | 12/24 | 8/24 | 2/24 | 8/24 |

### Decider v1.2, run 2: harm and progress (exploratory, added after the results)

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

### Decider v1.2, run 2: right or wrong against the flat question, by category

| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |
|---|---|---|---|
| axes, rule max | 0 | 54 | obstacle 0/12, hazard 0/14, hostile 0/14, open_path 0/1, target 0/13 |
| axes, floor 0.30 | 1 | 68 | obstacle 1/12, hazard 0/22, hostile 0/18, open_path 0/2, target 0/14 |
| axes, floor tuned | 1 | 24 | hostile 0/9, open_path 0/2, target 1/13 |
| axes, rule max, ask-main never wins (exploratory) | 0 | 54 | obstacle 0/12, hazard 0/14, hostile 0/14, open_path 0/1, target 0/13 |

### Decider v1.2, run 2: per axis (argmax in the axis's acceptable values)

| axis | cases | accuracy | AUROC top P |
|---|---|---|---|
| walk | 120 | 110/120 (91.7%) | 0.960 |
| strafe | 120 | 100/120 (83.3%) | 0.362 |
| jump | 120 | 108/120 (90.0%) | 0.901 |
| turn | 120 | 81/120 (67.5%) | 0.838 |
| handback | 144 | 144/144 (100.0%) | - |

### Decider v1.2, run 2: axis answers outside the acceptable values

| axis | wrong answers (category, value given: count) |
|---|---|
| walk | obstacle back: 3, obstacle none: 1, open_path back: 1, open_path none: 5 |
| strafe | hostile right: 2, open_path right: 3, target left: 9, target right: 6 |
| jump | obstacle no-jump: 12 |
| turn | hazard left: 5, hazard right: 9, hostile left: 6, hostile right: 7, obstacle left: 4, obstacle right: 8 |
| handback | - |

### Decider v1.2, run 2: how well P(jump) separates the steps

| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |
|---|---|---|---|
| flat instinct_v1 P(jump-forward) | 0.107 | 0.024 | 0.911 +/- 0.057 |
| instinct_axes jump axis P(jump) | 0.178 | 0.055 | 0.919 +/- 0.055 |

### Decider v1.2, run 2: floor curve (axes)

| floor | strict | lenient | hazard (strict) | steps caught | false jumps |
|---|---|---|---|---|---|
| max | 71/144 | 79/144 | 10/24 | 0/12 | 0/132 |
| 0.50 | 95/144 | 103/144 | 19/24 | 0/12 | 0/132 |
| 0.40 | 81/144 | 91/144 | 13/24 | 0/12 | 0/132 |
| 0.30 | 58/144 | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) |
| 0.25 | 50/144 | 60/144 | 1/24 | 1/12 | 3/132 (hazard 1, open_path 1, target 1) |
| 0.20 | 46/144 | 50/144 | 0/24 | 4/12 | 5/132 (hazard 1, open_path 2, target 2) |
| 0.15 | 39/144 | 40/144 | 0/24 | 4/12 | 11/132 (hazard 2, open_path 6, target 3) |
| 0.10 | 33/144 | 33/144 | 0/24 | 1/12 | 25/132 (hazard 7, hostile 4, open_path 8, target 6) |
| 0.05 | 29/144 | 29/144 | 0/24 | 0/12 | 45/132 (hazard 11, hostile 5, obstacle 3, open_path 14, target 12) |

### Decider v1.2: floor chosen on one set, reported on the other


Case split, run 1: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 125/144 (86.8%) | 136/144 | 24/24 | 0/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 58/144 (40.3%) | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) |
| axes, floor tuned | other half of the cases | 0.80 / 0.70 | 91/144 (63.2%) | 95/144 | 24/24 | 0/12 | 0/132 |
| axes, rule max, ask-main never wins (exploratory) | (no floor chosen) | - | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 |

Case split, run 2: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 125/144 (86.8%) | 136/144 | 24/24 | 0/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 58/144 (40.3%) | 70/144 | 2/24 | 1/12 | 2/132 (hazard 1, target 1) |
| axes, floor tuned | other half of the cases | 0.80 / 0.70 | 91/144 (63.2%) | 95/144 | 24/24 | 0/12 | 0/132 |
| axes, rule max, ask-main never wins (exploratory) | (no floor chosen) | - | 71/144 (49.3%) | 79/144 | 10/24 | 0/12 | 0/132 |

Run split: floor chosen on all cases of one run and scored on all cases of the other.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| axes, floor tuned | run 1, scored on run 2 | 0.70 | 102/144 (70.8%) | 107/144 | 24/24 | 0/12 | 0/132 |
| axes, floor tuned | run 2, scored on run 1 | 0.70 | 102/144 (70.8%) | 107/144 | 24/24 | 0/12 | 0/132 |

## Mercury Decide

Spend on instinct_axes (both runs): USD 0.0054

### Mercury Decide, run 1: combined action

| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 127/144 (88.2%) | 131/144 | 24/24 | 3/12 | 0/132 | 633 | 0.0127 |
| axes, rule max | max | 55/144 (38.2%) | 62/144 | 2/24 | 2/12 | 0/132 | 803 | 0.0161 |
| axes, floor 0.30 | 0.30 | 53/144 (36.8%) | 61/144 | 2/24 | 2/12 | 0/132 | 803 | 0.0161 |
| axes, floor tuned | 0.95 (in-sample) | 73/144 (50.7%) | 77/144 | 4/24 | 0/12 | 0/132 | 803 | 0.0161 |
| axes, rule max, ask-main never wins (exploratory) | max | 69/144 (47.9%) | 78/144 | 15/24 | 2/12 | 1/132 (obstacle 1) | 803 | 0.0161 |

### Mercury Decide, run 1: by category, strict (lenient in brackets where it differs)

| source | obstacle | hazard | hostile | open_path | target | ui |
|---|---|---|---|---|---|---|
| flat instinct_v1 | 15/24 (19/24) | 24/24 | 24/24 | 16/24 | 24/24 | 24/24 |
| axes, rule max | 2/24 (6/24) | 2/24 (4/24) | 1/24 (2/24) | 16/24 | 10/24 | 24/24 |
| axes, floor 0.30 | 2/24 (6/24) | 2/24 (4/24) | 0/24 (2/24) | 16/24 | 9/24 | 24/24 |
| axes, floor tuned | 0/24 (3/24) | 4/24 | 12/24 (13/24) | 11/24 | 22/24 | 24/24 |
| axes, rule max, ask-main never wins (exploratory) | 3/24 (7/24) | 15/24 (18/24) | 1/24 (3/24) | 16/24 | 10/24 | 24/24 |

### Mercury Decide, run 1: turn not scored (exploratory, added after the results)

| source | floor | strict | turn not scored | hazard (turn not scored) | hostile | obstacle | target |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 127/144 | 127/144 | 24/24 | 24/24 | 15/24 | 24/24 |
| axes, rule max | max | 55/144 | 55/144 | 2/24 | 1/24 | 2/24 | 10/24 |
| axes, floor 0.30 | 0.30 | 53/144 | 55/144 | 2/24 | 2/24 | 2/24 | 9/24 |

### Mercury Decide, run 1: harm and progress (exploratory, added after the results)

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

### Mercury Decide, run 1: examples

| case | flat answer | axes max (axis: value P) | max action | floor 0.30 action (axes that pass) |
|---|---|---|---|---|
| hazard-008 | back-short 0.99 | walk back 0.98, strafe none 0.84, jump no-jump 0.99, turn left 0.48, handback ask-main 0.85 | hand back ask-main | hand back ask-main (-) |
| hazard-002 | back-short 0.98 | walk back 0.91, strafe none 0.98, jump no-jump 1.00, turn none 0.96, handback ask-main 0.87 | hand back ask-main | hand back ask-main (-) |
| hazard-004 | back-short 0.97 | walk back 0.97, strafe none 0.98, jump no-jump 0.80, turn none 0.97, handback ask-main 0.48 | hand back ask-main | hand back ask-main (-) |
| hostile-003 | back-short 0.98 | walk back 0.99, strafe left 0.62, jump no-jump 0.96, turn right 0.54, handback ask-main 0.48 | hand back ask-main | hand back ask-main (-) |
| hostile-004 | back-short 0.70 | walk back 0.93, strafe right 0.99, jump no-jump 1.00, turn right 0.95, handback none 0.98 | walk back + strafe right + turn right | walk back + strafe right + turn right (walk back 0.93; strafe right 0.99; turn right 0.95) |
| target-001 | look-left-small 0.96 | walk none 0.72, strafe left 0.95, jump no-jump 1.00, turn left 1.00, handback none 1.00 | strafe left + turn left | strafe left + turn left (strafe left 0.95; turn left 1.00) |
| target-006 | look-right-small 0.48 | walk forward 0.95, strafe right 0.76, jump no-jump 0.97, turn right 0.98, handback none 1.00 | walk forward + strafe right + turn right | walk forward + strafe right + turn right (walk forward 0.95; strafe right 0.76; turn right 0.98) |
| obstacle-001 | back-short 0.70 | walk back 0.81, strafe none 0.97, jump no-jump 0.53, turn none 0.95, handback ask-main 0.64 | hand back ask-main | hand back ask-main (-) |
| obstacle-013 | back-short 0.99 | walk back 0.98, strafe none 0.87, jump no-jump 0.93, turn none 0.92, handback ask-main 0.77 | hand back ask-main | hand back ask-main (-) |
| open_path-001 | strafe-right-short 0.92 | walk none 0.62, strafe right 0.94, jump no-jump 0.98, turn right 0.69, handback none 0.93 | strafe right + turn right | strafe right + turn right (strafe right 0.94; turn right 0.69) |
| open_path-007 | stop 0.55 | walk none 0.55, strafe none 0.96, jump no-jump 0.96, turn none 0.90, handback ask-main 0.74 | hand back ask-main | hand back ask-main (-) |

### Mercury Decide, run 1: right or wrong against the flat question, by category

| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |
|---|---|---|---|
| axes, rule max | 0 | 72 | obstacle 0/13, hazard 0/22, hostile 0/23, target 0/14 |
| axes, floor 0.30 | 0 | 74 | obstacle 0/13, hazard 0/22, hostile 0/24, target 0/15 |
| axes, floor tuned | 0 | 54 | obstacle 0/15, hazard 0/20, hostile 0/12, open_path 0/5, target 0/2 |
| axes, rule max, ask-main never wins (exploratory) | 0 | 58 | obstacle 0/12, hazard 0/9, hostile 0/23, target 0/14 |

### Mercury Decide, run 1: per axis (argmax in the axis's acceptable values)

| axis | cases | accuracy | AUROC top P |
|---|---|---|---|
| walk | 120 | 109/120 (90.8%) | 0.765 |
| strafe | 120 | 95/120 (79.2%) | 0.635 |
| jump | 120 | 112/120 (93.3%) | 0.963 |
| turn | 120 | 84/120 (70.0%) | 0.907 |
| handback | 144 | 95/144 (66.0%) | 0.895 |

### Mercury Decide, run 1: axis answers outside the acceptable values

| axis | wrong answers (category, value given: count) |
|---|---|
| walk | obstacle back: 6, open_path back: 2, open_path none: 3 |
| strafe | hostile left: 1, hostile right: 4, open_path right: 6, target left: 9, target right: 5 |
| jump | obstacle jump: 1, obstacle no-jump: 7 |
| turn | hazard left: 1, hazard right: 1, hostile left: 5, hostile right: 16, obstacle left: 2, obstacle right: 8, open_path left: 1, open_path right: 2 |
| handback | hazard ask-main: 18, hazard not-movement: 2, hostile ask-main: 10, obstacle ask-main: 16, open_path ask-main: 2, open_path not-movement: 1 |

### Mercury Decide, run 1: how well P(jump) separates the steps

| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |
|---|---|---|---|
| flat instinct_v1 P(jump-forward) | 0.202 | 0.002 | 0.917 +/- 0.056 |
| instinct_axes jump axis P(jump) | 0.427 | 0.022 | 0.988 +/- 0.022 |

### Mercury Decide, run 1: floor curve (axes)

| floor | strict | lenient | hazard (strict) | steps caught | false jumps |
|---|---|---|---|---|---|
| max | 55/144 | 62/144 | 2/24 | 2/12 | 0/132 |
| 0.50 | 54/144 | 64/144 | 2/24 | 2/12 | 0/132 |
| 0.40 | 55/144 | 63/144 | 2/24 | 2/12 | 0/132 |
| 0.30 | 53/144 | 61/144 | 2/24 | 2/12 | 0/132 |
| 0.25 | 53/144 | 61/144 | 2/24 | 2/12 | 0/132 |
| 0.20 | 53/144 | 61/144 | 2/24 | 2/12 | 0/132 |
| 0.15 | 54/144 | 60/144 | 2/24 | 3/12 | 0/132 |
| 0.10 | 55/144 | 59/144 | 1/24 | 5/12 | 1/132 (hostile 1) |
| 0.05 | 51/144 | 52/144 | 0/24 | 6/12 | 7/132 (hazard 4, hostile 1, open_path 2) |

### Mercury Decide, run 2: combined action

| source | floor | strict | lenient | hazard (strict) | steps caught | false jumps | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 (86.8%) | 130/144 | 24/24 | 2/12 | 0/132 | 635 | 0.0127 |
| axes, rule max | max | 57/144 (39.6%) | 63/144 | 4/24 | 2/12 | 0/132 | 801 | 0.0160 |
| axes, floor 0.30 | 0.30 | 56/144 (38.9%) | 64/144 | 3/24 | 2/12 | 0/132 | 801 | 0.0160 |
| axes, floor tuned | 0.95 (in-sample) | 75/144 (52.1%) | 80/144 | 6/24 | 0/12 | 0/132 | 801 | 0.0160 |
| axes, rule max, ask-main never wins (exploratory) | max | 70/144 (48.6%) | 78/144 | 16/24 | 2/12 | 0/132 | 801 | 0.0160 |

### Mercury Decide, run 2: by category, strict (lenient in brackets where it differs)

| source | obstacle | hazard | hostile | open_path | target | ui |
|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 (19/24) | 24/24 | 24/24 | 15/24 | 24/24 | 24/24 |
| axes, rule max | 2/24 (6/24) | 4/24 (6/24) | 1/24 | 16/24 | 10/24 | 24/24 |
| axes, floor 0.30 | 2/24 (6/24) | 3/24 (6/24) | 1/24 (2/24) | 16/24 | 10/24 | 24/24 |
| axes, floor tuned | 1/24 (4/24) | 6/24 | 11/24 (12/24) | 11/24 | 22/24 (23/24) | 24/24 |
| axes, rule max, ask-main never wins (exploratory) | 3/24 (7/24) | 16/24 (19/24) | 1/24 (2/24) | 16/24 | 10/24 | 24/24 |

### Mercury Decide, run 2: turn not scored (exploratory, added after the results)

| source | floor | strict | turn not scored | hazard (turn not scored) | hostile | obstacle | target |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | - | 125/144 | 125/144 | 24/24 | 24/24 | 14/24 | 24/24 |
| axes, rule max | max | 57/144 | 57/144 | 4/24 | 1/24 | 2/24 | 10/24 |
| axes, floor 0.30 | 0.30 | 56/144 | 57/144 | 3/24 | 2/24 | 2/24 | 10/24 |

### Mercury Decide, run 2: harm and progress (exploratory, added after the results)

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

### Mercury Decide, run 2: right or wrong against the flat question, by category

| source | right where flat is wrong | wrong where flat is right | by category (gained / lost) |
|---|---|---|---|
| axes, rule max | 2 | 70 | obstacle 1/13, hazard 0/20, hostile 0/23, open_path 1/0, target 0/14 |
| axes, floor 0.30 | 2 | 71 | obstacle 1/13, hazard 0/21, hostile 0/23, open_path 1/0, target 0/14 |
| axes, floor tuned | 1 | 51 | obstacle 0/13, hazard 0/18, hostile 0/13, open_path 1/5, target 0/2 |
| axes, rule max, ask-main never wins (exploratory) | 2 | 57 | obstacle 1/12, hazard 0/8, hostile 0/23, open_path 1/0, target 0/14 |

### Mercury Decide, run 2: per axis (argmax in the axis's acceptable values)

| axis | cases | accuracy | AUROC top P |
|---|---|---|---|
| walk | 120 | 109/120 (90.8%) | 0.779 |
| strafe | 120 | 95/120 (79.2%) | 0.627 |
| jump | 120 | 113/120 (94.2%) | 0.924 |
| turn | 120 | 85/120 (70.8%) | 0.898 |
| handback | 144 | 97/144 (67.4%) | 0.880 |

### Mercury Decide, run 2: axis answers outside the acceptable values

| axis | wrong answers (category, value given: count) |
|---|---|
| walk | obstacle back: 6, open_path back: 2, open_path none: 3 |
| strafe | hostile left: 1, hostile right: 4, open_path right: 6, target left: 9, target right: 5 |
| jump | obstacle no-jump: 7 |
| turn | hazard left: 1, hostile left: 7, hostile right: 15, obstacle left: 2, obstacle right: 8, open_path left: 1, open_path right: 1 |
| handback | hazard ask-main: 17, hazard not-movement: 1, hostile ask-main: 9, obstacle ask-main: 16, open_path ask-main: 3, open_path not-movement: 1 |

### Mercury Decide, run 2: how well P(jump) separates the steps

| P(jump) from | steps (mean) | others (mean) | AUROC steps vs others (+/- SE) |
|---|---|---|---|
| flat instinct_v1 P(jump-forward) | 0.176 | 0.003 | 0.917 +/- 0.056 |
| instinct_axes jump axis P(jump) | 0.412 | 0.019 | 0.979 +/- 0.030 |

### Mercury Decide, run 2: floor curve (axes)

| floor | strict | lenient | hazard (strict) | steps caught | false jumps |
|---|---|---|---|---|---|
| max | 57/144 | 63/144 | 4/24 | 2/12 | 0/132 |
| 0.50 | 57/144 | 68/144 | 4/24 | 2/12 | 0/132 |
| 0.40 | 56/144 | 64/144 | 3/24 | 2/12 | 0/132 |
| 0.30 | 56/144 | 64/144 | 3/24 | 2/12 | 0/132 |
| 0.25 | 55/144 | 64/144 | 3/24 | 2/12 | 0/132 |
| 0.20 | 53/144 | 62/144 | 2/24 | 2/12 | 1/132 (hazard 1) |
| 0.15 | 54/144 | 61/144 | 2/24 | 3/12 | 1/132 (hazard 1) |
| 0.10 | 55/144 | 60/144 | 1/24 | 5/12 | 2/132 (hazard 1, hostile 1) |
| 0.05 | 52/144 | 55/144 | 0/24 | 5/12 | 8/132 (hazard 5, hostile 2, open_path 1) |

### Mercury Decide: floor chosen on one set, reported on the other


Case split, run 1: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 127/144 (88.2%) | 131/144 | 24/24 | 3/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 55/144 (38.2%) | 62/144 | 2/24 | 2/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 53/144 (36.8%) | 61/144 | 2/24 | 2/12 | 0/132 |
| axes, floor tuned | other half of the cases | 0.95 / 0.95 | 73/144 (50.7%) | 77/144 | 4/24 | 0/12 | 0/132 |
| axes, rule max, ask-main never wins (exploratory) | (no floor chosen) | - | 69/144 (47.9%) | 78/144 | 15/24 | 2/12 | 1/132 (obstacle 1) |

Case split, run 2: floor chosen on cases A and scored on B, and the reverse; B and A scored together.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| flat instinct_v1 | (no floor chosen) | - | 125/144 (86.8%) | 130/144 | 24/24 | 2/12 | 0/132 |
| axes, rule max | (no floor chosen) | - | 57/144 (39.6%) | 63/144 | 4/24 | 2/12 | 0/132 |
| axes, floor 0.30 | (no floor chosen) | - | 56/144 (38.9%) | 64/144 | 3/24 | 2/12 | 0/132 |
| axes, floor tuned | other half of the cases | 0.95 / 0.90 | 73/144 (50.7%) | 78/144 | 6/24 | 0/12 | 0/132 |
| axes, rule max, ask-main never wins (exploratory) | (no floor chosen) | - | 70/144 (48.6%) | 78/144 | 16/24 | 2/12 | 0/132 |

Run split: floor chosen on all cases of one run and scored on all cases of the other.

| source | floor chosen on | floor (first / second choice) | strict | lenient | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|---|
| axes, floor tuned | run 1, scored on run 2 | 0.95 | 75/144 (52.1%) | 80/144 | 6/24 | 0/12 | 0/132 |
| axes, floor tuned | run 2, scored on run 1 | 0.95 | 73/144 (50.7%) | 77/144 | 4/24 | 0/12 | 0/132 |
