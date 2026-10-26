import json
import math
import random
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import date
from http.server import ThreadingHTTPServer
from pathlib import Path

import records
import live
import papercuts
import server
import summaries
import tracks
from test_records import START, make_run

OFFSET_S = 2.5  # the server's clock runs this far ahead of the evaluator's


def telemetry(positions: list[tuple[float, float]], player: str = "lamo", every_ticks: int = 1, deaths: tuple[int, ...] = ()) -> str:
    """A run file with one sample of `player` per position, `every_ticks` server ticks apart from START on the evaluator's clock, and someone else
    standing still beside it."""
    server_ms = START + OFFSET_S * 1000
    step = every_ticks * 50
    events = [{"tick": 0, "ms": server_ms, "player": None, "type": "run_start", "sample_every_ticks": every_ticks}]
    for i, (x, z) in enumerate(positions):
        events.append({"tick": i, "ms": server_ms + i * step, "player": player, "type": "tick", "x": x, "y": 77.0, "z": z})
        events.append({"tick": i, "ms": server_ms + i * step, "player": "bystander", "type": "tick", "x": 0.5, "y": 77.0, "z": 0.5})
    events += [{"tick": i, "ms": server_ms + i * step, "player": player, "type": "death", "cause": "LAVA"} for i in deaths]
    return "".join(json.dumps(event) + "\n" for event in events)


def record(eval_dir: Path, positions: list[tuple[float, float]], **result: object) -> None:
    (eval_dir / "server.jsonl").write_text(telemetry(positions))
    stored = json.loads((eval_dir / "result.json").read_text())
    stored |= {"scenario": "early_game-3", "agent": "programming", "region": [872, 52, 82, 928, 92, 148], "server": {"status": "ok", "clock_offset_s": OFFSET_S}}
    (eval_dir / "result.json").write_text(json.dumps(stored | result))


def random_track(rng: random.Random) -> tracks.Track:
    x, z, samples = rng.uniform(-5, 5), rng.uniform(-5, 5), []
    for i in range(rng.randrange(1, 60)):
        x, z = x + rng.uniform(-0.6, 0.6), z + rng.uniform(-0.6, 0.6)
        samples.append({"at": i * 50, "x": round(x, 2), "y": 77.0, "z": round(z, 2)})
    return {"sampleS": rng.choice([0.05, 0.25]), "samples": samples, "deaths": []}


class ReadTrackTest(unittest.TestCase):
    def test_chat_unicode_separators_do_not_break_the_track(self) -> None:
        text = telemetry([(900.5, 101.5)])
        chat = {"type": "chat", "message": "one\u2028two\u2029three\u0085four"}
        self.assertEqual(tracks.read_track(text + json.dumps(chat, ensure_ascii=False) + "\n", "lamo", OFFSET_S), tracks.read_track(text, "lamo", OFFSET_S))

    def test_samples_are_the_players_own_on_the_evaluators_clock_at_the_runs_sample_rate(self) -> None:
        track = tracks.read_track(telemetry([(900.5, 101.5), (901.25, 102.0)], every_ticks=5, deaths=(1,)), "lamo", OFFSET_S)
        self.assertEqual(track["sampleS"], 0.25)
        self.assertEqual([(s["at"], s["x"], s["z"]) for s in track["samples"]], [(START, 900.5, 101.5), (START + 250, 901.25, 102.0)])
        self.assertEqual(track["deaths"], [START + 250])


