"""Offline stdlib tests for clef-bridge client contract."""
import json
import unittest
from email.message import Message
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

from minecraft_control.bridge import BridgeClient, BridgeError, DEFAULT_URL

class FakeResponse:
    def __init__(self, body=b"img", headers=None):
        self.body = body
        self.headers = Message()
        for key, value in (headers or {}).items():
            self.headers[key] = value
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self): return self.body

class BridgeTests(unittest.TestCase):
    def test_default_port_and_frame_query_and_typed_headers(self):
        self.assertEqual(DEFAULT_URL, "http://127.0.0.1:8766")
        headers = {"Content-Type": "image/jpeg", "X-Frame-Width": "640", "X-Frame-Height": "360", "X-Frame-Id": "17", "X-Captured-At-Ms": "123456", "X-Age-Ms": "8", "X-Readback-Ms": "1.25", "X-Encode-Ms": "2.5"}
        with patch("urllib.request.urlopen", return_value=FakeResponse(headers=headers)) as open_url:
            frame = BridgeClient().frame()
        req = open_url.call_args.args[0]
        self.assertEqual(urlparse(req.full_url).port, 8766)
        self.assertEqual(parse_qs(urlparse(req.full_url).query), {"format": ["jpeg"], "width": ["640"], "height": ["360"], "quality": ["85"]})
        m = frame.metadata
        self.assertEqual((m.frame_id, m.captured_at_ms, m.age_ms), (17, 123456, 8))
        self.assertEqual((m.readback_ms, m.encode_ms), (1.25, 2.5))
        self.assertEqual((m.width, m.height), (640, 360))
        self.assertIn("x-frame-id", m.x_headers)

    def test_missing_required_frame_header_is_error(self):
        with patch("urllib.request.urlopen", return_value=FakeResponse(headers={"X-Frame-Id": "bad"})):
            with self.assertRaises(BridgeError): BridgeClient().frame()

    def test_input_serialization_and_bearer_auth(self):
        with patch("urllib.request.urlopen", return_value=FakeResponse(body=b"{}")) as open_url:
            client = BridgeClient(token="secret")
            client.input(hold=["forward"], release=["left"], tap=["inventory"], release_all=True, look={"yaw_deg": 12.5, "pitch_deg": -3.0})
        req = open_url.call_args.args[0]
        self.assertEqual(req.get_header("Authorization"), "Bearer secret")
        self.assertEqual(json.loads(req.data), {"hold": ["forward"], "release": ["left"], "tap": ["inventory"], "release_all": True, "look": {"yaw_deg": 12.5, "pitch_deg": -3.0}})

    def test_close_screen_action_serialization(self):
        with patch("urllib.request.urlopen", return_value=FakeResponse(body=b"{}")) as open_url:
            BridgeClient().input(tap=["close_screen"])
        self.assertEqual(json.loads(open_url.call_args.args[0].data), {"tap": ["close_screen"]})

if __name__ == "__main__": unittest.main()
