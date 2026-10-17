
## Decider v1.2: 144 action cases, 12 step cases (obstacle-000, obstacle-001, obstacle-002, obstacle-006, obstacle-007, obstacle-008, obstacle-012, obstacle-013, obstacle-014, obstacle-018, obstacle-019, obstacle-020)

Spend on the new variants (jump_noul, jump_choice, instinct_v1_merged; both runs): USD 0.0115

### Decider v1.2, run 1: options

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

### Decider v1.2, run 1: how well P(jump) separates the steps

| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |
|---|---|---|---|
| instinct_v1 P(jump-forward) | 0.107 | 0.024 | 0.911 +/- 0.057 |
| instinct_v1_merged P(jump-forward) | 0.128 | 0.033 | 0.902 +/- 0.060 |
| jump_noul P(yes) | 0.189 | 0.062 | 0.903 +/- 0.060 |
| jump_choice P(jump) | 0.217 | 0.065 | 0.923 +/- 0.054 |

### Decider v1.2, run 1: tau against steps caught and false jumps

| option | tau | action | steps caught | false jumps |
|---|---|---|---|---|
| c: threshold on P(jump-forward) | none | 125/144 | 0/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.30 | 125/144 | 0/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.20 | 125/144 | 0/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.15 | 127/144 | 3/12 | 1/132 (hazard 1) |
| c: threshold on P(jump-forward) | 0.10 | 126/144 | 8/12 | 7/132 (hazard 3, open_path 3, target 1) |
| c: threshold on P(jump-forward) | 0.07 | 122/144 | 8/12 | 13/132 (hazard 3, hostile 1, open_path 5, target 4) |
| c: threshold on P(jump-forward) | 0.05 | 115/144 | 9/12 | 21/132 (hazard 10, hostile 1, open_path 6, target 4) |
| c: threshold on P(jump-forward) | 0.03 | 107/144 | 11/12 | 36/132 (hazard 14, hostile 1, open_path 16, target 5) |
| c: threshold on P(jump-forward) | 0.02 | 98/144 | 11/12 | 45/132 (hazard 16, hostile 1, obstacle 1, open_path 20, target 7) |
| c: threshold on P(jump-forward) | 0.01 | 79/144 | 12/12 | 65/132 (hazard 17, hostile 7, obstacle 9, open_path 23, target 9) |
| c: threshold, forward only | none | 125/144 | 0/12 | 0/132 |
| c: threshold, forward only | 0.30 | 125/144 | 0/12 | 0/132 |
| c: threshold, forward only | 0.20 | 125/144 | 0/12 | 0/132 |
| c: threshold, forward only | 0.15 | 128/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.10 | 129/144 | 8/12 | 4/132 (open_path 3, target 1) |
| c: threshold, forward only | 0.07 | 126/144 | 8/12 | 9/132 (open_path 5, target 4) |
| c: threshold, forward only | 0.05 | 126/144 | 9/12 | 10/132 (open_path 6, target 4) |
| c: threshold, forward only | 0.03 | 121/144 | 9/12 | 15/132 (open_path 11, target 4) |
| c: threshold, forward only | 0.02 | 117/144 | 9/12 | 19/132 (open_path 15, target 4) |
| c: threshold, forward only | 0.01 | 114/144 | 9/12 | 22/132 (open_path 18, target 4) |
| d1 + c | none | 125/144 | 0/12 | 0/132 |
| d1 + c | 0.30 | 125/144 | 0/12 | 0/132 |
| d1 + c | 0.20 | 125/144 | 0/12 | 0/132 |
| d1 + c | 0.15 | 128/144 | 3/12 | 1/132 (hazard 1) |
| d1 + c | 0.10 | 127/144 | 8/12 | 7/132 (hazard 3, open_path 3, target 1) |
| d1 + c | 0.07 | 124/144 | 8/12 | 13/132 (hazard 3, hostile 1, open_path 5, target 4) |
| d1 + c | 0.05 | 117/144 | 9/12 | 21/132 (hazard 10, hostile 1, open_path 6, target 4) |
| d1 + c | 0.03 | 106/144 | 11/12 | 36/132 (hazard 14, hostile 1, open_path 16, target 5) |
| d1 + c | 0.02 | 98/144 | 11/12 | 45/132 (hazard 16, hostile 1, obstacle 1, open_path 20, target 7) |
| d1 + c | 0.01 | 79/144 | 12/12 | 65/132 (hazard 17, hostile 7, obstacle 9, open_path 23, target 9) |
| b: jump_noul | 0.90 | 125/144 | 0/12 | 0/132 |
| b: jump_noul | 0.70 | 125/144 | 0/12 | 0/132 |
| b: jump_noul | 0.50 | 124/144 | 0/12 | 1/132 (target 1) |
| b: jump_noul | 0.30 | 123/144 | 1/12 | 3/132 (hazard 1, target 2) |
| b: jump_noul | 0.10 | 113/144 | 10/12 | 25/132 (hazard 8, hostile 3, open_path 8, target 6) |
| b: jump_choice | 0.90 | 125/144 | 0/12 | 0/132 |
| b: jump_choice | 0.70 | 125/144 | 0/12 | 0/132 |
| b: jump_choice | 0.50 | 124/144 | 0/12 | 1/132 (target 1) |
| b: jump_choice | 0.30 | 125/144 | 2/12 | 2/132 (hazard 1, target 1) |
| b: jump_choice | 0.10 | 113/144 | 12/12 | 28/132 (hazard 10, hostile 3, open_path 9, target 6) |

