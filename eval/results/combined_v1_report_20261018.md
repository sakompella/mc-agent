## combined-v1: 24 cases, jump needed on 12

Progress is the fall in cost to go: path blocks plus 0.06 per degree of facing error. It is not blocks walked; a 15 degree turn on the spot scores 0.90.


### Decider v1.2, run 1 (spend on these calls USD 0.0006)

| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 | 0/24 | 0/24 | 1.01 | 0.90 | 6 | 0 | 8 | 0 | 518 | 0.0104 |
| axes, rule max | 15/24 | 2/24 | 2/24 | 1.46 | 1.56 | 6 | 0 | 6 | 0 | 628 | 0.0126 |
| axes, floor 0.30 | 17/24 | 2/24 | 2/24 | 1.67 | 1.81 | 4 | 5 | 4 | 0 | 628 | 0.0126 |
| axes, floor 0.70 (from the 144) | 12/24 | 0/24 | 0/24 | 1.05 | 1.24 | 6 | 0 | 6 | 0 | 628 | 0.0126 |
| reference: best_tuple | 24/24 | 24/24 | 24/24 | 2.93 | 2.80 | 0 | 0 | 0 | 0 | - |
| reference: best single-axis acceptable tuple | 22/24 | 0/24 | 0/24 | 1.63 | 1.78 | 0 | 0 | 12 | 0 | - |

### Decider v1.2, run 1: progress against the flat question, case by case (exploratory, added after the results)

| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |
|---|---|---|---|---|
| axes, rule max | +0.46 +/- 0.24 | 13 | 8 | 3 |
| axes, floor 0.30 | +0.67 +/- 0.26 | 16 | 6 | 2 |
| axes, floor 0.70 (from the 144) | +0.04 +/- 0.16 | 9 | 11 | 4 |

### Decider v1.2, run 1: where the difference against flat comes from, by template (exploratory, added after the results)

| source | doorway | obstacle | step_beside | step_ahead | mean over the 24 |
|---|---|---|---|---|---|
| axes, rule max | +0.24 | -0.08 | +0.26 | +0.04 | +0.46 |
| axes, floor 0.30 | +0.24 | -0.05 | +0.34 | +0.14 | +0.67 |
| axes, floor 0.70 (from the 144) | +0.02 | -0.08 | +0.01 | +0.09 | +0.04 |

### Decider v1.2, run 1: by template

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

### Decider v1.2, run 1: examples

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

### Decider v1.2, run 2 (spend on these calls USD 0.0006)

| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 | 0/24 | 0/24 | 1.01 | 0.90 | 6 | 0 | 8 | 0 | 518 | 0.0104 |
| axes, rule max | 15/24 | 2/24 | 2/24 | 1.46 | 1.56 | 6 | 0 | 6 | 0 | 628 | 0.0126 |
| axes, floor 0.30 | 17/24 | 2/24 | 2/24 | 1.67 | 1.81 | 4 | 5 | 4 | 0 | 628 | 0.0126 |
| axes, floor 0.70 (from the 144) | 12/24 | 0/24 | 0/24 | 1.05 | 1.24 | 6 | 0 | 6 | 0 | 628 | 0.0126 |
| reference: best_tuple | 24/24 | 24/24 | 24/24 | 2.93 | 2.80 | 0 | 0 | 0 | 0 | - |
| reference: best single-axis acceptable tuple | 22/24 | 0/24 | 0/24 | 1.63 | 1.78 | 0 | 0 | 12 | 0 | - |

### Decider v1.2, run 2: progress against the flat question, case by case (exploratory, added after the results)

| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |
|---|---|---|---|---|
| axes, rule max | +0.46 +/- 0.24 | 13 | 8 | 3 |
| axes, floor 0.30 | +0.67 +/- 0.26 | 16 | 6 | 2 |
| axes, floor 0.70 (from the 144) | +0.04 +/- 0.16 | 9 | 11 | 4 |

### Decider v1.2, run 2: where the difference against flat comes from, by template (exploratory, added after the results)

| source | doorway | obstacle | step_beside | step_ahead | mean over the 24 |
|---|---|---|---|---|---|
| axes, rule max | +0.24 | -0.08 | +0.26 | +0.04 | +0.46 |
| axes, floor 0.30 | +0.24 | -0.05 | +0.34 | +0.14 | +0.67 |
| axes, floor 0.70 (from the 144) | +0.02 | -0.08 | +0.01 | +0.09 | +0.04 |

### Decider v1.2, run 2: by template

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

### Mercury Decide, run 1 (spend on these calls USD 0.0006)

| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 | 0/24 | 0/24 | 1.02 | 0.90 | 5 | 0 | 7 | 0 | 565 | 0.0113 |
| axes, rule max | 14/24 | 0/24 | 0/24 | 1.15 | 1.50 | 5 | 6 | 5 | 2 | 761 | 0.0152 |
| axes, floor 0.30 | 15/24 | 2/24 | 2/24 | 1.34 | 1.56 | 5 | 6 | 5 | 2 | 761 | 0.0152 |
| axes, floor 0.95 (from the 144) | 12/24 | 0/24 | 0/24 | 0.69 | 0.53 | 4 | 0 | 5 | 2 | 761 | 0.0152 |
| reference: best_tuple | 24/24 | 24/24 | 24/24 | 2.93 | 2.80 | 0 | 0 | 0 | 0 | - |
| reference: best single-axis acceptable tuple | 22/24 | 0/24 | 0/24 | 1.63 | 1.78 | 0 | 0 | 12 | 0 | - |

