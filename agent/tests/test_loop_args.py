import unittest

from agent.loop import parse_frame_spec


class FrameSpec(unittest.TestCase):
    def test_size_only_is_png(self):
        self.assertEqual(parse_frame_spec("320x180"), "format=png&width=320&height=180")

    def test_jpeg_with_and_without_quality(self):
        self.assertEqual(parse_frame_spec("320x180:jpeg"), "format=jpeg&width=320&height=180&quality=80")
        self.assertEqual(parse_frame_spec("640x360:jpeg:60"), "format=jpeg&width=640&height=360&quality=60")


if __name__ == "__main__":
    unittest.main()