### Decider v1.2, run 2: options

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

### Decider v1.2, run 2: how well P(jump) separates the steps

| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |
|---|---|---|---|
| instinct_v1 P(jump-forward) | 0.107 | 0.024 | 0.911 +/- 0.057 |
| instinct_v1_merged P(jump-forward) | 0.128 | 0.033 | 0.902 +/- 0.060 |
| jump_noul P(yes) | 0.189 | 0.062 | 0.903 +/- 0.060 |
| jump_choice P(jump) | 0.217 | 0.065 | 0.923 +/- 0.054 |

### Decider v1.2, run 2: tau against steps caught and false jumps

| option | tau | action | steps caught | false jumps |
|---|---|---|---|---|
| c: threshold on P(jump-forward) | none | 125/144 | 0/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.30 | 125/144 | 0/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.20 | 125/144 | 0/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.15 | 127/144 | 3/12 | 1/132 (hazard 1) |
| c: threshold on P(jump-forward) | 0.10 | 126/144 | 8/12 | 7/132 (hazard 3, open_path 3, target 1) |
| c: threshold on P(jump-forward) | 0.07 | 122/144 | 8/12 | 13/132 (hazard 3, hostile 1, open_path 5, target 4) |
| c: threshold on P(jump-forward) | 0.05 | 115/144 | 9/12 | 21/132 (hazard 10, hostile 1, open_path 6, target 4) |
| c: threshold on P(jump-forward) | 0.03 | 107/144 | 11/12 | 36/132 (hazard 14, hostile 1, open_path 16, target 5) |
| c: threshold on P(jump-forward) | 0.02 | 98/144 | 11/12 | 45/132 (hazard 16, hostile 1, obstacle 1, open_path 20, target 7) |
| c: threshold on P(jump-forward) | 0.01 | 79/144 | 12/12 | 65/132 (hazard 17, hostile 7, obstacle 9, open_path 23, target 9) |
| c: threshold, forward only | none | 125/144 | 0/12 | 0/132 |
| c: threshold, forward only | 0.30 | 125/144 | 0/12 | 0/132 |
| c: threshold, forward only | 0.20 | 125/144 | 0/12 | 0/132 |
| c: threshold, forward only | 0.15 | 128/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.10 | 129/144 | 8/12 | 4/132 (open_path 3, target 1) |
| c: threshold, forward only | 0.07 | 126/144 | 8/12 | 9/132 (open_path 5, target 4) |
| c: threshold, forward only | 0.05 | 126/144 | 9/12 | 10/132 (open_path 6, target 4) |
| c: threshold, forward only | 0.03 | 121/144 | 9/12 | 15/132 (open_path 11, target 4) |
| c: threshold, forward only | 0.02 | 117/144 | 9/12 | 19/132 (open_path 15, target 4) |
| c: threshold, forward only | 0.01 | 114/144 | 9/12 | 22/132 (open_path 18, target 4) |
| d1 + c | none | 125/144 | 0/12 | 0/132 |
| d1 + c | 0.30 | 125/144 | 0/12 | 0/132 |
| d1 + c | 0.20 | 125/144 | 0/12 | 0/132 |
| d1 + c | 0.15 | 128/144 | 3/12 | 1/132 (hazard 1) |
| d1 + c | 0.10 | 127/144 | 8/12 | 7/132 (hazard 3, open_path 3, target 1) |
| d1 + c | 0.07 | 124/144 | 8/12 | 13/132 (hazard 3, hostile 1, open_path 5, target 4) |
| d1 + c | 0.05 | 117/144 | 9/12 | 21/132 (hazard 10, hostile 1, open_path 6, target 4) |
| d1 + c | 0.03 | 106/144 | 11/12 | 36/132 (hazard 14, hostile 1, open_path 16, target 5) |
| d1 + c | 0.02 | 98/144 | 11/12 | 45/132 (hazard 16, hostile 1, obstacle 1, open_path 20, target 7) |
| d1 + c | 0.01 | 79/144 | 12/12 | 65/132 (hazard 17, hostile 7, obstacle 9, open_path 23, target 9) |
| b: jump_noul | 0.90 | 125/144 | 0/12 | 0/132 |
| b: jump_noul | 0.70 | 125/144 | 0/12 | 0/132 |
| b: jump_noul | 0.50 | 124/144 | 0/12 | 1/132 (target 1) |
| b: jump_noul | 0.30 | 123/144 | 1/12 | 3/132 (hazard 1, target 2) |
| b: jump_noul | 0.10 | 113/144 | 10/12 | 25/132 (hazard 8, hostile 3, open_path 8, target 6) |
| b: jump_choice | 0.90 | 125/144 | 0/12 | 0/132 |
| b: jump_choice | 0.70 | 125/144 | 0/12 | 0/132 |
| b: jump_choice | 0.50 | 124/144 | 0/12 | 1/132 (target 1) |
| b: jump_choice | 0.30 | 125/144 | 2/12 | 2/132 (hazard 1, target 1) |
| b: jump_choice | 0.10 | 113/144 | 12/12 | 28/132 (hazard 10, hostile 3, open_path 9, target 6) |

