"""Offline checks for the inventory live check. Never connects to the game."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import inventory_check as check


class InventoryCheckTests(unittest.TestCase):
    def test_empty_slots_are_explicit_and_unnamed(self):
        expected = {9: (None, 0), 36: ("Oak Log", 1)}
        screen = {
            "slots": [
                {"index": 9, "count": 0},
                {"index": 36, "count": 1, "name": "Oak Log"},
            ]
        }
        self.assertTrue(check.matches(screen, expected))
        self.assertFalse(check.matches({"slots": screen["slots"][1:]}, expected))
        screen["slots"][0]["name"] = "Air"
        self.assertFalse(check.matches(screen, expected))
        with self.assertRaises(check.CheckFailed):
            check.slot_items({"slots": [{"index": 9}, {"index": 9}]})

    def test_click_waits_for_tick_and_records_refusal_without_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            bridge = check.Bridge("http://unused", "not-a-real-token", out)
            with (
                patch.object(
                    bridge, "request", return_value=(b'{"seq":7}', {})
                ) as request,
                patch.object(
                    bridge,
                    "get",
                    side_effect=[
                        {"applied_seq": 6},
                        {"applied_seq": 7, "refused_seqs": [7]},
                    ],
                ) as get,
                patch.object(check.time, "sleep"),
            ):
                bridge.input({"click": {"slot": 999, "screen": 12}}, refused=True)
                self.assertEqual(request.call_count, 1)
                entries = [
                    json.loads(line)
                    for line in (out / "actions.jsonl").read_text().splitlines()
                ]
                self.assertEqual(entries[1]["seq"], 7)
                get.side_effect = None
                get.return_value = {"applied_seq": 7, "refused_seqs": [7]}
                with self.assertRaises(check.CheckFailed):
                    bridge.input({"click": {"slot": 1, "screen": 12}})
                self.assertEqual(request.call_count, 2)

    def test_transport_failure_does_not_retry_input(self):
        with tempfile.TemporaryDirectory() as directory:
            bridge = check.Bridge("http://unused", "not-a-real-token", Path(directory))
            with patch.object(
                bridge, "request", side_effect=ConnectionError("lost acknowledgment")
            ) as request:
                with self.assertRaises(ConnectionError):
                    bridge.input({"click": {"slot": 1, "screen": 12}})
                self.assertEqual(request.call_count, 1)

    def test_click_uses_current_frame_identity_and_slot_only(self):
        bridge = check.Bridge("http://unused", "not-a-real-token", Path("unused"))
        with (
            patch.object(bridge, "frame", return_value=17),
            patch.object(bridge, "input") as input,
        ):
            bridge.click(9, "move", button="right", shift=True)
            input.assert_called_once_with(
                {"click": {"slot": 9, "button": "right", "shift": True, "screen": 17}},
                refused=False,
            )

    def test_restore_keeps_record_and_barrels_after_partial_inventory_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            record = Path(directory) / "recovery.json"
            saved = {
                "out": directory,
                "pose": [1, 2, 3, 4, 5],
                "dimension": "minecraft:overworld",
                "mode": 1,
                "selected": 2,
                "occupied": [0, 40],
                "inventory_ready": True,
                "world_ready": True,
            }
            record.write_text(json.dumps(saved))
            rcon, bridge = Mock(), Mock()
            rcon.require.side_effect = ["Replaced", check.CheckFailed("offline")]
            with (
                patch.object(check, "RECORD", record),
                patch.object(check.run, "restore_world") as world,
            ):
                with self.assertRaises(check.CheckFailed):
                    check.restore_fixture(rcon, bridge)
                self.assertTrue(json.loads(record.read_text())["inventory_ready"])
                world.assert_not_called()
                rcon.require.side_effect = None
                check.restore_fixture(rcon, bridge)
                self.assertFalse(record.exists())
                world.assert_called_once_with(rcon)
            calls = [call.args[0] for call in rcon.require.call_args_list]
            self.assertTrue(
                any("weapon.offhand from block" in command for command in calls)
            )
            bridge.input.assert_any_call({"tap": ["hotbar_3"]})

    def test_arena_copy_failure_does_not_look_successful(self):
        with tempfile.TemporaryDirectory() as directory:
            raw = Mock()
            raw.command.return_value = "That position is not loaded"
            rcon = check.LoggedRcon(raw, Path(directory))
            with self.assertRaises(check.CheckFailed):
                rcon.command("clone 1 2 3 4 5 6 7 8 9")

    def test_fixture_and_saved_slots_fit_arena(self):
        x0, y0, z0, x1, y1, z1 = check.run.BOX
        for position in (*check.BARRELS, check.CHEST):
            x, y, z = map(int, position.split())
            self.assertTrue(x0 <= x <= x1 and y0 <= y <= y1 and z0 <= z <= z1)
        self.assertEqual(len(check.PLAYER_SLOTS), 41)
        self.assertEqual(len(set(check.PLAYER_SLOTS)), 41)
        self.assertLessEqual(len(check.PLAYER_SLOTS), 27 * len(check.BARRELS))


if __name__ == "__main__":
    unittest.main()
