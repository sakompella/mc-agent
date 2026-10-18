"""Movement labels for the combined-control case set, derived from a scene's geometry.

A scene is a few solid boxes in the player's frame and one target point. Coordinates are in blocks: `lat` grows
to the player's left, `f` forward, the player starts at (0, 0) facing +f, and block cell c spans
[c - 0.5, c + 0.5]. A box is (l0, l1, f0, f1, top): edges in the same units, top as a height above the start
floor. A box one block tall or less is a step: the player climbs it by jumping and the route planner walks
over it. A taller box is a wall.

The rule (eval/README.md, "Combined-control cases"): a control tuple is acceptable iff holding it for
WINDOW_TICKS from the start pose makes progress toward the target and does not end pressed against a solid.
Nothing here reads a model's answer.
"""

import heapq
import itertools
import math
from dataclasses import dataclass

WALKS = ("forward", "back", "none")
STRAFES = ("left", "right", "none")
JUMPS = ("jump", "no-jump")
TURNS = ("left", "right", "none")
TUPLES = tuple(itertools.product(WALKS, STRAFES, JUMPS, TURNS))

WINDOW_TICKS = 10  # 0.5 s
TURN_DEG = 15  # one look-left-small or look-right-small
WALK_PER_TICK = 4.317 / 20
HALF_WIDTH = 0.3
JUMP_SPEED, GRAVITY, DRAG = 0.42, 0.08, 0.98
LOOKAHEAD = 2.0
# Progress is a drop of (path length to the target) + HEAD_COST * (facing error in degrees), in blocks.
# One turn step is worth 0.9 blocks.
HEAD_COST = 0.06
MIN_PROGRESS = 0.8
EPS = 1e-6
VIEW_MARGIN = 0.15  # blocks of clearance between the line to the target and a wall's edge
WALL_TOP = 3  # blocks; anything taller than one block is a wall, a step is one


@dataclass(frozen=True)
class Geometry:
    boxes: tuple
    target: tuple

    def mirrored(self):
        return Geometry(
            tuple((-b[1], -b[0], *b[2:]) for b in self.boxes),
            (-self.target[0], self.target[1]),
        )


@dataclass(frozen=True)
class Outcome:
    lat: float
    f: float
    yaw: float  # degrees, positive to the left
    height: float
    pressed: bool  # the last tick's move was stopped by a solid


def _overlaps(box, lat, f):
    return (
        box[0] < lat + HALF_WIDTH
        and lat - HALF_WIDTH < box[1]
        and box[2] < f + HALF_WIDTH
        and f - HALF_WIDTH < box[3]
    )


def _support(boxes, lat, f, y):
    return max(
        [0.0] + [b[4] for b in boxes if _overlaps(b, lat, f) and b[4] <= y + EPS]
    )


def _blocked(boxes, lat, f, y):
    return any(_overlaps(b, lat, f) and y < b[4] - EPS for b in boxes)


def _advance(boxes, lat, f, y, dl, df):
    """Move by (dl, df) unless a solid is in the way, then as far as it allows. Returns the position and whether it was stopped."""
    if not _blocked(boxes, lat + dl, f + df, y):
        return lat + dl, f + df, False
    low, high = 0.0, 1.0
    for _ in range(20):
        mid = (low + high) / 2
        if _blocked(boxes, lat + dl * mid, f + df * mid, y):
            high = mid
        else:
            low = mid
    return lat + dl * low, f + df * low, True


def simulate(geometry, control, ticks=WINDOW_TICKS):
    """Hold `control` for `ticks` game ticks from the start pose. The look turn is instant, as in cruise; walking
    starts at full speed; walking and strafing together are normalised, as in the game."""
    walk, strafe, jump, turn = control
    boxes = geometry.boxes
    yaw = {"left": TURN_DEG, "right": -TURN_DEG, "none": 0}[turn]
    forward, left = (
        {"forward": 1, "back": -1, "none": 0}[walk],
        {"left": 1, "right": -1, "none": 0}[strafe],
    )
    scale = WALK_PER_TICK / (math.hypot(forward, left) or 1)
    theta = math.radians(yaw)
    dl = scale * (forward * math.sin(theta) + left * math.cos(theta))
    df = scale * (forward * math.cos(theta) - left * math.sin(theta))
    lat = f = y = vy = 0.0
    pressed = False
    for _ in range(ticks):
        if jump == "jump" and y <= _support(boxes, lat, f, y) + EPS:
            vy = JUMP_SPEED
        y = max(y + vy, _support(boxes, lat, f, y))
        # Horizontal moves go lat first, then f, so a wall stops only the axis it stands in.
        lat, f, hit_l = _advance(boxes, lat, f, y, dl, 0)
        lat, f, hit_f = _advance(boxes, lat, f, y, 0, df)
        pressed = hit_l or hit_f
        vy = 0.0 if y <= _support(boxes, lat, f, y) + EPS else (vy - GRAVITY) * DRAG
    return Outcome(lat, f, yaw, y, pressed)