class CellsTest(unittest.TestCase):
    def test_a_cell_is_the_block_column_the_feet_are_in(self) -> None:
        track: tracks.Track = {"sampleS": 0.05, "samples": [{"at": 0, "x": -0.5, "y": 0, "z": 3.99}, {"at": 50, "x": 0.0, "y": 0, "z": 3.0}], "deaths": []}
        self.assertEqual([(c["x"], c["z"]) for c in tracks.cells([track])], [(-1, 3), (0, 3)])

    def test_dwell_adds_up_to_the_sampled_time_and_visits_to_the_moves_between_columns(self) -> None:
        rng = random.Random(7)
        for _ in range(300):
            runs = [random_track(rng) for _ in range(rng.randrange(1, 4))]
            cells = tracks.cells(runs)
            self.assertAlmostEqual(sum(c["dwellS"] for c in cells), sum(len(r["samples"]) * r["sampleS"] for r in runs), delta=0.01 * len(cells))
            columns = [[(math.floor(s["x"]), math.floor(s["z"])) for s in r["samples"]] for r in runs]
            arrivals = sum(1 + sum(a != b for a, b in zip(run, run[1:])) for run in columns)
            self.assertEqual(sum(c["visits"] for c in cells), arrivals)
            self.assertTrue(all(1 <= c["visits"] and c["dwellS"] > 0 for c in cells))

    def test_a_heatmap_over_runs_is_the_sum_of_each_runs(self) -> None:
        rng = random.Random(11)
        for _ in range(100):
            a, b = random_track(rng), random_track(rng)
            together = {(c["x"], c["z"]): (c["dwellS"], c["visits"]) for c in tracks.cells([a, b])}
            apart: dict[tuple[int, int], tuple[float, int]] = {}
            for c in [*tracks.cells([a]), *tracks.cells([b])]:
                dwell, visits = apart.get((c["x"], c["z"]), (0.0, 0))
                apart[(c["x"], c["z"])] = (dwell + c["dwellS"], visits + c["visits"])
            self.assertEqual(together.keys(), apart.keys())
            for key, (dwell, visits) in together.items():
                self.assertAlmostEqual(dwell, apart[key][0], places=1)
                self.assertEqual(visits, apart[key][1])


class PathTest(unittest.TestCase):
    def test_a_path_starts_and_ends_with_the_run_and_enters_each_column_once_per_visit(self) -> None:
        rng = random.Random(5)
        for _ in range(300):
            run = random_track(rng)
            points, samples = tracks.path(run), run["samples"]
            visits = sum(c["visits"] for c in tracks.cells([run]))
            self.assertEqual((points[0], points[-1]), ((samples[0]["x"], samples[0]["z"]), (samples[-1]["x"], samples[-1]["z"])))
            self.assertIn(len(points), (visits, visits + 1))
            self.assertTrue(all(any(p == (s["x"], s["z"]) for s in samples) for p in points))


class HeatmapTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.runs = self.root / "runs"
        _, small = make_run(self.root, "20270115-120000-early_game-3-pickaxe-a")
        _, large = make_run(self.root, "20270117-120000-early_game-3-pickaxe-b")
        _, unrecorded = make_run(self.root, "20270118-120000-early_game-3-pickaxe-c")
        record(small, [(900.5, 101.5), (900.5, 101.5), (901.5, 101.5)])
        record(large, [(900.5, 101.5)], source_frame_size={"width": 1920, "height": 1080})
        record(unrecorded, [(1.5, 1.5)], server={"status": "unavailable: no plugin"})

    def test_filters_choose_the_runs_and_unrecorded_runs_are_left_out(self) -> None:
        def ids(**query: str) -> list[str]:
            return [run["id"][:8] for run in tracks.heatmap(self.runs, tracks.Filters.parse(query), lambda _: False)["runs"]]

        self.assertEqual(ids(), ["20270115", "20270117"])
        self.assertEqual(ids(frame="1920x1080"), ["20270117"])
        self.assertEqual(ids(since="2027-01-16"), ["20270117"])
        self.assertEqual(ids(until="2027-01-15"), ["20270115"])
        self.assertEqual(ids(task="table"), [])

    def test_each_run_carries_its_cells_path_and_ending_and_the_options_list_every_recorded_run(self) -> None:
        heat = tracks.heatmap(self.runs, tracks.Filters(), lambda run_id: run_id.endswith("-a"))
        small, large = heat["runs"]
        self.assertEqual([(c["x"], c["z"], c["dwellS"], c["visits"]) for c in small["cells"]], [(900, 101, 0.1, 1), (901, 101, 0.05, 1)])
        self.assertEqual((small["path"], large["path"]), ([(900.5, 101.5), (901.5, 101.5)], [(900.5, 101.5)]))
        self.assertEqual((small["replay"], large["replay"], small["sampleS"], small["set"]), (True, False, 0.05, "lamo"))
        self.assertEqual((heat["options"]["frame"], heat["options"]["agent"]), (["1920x1080", "854x480"], ["programming"]))

    def test_a_dates_bounds_are_parsed_or_refused(self) -> None:
        self.assertEqual(tracks.Filters.parse({"since": "2027-01-16", "task": ""}), tracks.Filters(since=date(2027, 1, 16)))
        with self.assertRaises(ValueError):
            tracks.Filters.parse({"until": "yesterday"})


class RunTrackTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.run_dir, self.eval_dir = make_run(Path(temp.name))

    def test_a_recorded_run_carries_its_path_in_the_evaluator_band_and_its_version_moves_when_it_arrives(self) -> None:
        self.assertIsNone(records.read_run(self.run_dir, self.eval_dir)["evaluator"]["track"])
        before = records.version(self.run_dir, self.eval_dir)
        record(self.eval_dir, [(900.5, 101.5)])
        evaluator = records.read_run(self.run_dir, self.eval_dir)["evaluator"]
        self.assertEqual(evaluator["track"]["samples"][0]["at"], START)
        self.assertEqual(evaluator["region"], [872, 52, 82, 928, 92, 148])
        self.assertNotEqual(records.version(self.run_dir, self.eval_dir), before)

    def serve(self, maps: dict[str, Path]) -> str:
        httpd = ThreadingHTTPServer(
            ("127.0.0.1", 0),
            server.handler(self.run_dir.parent, self.eval_dir.parent, live.Feeds(dict), summaries.Summarizer(self.run_dir.parent / "summaries", None, 1_000), papercuts.Decisions(self.run_dir.parent / "decisions.jsonl"), maps),
        )
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return f"http://127.0.0.1:{httpd.server_address[1]}"

    def test_the_server_answers_a_heatmap_and_refuses_a_bad_date(self) -> None:
        record(self.eval_dir, [(900.5, 101.5)])
        base = self.serve({})
        with urllib.request.urlopen(f"{base}/api/heatmap?scene=early_game-3") as response:
            (run,) = json.loads(response.read())["runs"]
            self.assertEqual((len(run["cells"]), run["replay"]), (1, True))
        with self.assertRaises(urllib.error.HTTPError) as refused:
            urllib.request.urlopen(f"{base}/api/heatmap?since=soon")
        refused.exception.close()
        self.assertEqual(refused.exception.code, 400)

    def test_the_server_serves_a_sets_bluemap_settings_and_low_res_tiles_and_nothing_else(self) -> None:
        arena = self.run_dir.parent / "bluemap" / "maps" / "arena"
        (arena / "tiles" / "1" / "x-1").mkdir(parents=True)
        (arena / "settings.json").write_text('{"lowres": {"tileSize": [500, 500]}}')
        (arena / "tiles" / "1" / "x-1" / "z2.png").write_bytes(b"tile")
        (arena / "textures.json.gz").write_bytes(b"other")
        base = self.serve({"lamo_b": arena})
        with urllib.request.urlopen(f"{base}/api/sets/lamo_b/map/settings.json") as response:
            self.assertEqual(json.loads(response.read())["lowres"]["tileSize"], [500, 500])
        with urllib.request.urlopen(f"{base}/api/sets/lamo_b/map/tiles/1/x-1/z2.png") as response:
            self.assertEqual((response.read(), response.headers["Content-Type"]), (b"tile", "image/png"))
        other = self.run_dir.parent / "bluemap-b" / "maps" / "arena"
        (other / "tiles" / "1" / "x0").mkdir(parents=True)
        (other / "tiles" / "1" / "x0" / "z0.png").write_bytes(b"other set")
        (arena / "tiles" / "1" / "x-1" / "z3.png").symlink_to(other / "tiles" / "1" / "x0" / "z0.png")
        (arena / "tiles" / "1" / "x5").symlink_to(other / "tiles" / "1" / "x0")
        for missing in ("lamo_b/map/tiles/1/x-1/z3.png", "lamo_b/map/tiles/1/x5/z0.png", "lamo/map/settings.json", "lamo_b/map/tiles/1/x0/z0.png", "lamo_b/map/textures.json.gz", "lamo_b/map/tiles/1/x-1/../x-1/z2.png"):
            with self.subTest(missing), self.assertRaises(urllib.error.HTTPError) as refused:
                urllib.request.urlopen(f"{base}/api/sets/{missing}")
            refused.exception.close()
            self.assertEqual(refused.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