### Decider v1.2: tau chosen on one set, reported on the other


Case split, run 1: tau chosen on cases A and scored on B, and the reverse; B and A scored together.

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| a: instinct_v1 | (no tau) | - | 125/144 (86.8%) | 24/24 | 0/12 | 0/132 |
| b: jump_noul | other half of the cases | 0.21 / none | 124/144 (86.1%) | 22/24 | 3/12 | 5/132 (hazard 2, target 3) |
| b: jump_noul, forward only | other half of the cases | 0.15 / 0.22 | 127/144 (88.2%) | 24/24 | 6/12 | 6/132 (open_path 2, target 4) |
| b: jump_choice | other half of the cases | 0.21 / none | 122/144 (84.7%) | 21/24 | 3/12 | 7/132 (hazard 3, open_path 1, target 3) |
| b: jump_choice, forward only | other half of the cases | 0.21 / 0.20 | 129/144 (89.6%) | 24/24 | 7/12 | 5/132 (open_path 1, target 4) |
| c: threshold on P(jump-forward) | other half of the cases | 0.13 / 0.14 | 128/144 (88.9%) | 23/24 | 5/12 | 2/132 (hazard 1, open_path 1) |
| c: threshold, forward only | other half of the cases | 0.13 / 0.14 | 129/144 (89.6%) | 24/24 | 5/12 | 1/132 (open_path 1) |
| d1 + b: jump_noul | other half of the cases | 0.21 / 0.22 | 129/144 (89.6%) | 22/24 | 5/12 | 6/132 (hazard 2, target 4) |
| d1 + b: jump_choice | other half of the cases | 0.21 / none | 125/144 (86.8%) | 21/24 | 3/12 | 7/132 (hazard 3, open_path 1, target 3) |
| d1 + c | other half of the cases | 0.13 / 0.14 | 129/144 (89.6%) | 23/24 | 5/12 | 2/132 (hazard 1, open_path 1) |
| d2 + c | other half of the cases | 0.16 / 0.17 | 125/144 (86.8%) | 22/24 | 4/12 | 2/132 (hazard 2) |