def _inflated_walls(geometry):
    return [
        (b[0] - HALF_WIDTH, b[1] + HALF_WIDTH, b[2] - HALF_WIDTH, b[3] + HALF_WIDTH)
        for b in geometry.boxes
        if b[4] > 1
    ]


def _sees(rects, a, b):
    """Whether the segment a-b passes through no wall's inflated interior (Liang-Barsky against each rectangle)."""
    for l0, l1, f0, f1 in rects:
        t0, t1 = 0.0, 1.0
        for p, d, lo, hi in ((a[0], b[0] - a[0], l0, l1), (a[1], b[1] - a[1], f0, f1)):
            if abs(d) < EPS:
                if not lo + EPS < p < hi - EPS:
                    break
                continue
            ta, tb = sorted(((lo - p) / d, (hi - p) / d))
            t0, t1 = max(t0, ta), min(t1, tb)
        else:
            if t1 - t0 > 1e-4 and t0 < 1 - EPS and t1 > EPS:
                return False
    return True


class Route:
    """Shortest paths to the target around walls, through the corners of the walls grown by the player's half width."""

    def __init__(self, geometry):
        self.rects = _inflated_walls(geometry)
        self.target = geometry.target
        out = HALF_WIDTH * 0.02
        corners = [
            (lat, f)
            for l0, l1, f0, f1 in self.rects
            for lat, f in (
                (l0 - out, f0 - out),
                (l0 - out, f1 + out),
                (l1 + out, f0 - out),
                (l1 + out, f1 + out),
            )
        ]
        self.nodes = [self.target, *corners]
        self.cost = {0: 0.0}
        self.next_hop = {0: 0}
        queue = [(0.0, 0)]
        while queue:
            cost, i = heapq.heappop(queue)
            if cost > self.cost[i]:
                continue
            for j, other in enumerate(self.nodes):
                if j != i and _sees(self.rects, self.nodes[i], other):
                    step = cost + math.dist(self.nodes[i], other)
                    if step < self.cost.get(j, math.inf) - EPS:
                        self.cost[j], self.next_hop[j] = step, i
                        heapq.heappush(queue, (step, j))

    def path(self, point):
        """The polyline from `point` to the target and its length."""
        best = min(
            (math.dist(point, self.nodes[j]) + self.cost[j], j)
            for j in self.cost
            if _sees(self.rects, point, self.nodes[j])
        )
        line, j = [point, self.nodes[best[1]]], best[1]
        while j != 0:
            j = self.next_hop[j]
            line.append(self.nodes[j])
        return line, best[0]

    def aim_point(self, point):
        line, length = self.path(point)
        remaining = min(LOOKAHEAD, length)
        for a, b in itertools.pairwise(line):
            if remaining <= math.dist(a, b):
                t = remaining / math.dist(a, b) if math.dist(a, b) else 0
                return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
            remaining -= math.dist(a, b)
        return line[-1]

    def cost_to_go(self, point, yaw):
        """Path length plus the price of facing away from the way in."""
        aim = self.aim_point(point)
        bearing = math.degrees(math.atan2(aim[0] - point[0], aim[1] - point[1]))
        error = abs((bearing - yaw + 180) % 360 - 180)
        return self.path(point)[1] + HEAD_COST * error


@dataclass(frozen=True)
class Verdict:
    control: tuple
    progress: float  # blocks of cost-to-go gained
    pressed: bool

    @property
    def acceptable(self):
        return self.progress >= MIN_PROGRESS and not self.pressed


def judge(geometry, ticks=WINDOW_TICKS):
    """Every control tuple's verdict, in TUPLES order."""
    route = Route(geometry)
    start = route.cost_to_go((0.0, 0.0), 0.0)
    verdicts = []
    for control in TUPLES:
        end = simulate(geometry, control, ticks)
        verdicts.append(
            Verdict(
                control,
                start - route.cost_to_go((end.lat, end.f), end.yaw),
                end.pressed,
            )
        )
    return verdicts


def target_visible(geometry, margin=VIEW_MARGIN):
    """Whether the straight line from the player's eye to the target clears every wall by `margin` blocks, so the target is not hidden behind one."""
    rects = [
        (b[0] - margin, b[1] + margin, b[2] - margin, b[3] + margin)
        for b in geometry.boxes
        if b[4] > 1
    ]
    return _sees(rects, (0.0, 0.0), geometry.target)


def active_axes(control):
    walk, strafe, jump, turn = control
    return sum((walk != "none", strafe != "none", jump == "jump", turn != "none"))


BEST_SHARE = 0.8


def best_control(verdicts):
    """The acceptable tuple with the fewest active axes among those within BEST_SHARE of the highest progress;
    ties go to more progress. So a jump that gains nothing is never part of the best."""
    acceptable = [v for v in verdicts if v.acceptable]
    top = max(v.progress for v in acceptable)
    near = [v for v in acceptable if v.progress >= BEST_SHARE * top]
    return min(near, key=lambda v: (active_axes(v.control), -v.progress))
