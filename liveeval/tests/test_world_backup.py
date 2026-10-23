"""The world backup of `save_world` and `restore_world`, run against a small model of the server's blocks: a dict from cell to block name."""

import itertools
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from liveeval import run

Box = tuple[int, int, int, int, int, int]
REGION: Box = (10, 4, 20, 17, 13, 27)  # 8 by 10 by 8
STONE_BELOW = 8  # rows y 4 to 7 hold stone, y 8 and above are air except what a test places


def cells(box: Box):
    x0, y0, z0, x1, y1, z1 = box
    return itertools.product(range(x0, x1 + 1), range(y0, y1 + 1), range(z0, z1 + 1))


def volume(box: Box) -> int:
    x0, y0, z0, x1, y1, z1 = box
    return (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1)


class BlockWorld:
    """Understands the commands a backup sends: clone and fill (refusing more than `limit` blocks and answering a fill that changes nothing with
    "No blocks were filled", as the server does), and takes the rest as no-ops."""

    def __init__(self, limit: int):
        self.blocks = {cell: "stone" if cell[1] < STONE_BELOW else "air" for cell in cells(REGION)}
        self.limit, self.sent = limit, []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def command(self, text: str) -> str:
        self.sent.append(text)
        numbers = list(map(int, re.findall(r"-?\d+", text)))
        if text.startswith("clone"):
            source, target = tuple(numbers[:6]), tuple(numbers[6:9])
            if volume(source) > self.limit:
                return f"That position is too large (maximum is {self.limit}, specified {volume(source)})"
            moved = {(x - source[0] + target[0], y - source[1] + target[1], z - source[2] + target[2]): self.blocks.get((x, y, z), "air") for x, y, z in cells(source)}
            self.blocks.update(moved)
            return f"Successfully cloned {volume(source)} blocks"
        elif text.startswith("fill"):
            box = tuple(numbers[:6])
            if volume(box) > self.limit:
                return f"That position is too large (maximum is {self.limit}, specified {volume(box)})"
            block = text.split()[7]
            if all(self.blocks.get(cell, "air") == block for cell in cells(box)):
                return "No blocks were filled"  # vanilla counts only the blocks a fill changed
            self.blocks.update({cell: block for cell in cells(box)})
            return f"Successfully filled {volume(box)} blocks"
        return ""

    def region(self) -> dict:
        return {cell: self.blocks[cell] for cell in cells(REGION)}

    def outside(self) -> dict:
        inside = set(cells(REGION))
        return {cell: name for cell, name in self.blocks.items() if cell not in inside and name != "air"}