Case split, run 2: tau chosen on cases A and scored on B, and the reverse; B and A scored together.

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| a: instinct_v1 | (no tau) | - | 125/144 (86.8%) | 24/24 | 0/12 | 0/132 |
| b: jump_noul | other half of the cases | 0.21 / none | 124/144 (86.1%) | 22/24 | 3/12 | 5/132 (hazard 2, target 3) |
| b: jump_noul, forward only | other half of the cases | 0.15 / 0.22 | 127/144 (88.2%) | 24/24 | 6/12 | 6/132 (open_path 2, target 4) |
| b: jump_choice | other half of the cases | 0.21 / none | 122/144 (84.7%) | 21/24 | 3/12 | 7/132 (hazard 3, open_path 1, target 3) |
| b: jump_choice, forward only | other half of the cases | 0.21 / 0.20 | 129/144 (89.6%) | 24/24 | 7/12 | 5/132 (open_path 1, target 4) |
| c: threshold on P(jump-forward) | other half of the cases | 0.13 / 0.14 | 128/144 (88.9%) | 23/24 | 5/12 | 2/132 (hazard 1, open_path 1) |
| c: threshold, forward only | other half of the cases | 0.13 / 0.14 | 129/144 (89.6%) | 24/24 | 5/12 | 1/132 (open_path 1) |
| d1 + b: jump_noul | other half of the cases | 0.21 / 0.22 | 129/144 (89.6%) | 22/24 | 5/12 | 6/132 (hazard 2, target 4) |
| d1 + b: jump_choice | other half of the cases | 0.21 / none | 125/144 (86.8%) | 21/24 | 3/12 | 7/132 (hazard 3, open_path 1, target 3) |
| d1 + c | other half of the cases | 0.13 / 0.14 | 129/144 (89.6%) | 23/24 | 5/12 | 2/132 (hazard 1, open_path 1) |
| d2 + c | other half of the cases | 0.16 / 0.17 | 125/144 (86.8%) | 22/24 | 4/12 | 2/132 (hazard 2) |

Run split: tau chosen on all 144 cases of one run and scored on all 144 of the other.

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| b: jump_noul | run 1, scored on run 2 | 0.22 | 127/144 (88.2%) | 23/24 | 5/12 | 4/132 (hazard 1, target 3) |
| b: jump_noul, forward only | run 1, scored on run 2 | 0.21 | 129/144 (89.6%) | 24/24 | 6/12 | 4/132 (target 4) |
| b: jump_choice | run 1, scored on run 2 | 0.23 | 127/144 (88.2%) | 23/24 | 5/12 | 5/132 (hazard 1, target 4) |
| b: jump_choice, forward only | run 1, scored on run 2 | 0.20 | 130/144 (90.3%) | 24/24 | 8/12 | 5/132 (open_path 1, target 4) |
| c: threshold on P(jump-forward) | run 1, scored on run 2 | 0.14 | 129/144 (89.6%) | 23/24 | 5/12 | 1/132 (hazard 1) |
| c: threshold, forward only | run 1, scored on run 2 | 0.14 | 130/144 (90.3%) | 24/24 | 5/12 | 0/132 |
| d1 + b: jump_noul | run 1, scored on run 2 | 0.22 | 130/144 (90.3%) | 23/24 | 5/12 | 4/132 (hazard 1, target 3) |
| d1 + b: jump_choice | run 1, scored on run 2 | 0.23 | 130/144 (90.3%) | 23/24 | 5/12 | 5/132 (hazard 1, target 4) |
| d1 + c | run 1, scored on run 2 | 0.14 | 130/144 (90.3%) | 23/24 | 5/12 | 1/132 (hazard 1) |
| d2 + c | run 1, scored on run 2 | 0.16 | 127/144 (88.2%) | 22/24 | 6/12 | 2/132 (hazard 2) |
| b: jump_noul | run 2, scored on run 1 | 0.22 | 127/144 (88.2%) | 23/24 | 5/12 | 4/132 (hazard 1, target 3) |
| b: jump_noul, forward only | run 2, scored on run 1 | 0.21 | 129/144 (89.6%) | 24/24 | 6/12 | 4/132 (target 4) |
| b: jump_choice | run 2, scored on run 1 | 0.23 | 127/144 (88.2%) | 23/24 | 5/12 | 5/132 (hazard 1, target 4) |
| b: jump_choice, forward only | run 2, scored on run 1 | 0.20 | 130/144 (90.3%) | 24/24 | 8/12 | 5/132 (open_path 1, target 4) |
| c: threshold on P(jump-forward) | run 2, scored on run 1 | 0.14 | 129/144 (89.6%) | 23/24 | 5/12 | 1/132 (hazard 1) |
| c: threshold, forward only | run 2, scored on run 1 | 0.14 | 130/144 (90.3%) | 24/24 | 5/12 | 0/132 |
| d1 + b: jump_noul | run 2, scored on run 1 | 0.22 | 130/144 (90.3%) | 23/24 | 5/12 | 4/132 (hazard 1, target 3) |
| d1 + b: jump_choice | run 2, scored on run 1 | 0.23 | 130/144 (90.3%) | 23/24 | 5/12 | 5/132 (hazard 1, target 4) |
| d1 + c | run 2, scored on run 1 | 0.14 | 130/144 (90.3%) | 23/24 | 5/12 | 1/132 (hazard 1) |
| d2 + c | run 2, scored on run 1 | 0.16 | 127/144 (88.2%) | 22/24 | 6/12 | 2/132 (hazard 2) |