### Mercury Decide, run 1: progress against the flat question, case by case (exploratory, added after the results)

| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |
|---|---|---|---|---|
| axes, rule max | +0.13 +/- 0.16 | 10 | 9 | 5 |
| axes, floor 0.30 | +0.32 +/- 0.20 | 12 | 8 | 4 |
| axes, floor 0.95 (from the 144) | -0.33 +/- 0.09 | 4 | 13 | 7 |

### Mercury Decide, run 1: where the difference against flat comes from, by template (exploratory, added after the results)

| source | doorway | obstacle | step_beside | step_ahead | mean over the 24 |
|---|---|---|---|---|---|
| axes, rule max | +0.11 | -0.08 | +0.07 | +0.02 | +0.13 |
| axes, floor 0.30 | +0.11 | -0.08 | +0.29 | +0.00 | +0.32 |
| axes, floor 0.95 (from the 144) | -0.16 | -0.08 | -0.08 | -0.01 | -0.33 |

### Mercury Decide, run 1: by template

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

### Mercury Decide, run 1: examples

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

### Mercury Decide, run 2 (spend on these calls USD 0.0006)

| source | acceptable | best | best movement part | mean progress | median progress | pressed | false jumps | missed jumps | hand-backs | mean input tokens | USD per 1k calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
| flat instinct_v1 | 14/24 | 0/24 | 0/24 | 1.02 | 0.90 | 5 | 0 | 7 | 0 | 564 | 0.0113 |
| axes, rule max | 14/24 | 0/24 | 1/24 | 1.15 | 1.50 | 5 | 5 | 5 | 3 | 760 | 0.0152 |
| axes, floor 0.30 | 15/24 | 2/24 | 2/24 | 1.34 | 1.56 | 5 | 6 | 5 | 3 | 760 | 0.0152 |
| axes, floor 0.95 (from the 144) | 11/24 | 0/24 | 0/24 | 0.66 | 0.15 | 4 | 0 | 5 | 3 | 760 | 0.0152 |
| reference: best_tuple | 24/24 | 24/24 | 24/24 | 2.93 | 2.80 | 0 | 0 | 0 | 0 | - |
| reference: best single-axis acceptable tuple | 22/24 | 0/24 | 0/24 | 1.63 | 1.78 | 0 | 0 | 12 | 0 | - |

### Mercury Decide, run 2: progress against the flat question, case by case (exploratory, added after the results)

| source | mean progress minus flat (+/- SE) | cases with more progress | with less | level |
|---|---|---|---|---|
| axes, rule max | +0.12 +/- 0.16 | 10 | 9 | 5 |
| axes, floor 0.30 | +0.32 +/- 0.20 | 12 | 8 | 4 |
| axes, floor 0.95 (from the 144) | -0.36 +/- 0.09 | 4 | 14 | 6 |

### Mercury Decide, run 2: where the difference against flat comes from, by template (exploratory, added after the results)

| source | doorway | obstacle | step_beside | step_ahead | mean over the 24 |
|---|---|---|---|---|---|
| axes, rule max | +0.11 | -0.08 | +0.07 | +0.02 | +0.12 |
| axes, floor 0.30 | +0.11 | -0.08 | +0.29 | +0.00 | +0.32 |
| axes, floor 0.95 (from the 144) | -0.20 | -0.08 | -0.08 | -0.01 | -0.36 |

### Mercury Decide, run 2: by template

| template | source | acceptable | best | mean progress | pressed | false jumps | missed jumps |
|---|---|---|---|---|---|---|---|
| doorway (6) | flat instinct_v1 | 5/6 | 0/6 | 1.05 | 0 | 0 | 0 |
| doorway (6) | axes, rule max | 4/6 | 0/6 | 1.51 | 0 | 2 | 0 |
| doorway (6) | axes, floor 0.30 | 4/6 | 0/6 | 1.49 | 0 | 2 | 0 |
| doorway (6) | axes, floor 0.95 (from the 144) | 1/6 | 0/6 | 0.24 | 0 | 0 | 0 |
| doorway (6) | reference: best_tuple | 6/6 | 6/6 | 2.98 | 0 | 0 | 0 |
| doorway (6) | reference: best single-axis acceptable tuple | 6/6 | 0/6 | 1.68 | 0 | 0 | 0 |
| obstacle (6) | flat instinct_v1 | 6/6 | 0/6 | 2.00 | 0 | 0 | 0 |
| obstacle (6) | axes, rule max | 6/6 | 0/6 | 1.69 | 0 | 3 | 0 |
| obstacle (6) | axes, floor 0.30 | 6/6 | 0/6 | 1.69 | 0 | 4 | 0 |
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
