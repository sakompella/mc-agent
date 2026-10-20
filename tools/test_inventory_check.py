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
                rcon.command.side_effect = [
                    "",
                    "",
                    f"lamo {check.run.DATA}0",
                    f"lamo {check.run.DATA}2",
                    "",
                    f"lamo {check.run.DATA}1",
                    f"lamo {check.run.DATA}2",
                ]
                check.restore_fixture(rcon, bridge)
                self.assertFalse(record.exists())
                world.assert_called_once_with(rcon, inventory_check=True)
            calls = [call.args[0] for call in rcon.require.call_args_list]
            self.assertTrue(
                any("weapon.offhand from block" in command for command in calls)
            )
            bridge.input.assert_any_call({"tap": ["hotbar_3"]})

    def test_saved_pose_round_trips_without_exponent_notation(self):
        poses = [
            [
                29999999.12345678,
                77.12345678901234,
                -12345678.98765432,
                179.123456789,
                -89.987654321,
            ],
            [0.0000001, -0.00000002, 1.2345678901234567, 0.0000003, -0.0000004],
        ]
        for pose in poses:
            with self.subTest(pose=pose), tempfile.TemporaryDirectory() as directory:
                out = Path(directory)
                record = out / "inventory.json"
                values = {
                    "Pos": json.dumps(pose[:3]),
                    "Rotation": json.dumps(pose[3:]),
                    "Dimension": '"minecraft:overworld"',
                    "playerGameType": "0",
                    "SelectedItemSlot": "0",
                }
                rcon, bridge = Mock(), Mock()
                rcon.command.return_value = "Test failed"
                with (
                    patch.object(check, "RECORD", record),
                    patch.object(check.run, "CHANGES", out / "world.json"),
                    patch.object(check.run, "RESPAWN_RECORD", out / "respawn.json"),
                    patch.object(check.run, "save_world") as save_world,
                    patch.object(check.run, "restore_world") as restore_world,
                    patch.object(
                        check, "entity_value", side_effect=lambda _, field: values[field]
                    ),
                    patch.object(check, "set_game_mode"),
                ):
                    check.save_fixture(rcon, out)
                    self.assertEqual(json.loads(record.read_text())["pose"], pose)
                    check.restore_fixture(rcon, bridge)
                    save_world.assert_called_once_with(rcon, inventory_check=True)
                    restore_world.assert_called_once_with(rcon, inventory_check=True)
                command = rcon.require.call_args.args[0]
                arguments = command.split(" run tp ")[1].split()[1:]
                self.assertEqual(len(arguments), 5)
                for argument in arguments:
                    self.assertRegex(argument, r"^-?[0-9]+(?:\.[0-9]+)?$")
                self.assertEqual(list(map(float, arguments)), pose)
                self.assertFalse(record.exists())

    def test_noop_game_mode_is_accepted_only_when_actual_mode_matches(self):
        with tempfile.TemporaryDirectory() as directory:
            raw = Mock()
            raw.command.side_effect = ["", f"lamo {check.run.DATA}0"]
            rcon = check.LoggedRcon(raw, Path(directory))
            check.set_game_mode(rcon, 0)
            raw.command.assert_any_call(f"gamemode survival {check.run.PLAYER}")
            raw.command.side_effect = ["Unknown command", f"lamo {check.run.DATA}1"]
            with self.assertRaisesRegex(check.CheckFailed, "expected 0"):
                check.set_game_mode(rcon, 0)

    def test_already_restored_game_mode_does_not_block_repeatable_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            record = out / "recovery.json"
            record.write_text(
                json.dumps(
                    {
                        "mode": 0,
                        "selected": 0,
                        "pose": [1, 2, 3, 4, 5],
                        "dimension": "minecraft:overworld",
                        "occupied": [],
                        "inventory_ready": False,
                        "world_ready": True,
                    }
                )
            )
            raw = Mock()
            raw.command.side_effect = [
                "",
                f"lamo {check.run.DATA}0",
                f"lamo {check.run.DATA}0",
                "",
                f"lamo {check.run.DATA}0",
                f"lamo {check.run.DATA}0",
                "Teleported lamo",
            ]
            bridge = Mock()
            with (
                patch.object(check, "RECORD", record),
                patch.object(check.run, "restore_world") as world,
            ):
                check.restore_fixture(check.LoggedRcon(raw, out), bridge)
                world.assert_called_once()
                self.assertFalse(record.exists())

    def test_spectator_selection_is_restored_before_mode_and_verified_afterward(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            record = out / "recovery.json"
            record.write_text(
                json.dumps(
                    {
                        "mode": 3,
                        "selected": 7,
                        "pose": [1, 2, 3, 4, 5],
                        "dimension": "minecraft:overworld",
                        "occupied": [],
                        "inventory_ready": False,
                        "world_ready": True,
                    }
                )
            )
            order = []

            def command(value):
                order.append(value)
                if "playerGameType" in value:
                    return f"lamo {check.run.DATA}{3 if 'gamemode spectator lamo' in order else 0}"
                if "SelectedItemSlot" in value:
                    return f"lamo {check.run.DATA}7"
                return "Teleported lamo" if " run tp " in value else ""

            raw = Mock()
            raw.command.side_effect = command
            bridge = Mock()
            bridge.input.side_effect = lambda body: order.append(body)
            with (
                patch.object(check, "RECORD", record),
                patch.object(check.run, "restore_world"),
            ):
                check.restore_fixture(check.LoggedRcon(raw, out), bridge)
            self.assertLess(
                order.index({"tap": ["hotbar_8"]}),
                order.index("gamemode spectator lamo"),
            )
            self.assertLess(
                order.index("gamemode survival lamo"),
                order.index({"tap": ["hotbar_8"]}),
            )
            self.assertEqual(
                order.count(f"data get entity {check.run.PLAYER} SelectedItemSlot"), 2
            )
            self.assertFalse(record.exists())

    def test_respawn_only_record_is_refused_without_adopting_it(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            respawn = out / "respawn.json"
            respawn.write_text("unrelated evaluator recovery")
            with (
                patch.object(check, "RECORD", out / "inventory.json"),
                patch.object(check.run, "CHANGES", out / "world.json"),
                patch.object(check.run, "RESPAWN_RECORD", respawn),
                patch.object(check.run, "save_world") as save_world,
            ):
                with self.assertRaises(check.CheckFailed):
                    check.save_fixture(Mock(), out)
                save_world.assert_not_called()
                self.assertEqual(respawn.read_text(), "unrelated evaluator recovery")

    def test_setup_failure_still_restores_player_and_arena(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            record = out / "recovery.json"

            def fail_setup(rcon, run_out):
                record.write_text(
                    json.dumps(
                        {
                            "mode": 0,
                            "selected": 0,
                            "pose": [1, 2, 3, 4, 5],
                            "dimension": "minecraft:overworld",
                            "occupied": [],
                            "inventory_ready": True,
                            "world_ready": True,
                        }
                    )
                )
                raise check.CheckFailed("setup failed after inventory clear")

            raw = Mock()
            raw.command.side_effect = [
                "",
                "",
                f"lamo {check.run.DATA}0",
                f"lamo {check.run.DATA}0",
                "",
                f"lamo {check.run.DATA}0",
                f"lamo {check.run.DATA}0",
                "Teleported lamo",
            ]
            with (
                patch.object(check, "RECORD", record),
                patch.object(check.run, "CHANGES", out / "world.json"),
                patch.object(check.run, "RESPAWN_RECORD", out / "respawn.json"),
                patch.object(check.run, "arena_lock"),
                patch.object(check.run, "Rcon") as rcon_context,
                patch.object(check.run, "restore_world") as world,
                patch.object(check, "Bridge"),
                patch.object(check, "save_fixture", side_effect=fail_setup),
                patch.object(
                    check.sys,
                    "argv",
                    [
                        "inventory_check",
                        "--out",
                        str(out / "run"),
                        "--token-file",
                        str(out / "token"),
                    ],
                ),
            ):
                (out / "token").write_text("test token")
                rcon_context.return_value.__enter__.return_value = raw
                self.assertEqual(check.main(), 1)
                self.assertFalse(record.exists())
                world.assert_called_once()
                raw.command.assert_any_call(f"clear {check.run.PLAYER}")
                summary = json.loads((out / "run/summary.json").read_text())
                self.assertTrue(summary["cleanup"])
                self.assertIn("setup failed", summary["error"])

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