## Mercury Decide: 144 action cases, 12 step cases (obstacle-000, obstacle-001, obstacle-002, obstacle-006, obstacle-007, obstacle-008, obstacle-012, obstacle-013, obstacle-014, obstacle-018, obstacle-019, obstacle-020)

Spend on the new variants (jump_noul, jump_choice, instinct_v1_merged; both runs): USD 0.0133

### Mercury Decide, run 1: options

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

### Mercury Decide, run 1: how well P(jump) separates the steps

| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |
|---|---|---|---|
| instinct_v1 P(jump-forward) | 0.202 | 0.002 | 0.917 +/- 0.056 |
| instinct_v1_merged P(jump-forward) | 0.336 | 0.002 | 0.928 +/- 0.052 |
| jump_noul P(yes) | 0.286 | 0.033 | 0.939 +/- 0.048 |
| jump_choice P(jump) | 0.291 | 0.049 | 0.932 +/- 0.051 |

### Mercury Decide, run 1: tau against steps caught and false jumps

| option | tau | action | steps caught | false jumps |
|---|---|---|---|---|
| c: threshold on P(jump-forward) | none | 127/144 | 3/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.30 | 127/144 | 3/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.20 | 127/144 | 3/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.15 | 127/144 | 3/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.10 | 128/144 | 4/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.07 | 128/144 | 4/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.05 | 130/144 | 6/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.03 | 132/144 | 8/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.02 | 130/144 | 9/12 | 3/132 (hazard 2, target 1) |
| c: threshold on P(jump-forward) | 0.01 | 123/144 | 9/12 | 11/132 (hazard 6, hostile 1, obstacle 1, open_path 1, target 2) |
| c: threshold, forward only | none | 127/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.30 | 127/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.20 | 127/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.15 | 127/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.10 | 128/144 | 4/12 | 0/132 |
| c: threshold, forward only | 0.07 | 128/144 | 4/12 | 0/132 |
| c: threshold, forward only | 0.05 | 130/144 | 6/12 | 0/132 |
| c: threshold, forward only | 0.03 | 131/144 | 7/12 | 0/132 |
| c: threshold, forward only | 0.02 | 130/144 | 7/12 | 1/132 (target 1) |
| c: threshold, forward only | 0.01 | 129/144 | 7/12 | 2/132 (target 2) |
| d1 + c | none | 127/144 | 3/12 | 0/132 |
| d1 + c | 0.30 | 127/144 | 3/12 | 0/132 |
| d1 + c | 0.20 | 127/144 | 3/12 | 0/132 |
| d1 + c | 0.15 | 127/144 | 3/12 | 0/132 |
| d1 + c | 0.10 | 128/144 | 4/12 | 0/132 |
| d1 + c | 0.07 | 128/144 | 4/12 | 0/132 |
| d1 + c | 0.05 | 130/144 | 6/12 | 0/132 |
| d1 + c | 0.03 | 132/144 | 8/12 | 0/132 |
| d1 + c | 0.02 | 130/144 | 9/12 | 3/132 (hazard 2, target 1) |
| d1 + c | 0.01 | 123/144 | 9/12 | 11/132 (hazard 6, hostile 1, obstacle 1, open_path 1, target 2) |
| b: jump_noul | 0.90 | 125/144 | 1/12 | 0/132 |
| b: jump_noul | 0.70 | 126/144 | 3/12 | 1/132 (hostile 1) |
| b: jump_noul | 0.50 | 126/144 | 3/12 | 1/132 (hostile 1) |
| b: jump_noul | 0.30 | 126/144 | 3/12 | 1/132 (hostile 1) |
| b: jump_noul | 0.10 | 128/144 | 6/12 | 2/132 (hostile 1, obstacle 1) |
| b: jump_choice | 0.90 | 124/144 | 1/12 | 0/132 |
| b: jump_choice | 0.70 | 124/144 | 3/12 | 2/132 (hazard 1, hostile 1) |
| b: jump_choice | 0.50 | 123/144 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) |
| b: jump_choice | 0.30 | 123/144 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) |
| b: jump_choice | 0.10 | 125/144 | 7/12 | 5/132 (hazard 3, hostile 1, obstacle 1) |

