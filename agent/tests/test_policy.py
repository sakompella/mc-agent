import unittest

from hypothesis import HealthCheck, given, settings, strategies as st

from agent.policy import (
    PULSES,
    RETRY_STEPS,
    STRAFE_STEPS,
    TURN_DEG,
    Approach,
    Control,
    Detour,
    GaveUp,
    Strafe,
    choose,
)
from agent.schema import Ahead, Hazard, Perception, Side

perceptions = st.builds(
    Perception,
    menu_open=st.booleans(),
    arrived=st.booleans(),
    ahead=st.sampled_from(Ahead),
    hazard=st.sampled_from(Hazard),
    hostile=st.none() | st.sampled_from(Side),
    target=st.none() | st.sampled_from(Side),
)
states = st.one_of(
    st.just(Approach()),
    st.just(GaveUp()),
    st.builds(Detour, st.sampled_from(Strafe), st.integers(0, RETRY_STEPS), st.integers(0, 1)),
)
FORWARD_MOVING = {Control.FORWARD, Control.JUMP_FORWARD}
STRAFES = {Control.STRAFE_LEFT, Control.STRAFE_RIGHT}
BLOCKED = Perception(False, False, Ahead.HAZARD, Hazard.LAVA, None, None)
CLEAR = Perception(False, False, Ahead.OPEN, Hazard.NONE, None, Side.AHEAD)


def run_policy(state, perception, frames):
    controls = []
    for _ in range(frames):
        state, control = choose(state, perception)
        controls.append(control)
    return state, controls


class PolicyProperties(unittest.TestCase):
    @given(states, perceptions)
    def test_output_is_a_known_control_with_a_bounded_pulse(self, state, p):
        _, control = choose(state, p)
        pulse = PULSES[control]
        self.assertLessEqual(pulse.hold_ms, 300)
        self.assertLessEqual(abs(pulse.yaw_deg), TURN_DEG)
        self.assertTrue(pulse.request()["release_all"])

    @given(states, perceptions)
    def test_menu_always_closes_the_menu(self, state, p):
        _, control = choose(state, Perception(True, p.arrived, p.ahead, p.hazard, p.hostile, p.target))
        self.assertIs(control, Control.CLOSE_MENU)

    @given(states, perceptions)
    def test_danger_ahead_never_moves_forward(self, state, p):
        if p.danger_ahead:
            self.assertNotIn(choose(state, p)[1], FORWARD_MOVING)

    @given(states, perceptions)
    def test_never_strafes_toward_a_hostile_on_that_side(self, state, p):
        _, control = choose(state, p)
        if p.hostile is Side.LEFT:
            self.assertIsNot(control, Control.STRAFE_LEFT)
        if p.hostile is Side.RIGHT:
            self.assertIsNot(control, Control.STRAFE_RIGHT)

    @given(states, perceptions)
    def test_hostile_ahead_backs_off_unless_menu_or_given_up(self, state, p):
        if p.hostile is Side.AHEAD and not p.menu_open and not isinstance(state, GaveUp):
            self.assertIs(choose(state, p)[1], Control.BACK_OFF)

    @given(states, perceptions)
    def test_only_a_clear_view_of_the_target_walks_forward(self, state, p):
        state_after, control = choose(state, p)
        if control is Control.FORWARD:
            self.assertIs(p.target, Side.AHEAD)
            self.assertFalse(p.danger_ahead or p.menu_open or p.arrived)

    # 40 filtered perceptions per example make generation slow on a busy machine, not wrong.
    @settings(suppress_health_check=[HealthCheck.too_slow], deadline=None)
    @given(
        states,
        st.lists(
            perceptions.filter(lambda p: not p.menu_open and p.hostile is not Side.AHEAD and not p.arrived),
            min_size=40,
            max_size=40,
        ),
    )
    def test_a_detour_always_ends(self, state, sequence):
        if not isinstance(state, Detour):
            return
        for p in sequence:
            state, _ = choose(state, p)
            if not isinstance(state, Detour):
                return
        self.fail("still detouring after 40 frames")

    def test_permanent_danger_gives_up_after_both_sides(self):
        state, controls = run_policy(Approach(), BLOCKED, STRAFE_STEPS + RETRY_STEPS + 1)
        self.assertIsInstance(state, GaveUp)
        self.assertEqual(controls[-1], Control.STOP)
        self.assertEqual(controls[:STRAFE_STEPS], [Control.STRAFE_RIGHT] * STRAFE_STEPS)
        self.assertEqual(controls[STRAFE_STEPS : STRAFE_STEPS + RETRY_STEPS], [Control.STRAFE_LEFT] * RETRY_STEPS)

    def test_detour_goes_to_the_target_side_then_resumes(self):
        left_target = Perception(False, False, Ahead.HAZARD, Hazard.LAVA, None, Side.LEFT)
        state, controls = run_policy(Approach(), left_target, 1)
        self.assertEqual(controls, [Control.STRAFE_LEFT])
        state, controls = run_policy(state, CLEAR, STRAFE_STEPS)
        self.assertEqual(controls, [Control.STRAFE_LEFT] * (STRAFE_STEPS - 1) + [Control.FORWARD])
        self.assertEqual(state, Approach())

    def test_arrived_stops(self):
        self.assertEqual(
            choose(Approach(), Perception(False, True, Ahead.STEP, Hazard.NONE, None, Side.AHEAD))[1], Control.STOP
        )

    def test_walks_to_target_on_open_ground(self):
        self.assertIs(choose(Approach(), CLEAR)[1], Control.FORWARD)
        step = Perception(False, False, Ahead.STEP, Hazard.NONE, None, Side.AHEAD)
        self.assertIs(choose(Approach(), step)[1], Control.JUMP_FORWARD)
        left = Perception(False, False, Ahead.OPEN, Hazard.NONE, None, Side.LEFT)
        self.assertIs(choose(Approach(), left)[1], Control.TURN_LEFT)

    def test_pulse_request_shapes(self):
        self.assertEqual(PULSES[Control.STRAFE_LEFT].request(), {"release_all": True, "hold": ["left"], "hold_ms": 250})
        self.assertEqual(PULSES[Control.TURN_LEFT].request(), {"release_all": True, "look": {"yaw_deg": -TURN_DEG}})
        self.assertEqual(PULSES[Control.STOP].request(), {"release_all": True})
        self.assertEqual(PULSES[Control.CLOSE_MENU].request(), {"release_all": True, "tap": ["close_screen"]})


if __name__ == "__main__":
    unittest.main()
