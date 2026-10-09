import unittest

from hypothesis import given, strategies as st

from agent.policy import PULSES, PULSE_MS, TURN_DEG, Control, choose
from agent.schema import Ahead, Hazard, Perception, Side

perceptions = st.builds(
    Perception,
    menu_open=st.booleans(),
    ahead=st.sampled_from(Ahead),
    hazard=st.sampled_from(Hazard),
    hostile=st.none() | st.sampled_from(Side),
    target=st.none() | st.sampled_from(Side),
)
FORWARD_MOVING = {Control.FORWARD, Control.JUMP_FORWARD}


class PolicyProperties(unittest.TestCase):
    @given(perceptions)
    def test_output_is_a_known_control_with_a_bounded_pulse(self, p):
        control = choose(p)
        pulse = PULSES[control]
        self.assertIn(control, Control)
        self.assertLessEqual(pulse.hold_ms, 300)
        self.assertLessEqual(abs(pulse.yaw_deg), TURN_DEG)
        self.assertTrue(pulse.request()["release_all"])

    @given(perceptions)
    def test_menu_always_closes_the_menu(self, p):
        self.assertIs(choose(Perception(True, p.ahead, p.hazard, p.hostile, p.target)), Control.CLOSE_MENU)

    @given(perceptions)
    def test_danger_ahead_never_moves_forward(self, p):
        if p.danger_ahead:
            self.assertNotIn(choose(p), FORWARD_MOVING)

    @given(perceptions)
    def test_hostile_ahead_backs_off(self, p):
        hostile_ahead = Perception(False, p.ahead, p.hazard, Side.AHEAD, p.target)
        self.assertIs(choose(hostile_ahead), Control.BACK_OFF)

    @given(perceptions)
    def test_only_a_clear_view_of_the_target_walks_forward(self, p):
        if choose(p) is Control.FORWARD:
            self.assertIs(p.target, Side.AHEAD)
            self.assertFalse(p.danger_ahead or p.menu_open)

    def test_walks_to_target_on_open_ground(self):
        clear = Perception(False, Ahead.OPEN, Hazard.NONE, None, Side.AHEAD)
        self.assertIs(choose(clear), Control.FORWARD)
        self.assertIs(choose(Perception(False, Ahead.STEP, Hazard.NONE, None, Side.AHEAD)), Control.JUMP_FORWARD)
        self.assertIs(choose(Perception(False, Ahead.OPEN, Hazard.NONE, None, Side.LEFT)), Control.TURN_LEFT)

    def test_lava_ahead_turns_toward_the_target_side(self):
        lava = Perception(False, Ahead.HAZARD, Hazard.LAVA, None, Side.RIGHT)
        self.assertIs(choose(lava), Control.TURN_RIGHT)

    def test_pulse_request_shapes(self):
        self.assertEqual(
            PULSES[Control.FORWARD].request(),
            {"release_all": True, "hold": ["forward"], "hold_ms": PULSE_MS},
        )
        self.assertEqual(PULSES[Control.TURN_LEFT].request(), {"release_all": True, "look": {"yaw_deg": -TURN_DEG}})
        self.assertEqual(PULSES[Control.STOP].request(), {"release_all": True})
        self.assertEqual(PULSES[Control.CLOSE_MENU].request(), {"release_all": True, "tap": ["close_screen"]})


if __name__ == "__main__":
    unittest.main()