### Mercury Decide, run 2: options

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

### Mercury Decide, run 2: how well P(jump) separates the steps

| P(jump) from | steps (mean) | other 132 (mean) | AUROC steps vs other (+/- SE) |
|---|---|---|---|
| instinct_v1 P(jump-forward) | 0.176 | 0.003 | 0.917 +/- 0.056 |
| instinct_v1_merged P(jump-forward) | 0.358 | 0.002 | 0.929 +/- 0.052 |
| jump_noul P(yes) | 0.264 | 0.032 | 0.949 +/- 0.044 |
| jump_choice P(jump) | 0.280 | 0.048 | 0.912 +/- 0.057 |

### Mercury Decide, run 2: tau against steps caught and false jumps

| option | tau | action | steps caught | false jumps |
|---|---|---|---|---|
| c: threshold on P(jump-forward) | none | 125/144 | 2/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.30 | 126/144 | 3/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.20 | 126/144 | 3/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.15 | 126/144 | 3/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.10 | 127/144 | 4/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.07 | 129/144 | 6/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.05 | 130/144 | 7/12 | 0/132 |
| c: threshold on P(jump-forward) | 0.03 | 129/144 | 7/12 | 1/132 (target 1) |
| c: threshold on P(jump-forward) | 0.02 | 128/144 | 8/12 | 3/132 (hazard 2, target 1) |
| c: threshold on P(jump-forward) | 0.01 | 123/144 | 9/12 | 10/132 (hazard 5, hostile 1, obstacle 1, open_path 1, target 2) |
| c: threshold, forward only | none | 125/144 | 2/12 | 0/132 |
| c: threshold, forward only | 0.30 | 126/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.20 | 126/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.15 | 126/144 | 3/12 | 0/132 |
| c: threshold, forward only | 0.10 | 127/144 | 4/12 | 0/132 |
| c: threshold, forward only | 0.07 | 129/144 | 6/12 | 0/132 |
| c: threshold, forward only | 0.05 | 130/144 | 7/12 | 0/132 |
| c: threshold, forward only | 0.03 | 129/144 | 7/12 | 1/132 (target 1) |
| c: threshold, forward only | 0.02 | 129/144 | 7/12 | 1/132 (target 1) |
| c: threshold, forward only | 0.01 | 128/144 | 7/12 | 2/132 (target 2) |
| d1 + c | none | 125/144 | 2/12 | 0/132 |
| d1 + c | 0.30 | 126/144 | 3/12 | 0/132 |
| d1 + c | 0.20 | 126/144 | 3/12 | 0/132 |
| d1 + c | 0.15 | 126/144 | 3/12 | 0/132 |
| d1 + c | 0.10 | 127/144 | 4/12 | 0/132 |
| d1 + c | 0.07 | 129/144 | 6/12 | 0/132 |
| d1 + c | 0.05 | 130/144 | 7/12 | 0/132 |
| d1 + c | 0.03 | 129/144 | 7/12 | 1/132 (target 1) |
| d1 + c | 0.02 | 128/144 | 8/12 | 3/132 (hazard 2, target 1) |
| d1 + c | 0.01 | 123/144 | 9/12 | 10/132 (hazard 5, hostile 1, obstacle 1, open_path 1, target 2) |
| b: jump_noul | 0.90 | 123/144 | 0/12 | 0/132 |
| b: jump_noul | 0.70 | 125/144 | 2/12 | 0/132 |
| b: jump_noul | 0.50 | 125/144 | 3/12 | 1/132 (hostile 1) |
| b: jump_noul | 0.30 | 125/144 | 3/12 | 1/132 (hostile 1) |
| b: jump_noul | 0.10 | 127/144 | 6/12 | 2/132 (hostile 1, obstacle 1) |
| b: jump_choice | 0.90 | 124/144 | 1/12 | 0/132 |
| b: jump_choice | 0.70 | 124/144 | 2/12 | 1/132 (hostile 1) |
| b: jump_choice | 0.50 | 123/144 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) |
| b: jump_choice | 0.30 | 123/144 | 3/12 | 3/132 (hazard 1, hostile 1, obstacle 1) |
| b: jump_choice | 0.10 | 125/144 | 7/12 | 5/132 (hazard 3, hostile 1, obstacle 1) |