class Backup(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        for patch in (
            mock.patch.object(run, "CHANGES", Path(directory.name) / "changes.json"),
            mock.patch.object(run, "RESPAWN_RECORD", Path(directory.name) / "respawn.json"),
            mock.patch.object(run, "CLONE_LIMIT", 250),  # 250 blocks, so the 640-block region takes four slabs of up to 3 rows
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.world = BlockWorld(limit=250)

    def test_slabs_cover_a_box_exactly_and_none_is_over_the_limit(self):
        for box in (REGION, (0, 0, 0, 0, 0, 0), (5, -3, 5, 14, 40, 9), (0, 0, 0, 14, 2, 14)):
            slabs = list(run.slabs(box, 250))
            self.assertEqual(sorted(cell for slab in slabs for cell in cells(slab)), sorted(cells(box)), box)
            self.assertTrue(all(volume(slab) <= 250 for slab in slabs), box)

    def test_a_layer_over_the_limit_cannot_be_split_by_rows_and_is_refused(self):
        with self.assertRaisesRegex(ValueError, "layer"):
            list(run.slabs((0, 0, 0, 20, 3, 20), 250))

    def test_a_region_over_the_clone_limit_is_saved_and_restored_in_slabs_the_server_accepts(self):
        run.save_world(self.world, region=REGION)
        self.assertGreater(sum(c.startswith("clone") for c in self.world.sent), 1)
        before = self.world.region()
        self.world.blocks[(12, 6, 22)] = "air"  # dug below the floor
        self.world.blocks[(12, 12, 22)] = "dirt"  # built at the top
        self.world.blocks[(17, 8, 27)] = "stone"  # on the edge
        run.restore_world(self.world)
        self.assertEqual(self.world.region(), before)
        self.assertEqual(self.world.outside(), {}, "the backup is cleared and nothing else was touched")
        self.assertFalse(run.CHANGES.exists())
        self.assertFalse([reply for reply in self.world.sent if "too large" in reply])

    def test_a_restore_uses_the_region_that_was_recorded_not_the_one_a_later_run_would_use(self):
        run.save_world(self.world, region=REGION)
        self.world.blocks[(10, 4, 20)] = "air"
        self.assertEqual(json.loads(run.CHANGES.read_text())["box"], list(REGION))
        run.save_world(self.world, region=(10, 8, 20, 13, 9, 23))  # a later run with a smaller region finds the record, so the old region goes back first
        self.assertEqual(self.world.blocks[(10, 4, 20)], "stone")

    def test_an_item_left_in_the_region_is_removed_and_the_selector_spans_the_whole_region(self):
        run.save_world(self.world, region=REGION)
        self.world.sent.clear()
        run.restore_world(self.world)
        self.assertIn("kill @e[type=minecraft:item,x=10,y=4,z=20,dx=8,dy=10,dz=8]", self.world.sent)

    def test_the_backup_is_cleared_from_the_top_slab_down(self):
        run.save_world(self.world, region=REGION)
        self.world.sent.clear()
        run.restore_world(self.world)
        cleared = [int(c.split()[2]) for c in self.world.sent if c.startswith("fill")]
        self.assertGreater(len(cleared), 1)
        self.assertEqual(cleared, sorted(cleared, reverse=True))

    def test_the_default_region_is_the_arena_box_alone_in_one_clone(self):
        with mock.patch.object(run, "CLONE_LIMIT", 32768):
            rcon = BlockWorld(limit=run.CLONE_LIMIT)
            run.save_world(rcon)
        clones = [command for command in rcon.sent if command.startswith("clone")]
        x0, y0, z0, x1, y1, z1 = run.BOX
        self.assertEqual(clones, [f"clone {x0} {y0} {z0} {x1} {y1} {z1} {x0 + run.BACKUP_DX} {run.BACKUP_Y} {z0}"])
        self.assertEqual(json.loads(run.CHANGES.read_text()), {"box": list(run.BOX), "backup_dx": run.BACKUP_DX})

    def test_both_the_region_and_its_backup_are_forceloaded_while_the_backup_exists(self):
        run.save_world(self.world, region=REGION)
        self.assertIn("forceload add 10 20 17 27", self.world.sent)
        self.assertIn(f"forceload add {10 + run.BACKUP_DX} 20 {17 + run.BACKUP_DX} 27", self.world.sent)
        self.world.sent.clear()
        run.restore_world(self.world)
        self.assertIn("forceload remove 10 20 17 27", self.world.sent)
        self.assertIn(f"forceload remove {10 + run.BACKUP_DX} 20 {17 + run.BACKUP_DX} 27", self.world.sent)

    def test_a_run_without_a_shell_sends_exactly_these_commands(self):
        world = BlockWorld(limit=32768)
        with mock.patch.object(run, "CLONE_LIMIT", 32768):
            run.save_world(world)
            saved = list(world.sent)
            world.sent.clear()
            run.restore_world(world)
        x0, y0, z0, x1, y1, z1 = run.BOX
        bx0, by0, by1 = x0 + run.BACKUP_DX, run.BACKUP_Y, run.BACKUP_Y + y1 - y0
        bx1 = x1 + run.BACKUP_DX
        box, backup = f"{x0} {y0} {z0} {x1} {y1} {z1}", f"{bx0} {by0} {z0} {bx1} {by1} {z1}"
        self.assertEqual(saved, [f"forceload add {x0} {z0} {x1} {z1}", f"forceload add {bx0} {z0} {bx1} {z1}", f"clone {box} {bx0} {by0} {z0}"])
        self.assertEqual(
            world.sent,
            [
                f"kill @e[type=minecraft:item,x={x0},y={y0},z={z0},dx={x1 - x0 + 1},dy={y1 - y0 + 1},dz={z1 - z0 + 1}]",
                f"clone {backup} {x0} {y0} {z0}",
                f"fill {backup} air",
                f"forceload remove {bx0} {z0} {bx1} {z1}",
                f"forceload remove {x0} {z0} {x1} {z1}",
            ],
        )
        self.assertFalse(any(run.SHELL_BLOCK in c for c in saved + world.sent))

    def test_the_shell_is_six_faces_that_do_not_overlap_and_wall_the_box_in_on_every_side(self):
        box = run.backup_corner(REGION)
        inside, faces = set(cells(box)), [set(cells(face)) for face in run.shell_faces(box)]
        shell = set().union(*faces)
        self.assertEqual(sum(map(len, faces)), len(shell), "no block is filled twice")
        self.assertFalse(shell & inside)
        neighbours = {(x + dx, y + dy, z + dz) for x, y, z in inside for dx, dy, dz in ((1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1))}
        self.assertEqual(shell, neighbours - inside, "every block that touches the box is in the shell, and nothing else is")

    def test_with_a_shell_the_walls_are_built_before_any_clone_and_come_down_with_the_backup(self):
        run.save_world(self.world, region=REGION, shell=True)
        sent = self.world.sent
        walls = [i for i, c in enumerate(sent) if c.endswith(run.SHELL_BLOCK)]
        self.assertEqual(len(walls), 6)
        self.assertLess(max(walls), min(i for i, c in enumerate(sent) if c.startswith("clone")))
        self.assertGreater(min(i for i, c in enumerate(sent) if c.startswith("clone")), sent.index(f"forceload add {9 + run.BACKUP_DX} 19 {18 + run.BACKUP_DX} 28"), "the walls' chunks are loaded first")
        self.assertEqual(json.loads(run.CHANGES.read_text())["shell"], True)
        self.assertEqual(set(self.world.outside().values()), {run.SHELL_BLOCK, "stone"})
        self.world.sent.clear()
        run.restore_world(self.world)
        self.assertEqual(self.world.outside(), {}, "walls and copy are gone")
        self.assertIn(f"forceload remove {9 + run.BACKUP_DX} 19 {18 + run.BACKUP_DX} 28", self.world.sent)
        last_clone = max(i for i, c in enumerate(self.world.sent) if c.startswith("clone"))
        for face in run.shell_faces(run.backup_corner(REGION)):
            self.assertGreater(self.world.sent.index(f"fill {' '.join(map(str, face))} air"), last_clone)

    def test_a_shell_is_filled_only_after_the_server_says_the_fill_worked(self):
        command = self.world.command
        self.world.command = lambda text: "That position is not loaded" if text.endswith(run.SHELL_BLOCK) else command(text)
        with self.assertRaisesRegex(run.UnexpectedReply, "not loaded"):
            run.save_world(self.world, region=REGION, shell=True)
        self.assertFalse([c for c in self.world.sent if c.startswith("clone")])

    def test_the_record_is_written_before_the_first_thing_a_restore_must_take_down(self):
        command, recorded = self.world.command, []
        def watch(text):
            if text.startswith(("forceload add", "fill")):
                recorded.append(run.CHANGES.exists())
            return command(text)
        self.world.command = watch
        run.save_world(self.world, region=REGION, shell=True)
        self.assertTrue(recorded)
        self.assertTrue(all(recorded))
        self.assertNotIn("saving", json.loads(run.CHANGES.read_text()), "a finished save is a plain record")

    def test_a_shell_that_already_stands_is_not_a_failure_because_the_server_says_no_block_changed(self):
        run.save_world(self.world, region=REGION, shell=True)
        run.CHANGES.unlink()  # the shell and its copy stand with no record, as after a crash in an older build
        run.save_world(self.world, region=REGION, shell=True)
        self.assertEqual(set(self.world.outside().values()), {run.SHELL_BLOCK, "stone"})

    def test_only_the_shell_fills_may_answer_that_no_block_changed(self):
        command = self.world.command
        self.world.command = lambda text: "No blocks were filled" if text.startswith("clone") else command(text)
        with self.assertRaisesRegex(run.UnexpectedReply, "No blocks were filled"):
            run.save_world(self.world, region=REGION, shell=True)

    def test_a_record_without_a_region_is_refused_and_left_for_a_person_to_check(self):
        run.CHANGES.write_text("{}")
        with self.assertRaisesRegex(run.RunFailed, "older than regions"):
            run.restore_world(self.world)
        self.assertEqual(self.world.sent, [])
        self.assertEqual(run.CHANGES.read_text(), "{}")

    def refuse_clones(self, reply: str = "That position is not loaded"):
        command = self.world.command
        self.world.command = lambda text: reply if text.startswith("clone") else command(text)

    def test_a_save_whose_clone_fails_is_reported_and_its_restore_does_not_copy_the_unsaved_backup_over_the_region(self):
        before = self.world.region()
        self.refuse_clones()
        with self.assertRaisesRegex(run.UnexpectedReply, "not loaded"):
            run.save_world(self.world, region=REGION)
        self.assertTrue(json.loads(run.CHANGES.read_text())["saving"])
        self.world.sent.clear()
        run.restore_world(self.world)
        self.assertFalse([c for c in self.world.sent if c.startswith("clone")], "the backup was never filled")
        self.assertEqual(self.world.region(), before)
        self.assertFalse(run.CHANGES.exists())

    def test_a_partial_shell_then_a_refused_clone_is_taken_down_by_restore_and_the_next_save_works(self):
        command = self.world.command
        self.world.command = lambda text: "That position is not loaded" if text.startswith("clone") else command(text)
        with self.assertRaises(run.UnexpectedReply):
            run.save_world(self.world, region=REGION, shell=True)
        self.assertIn(run.SHELL_BLOCK, self.world.outside().values())
        self.world.command = command
        run.restore_world(self.world)
        self.assertEqual(self.world.outside(), {})
        self.assertIn(f"forceload remove {9 + run.BACKUP_DX} 19 {18 + run.BACKUP_DX} 28", self.world.sent)
        run.save_world(self.world, region=REGION, shell=True)
        run.restore_world(self.world)
        self.assertEqual(self.world.outside(), {})

    def test_a_complete_shell_then_ctrl_c_is_taken_down_by_restore_and_the_next_save_works(self):
        command = self.world.command
        def interrupt(text):
            if text.startswith("clone"):
                raise KeyboardInterrupt
            return command(text)
        self.world.command = interrupt
        with self.assertRaises(KeyboardInterrupt):
            run.save_world(self.world, region=REGION, shell=True)
        self.assertEqual(sum(v == run.SHELL_BLOCK for v in self.world.outside().values()), sum(volume(f) for f in run.shell_faces(run.backup_corner(REGION))))
        self.world.command = command
        run.restore_world(self.world)
        self.assertEqual(self.world.outside(), {})
        run.save_world(self.world, region=REGION, shell=True)
        run.restore_world(self.world)
        self.assertEqual(self.world.outside(), {})

    def test_restoring_a_partial_save_twice_is_the_same_as_once(self):
        self.refuse_clones()
        with self.assertRaises(run.UnexpectedReply):
            run.save_world(self.world, region=REGION, shell=True)
        run.restore_world(self.world)
        after_once = dict(self.world.blocks)
        run.restore_world(self.world)
        self.assertEqual(self.world.blocks, after_once)

    def test_a_restore_whose_clone_fails_is_reported_and_keeps_the_backup_and_the_record(self):
        run.save_world(self.world, region=REGION)
        self.world.sent.clear()
        self.refuse_clones()
        with self.assertRaisesRegex(run.UnexpectedReply, "not loaded"):
            run.restore_world(self.world)
        self.assertTrue(run.CHANGES.exists())
        self.assertFalse([c for c in self.world.sent if c.startswith("fill")], "the backup is not cleared")
        self.assertNotEqual(self.world.outside(), {}, "the backup is still there")


if __name__ == "__main__":
    unittest.main()
