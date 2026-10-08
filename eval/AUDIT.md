# Screenshot label audit (final)
Final: 168/168 accepted, 0 rejected. One record per case in audit.jsonl (id, verdict, reason). No model scores were read. Judged against the final common objective and the final PNGs; all contact sheets were newer than their PNGs at audit time.

## Final per-category
hazard 24, hostile 24, target 24, open_path 24, ui 24, obstacle 24, perception 24: all accepted.
Warnings (kept in reasons):
- natural pits hazard-007/013/019/022 look like shallow trenches from this angle (6 deep, floor not visible); a model may say 'none'.
- hostile-008/020 mobs may look slightly floating on snow.
- perception cows are dark and small at 8-10 blocks but identifiable on zoom.
- target gold blocks float in air; small/dark at range.
- natural open_path scenes reuse one cleared lot (low diversity). Quarry rim wall ~15 blocks away is not 'nearby'.

## History: first-pass rejections and fixes
First pass, 120 cases (hazard/target/open_path/ui/hostile): 19 rejected.
- hazard natural cliffs 001,007,010,013,019,022: pit one block deep with visible floor; not 'a drop with no floor'.
- hazard-004: night void hole showed bright blue, read as water.
- hazard 006,012,014,015,023 and hostile 006,007,012,014,015,022,023: 9-10 blocks away; stop/backward-only ambiguous. Distance 8 was borderline.
- hazard-016 (sky-blue void hole) accepted as borderline.
Obstacle first pass: 015,022,023 rejected (wall 9-10 blocks away). Obstacle contact sheets were stale then (older than PNGs, captions disagreed with manifest); I judged the PNGs via my own montage.
Fixes by parent: pits 6 deep; arena pits dark blackstone floor; distance caps hazard<=6, hostile<=5, wall<=6; skeleton helmets replace floating roofs; hostile strafe sets limited to the away side for off-center mobs, no stop; shared objective text; obstacle/perception/hazard/hostile regenerated. All rebuilt cases re-audited and accepted.
Hostile off-center check: left mobs (001,004,007,010,013,016,019,022) -> strafe_right only; right mobs (002,005,008,011,014,017,020,023) -> strafe_left only; centered mobs allow both.
Early odd note: floating gray block overhead in old hostile-006/008/015 (fixed by regeneration).