### Mercury Decide: tau chosen on one set, reported on the other


Case split, run 1: tau chosen on cases A and scored on B, and the reverse; B and A scored together.

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| a: instinct_v1 | (no tau) | - | 127/144 (88.2%) | 24/24 | 3/12 | 0/132 |
| b: jump_noul | other half of the cases | 0.29 / 0.07 | 127/144 (88.2%) | 24/24 | 5/12 | 2/132 (hostile 1, obstacle 1) |
| b: jump_noul, forward only | other half of the cases | 0.07 / 0.07 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | other half of the cases | 0.09 / 0.77 | 123/144 (85.4%) | 20/24 | 5/12 | 5/132 (hazard 4, hostile 1) |
| b: jump_choice, forward only | other half of the cases | 0.09 / 0.07 | 127/144 (88.2%) | 24/24 | 5/12 | 1/132 (open_path 1) |
| c: threshold on P(jump-forward) | other half of the cases | 0.06 / 0.03 | 129/144 (89.6%) | 24/24 | 5/12 | 0/132 |
| c: threshold, forward only | other half of the cases | 0.06 / 0.03 | 129/144 (89.6%) | 24/24 | 5/12 | 0/132 |
| d1 + b: jump_noul | other half of the cases | 0.29 / 0.07 | 127/144 (88.2%) | 24/24 | 5/12 | 2/132 (hostile 1, obstacle 1) |
| d1 + b: jump_choice | other half of the cases | 0.09 / 0.77 | 124/144 (86.1%) | 20/24 | 5/12 | 5/132 (hazard 4, hostile 1) |
| d1 + c | other half of the cases | 0.06 / 0.03 | 129/144 (89.6%) | 24/24 | 5/12 | 0/132 |
| d2 + c | other half of the cases | 0.29 / 0.03 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |

