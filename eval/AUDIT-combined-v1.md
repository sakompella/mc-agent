# Combined-control cases (combined-v1) audit

24 of 24 accepted after one rebuild round, 0 left rejected. One record per case in `audit-combined-v1.jsonl`, the rejected first-pass cases in `rejections-combined-v1.jsonl`. No model score was read. Every PNG was opened and checked against the geometry its labels assume: the opening, obstacle, platform or target on the labelled side, and the target in view. FOV 90 (client options `fov:0.5`, written when the client started).

- First pass: 24 captured, 16 rejected (doorway 002-005, obstacle 006-011, step_ahead 018-023; reasons in the rejections file). The first-pass images and manifest are kept in the main checkout's `.audit/ticket-program/combined-v1-pass1/`.
- Second round: the 16 cases were rebuilt with new levels; 000, 001 and the step_beside cases were rebuilt as well (same pictures in substance), all re-audited and accepted.
- Warnings, kept in the per-case reasons: the one-block rise of step_ahead is not directly visible (the front edge sits under the bottom of the view, as in the existing step cases); some natural scenes show dropped items and a held-item tooltip (the lot's usual clutter, as in the main set); 003 is at night and its gold is dim.
- Labels were not changed after seeing any picture. Case parameters were changed (the rejections say how); the label rule and constants were not.
