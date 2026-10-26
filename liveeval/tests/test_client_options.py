import tempfile
import unittest
from pathlib import Path

from liveeval import client_options

FILE = "version:4671\nmaxFps:30\nfov:0.5\nrenderDistance:6\nguiScale:0\nkey_key.use:key.mouse.right\nkey_key.jump:key.keyboard.space\n"


class Guarded(unittest.TestCase):
    def test_only_fov_render_distance_gui_scale_and_key_binds_are_read(self):
        self.assertEqual(client_options.guarded(FILE), {"fov": "0.5", "renderDistance": "6", "guiScale": "0", "key_key.use": "key.mouse.right", "key_key.jump": "key.keyboard.space"})

    def test_the_template_pins_what_it_sets_and_the_checked_settings_are_the_ones_the_template_names(self):
        self.assertEqual(client_options.guarded(client_options.TEMPLATE.read_text()), {"fov": "0.5", "renderDistance": "6"})

    def test_a_missing_file_is_unknown(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertIsNone(client_options.read(Path(directory) / "options.txt"))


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