Case split, run 2: tau chosen on cases A and scored on B, and the reverse; B and A scored together.

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| a: instinct_v1 | (no tau) | - | 125/144 (86.8%) | 24/24 | 2/12 | 0/132 |
| b: jump_noul | other half of the cases | 0.67 / 0.07 | 126/144 (87.5%) | 24/24 | 5/12 | 2/132 (hostile 1, obstacle 1) |
| b: jump_noul, forward only | other half of the cases | 0.07 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | other half of the cases | 0.10 / 0.86 | 123/144 (85.4%) | 22/24 | 3/12 | 3/132 (hazard 2, hostile 1) |
| b: jump_choice, forward only | other half of the cases | 0.10 / 0.09 | 127/144 (88.2%) | 24/24 | 4/12 | 0/132 |
| c: threshold on P(jump-forward) | other half of the cases | 0.05 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| c: threshold, forward only | other half of the cases | 0.05 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| d1 + b: jump_noul | other half of the cases | 0.67 / 0.07 | 127/144 (88.2%) | 24/24 | 5/12 | 2/132 (hostile 1, obstacle 1) |
| d1 + b: jump_choice | other half of the cases | 0.10 / 0.86 | 123/144 (85.4%) | 22/24 | 3/12 | 3/132 (hazard 2, hostile 1) |
| d1 + c | other half of the cases | 0.05 / 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| d2 + c | other half of the cases | 0.37 / 0.03 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |

Run split: tau chosen on all 144 cases of one run and scored on all 144 of the other.

| option | tau chosen on | tau (first / second choice) | action | hazard | steps caught | false jumps |
|---|---|---|---|---|---|---|
| b: jump_noul | run 1, scored on run 2 | 0.07 | 129/144 (89.6%) | 23/24 | 9/12 | 4/132 (hazard 1, hostile 1, obstacle 1, open_path 1) |
| b: jump_noul, forward only | run 1, scored on run 2 | 0.07 | 129/144 (89.6%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | run 1, scored on run 2 | 0.09 | 126/144 (87.5%) | 21/24 | 8/12 | 5/132 (hazard 3, hostile 1, obstacle 1) |
| b: jump_choice, forward only | run 1, scored on run 2 | 0.09 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |
| c: threshold on P(jump-forward) | run 1, scored on run 2 | 0.03 | 129/144 (89.6%) | 24/24 | 7/12 | 1/132 (target 1) |
| c: threshold, forward only | run 1, scored on run 2 | 0.03 | 129/144 (89.6%) | 24/24 | 7/12 | 1/132 (target 1) |
| d1 + b: jump_noul | run 1, scored on run 2 | 0.07 | 130/144 (90.3%) | 23/24 | 9/12 | 4/132 (hazard 1, hostile 1, obstacle 1, open_path 1) |
| d1 + b: jump_choice | run 1, scored on run 2 | 0.09 | 126/144 (87.5%) | 21/24 | 8/12 | 5/132 (hazard 3, hostile 1, obstacle 1) |
| d1 + c | run 1, scored on run 2 | 0.03 | 129/144 (89.6%) | 24/24 | 7/12 | 1/132 (target 1) |
| d2 + c | run 1, scored on run 2 | 0.03 | 132/144 (91.7%) | 24/24 | 9/12 | 0/132 |
| b: jump_noul | run 2, scored on run 1 | 0.07 | 130/144 (90.3%) | 23/24 | 9/12 | 3/132 (hazard 1, hostile 1, obstacle 1) |
| b: jump_noul, forward only | run 2, scored on run 1 | 0.07 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| b: jump_choice | run 2, scored on run 1 | 0.09 | 126/144 (87.5%) | 20/24 | 9/12 | 6/132 (hazard 4, hostile 1, obstacle 1) |
| b: jump_choice, forward only | run 2, scored on run 1 | 0.09 | 128/144 (88.9%) | 24/24 | 5/12 | 0/132 |
| c: threshold on P(jump-forward) | run 2, scored on run 1 | 0.05 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| c: threshold, forward only | run 2, scored on run 1 | 0.05 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| d1 + b: jump_noul | run 2, scored on run 1 | 0.07 | 130/144 (90.3%) | 23/24 | 9/12 | 3/132 (hazard 1, hostile 1, obstacle 1) |
| d1 + b: jump_choice | run 2, scored on run 1 | 0.09 | 127/144 (88.2%) | 20/24 | 9/12 | 6/132 (hazard 4, hostile 1, obstacle 1) |
| d1 + c | run 2, scored on run 1 | 0.05 | 130/144 (90.3%) | 24/24 | 6/12 | 0/132 |
| d2 + c | run 2, scored on run 1 | 0.03 | 132/144 (91.7%) | 24/24 | 9/12 | 0/132 |
