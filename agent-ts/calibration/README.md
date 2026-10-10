# Hazard calibration

`hazard-labels.json` labels 208 saved frames from `logs/runs/` (the v1 baseline runs of 2026-10-10 and the first async runs), by looking at each one:

- `near`: lava or a drop on the ground within about two blocks straight ahead, or underfoot (36 frames).
- `ahead`: lava or a drop in the path but farther off (8).
- `far`: lava in view, but off to the side or far away (59).
- `none`: no hazard in view (105).

`bun run src/calibrate-hazard.ts --runs <logs/runs>` replays them through the movement controller's questions on both backends and prints, for each label, how many frames would have a forward step stopped. The rows go to a JSONL file. The Decider costs well under a cent for the set; Haiku goes through the endpoint.

Results on 2026-10-10, threshold 0.3:

| Label | Old question, Decider | Old question, Haiku | Lava pixels | New question, Decider | Decider or pixels | Haiku or pixels |
| --- | --- | --- | --- | --- | --- | --- |
| near | 34/36 | 34/36 | 33/36 | 30/36 | 35/36 | 34/36 |
| ahead | 8/8 | 7/8 | 5/8 | 0/8 | 5/8 | 5/8 |
| far | 49/59 | 54/59 | 0/59 | 0/59 | 0/59 | 2/59 |
| none | 17/105 | 7/105 | 0/105 | 2/105 | 2/105 | 4/105 |

The old question asked about anything "ahead of the character". Both backends said yes to any lava in view, so a lava run stood still. The new question asks only about the ground the next step or two lands on. The pixel check (`lavaAhead` in `src/live/pixels.ts`) counts lava-coloured pixels in the middle of the picture above the hotbar. It never fired on far lava or on gold, and it catches lava straight ahead that the model misses. It cannot see a drop: the two near frames it misses are pit edges, which the model caught.
