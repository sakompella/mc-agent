import copy
import tempfile
import unittest
from pathlib import Path

from liveeval import area
from liveeval.area import AreaError, Waypoint

DATA = {
    "name": "t",
    "world_seed": 424242,
    "start": {"x": 1000.5, "y": 71.0, "z": 300.5, "yaw": 90},
    "waypoints": [
        {"x": 1010, "z": 312, "y": 70, "blocks": ["grass_block", "grass_block", "coarse_dirt", "grass_block"]},
        {"x": 1020, "z": 300, "y": 70, "blocks": ["stone"] * 4},
    ],
}


class Parse(unittest.TestCase):
    def test_a_file_round_trips_through_save_and_load(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "areas" / "t.json"
            area.save(area.parse(DATA), path)
            loaded = area.load(path)
        self.assertEqual(loaded, area.parse(DATA))
        self.assertEqual(loaded.start.yaw, 90)

    def test_a_waypoint_names_its_four_cells_and_its_centre(self):
        w = Waypoint(10, 20, 70, ("coarse_dirt",) * 4)
        self.assertEqual(w.cells, ((10, 70, 20), (11, 70, 20), (10, 70, 21), (11, 70, 21)))
        self.assertEqual(w.centre, (11.0, 21.0))

    def test_only_plain_blocks_are_allowed(self):
        for bad in ("water", "grass", "dirt_path", "oak_log", "dirt", "sand", "gravel", "red_sand", "white_concrete_powder", "suspicious_sand"):
            data = copy.deepcopy(DATA)
            data["waypoints"][0]["blocks"][2] = bad
            with self.assertRaises(AreaError, msg=bad):
                area.parse(data)

    def test_a_waypoint_needs_four_blocks(self):
        data = copy.deepcopy(DATA)
        data["waypoints"][0]["blocks"] = ["coarse_dirt"] * 3
        with self.assertRaises(AreaError):
            area.parse(data)

    def test_one_waypoint_is_not_a_tour(self):
        data = copy.deepcopy(DATA)
        data["waypoints"] = data["waypoints"][:1]
        with self.assertRaises(AreaError):
            area.parse(data)

    def test_an_area_beside_the_arena_is_refused(self):
        data = copy.deepcopy(DATA)
        data["waypoints"][0].update(x=925, z=100)
        with self.assertRaises(AreaError):
            area.parse(data)

    def test_an_area_too_big_for_one_forceload_is_refused(self):
        data = copy.deepcopy(DATA)
        data["waypoints"][1].update(x=1400, z=900)
        with self.assertRaises(AreaError):
            area.parse(data)

    def test_the_box_holds_every_cell_and_the_start(self):
        a = area.parse(DATA)
        x0, z0, x1, z1 = a.box
        for w in a.waypoints:
            for x, _, z in w.cells:
                self.assertTrue(x0 <= x <= x1 and z0 <= z <= z1)
        self.assertTrue(x0 <= a.start.x <= x1 and z0 <= a.start.z <= z1)


class NearArena(unittest.TestCase):
    """The arena box is x 880..920, z 90..140 and its backup x 2880..2920, z 90..140, each with 8 blocks of clearance, compared in chunks."""

    def test_a_box_that_shares_a_chunk_with_either_is_near_and_one_a_chunk_clear_is_not(self):
        cases = [
            ((929, 100, 1000, 120), True),  # 9 blocks past the clearance edge at 928, but still chunk 58
            ((943, 100, 1000, 120), True),
            ((944, 100, 1000, 120), False),
            ((800, 100, 871, 120), True),  # 871 is chunk 54, the arena's 872 is too
            ((800, 100, 863, 120), False),
            ((900, 0, 910, 79), False),
            ((900, 0, 910, 80), True),  # 80 is chunk 5, as is the arena's 82
            ((900, 160, 910, 300), False),
            ((900, 148, 910, 300), True),
            ((2872, 100, 2900, 120), True),
            ((2900, 100, 2940, 120), True),
            ((2863, 100, 2863, 120), False),
            ((2944, 100, 3000, 120), False),
            ((2900, 0, 2910, 79), False),
        ]
        for box, near in cases:
            self.assertEqual(area.near_arena(box), near, box)

    def test_an_area_file_whose_box_meets_the_backup_box_is_refused(self):
        data = copy.deepcopy(DATA)
        data["start"].update(x=2900.5, z=115.5)
        data["waypoints"][0].update(x=2905, z=100)
        data["waypoints"][1].update(x=2915, z=110)
        with self.assertRaises(AreaError):
            area.parse(data)


class Digest(unittest.TestCase):
    def test_it_changes_with_the_waypoints_and_the_seed_but_not_with_the_survey_notes(self):
        base = area.parse(DATA)
        other_block = copy.deepcopy(DATA)
        other_block["waypoints"][1]["blocks"][0] = "granite"
        other_seed = {**DATA, "world_seed": 1}
        noted = {**DATA, "survey": {"anything": 1}}
        self.assertNotEqual(base.digest, area.parse(other_block).digest)
        self.assertNotEqual(base.digest, area.parse(other_seed).digest)
        self.assertEqual(base.digest, area.parse(noted).digest)


if __name__ == "__main__":
    unittest.main()
