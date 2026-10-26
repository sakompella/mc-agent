import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from liveeval import client_options

FILE = "version:4671\nmaxFps:30\nfov:0.5\ngamma:1.0\nrenderDistance:6\nguiScale:0\nkey_key.use:key.mouse.right\nkey_key.jump:key.keyboard.space\n"


class Guarded(unittest.TestCase):
    def test_only_fov_gamma_render_distance_gui_scale_and_key_binds_are_read(self):
        self.assertEqual(client_options.guarded(FILE), {"fov": "0.5", "gamma": "1.0", "renderDistance": "6", "guiScale": "0", "key_key.use": "key.mouse.right", "key_key.jump": "key.keyboard.space"})

    def test_the_template_pins_the_field_of_view_the_brightness_and_the_render_distance(self):
        pinned = client_options.guarded(client_options.TEMPLATE.read_text())
        self.assertTrue({"fov", "renderDistance"} <= pinned.keys())
        self.assertEqual(pinned["gamma"], "1.0")

    def test_a_missing_file_is_unknown(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertIsNone(client_options.read(Path(directory) / "options.txt"))


class Expected(unittest.TestCase):
    def test_the_first_standard_look_at_a_client_is_kept_and_a_later_change_does_not_replace_it(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(client_options, "INSTANCES", Path(directory)):
            path = client_options.options_path("set")
            path.parent.mkdir(parents=True)
            path.write_text(FILE)
            self.assertEqual(client_options.expected("set", {}), client_options.guarded(FILE))
            path.write_text(FILE.replace("guiScale:0", "guiScale:3"))
            self.assertEqual(client_options.expected("set", {})["guiScale"], "0")

    def test_a_client_that_already_differs_from_the_template_is_not_taken_for_the_standard(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(client_options, "INSTANCES", Path(directory)):
            path = client_options.options_path("set")
            path.parent.mkdir(parents=True)
            path.write_text(FILE.replace("fov:0.5", "fov:0.0"))
            client_options.expected("set", {})
            self.assertFalse(client_options.baseline_path("set").exists())

    def test_a_client_that_is_not_here_has_no_expectation(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(client_options, "INSTANCES", Path(directory)):
            self.assertIsNone(client_options.expected("set", {}))


class Deploy(unittest.TestCase):
    def test_a_client_still_at_the_old_brightness_is_flagged_until_it_is_rebuilt(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(client_options, "INSTANCES", Path(directory)):
            path = client_options.options_path("set")
            path.parent.mkdir(parents=True)
            baseline = FILE.replace("gamma:1.0\n", "")
            client_options.baseline_path("set").write_text(baseline)
            path.write_text(FILE.replace("gamma:1.0", "gamma:0.5"))
            before = client_options.expected("set", {})
            self.assertEqual(client_options.changed(before, client_options.fetch("set", {})), ["gamma"])
            path.write_text(FILE)
            self.assertEqual(client_options.changed(before, client_options.fetch("set", {})), [])


class Remote(unittest.TestCase):
    SETTINGS = {"MC_CLIENT_SSH": "ssh mac -p 22", "MC_CLIENT_DIR": "/Users/a b/checkout"}

    def test_a_remote_clients_options_come_from_its_host_and_never_from_a_copy_here(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(client_options, "INSTANCES", Path(directory)):
            path = client_options.options_path("set")
            path.parent.mkdir(parents=True)
            path.write_text(FILE.replace("gamma:1.0", "gamma:0.5"))
            with mock.patch.object(client_options.subprocess, "run", return_value=mock.Mock(returncode=0, stdout=FILE)) as ran:
                self.assertEqual(client_options.fetch("set", self.SETTINGS)["gamma"], "1.0")
            self.assertEqual(ran.call_args.args[0], ["ssh", "mac", "-p", "22", "cat", "'/Users/a b/checkout/run/client/set/instance/options.txt'"])

    def test_a_remote_file_that_cannot_be_read_is_not_checked_though_a_copy_is_here(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(client_options, "INSTANCES", Path(directory)):
            path = client_options.options_path("set")
            path.parent.mkdir(parents=True)
            path.write_text(FILE)
            with mock.patch.object(client_options.subprocess, "run", return_value=mock.Mock(returncode=1, stdout="")):
                self.assertIsNone(client_options.fetch("set", self.SETTINGS))
                self.assertIsNone(client_options.expected("set", self.SETTINGS))


class Stalled(unittest.TestCase):
    def test_an_ssh_that_stalls_or_cannot_start_leaves_the_options_unknown_and_the_run_unchanged(self):
        settings = Remote.SETTINGS
        for failure in (subprocess.TimeoutExpired("ssh", 30), FileNotFoundError("ssh")):
            with mock.patch.object(client_options.subprocess, "run", side_effect=failure):
                self.assertIsNone(client_options.fetch("set", settings))
                self.assertEqual(client_options.changed_by_run("set", settings, client_options.guarded(FILE)), [])

    def test_a_local_file_that_vanished_is_still_a_change(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(client_options, "INSTANCES", Path(directory)):
            self.assertEqual(client_options.changed_by_run("set", {}, client_options.guarded(FILE)), ["options.txt"])


class Changed(unittest.TestCase):
    before = client_options.guarded(FILE)

    def test_the_same_settings_are_unchanged(self):
        self.assertEqual(client_options.changed(self.before, dict(self.before)), [])

    def test_a_changed_added_or_removed_setting_is_named(self):
        after = {name: value for name, value in self.before.items() if name != "key_key.jump"} | {"guiScale": "4", "key_key.new": "key.keyboard.x"}
        self.assertEqual(client_options.changed(self.before, after), ["guiScale", "key_key.jump", "key_key.new"])

    def test_a_setting_the_template_sets_must_still_match_it_though_it_did_not_change(self):
        stale = self.before | {"fov": "0.0"}
        self.assertEqual(client_options.changed(stale, dict(stale)), ["fov"])

    def test_nothing_is_known_without_a_file_before_and_a_vanished_file_is_a_change(self):
        self.assertEqual(client_options.changed(None, self.before), [])
        self.assertEqual(client_options.changed(self.before, None), ["options.txt"])
