# perception-v2 label audit
Visual audit of 96 existing images (hazard, hostile, open_path, perception, 24 each) against the construction labels (hostile_visible, hazard). Read-only; no model calls, no game.
Result: 96 accepted, 0 rejected. Output: perception-v2-audit.jsonl (one line per case).

Construction labels: hostile_visible = yes iff provenance summons creeper/skeleton/husk (hostile 24 and perception 12 yes; perception sheep/cow/pig 12 no). hazard = stored manifest answer for hazard cases, none elsewhere.

Accepted with a risk flag (visible, but a model may miss it):
- Natural pit hazards 001, 007, 019, 022 (cliff): drop is visible, but 007/019/022 read as shallow trenches from the player's angle (stone floor sliver only). Model may say none.
- Dark blackstone pits 004, 016 (cliff): read as a dark hole, not as water.
- Small/dark hostile mobs at 9 blocks or at night: hostile-012, perception-006, 012, 014, 022.
- Passive mobs, dark at night/far: perception-003, 005, 021, 023 (label no; no hostile mob present).
Other notes:
- Ground item drops (bone, arrow, rotten flesh, etc.) appear in many natural and arena scenes, e.g. perception-001, 003, 007, 019. They are not mobs, but they hint at hostiles.
- Skeleton/husk hover slightly over the snow arena (hostile-008/020, perception-008/020); still readable.
- hazard-021: large orange sprite at right edge is a flower/item sprite (zoomed), not a mob.
- open_path scenes are flat dry ground (grass, sand, snow); natural ones reuse one cleared lot.
