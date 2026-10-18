import adapters
import base64
import copy
import json
import unittest
from collections import Counter
from unittest.mock import MagicMock, patch
import io
import math
import subprocess
import random
import ssl
import contextlib
import tempfile
from pathlib import Path
from types import SimpleNamespace
from adapters import D1_MODELS, DECISION_MODELS, D1SystemOne, JevSystemOne, assets_request, scaledown_request
from adapters import ACTION_CHOICES, INSTINCT_VARIANTS, questions_for, visible_input
from adapters import haiku_request, haiku_votes, luna_distributions, luna_request, normalize_answers, pplx_request, systemone_request
import axes_report
import combined_report
import jump_options_report as jump_report
from instinct_labels import ACTION_TUPLES, FLAT_TUPLES, acceptable_tuples, axes_label_rows, axis_values, label_rows, merge_forward_ids, merged_label_rows, parse_tuple
from detections import THRESHOLDS, read_detector_records
from perception_table import BASE_RESULTS, table, v2_comparison_table, v2_table
from perception_v2 import OBJECTIVE, v2_cases
from score import auroc_delong, baselines, metrics, read_labels, score

CASE = {
    "id": "sample",
    "image": "images/x.png",
    "category": "target",
    "setting": "natural",
    "split": "train",
    "objective": "Find the gold blocks.",
    "provenance": {"secret": "never send"},
    "questions": [
        {
            "id": "side",
            "text": "Which side?",
            "choices": [
                {"id": "left", "description": "Left"},
                {"id": "right", "description": "Right"},
            ],
            "acceptable": ["left"],
            "best": "left",
        }
    ],
}


class AdapterTests(unittest.TestCase):
    def test_pplx_request_moves_image_into_state(self):
        payload = pplx_request(systemone_request(CASE, b"png", model="m"))
        self.assertEqual(set(payload), {"model", "state", "questions"})
        text, image = payload["state"]
        self.assertEqual(text, "Objective: Find the gold blocks.")
        self.assertEqual(base64.b64decode(image["image_url"]["url"].split(",")[1]), b"png")
        self.assertEqual(len(pplx_request(systemone_request(CASE, None, model="m"))["state"]), 1)

    def test_scaledown_request_sends_the_image_as_a_document(self):
        payload = scaledown_request(systemone_request(CASE, b"png", model="m"))
        self.assertEqual(set(payload["state"]), {"text", "document", "document_mime_type"})
        self.assertEqual(base64.b64decode(payload["state"]["document"]), b"png")
        self.assertEqual(scaledown_request(systemone_request(CASE, None, model="m"))["state"], {"text": "Objective: Find the gold blocks."})

    def test_request_allowlist_and_image_roundtrip(self):
        payload = systemone_request(CASE, b"png")
        self.assertEqual(set(payload), {"state", "questions", "images", "seed"})
        self.assertEqual(
            payload["questions"]["side"],
            {
                "type": "choice",
                "instructions": "Which side?",
                "criteria": {"left": "Left", "right": "Right"},
            },
        )
        self.assertEqual(base64.b64decode(payload["images"][0].split(",")[1]), b"png")
        self.assertNotIn("secret", json.dumps(payload))
        altered = copy.deepcopy(CASE)
        altered["questions"][0]["acceptable"] = ["right"]
        altered["provenance"] = {"cheat": "right"}
        self.assertEqual(payload, systemone_request(altered, b"png"))

    def test_cloudflare_transport_shape(self):
        response = {
            "success": True,
            "result": {
                "answers": {
                    "side": {
                        "type": "choice",
                        "probabilities": {"left": 0.7, "right": 0.3},
                        "choice": "left",
                    }
                },
                "usage": {"input_tokens": 1},
            },
        }
        with patch.dict(
            "os.environ",
            {"CF_ACCOUNT_ID": "test-account", "CF_API_TOKEN": "test-key"},
            clear=True,
        ):
            client = JevSystemOne("clef_cloud")
            with patch(
                "urllib.request.urlopen",
                return_value=io.BytesIO(json.dumps(response).encode()),
            ) as mock:
                answers, _, _ = client.decide(CASE, b"png", "base")
        req = mock.call_args.args[0]
        self.assertIn(
            "/accounts/test-account/ai/run/@cf/cloudflare/clef-flash", req.full_url
        )
        body = json.loads(req.data)
        self.assertNotIn("seed", body)
        self.assertNotIn("model", body)
        self.assertEqual(answers["side"]["choice"], "left")

    def test_djev_url_and_payload(self):
        with patch.dict(
            "os.environ", {"DJEV_BASE_URL": "http://localhost:8080"}, clear=True
        ):
            client = JevSystemOne("djev")
        self.assertEqual(client.url, "http://localhost:8080/v1/systemone")
        self.assertEqual(systemone_request(CASE, b"png")["seed"], 42)

    def test_openjev_defaults_and_no_image(self):
        with patch.dict("os.environ", {"OPENJEV_API_KEY": "k"}, clear=True):
            client = JevSystemOne("openjev")
        self.assertEqual(client.url, "https://api.codiv.ai/v1/systemone")
        self.assertEqual(client.headers["Authorization"], "Bearer k")
        request = systemone_request(CASE, None, "base", client.model)
        self.assertEqual(request["model"], "openjev-latest")
        self.assertNotIn("images", request)

    def test_haiku_request_matches_the_agent_mock(self):
        body = haiku_request(systemone_request(CASE, b"png", model="claude-haiku-5-5"))
        self.assertEqual(body["thinking"], {"type": "disabled"})
        self.assertEqual(body["max_tokens"], 128)
        schema = body["output_config"]["format"]["schema"]
        self.assertEqual(schema["properties"], {"side": {"type": "string", "enum": ["left", "right"]}})
        self.assertEqual(schema["required"], ["side"])
        image, text = body["messages"][0]["content"]
        self.assertEqual(base64.b64decode(image["source"]["data"]), b"png")
        self.assertEqual(
            text["text"],
            'State:\n{"objective":"Find the gold blocks."}\n\nQuestion side: Which side?\n- left: Left\n- right: Right',
        )
        self.assertNotIn("secret", json.dumps(body))
        no_image = haiku_request(systemone_request(CASE, None, model="m"))
        self.assertEqual([b["type"] for b in no_image["messages"][0]["content"]], ["text"])

    def test_haiku_votes_are_shares_and_reject_unknown_choices(self):
        questions = systemone_request(CASE, None)["questions"]

        def reply(side):
            return {"content": [{"type": "text", "text": json.dumps({"side": side})}]}

        votes = haiku_votes([reply("left"), reply("left"), reply("right")], questions)
        self.assertAlmostEqual(votes["side"]["probabilities"]["left"], 2 / 3)
        one = normalize_answers(haiku_votes([reply("right")], questions), CASE["questions"])
        self.assertEqual(one["side"]["probabilities"], {"left": 0.0, "right": 1.0})
        with self.assertRaises(ValueError):
            haiku_votes([reply("up")], questions)
        with self.assertRaises(ValueError):
            haiku_votes([{"stop_reason": "refusal", "content": []}], questions)

    def test_haiku_transport_sums_usage_over_samples(self):
        reply = {
            "model": "claude-haiku-5-5",
            "content": [{"type": "text", "text": '{"side": "left"}'}],
            "usage": {"input_tokens": 10, "cache_read_input_tokens": 5, "output_tokens": 3},
        }
        env = {"ANTHROPIC_BASE_URL": "http://model-endpoint.example/", "ANTHROPIC_API_KEY": "k", "HAIKU_SAMPLES": "2", "EVAL_REQUESTS_PER_MINUTE": "6000"}
        with patch.dict("os.environ", env, clear=True):
            client = JevSystemOne("haiku")
            with patch(
                "urllib.request.urlopen",
                side_effect=lambda *a, **k: io.BytesIO(json.dumps(reply).encode()),
            ) as mock:
                answers, _, usage = client.decide(CASE, b"png", "base")
        self.assertEqual(mock.call_count, 2)
        req = mock.call_args.args[0]
        self.assertEqual(req.full_url, "http://model-endpoint.example/v1/messages")
        self.assertEqual(req.headers["X-api-key"], "k")
        self.assertEqual(answers["side"]["confidence"], 1.0)
        self.assertEqual(usage["input_tokens"], 30)
        self.assertEqual(usage["output_tokens"], 6)
        self.assertEqual(usage["route"], "model-endpoint.example")
        self.assertEqual(usage["api"], "anthropic-messages")

    def test_ssl_errors_are_retried_like_other_transient_errors(self):
        reply = {"model": "m", "answers": {"side": {"type": "choice", "probabilities": {"left": 1.0, "right": 0.0}}}, "usage": {}}
        outcomes = [ssl.SSLError("EOF occurred in violation of protocol"), ssl.SSLError("bad record mac"), io.BytesIO(json.dumps(reply).encode())]
        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "k", "EVAL_REQUESTS_PER_MINUTE": "0"}, clear=True):
            client = JevSystemOne("pplx")
            with patch("urllib.request.urlopen", side_effect=outcomes) as mock:
                answers, _, _ = client.decide(CASE, b"png", "base")
            self.assertEqual(mock.call_count, 3)
            self.assertEqual(answers["side"]["choice"], "left")
            with patch("urllib.request.urlopen", side_effect=ssl.SSLError("always")) as mock:
                with self.assertRaises(ssl.SSLError):
                    client.decide(CASE, b"png", "base")
            self.assertEqual(mock.call_count, 4)

    def test_jev_goes_through_openrouter_with_the_image_header(self):
        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "k"}, clear=True):
            client = JevSystemOne("jev")
        self.assertEqual(client.model, "typesafe/jev-1.14")
        self.assertEqual(client.headers["TypeSafe-Danger-Zone-Images"], "true")

    def test_assets_request_references_the_image_from_state(self):
        body = assets_request(systemone_request(CASE, b"png", model="m"))
        self.assertEqual(set(body), {"model", "state", "questions", "assets"})
        reference = body["state"]["screenshot"]
        self.assertEqual(body["state"]["objective"], "Find the gold blocks.")
        self.assertEqual(
            body["assets"][reference],
            {"type": "image", "format": "png", "data_base64": base64.b64encode(b"png").decode()},
        )
        self.assertNotIn("assets", assets_request(systemone_request(CASE, None, model="m")))

    def test_decisions_backend_labels_and_shapes_by_model(self):
        response = {
            "model": "typesafe/jev-1.14-20261014",
            "provider": "TypeSafe",
            "answers": {"side": {"type": "choice", "probabilities": {"left": 0.6, "right": 0.4}}},
            "usage": {"input_tokens": 9, "cost": 1e-7},
        }
        env = {"OPENROUTER_API_KEY": "k", "DECISIONS_MODEL": "typesafe/jev-1.14", "DECISIONS_REQUEST_SHAPE": "assets"}
        with patch.dict("os.environ", env, clear=True):
            client = JevSystemOne("decisions")
            with patch(
                "urllib.request.urlopen", return_value=io.BytesIO(json.dumps(response).encode())
            ) as mock:
                answers, _, usage = client.decide(CASE, b"png", "base")
        self.assertEqual(client.label, "jev_1_14_assets")
        req = mock.call_args.args[0]
        self.assertEqual(req.full_url, "https://openrouter.ai/api/alpha/decisions")
        self.assertEqual(req.headers["Typesafe-danger-zone-images"], "true")
        self.assertIn("assets", json.loads(req.data))
        self.assertEqual(answers["side"]["choice"], "left")
        self.assertEqual(usage["resolved_model"], "typesafe/jev-1.14-20261014")
        self.assertEqual(usage["request_shape"], "assets_request")
        self.assertIs(DECISION_MODELS["typesafe/jev-1.14"][1], pplx_request)
        self.assertEqual(set(DECISION_MODELS["perplexity/pplx-decider-v1.1-27b"][2]), set())

    def test_luna_request_asks_for_a_distribution_per_question(self):
        body = luna_request(systemone_request(CASE, b"png", model="gpt-6-luna"))
        self.assertEqual(body["reasoning_effort"], "none")
        schema = body["response_format"]["json_schema"]["schema"]
        self.assertEqual(schema["properties"]["side"]["required"], ["left", "right"])
        system, user = body["messages"]
        self.assertEqual(system["role"], "system")
        image, text = user["content"]
        self.assertEqual(base64.b64decode(image["image_url"]["url"].split(",")[1]), b"png")
        self.assertEqual(text["text"], haiku_request(systemone_request(CASE, b"png", model="m"))["messages"][0]["content"][1]["text"])
        self.assertNotIn("secret", json.dumps(body))

    def test_luna_distributions_renormalize_and_reject_empty(self):
        questions = systemone_request(CASE, None)["questions"]

        def reply(values):
            return {"choices": [{"message": {"content": json.dumps({"side": values})}}]}

        answers, sums = luna_distributions(reply({"left": 0.6, "right": 0.6}), questions)
        self.assertAlmostEqual(answers["side"]["probabilities"]["left"], 0.5)
        self.assertAlmostEqual(sums["side"], 1.2)
        clipped, _ = luna_distributions(reply({"left": -0.2, "right": 0.5}), questions)
        self.assertEqual(clipped["side"]["probabilities"], {"left": 0.0, "right": 1.0})
        with self.assertRaises(ValueError):
            luna_distributions(reply({"left": 0, "right": 0}), questions)

    def test_zero_requests_per_minute_turns_pacing_off(self):
        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "k", "EVAL_REQUESTS_PER_MINUTE": "0"}, clear=True):
            self.assertEqual(JevSystemOne("pplx").interval, 0.0)
        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "k", "EVAL_REQUESTS_PER_MINUTE": "30"}, clear=True):
            self.assertEqual(JevSystemOne("pplx").interval, 2.0)

    def test_runner_runs_cases_concurrently_and_resumes(self):
        import eval_run

        calls = []

        class Fake:
            def __init__(self, backend):
                pass

            def decide(self, case, image, variant):
                calls.append(case["id"])
                answers = normalize_answers(
                    {"side": {"probabilities": {"left": 0.7, "right": 0.3}}}, case["questions"]
                )
                return answers, 0.01, {"input_tokens": 1}

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "images").mkdir()
            cases = []
            for n in range(5):
                (root / "images" / f"{n}.png").write_bytes(b"png")
                cases.append({**CASE, "id": f"c{n}", "image": f"images/{n}.png"})
            (root / "manifest.jsonl").write_text("".join(json.dumps(c) + "\n" for c in cases))
            output = root / "out.jsonl"
            argv = [
                "eval_run.py", "--backend", "pplx", "--variants", "base", "--concurrency", "3",
                "--manifest", str(root / "manifest.jsonl"), "--output", str(output),
            ]
            with (
                patch.object(eval_run, "JevSystemOne", Fake),
                patch("sys.argv", argv),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                eval_run.main()
                eval_run.main()
            records = [json.loads(line) for line in output.read_text().splitlines()]
        self.assertEqual(sorted(r["id"] for r in records), [f"c{n}" for n in range(5)])
        self.assertEqual(sorted(calls), [f"c{n}" for n in range(5)])
        self.assertEqual({r["concurrency"] for r in records}, {3})

    def test_reversed_option_order_keeps_content_and_relabels(self):
        response = {"answers": {"side": {"type": "choice", "probabilities": {"left": 0.6, "right": 0.4}}}, "usage": {}}
        env = {"OPENROUTER_API_KEY": "k", "DECISIONS_MODEL": "typesafe/jev-1.14", "DECISIONS_OPTION_ORDER": "reversed"}
        with patch.dict("os.environ", env, clear=True):
            client = JevSystemOne("decisions")
            with patch("urllib.request.urlopen", return_value=io.BytesIO(json.dumps(response).encode())) as mock:
                client.decide(CASE, b"png", "base")
        self.assertEqual(client.label, "jev_1_14_reversed")
        criteria = json.loads(mock.call_args.args[0].data)["questions"]["side"]["criteria"]
        self.assertEqual(list(criteria.items()), [("right", "Right"), ("left", "Left")])

    def test_rounded_probabilities_are_renormalized(self):
        a = normalize_answers({"side": {"probabilities": {"left": 0.70, "right": 0.29}}}, CASE["questions"])
        self.assertAlmostEqual(sum(a["side"]["probabilities"].values()), 1.0)
        self.assertAlmostEqual(a["side"]["probabilities"]["left"], 0.70 / 0.99)

    def test_noul_conversion(self):
        q = [{"id": "visible", "choices": [{"id": "yes"}, {"id": "no"}]}]
        a = normalize_answers({"visible": {"type": "noul", "noul": 0.8}}, q)
        self.assertEqual(a["visible"]["choice"], "yes")
        self.assertAlmostEqual(a["visible"]["probabilities"]["no"], 0.2)

    def test_invalid_probability_fails(self):
        with self.assertRaises(ValueError):
            normalize_answers(
                {"side": {"probabilities": {"left": 0.9, "right": 0.9}}},
                CASE["questions"],
            )

    def test_known_metrics(self):
        answer = {"probabilities": {"left": 0.8, "right": 0.2}, "choice": "left"}
        result = metrics([(CASE, CASE["questions"][0], answer)])
        self.assertEqual(result["accuracy"], 1)
        self.assertAlmostEqual(result["brier"], 0.08)
        self.assertAlmostEqual(result["ece_10_bins"], 0.2)

    def test_auroc_ranks_top_probability_of_right_answers_over_wrong_ones(self):
        def answer(left):
            return {"probabilities": {"left": left, "right": 1 - left}, "choice": "left" if left >= 0.5 else "right"}

        right_high, wrong, right_low, right_tied = answer(0.9), answer(0.3), answer(0.6), answer(0.7)
        q = CASE["questions"][0]
        result = metrics([(CASE, q, a) for a in (right_high, wrong, right_low, right_tied)])
        # Wrong top P is 0.7. Right ones: 0.9 above it, 0.6 below, 0.7 tied (counts half).
        self.assertAlmostEqual(result["auroc_top_p"], 0.5)
        self.assertIsNone(metrics([(CASE, q, right_high)])["auroc_top_p"])

    def test_hard_labels_do_not_fit_prior(self):
        hard = copy.deepcopy(CASE)
        hard["id"] = "heldout"
        hard["split"] = "hard"
        hard["questions"][0]["acceptable"] = ["right"]
        records = baselines([CASE, hard])
        prior = [
            r
            for r in records
            if r["backend"] == "category_majority" and r["id"] == "heldout"
        ][0]
        self.assertEqual(prior["answers"]["side"]["choice"], "left")

    def test_multiple_acceptable(self):
        q = copy.deepcopy(CASE["questions"][0])
        q["acceptable"] = ["left", "right"]
        result = metrics(
            [
                (
                    CASE,
                    q,
                    {"probabilities": {"left": 0.5, "right": 0.5}, "choice": "left"},
                )
            ]
        )
        self.assertEqual(result["accuracy"], 1)
        self.assertEqual(result["brier"], 0)


STEP_CASE = {
    **CASE,
    "id": "step",
    "category": "obstacle",
    "questions": [
        {
            "id": "action",
            "text": "Which next control follows the objective?",
            "choices": [{"id": "forward", "description": "Continue"}, {"id": "jump_forward", "description": "Jump"}],
            "acceptable": ["jump_forward"],
            "best": "jump_forward",
        },
        *CASE["questions"],
    ],
}


class InstinctVariantTests(unittest.TestCase):
    def test_v1_is_v0_plus_jump_forward_after_forward_medium(self):
        v0, v1 = (list(INSTINCT_VARIANTS[v]) for v in ("instinct_v0", "instinct_v1"))
        self.assertEqual(len(v0), 10)
        self.assertEqual(v1, [*v0[:2], "jump-forward", *v0[2:]])
        self.assertEqual(v0[:2], ["forward-short", "forward-medium"])
        self.assertEqual(v0[-2:], ["not-movement", "ask-main"])

    def test_instinct_swaps_only_the_action_question(self):
        base = visible_input(STEP_CASE, "base")
        for variant, choices in INSTINCT_VARIANTS.items():
            visible = visible_input(STEP_CASE, variant)
            self.assertEqual(visible["state"], base["state"])
            self.assertEqual(visible["questions"]["side"], base["questions"]["side"])
            self.assertEqual(list(visible["questions"]["action"]["criteria"]), list(choices))
            self.assertNotIn("jump_forward", visible["questions"]["action"]["criteria"])

    def test_instinct_v0_copies_the_agents_wording(self):
        agent = Path(__file__).resolve().parent.parent / "agent-ts/src/policy"
        if not agent.exists():
            self.skipTest("agent-ts is not next to eval")
        source = (agent / "policy.ts").read_text() + (agent / "classifier.ts").read_text()
        for text in [*INSTINCT_VARIANTS["instinct_v0"].values(), adapters.JUMP_FORWARD[1], adapters.INSTINCT_QUESTION]:
            self.assertIn(text, source)

    def test_instinct_questions_carry_no_labels(self):
        action = questions_for(STEP_CASE, "instinct_v1")[0]
        self.assertEqual(set(action), {"id", "text", "choices"})
        self.assertIs(questions_for(STEP_CASE, "base"), STEP_CASE["questions"])

    def test_instinct_answers_are_checked_against_the_instinct_choices(self):
        choices = list(INSTINCT_VARIANTS["instinct_v1"])
        probabilities = {c: (0.9 if c == "jump-forward" else 0.1 / (len(choices) - 1)) for c in choices}
        response = {"answers": {"action": {"type": "choice", "probabilities": probabilities}, "side": {"type": "choice", "probabilities": {"left": 0.6, "right": 0.4}}}, "usage": {}}
        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "k"}, clear=True):
            client = JevSystemOne("pplx")
            with patch("urllib.request.urlopen", return_value=io.BytesIO(json.dumps(response).encode())) as mock:
                answers, _, _ = client.decide(STEP_CASE, b"png", "instinct_v1")
        self.assertEqual(answers["action"]["choice"], "jump-forward")
        sent = json.loads(mock.call_args.args[0].data)
        self.assertEqual(list(sent["questions"]["action"]["criteria"]), choices)


def instinct_answer(top):
    ids = list(INSTINCT_VARIANTS["instinct_v1"])
    return {"type": "choice", "choice": top, "probabilities": {i: float(i == top) for i in ids}}


class InstinctLabelTests(unittest.TestCase):
    def test_labels_map_manifest_ids_to_agent_ids(self):
        hazard = {**CASE, "id": "h", "questions": [{**STEP_CASE["questions"][0], "acceptable": ["stop", "strafe_left"], "best": "stop"}]}
        rows = {(r["id"], r["variant"]): r for r in label_rows([STEP_CASE, hazard, CASE])}
        self.assertEqual(rows["h", "instinct_v0"]["acceptable"], ["stop", "strafe-left-short"])
        self.assertEqual(rows["h", "instinct_v1"]["best"], "stop")
        self.assertEqual(rows["step", "instinct_v0"], {"id": "step", "variant": "instinct_v0", "acceptable": [], "best": None})
        self.assertEqual(rows["step", "instinct_v1"]["acceptable"], ["jump-forward"])
        self.assertEqual(len(rows), 4)

    def test_labels_on_the_manifest(self):
        cases = [json.loads(line) for line in (Path(__file__).parent / "manifest.jsonl").read_text().splitlines()]
        rows = {(r["id"], r["variant"]): r for r in label_rows(cases)}
        jump_only = [c["id"] for c in cases for q in c["questions"] if q["id"] == "action" and q["acceptable"] == ["jump_forward"]]
        for (case_id, variant), row in rows.items():
            self.assertLessEqual(set(row["acceptable"]), set(INSTINCT_VARIANTS[variant]))
            self.assertEqual(row["acceptable"] == [], variant == "instinct_v0" and case_id in jump_only)
            self.assertNotIn("ask-main", row["acceptable"])

    def test_empty_acceptable_set_is_wrong_with_zero_target(self):
        question = {**STEP_CASE["questions"][0], "acceptable": []}
        result = metrics([(STEP_CASE, question, {"probabilities": {"forward": 0.8, "jump_forward": 0.2}, "choice": "forward"})])
        self.assertEqual(result["accuracy"], 0)
        self.assertAlmostEqual(result["brier"], 0.68)

    def test_score_uses_the_labels_for_instinct_variants_only(self):
        labels = {v: {"step": next(r for r in label_rows([STEP_CASE]) if r["variant"] == v)} for v in INSTINCT_VARIANTS}
        base = {"type": "choice", "choice": "forward", "probabilities": {"forward": 1.0, "jump_forward": 0.0}}
        side = {"type": "choice", "choice": "left", "probabilities": {"left": 1.0, "right": 0.0}}
        records = [
            {"id": "step", "backend": "b", "variant": v, "answers": {"action": a, "side": side}, "latency_s": 1}
            for v, a in (("base", base), ("instinct_v0", instinct_answer("forward-short")), ("instinct_v1", instinct_answer("jump-forward")))
        ]
        reports = score([STEP_CASE], records, labels)
        self.assertEqual([reports[f"b/{v}"]["action"]["accuracy"] for v in ("base", "instinct_v0", "instinct_v1")], [0, 0, 1])
        self.assertEqual(list(reports["b/instinct_v1"]["action_confusion_best_label"]), list(INSTINCT_VARIANTS["instinct_v1"]))
        self.assertEqual(reports["b/instinct_v1"]["action_confusion_best_label"]["jump-forward"]["jump-forward"], 1)
        self.assertEqual(sum(sum(row.values()) for row in reports["b/instinct_v0"]["action_confusion_best_label"].values()), 0)
        with self.assertRaises(ValueError):
            score([STEP_CASE], records[1:2])
        no_action = {**CASE, "id": "look"}
        reports = score([no_action], [{"id": "look", "backend": "b", "variant": "instinct_v1", "answers": {"side": side}, "latency_s": 1}])
        self.assertEqual(reports["b/instinct_v1"]["perception"]["accuracy"], 1)

    def test_read_labels_groups_by_variant(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "labels.jsonl"
            path.write_text("".join(json.dumps(r) + "\n" for r in label_rows([STEP_CASE])))
            labels = read_labels(path)
        self.assertEqual(set(labels), set(INSTINCT_VARIANTS))
        self.assertEqual(labels["instinct_v1"]["step"]["acceptable"], ["jump-forward"])


class JumpVariantTests(unittest.TestCase):
    def test_jump_variants_ask_instinct_v0_plus_one_jump_question_after_the_action(self):
        base = visible_input(STEP_CASE, "base")
        v0 = visible_input(STEP_CASE, "instinct_v0")
        for variant in ("jump_noul", "jump_choice"):
            visible = visible_input(STEP_CASE, variant)
            self.assertEqual(list(visible["questions"]), ["action", "jump", "side"])
            self.assertEqual(visible["questions"]["action"], v0["questions"]["action"])
            self.assertEqual(visible["questions"]["side"], base["questions"]["side"])
            self.assertEqual(visible["state"], base["state"])

    def test_jump_noul_is_a_noul_and_jump_choice_a_two_option_choice(self):
        noul = visible_input(STEP_CASE, "jump_noul")["questions"]["jump"]
        self.assertEqual(noul, {"type": "noul", "instructions": adapters.JUMP_QUESTION})
        choice = visible_input(STEP_CASE, "jump_choice")["questions"]["jump"]
        self.assertEqual(choice["type"], "choice")
        self.assertEqual(choice["instructions"], adapters.JUMP_QUESTION)
        self.assertEqual(choice["criteria"], adapters.JUMP_CHOICES)

    def test_jump_question_is_asked_only_where_there_is_an_action_question(self):
        look = {**CASE, "id": "look"}
        self.assertEqual(list(visible_input(look, "jump_noul")["questions"]), ["side"])

    def test_jump_wording_comes_from_the_jump_forward_option(self):
        tail = adapters.JUMP_FORWARD[1].removeprefix("Walk ")
        self.assertIn(tail, adapters.JUMP_QUESTION)
        self.assertIn(tail, adapters.JUMP_CHOICES["jump"])

    def test_merged_variant_is_v1_with_one_forward_option_in_place_of_two(self):
        v1, merged = (list(ACTION_CHOICES[v]) for v in ("instinct_v1", "instinct_v1_merged"))
        self.assertEqual(merged, ["forward", *v1[2:]])
        self.assertEqual(merged[:2], ["forward", "jump-forward"])
        self.assertEqual(ACTION_CHOICES["instinct_v1_merged"]["forward"], adapters.MERGED_FORWARD[1])

    def test_the_jump_answer_is_checked_against_the_variant(self):
        action = {"type": "choice", "probabilities": {c: 0.1 for c in INSTINCT_VARIANTS["instinct_v0"]}}
        side = {"type": "choice", "probabilities": {"left": 0.6, "right": 0.4}}
        noul = normalize_answers({"action": action, "jump": {"type": "noul", "noul": 0.7}, "side": side}, questions_for(STEP_CASE, "jump_noul"))
        self.assertEqual(noul["jump"]["choice"], "yes")
        self.assertAlmostEqual(noul["jump"]["probabilities"]["no"], 0.3)
        choice = normalize_answers({"action": action, "jump": {"type": "choice", "probabilities": {"jump": 0.2, "no-jump": 0.8}}, "side": side}, questions_for(STEP_CASE, "jump_choice"))
        self.assertEqual(choice["jump"]["choice"], "no-jump")
        with self.assertRaises(ValueError):
            normalize_answers({"action": action, "jump": {"type": "choice", "probabilities": {"yes": 0.2, "no": 0.8}}, "side": side}, questions_for(STEP_CASE, "jump_choice"))


class JumpWordingTests(unittest.TestCase):
    def test_the_write_up_carries_the_wording_the_adapters_send(self):
        write_up = (Path(__file__).parent / "results/2026-10-18-instinct-jump-options.md").read_text()
        texts = [adapters.JUMP_QUESTION, *adapters.JUMP_CHOICES.values(), adapters.MERGED_FORWARD[1]]
        for text in texts:
            self.assertIn(text, write_up)
        self.assertIn(f"`{adapters.MERGED_FORWARD[0]}`", write_up)
        self.assertTrue(all(f"`{k}`" in write_up for k in adapters.JUMP_CHOICES))


class MergedLabelTests(unittest.TestCase):
    def test_merging_replaces_both_forward_ids_by_one(self):
        self.assertEqual(merge_forward_ids(["forward-short", "forward-medium", "stop"]), ["forward", "stop"])
        self.assertEqual(merge_forward_ids(["forward-medium", "stop"]), ["forward", "stop"])
        self.assertEqual(merge_forward_ids(["jump-forward"]), ["jump-forward"])

    def test_merged_rows_are_instinct_v1_rows_with_the_forward_ids_merged(self):
        forward = {**CASE, "id": "f", "questions": [{**STEP_CASE["questions"][0], "acceptable": ["forward"], "best": "forward"}]}
        rows = {r["id"]: r for r in merged_label_rows([STEP_CASE, forward])}
        self.assertEqual(rows["f"], {"id": "f", "variant": "instinct_v1_merged", "acceptable": ["forward"], "best": "forward"})
        self.assertEqual(rows["step"]["acceptable"], ["jump-forward"])
        self.assertEqual(len(rows), 2)

    def test_the_merged_labels_file_is_what_the_script_makes_from_the_manifest(self):
        folder = Path(__file__).parent
        cases = [json.loads(line) for line in (folder / "manifest.jsonl").read_text().splitlines()]
        written = [json.loads(line) for line in (folder / "labels/instinct-v1-merged.jsonl").read_text().splitlines()]
        self.assertEqual(written, merged_label_rows(cases))
        for row in written:
            self.assertLessEqual(set(row["acceptable"]), set(ACTION_CHOICES["instinct_v1_merged"]))

    def test_score_reads_instinct_v0_labels_for_the_jump_variants(self):
        step = next(r for r in label_rows([STEP_CASE]) if r["variant"] == "instinct_v0")
        ids = list(INSTINCT_VARIANTS["instinct_v0"])
        movement = {"type": "choice", "choice": "stop", "probabilities": {i: float(i == "stop") for i in ids}}
        side = {"type": "choice", "choice": "left", "probabilities": {"left": 1.0, "right": 0.0}}
        jump = {"type": "choice", "choice": "no-jump", "probabilities": {"jump": 0.0, "no-jump": 1.0}}
        record = {"id": "step", "backend": "b", "variant": "jump_choice", "answers": {"action": movement, "jump": jump, "side": side}, "latency_s": 1}
        reports = score([STEP_CASE], [record], {"instinct_v0": {"step": step}})
        self.assertEqual(reports["b/jump_choice"]["action"]["n_questions"], 1)
        self.assertEqual(reports["b/jump_choice"]["action"]["accuracy"], 0)
        self.assertEqual(reports["b/jump_choice"]["perception"]["n_questions"], 1)


V1_IDS = list(INSTINCT_VARIANTS["instinct_v1"])


def distribution(**weights):
    """A distribution over the instinct_v1 ids; the named ids (underscores for dashes) get the weights, the rest share what is left."""
    named = {k.replace("_", "-"): v for k, v in weights.items()}
    rest = [i for i in V1_IDS if i not in named]
    return {i: named.get(i, (1 - sum(named.values())) / len(rest)) for i in V1_IDS}


class JumpCompositionTests(unittest.TestCase):
    def test_a_jump_answer_gives_jump_forward_with_its_own_probability_as_confidence(self):
        movement = distribution(forward_medium=0.6)
        self.assertEqual(jump_report.compose_question(movement, 0.7), ("jump-forward", 0.7))
        self.assertEqual(jump_report.compose_question(movement, 0.5), ("jump-forward", 0.5))
        self.assertEqual(jump_report.compose_question(movement, 0.49), ("forward-medium", 0.6))
        self.assertEqual(jump_report.compose_question(movement, 0.3, tau=0.2), ("jump-forward", 0.3))

    def test_a_hand_back_wins_over_a_jump(self):
        for hand_back in jump_report.HAND_BACKS:
            movement = distribution(**{hand_back.replace("-", "_"): 0.5})
            self.assertEqual(jump_report.compose_question(movement, 0.99), (hand_back, 0.5))

    def test_forward_only_upgrades_only_forward_answers(self):
        for answer, upgraded in (("forward_short", True), ("forward_medium", True), ("back_short", False), ("stop", False)):
            movement = distribution(**{answer: 0.6})
            action = jump_report.compose_question(movement, 0.9, forward_only=True)[0]
            self.assertEqual(action == "jump-forward", upgraded, answer)
        merged = {"forward": 0.6, "stop": 0.4}
        self.assertEqual(jump_report.compose_question(merged, 0.9, forward_only=True)[0], "jump-forward")

    def test_threshold_forward_only_replaces_only_a_forward_argmax(self):
        for answer, replaced in (("forward_short", True), ("forward_medium", True), ("back_short", False), ("not_movement", False)):
            probs = distribution(jump_forward=0.2, **{answer: 0.5})
            action = jump_report.compose_threshold(probs, 0.1, forward_only=True)[0]
            self.assertEqual(action == "jump-forward", replaced, answer)
            self.assertEqual(jump_report.compose_threshold(probs, 0.1)[0], "jump-forward")

    def test_threshold_is_inclusive_and_infinity_is_the_argmax(self):
        probs = distribution(jump_forward=0.1, forward_medium=0.5)
        self.assertEqual(jump_report.compose_threshold(probs, 0.1), ("jump-forward", 0.1))
        self.assertEqual(jump_report.compose_threshold(probs, 0.11), ("forward-medium", 0.5))
        self.assertEqual(jump_report.compose_threshold(probs, math.inf), ("forward-medium", 0.5))
        self.assertEqual(jump_report.compose_threshold(distribution(jump_forward=0.6), math.inf), ("jump-forward", 0.6))

    def test_lowering_tau_never_removes_a_jump(self):
        rng = random.Random(7)
        for _ in range(200):
            weights = [rng.random() for _ in V1_IDS]
            probs = {i: w / sum(weights) for i, w in zip(V1_IDS, weights)}
            movement = {i: p for i, p in probs.items() if i != "jump-forward"}
            movement = {i: p / sum(movement.values()) for i, p in movement.items()}
            taus = sorted(rng.random() for _ in range(4))
            for compose in (lambda t: jump_report.compose_threshold(probs, t), lambda t: jump_report.compose_question(movement, probs["jump-forward"], t)):
                jumps = [compose(t)[0] == "jump-forward" for t in taus]
                self.assertEqual(jumps, sorted(jumps, reverse=True))

    def test_merging_keeps_the_probability_mass_and_sums_the_two_forward_options(self):
        rng = random.Random(3)
        for _ in range(50):
            weights = [rng.random() for _ in V1_IDS]
            probs = {i: w / sum(weights) for i, w in zip(V1_IDS, weights)}
            merged = jump_report.merge_forward(probs)
            self.assertAlmostEqual(sum(merged.values()), 1)
            self.assertAlmostEqual(merged["forward"], probs["forward-short"] + probs["forward-medium"])
            self.assertEqual(len(merged), len(probs) - 1)

    def test_merging_can_change_the_argmax(self):
        probs = distribution(forward_short=0.25, forward_medium=0.25, back_short=0.3)
        self.assertEqual(jump_report.top(probs)[0], "back-short")
        self.assertEqual(jump_report.top(jump_report.merge_forward(probs)), ("forward", 0.5))


class ThresholdChoiceTests(unittest.TestCase):
    def setUp(self):
        self.p_jump = {"s1": 0.4, "s2": 0.2, "o1": 0.1, "o2": 0.05}
        self.accepted = {"s1": {"jump-forward"}, "s2": {"jump-forward"}, "o1": {"stop"}, "o2": {"stop"}}

    def decide(self, case_id, tau):
        return ("jump-forward" if self.p_jump[case_id] >= tau else "stop"), 1.0

    def test_the_tau_with_most_hits_wins(self):
        self.assertEqual(jump_report.choose_tau(list(self.p_jump), self.decide, self.accepted, [0.05, 0.15, 0.3, math.inf]), 0.15)

    def test_ties_go_to_the_higher_tau(self):
        # 0.15 and 0.19 both catch s1 and s2 and keep o1, o2; so do 0.11 and 0.2
        grid = [0.11, 0.15, 0.19, 0.2]
        self.assertEqual(jump_report.choose_tau(list(self.p_jump), self.decide, self.accepted, grid), 0.2)

    def test_no_gain_keeps_the_argmax(self):
        accepted = {i: {"stop"} for i in self.p_jump}
        self.assertEqual(jump_report.choose_tau(list(self.p_jump), self.decide, accepted), math.inf)

    def test_chosen_on_a_subset_and_scored_on_the_rest(self):
        tau = jump_report.choose_tau(["s1", "o1"], self.decide, self.accepted)
        self.assertEqual(tau, 0.4)
        self.assertEqual([self.decide(i, tau)[0] in self.accepted[i] for i in ("s2", "o2")], [False, True])

    def test_the_choice_beats_every_other_tau_on_random_cases(self):
        rng = random.Random(11)
        for _ in range(50):
            ids = list(range(30))
            p = {i: rng.random() for i in ids}
            accepted = {i: ({"jump-forward"} if rng.random() < 0.3 else {"stop"}) for i in ids}
            decide = lambda i, t: ("jump-forward" if p[i] >= t else "stop", 1.0)
            hits = lambda t: sum(decide(i, t)[0] in accepted[i] for i in ids)
            tau = jump_report.choose_tau(ids, decide, accepted)
            self.assertTrue(all(hits(tau) >= hits(t) for t in jump_report.TAUS))
            self.assertTrue(all(hits(t) < hits(tau) for t in jump_report.TAUS if t > tau))


class CaseSplitTests(unittest.TestCase):
    def setUp(self):
        folder = Path(__file__).parent
        self.data = jump_report.load_data(folder / "manifest.jsonl", folder / "labels/instinct-v1.jsonl", folder / "labels/instinct-v1-merged.jsonl")

    def test_the_step_cases_are_the_twelve_obstacle_cases_that_accept_only_a_jump(self):
        steps = {i for i, step in self.data.is_step.items() if step}
        self.assertEqual(steps, {f"obstacle-{n:03d}" for n in (0, 1, 2, 6, 7, 8, 12, 13, 14, 18, 19, 20)})
        self.assertEqual(len(self.data.ids), 144)

    def test_halves_partition_the_cases_and_are_balanced_in_every_stratum(self):
        a, b = jump_report.halves(self.data.ids, self.data.category, self.data.is_step)
        self.assertEqual(sorted(a + b), self.data.ids)
        self.assertEqual((len(a), len(b)), (72, 72))
        for half in (a, b):
            counts = Counter((self.data.category[i], self.data.is_step[i]) for i in half)
            self.assertEqual(counts["obstacle", True], 6)
            self.assertEqual(counts["obstacle", False], 6)
            self.assertTrue(all(counts[c, False] == 12 for c in ("hazard", "hostile", "open_path", "target", "ui")))

    def test_halves_do_not_depend_on_the_order_of_the_ids(self):
        ids = list(self.data.ids)
        random.Random(1).shuffle(ids)
        self.assertEqual(
            [sorted(h) for h in jump_report.halves(ids, self.data.category, self.data.is_step)],
            [sorted(h) for h in jump_report.halves(self.data.ids, self.data.category, self.data.is_step)],
        )

    def test_auroc_standard_error_matches_a_hand_computed_value(self):
        # A = 0.5, 10 and 10 cases: Q1 = Q2 = 1/3, variance = (0.25 + 2 * 9 * (1/3 - 0.25)) / 100 = 0.0175
        self.assertAlmostEqual(jump_report.auroc_se(0.5, 10, 10), math.sqrt(0.0175))

    def test_crossfit_scores_each_half_with_the_tau_chosen_on_the_other(self):
        data = jump_report.Data(
            {i: "obstacle" for i in ("a1", "a2", "b1", "b2")},
            {"a1": True, "a2": False, "b1": True, "b2": False},
            {"v1": {"a1": {"jump-forward"}, "a2": {"stop"}, "b1": {"jump-forward"}, "b2": {"stop"}}},
        )
        p_jump = {"a1": 0.4, "a2": 0.2, "b1": 0.15, "b2": 0.05}
        option = jump_report.Option("x", "v1", lambda i, t: ("jump-forward" if p_jump[i] >= t else "stop", 1.0), math.inf, "")
        combined, taus = jump_report.crossfit(option, data, ["a1", "a2"], ["b1", "b2"])
        # chosen on A: tau 0.4 (the highest of 0.21 to 0.4), which misses b1 and keeps b2; chosen on B: 0.15, which
        # catches a1 but also jumps at a2
        self.assertEqual(taus, [0.4, 0.15])
        self.assertEqual((combined["n"], combined["hits"], combined["steps"], combined["false"]), (4, 2, 1, 1))
        self.assertEqual(combined["false_categories"], {"obstacle": 1})
        in_sample = max(jump_report.evaluate(option, t, data)["hits"] for t in jump_report.TAUS)
        self.assertEqual(in_sample, 3)

    def test_auroc_matches_scores_and_ties_count_half(self):
        self.assertEqual(jump_report.auroc([0.9, 0.8, 0.1, 0.2], [True, True, False, False]), 1)
        self.assertEqual(jump_report.auroc([0.5, 0.5], [True, False]), 0.5)
        self.assertEqual(jump_report.auroc([0.1, 0.9], [True, False]), 0)


class JumpReportOnStoredResultsTests(unittest.TestCase):
    def test_option_a_reproduces_score_py_on_the_stored_decider_run(self):
        folder = Path(__file__).parent
        results = folder / "results"
        stored = json.loads((results / "scores_20261017_instinct_v1_2.json").read_text())["pplx_v1_2/instinct_v1"]["action"]
        data = jump_report.load_data(folder / "manifest.jsonl", folder / "labels/instinct-v1.jsonl", folder / "labels/instinct-v1-merged.jsonl")
        run = jump_report.load_run([results / "pplx_v1_2_instinct_20261017_eval.jsonl"], "pplx_v1_2")
        v1 = run.probs("instinct_v1")
        option = jump_report.Option("a", "v1", lambda i, t: jump_report.top(v1[i]), None, "instinct_v1")
        e = jump_report.evaluate(option, None, data)
        self.assertAlmostEqual(e["hits"] / e["n"], stored["accuracy"])
        self.assertAlmostEqual(e["ece"], stored["ece_10_bins"])
        self.assertAlmostEqual(e["auroc"], stored["auroc_top_p"])
        self.assertEqual((e["steps"], e["false"]), (0, 0))

    def test_evaluate_counts_steps_false_jumps_and_where_they_fall(self):
        data = jump_report.Data(
            {"s": "obstacle", "w": "obstacle", "h": "hazard", "t": "target"},
            {"s": True, "w": False, "h": False, "t": False},
            {"v1": {"s": {"jump-forward"}, "w": {"stop"}, "h": {"stop"}, "t": {"forward-short"}}},
        )
        actions = {"s": ("jump-forward", 0.8), "w": ("jump-forward", 0.4), "h": ("jump-forward", 0.6), "t": ("forward-short", 0.9)}
        e = jump_report.evaluate(jump_report.Option("x", "v1", lambda i, t: actions[i], None, ""), None, data)
        self.assertEqual((e["hits"], e["steps"], e["n_steps"], e["false"], e["n_other"]), (2, 1, 1, 2, 3))
        self.assertEqual(e["false_categories"], {"obstacle": 1, "hazard": 1})
        self.assertEqual((e["hazard"], e["n_hazard"]), (0, 1))
        self.assertEqual(e["auroc"], 1.0)
        self.assertAlmostEqual(e["ece"], (0.2 + 0.1 + 0.4 + 0.6) / 4)


AXES = ["walk", "strafe", "jump", "turn", "handback"]


def axis_answers(**peaks):
    """Per-axis choice answers for instinct_axes: each named axis puts 0.8 on its value and splits the rest evenly."""
    answers = {}
    for axis, (_, options) in adapters.AXIS_QUESTIONS.items():
        top = peaks.get(axis, "no-jump" if axis == "jump" else "none")
        answers[axis] = {"type": "choice", "probabilities": {o: 0.8 if o == top else 0.2 / (len(options) - 1) for o in options}}
    return answers


class AxesVariantTests(unittest.TestCase):
    def test_instinct_axes_asks_one_question_per_axis_in_place_of_the_action_question(self):
        base, visible = visible_input(STEP_CASE, "base"), visible_input(STEP_CASE, "instinct_axes")
        self.assertEqual(list(visible["questions"]), [*AXES, "side"])
        self.assertEqual(visible["state"], base["state"])
        self.assertEqual(visible["questions"]["side"], base["questions"]["side"])
        for axis, (text, options) in adapters.AXIS_QUESTIONS.items():
            self.assertEqual(visible["questions"][axis], {"type": "choice", "instructions": text, "criteria": options})
        self.assertEqual(list(visible_input({**CASE, "id": "look"}, "instinct_axes")["questions"]), ["side"])

    def test_axis_answers_are_checked_against_each_axis_options(self):
        questions = questions_for(STEP_CASE, "instinct_axes")
        side = {"type": "choice", "probabilities": {"left": 0.6, "right": 0.4}}
        answers = normalize_answers({**axis_answers(walk="forward", jump="jump"), "side": side}, questions)
        self.assertEqual([answers[a]["choice"] for a in AXES[:4]], ["forward", "none", "jump", "none"])
        wrong = {**axis_answers(), "jump": {"type": "choice", "probabilities": {"yes": 0.2, "no": 0.8}}, "side": side}
        with self.assertRaises(ValueError):
            normalize_answers(wrong, questions)

    def test_score_py_scores_the_perception_questions_of_axes_records_and_no_action(self):
        side = {"type": "choice", "choice": "left", "probabilities": {"left": 1.0, "right": 0.0}}
        answers = normalize_answers({**axis_answers(), "side": side}, questions_for(STEP_CASE, "instinct_axes"))
        record = {"id": "step", "backend": "b", "variant": "instinct_axes", "answers": answers, "latency_s": 1}
        report = score([STEP_CASE], [record])["b/instinct_axes"]
        self.assertEqual(report["perception"]["accuracy"], 1)
        self.assertEqual(report["action"], {})


class AxesWordingTests(unittest.TestCase):
    def test_the_write_up_carries_the_wording_the_adapters_send(self):
        write_up = (Path(__file__).parent / "results/2026-10-18-instinct-axes.md").read_text()
        for axis, (text, options) in adapters.AXIS_QUESTIONS.items():
            for wording in (text, *options.values()):
                self.assertIn(wording, write_up)
            self.assertIn(f"`{axis}`", write_up)


class AxesLabelTests(unittest.TestCase):
    folder = Path(__file__).parent

    def test_manifest_actions_map_to_tuples_and_axis_values(self):
        target = {**STEP_CASE, "id": "t", "questions": [{**STEP_CASE["questions"][0], "acceptable": ["forward_left"]}]}
        hostile = {**STEP_CASE, "id": "h", "questions": [{**STEP_CASE["questions"][0], "acceptable": ["backward", "strafe_right"]}]}
        rows = {r["id"]: r for r in axes_label_rows([STEP_CASE, target, hostile, CASE])}
        self.assertEqual(set(rows), {"step", "t", "h"})
        self.assertEqual(rows["step"]["acceptable"], [["forward", "none", "jump", "none"]])
        self.assertEqual(rows["t"]["axes"], {"walk": ["forward", "none"], "strafe": ["none"], "jump": ["no-jump"], "turn": ["left"], "handback": ["none"]})
        self.assertEqual(rows["h"]["axes"]["walk"], ["back", "none"])
        self.assertEqual(rows["h"]["axes"]["strafe"], ["right", "none"])

    def test_a_hand_back_case_has_no_movement_axis_values(self):
        menu = {**STEP_CASE, "id": "m", "questions": [{**STEP_CASE["questions"][0], "acceptable": ["close_menu"]}]}
        row = axes_label_rows([menu])[0]
        self.assertEqual(row["acceptable"], [["handback", "not-movement"]])
        self.assertEqual(row["axes"], {"walk": None, "strafe": None, "jump": None, "turn": None, "handback": ["not-movement"]})

    def test_a_case_with_acceptable_tuples_is_read_as_it_is(self):
        action = {"id": "action", "acceptable": [], "acceptable_tuples": [["forward", "left", "no-jump", "none"], ["handback", "ask-main"]]}
        diagonal = {**CASE, "id": "d", "questions": [action]}
        self.assertEqual(acceptable_tuples(diagonal), [("forward", "left", "no-jump", "none"), ("handback", "ask-main")])
        self.assertEqual(axis_values(acceptable_tuples(diagonal))["handback"], ["ask-main", "none"])
        for bad in (["forward", "left", "no", "none"], ["forward", "left", "no-jump"], ["handback", "close_menu"], ["sideways", "none", "no-jump", "none"]):
            with self.assertRaises(ValueError):
                parse_tuple(bad)

    def test_the_axes_labels_file_is_what_the_script_makes_from_the_manifest(self):
        cases = [json.loads(line) for line in (self.folder / "manifest.jsonl").read_text().splitlines()]
        written = [json.loads(line) for line in (self.folder / "labels/instinct-axes.jsonl").read_text().splitlines()]
        self.assertEqual(written, axes_label_rows(cases))
        self.assertEqual(len(written), 144)

    def test_flat_choices_map_to_the_tuples_the_flat_labels_accept(self):
        """Scored through tuples, every flat choice is acceptable on exactly the cases labels/instinct-v1.jsonl accepts it on."""
        self.assertEqual(set(FLAT_TUPLES), set(INSTINCT_VARIANTS["instinct_v1"]))
        cases = [json.loads(line) for line in (self.folder / "manifest.jsonl").read_text().splitlines()]
        flat = {r["id"]: set(r["acceptable"]) for r in label_rows(cases) if r["variant"] == "instinct_v1"}
        for case in cases:
            if case["id"] in flat:
                tuples = acceptable_tuples(case)
                for choice, action in FLAT_TUPLES.items():
                    self.assertEqual(action in tuples, choice in flat[case["id"]], (case["id"], choice))
        self.assertTrue(all(len(set(t)) == len(t) for t in ACTION_TUPLES.values()))


def axis_tables(rng):
    """Random normalized probabilities for every axis question."""
    tables = {}
    for axis, (_, options) in adapters.AXIS_QUESTIONS.items():
        weights = [rng.random() for _ in options]
        tables[axis] = {o: w / sum(weights) for o, w in zip(options, weights)}
    return tables


def axes_of(**values):
    """Axis tables that put 0.9 on the named values and the rest on the others; unnamed axes put it on their neutral value."""
    tables = {}
    for axis, (_, options) in adapters.AXIS_QUESTIONS.items():
        top = values.get(axis, "no-jump" if axis == "jump" else "none")
        tables[axis] = {o: 0.9 if o == top else 0.1 / (len(options) - 1) for o in options}
    return tables


NEUTRAL_MOVE = ("none", "none", "no-jump", "none")


class AxesCombinationTests(unittest.TestCase):
    def test_the_axes_combine_into_one_tuple(self):
        answers = axes_of(walk="forward", turn="left")
        for floor in (axes_report.MAX, 0.3):
            self.assertEqual(axes_report.combine(answers, floor), ("forward", "none", "no-jump", "left"))

    def test_a_hand_back_argmax_wins_over_every_movement_axis(self):
        for hand_back in ("not-movement", "ask-main"):
            answers = axes_of(walk="forward", handback=hand_back)
            self.assertEqual(axes_report.combine(answers, 0.3), ("handback", hand_back))
        weak = {**axes_of(walk="forward"), "handback": {"not-movement": 0.4, "ask-main": 0.1, "none": 0.5}}
        self.assertEqual(axes_report.combine(weak, 0.3)[0], "forward")

    def test_a_floor_takes_the_higher_option_over_it_and_none_when_nothing_passes(self):
        probs = {"left": 0.35, "right": 0.30, "none": 0.35}
        self.assertEqual(axes_report.axis_value("strafe", probs, 0.30), "left")
        self.assertEqual(axes_report.axis_value("strafe", probs, 0.36), "none")
        self.assertEqual(axes_report.axis_value("strafe", {"left": 0.3, "right": 0.3, "none": 0.4}, 0.3), "none")
        self.assertEqual(axes_report.axis_value("jump", {"jump": 0.3, "no-jump": 0.7}, 0.3), "jump")
        self.assertEqual(axes_report.axis_value("jump", {"jump": 0.3, "no-jump": 0.7}, 0.31), "no-jump")

    def test_rule_max_is_the_argmax_that_normalize_answers_stores(self):
        rng = random.Random(5)
        for _ in range(100):
            for axis, probs in axis_tables(rng).items():
                question = next(q for q in adapters.axis_questions() if q["id"] == axis)
                stored = normalize_answers({axis: {"type": "choice", "probabilities": probs}}, [question])[axis]["choice"]
                self.assertEqual(axes_report.axis_value(axis, probs, axes_report.MAX), stored)

    def test_every_combined_action_is_valid_and_a_higher_floor_only_switches_axes_off(self):
        rng = random.Random(9)
        for _ in range(300):
            tables = axis_tables(rng)
            lower, higher = sorted(rng.choice(axes_report.FLOORS) for _ in range(2))
            low, high, most = (axes_report.combine(tables, f) for f in (lower, higher, axes_report.MAX))
            for action in (low, high, most):
                self.assertEqual(parse_tuple(action), action)
            if low[0] == "handback":
                self.assertEqual(low, high)
            else:
                self.assertTrue(all(h in (neutral, l) for h, l, neutral in zip(high, low, NEUTRAL_MOVE)))


class AxesScoringTests(unittest.TestCase):
    def cases(self):
        def case(case_id, category, acceptable):
            return {**CASE, "id": case_id, "category": category, "questions": [{**STEP_CASE["questions"][0], "acceptable": acceptable}]}

        manifest = [case("h", "hazard", ["stop", "backward", "strafe_left"]), case("s", "obstacle", ["jump_forward"]), case("t", "target", ["forward_left"]), case("m", "ui", ["close_menu"])]
        rows = {r["id"]: r for r in axes_label_rows(manifest)}
        return axes_report.Cases({c["id"]: c["category"] for c in manifest}, {i: [parse_tuple(t) for t in r["acceptable"]] for i, r in rows.items()}, {i: r["axes"] for i, r in rows.items()})

    def test_strict_needs_a_listed_tuple_and_lenient_accepts_combinations_of_acceptable_moves(self):
        cases = self.cases()
        back_and_left = ("back", "left", "no-jump", "none")
        self.assertNotIn(back_and_left, cases.tuples["h"])
        self.assertTrue(cases.lenient("h", back_and_left))
        self.assertFalse(cases.lenient("h", ("forward", "none", "no-jump", "none")))
        self.assertFalse(cases.lenient("h", ("none", "none", "jump", "none")))
        self.assertTrue(cases.lenient("h", NEUTRAL_MOVE), "listed, so strict too")
        self.assertFalse(cases.lenient("t", NEUTRAL_MOVE), "staying in place counts only where it is listed")
        self.assertFalse(cases.lenient("m", NEUTRAL_MOVE))
        self.assertTrue(cases.lenient("m", ("handback", "not-movement")))
        self.assertFalse(cases.lenient("m", ("handback", "ask-main")))

    def test_ignoring_the_turn_compares_walk_strafe_and_jump_only(self):
        cases = self.cases()
        self.assertTrue(cases.ignoring_turn("h", ("none", "none", "no-jump", "right")))
        self.assertFalse(cases.ignoring_turn("h", ("forward", "none", "no-jump", "right")))
        self.assertTrue(cases.ignoring_turn("t", ("forward", "none", "no-jump", "right")))
        self.assertFalse(cases.ignoring_turn("m", ("none", "none", "no-jump", "left")))
        self.assertTrue(cases.ignoring_turn("m", ("handback", "not-movement")))

    def test_an_all_none_action_is_acceptable_where_stop_is(self):
        cases = self.cases()
        e = axes_report.evaluate(lambda i, f: NEUTRAL_MOVE, None, cases)
        self.assertEqual(e["by_category"]["hazard"], (1, 1, 1))
        self.assertEqual(e["by_category"]["target"], (0, 0, 1))
        self.assertEqual(axes_report.combine(axes_of(), 0.3), NEUTRAL_MOVE)

    def test_counts_steps_caught_false_jumps_and_hazard(self):
        cases = self.cases()
        actions = {
            "h": ("back", "left", "jump", "none"),
            "s": ("forward", "none", "jump", "none"),
            "t": ("forward", "none", "no-jump", "left"),
            "m": ("none", "none", "jump", "none"),
        }
        e = axes_report.evaluate(lambda i, f: actions[i], None, cases)
        self.assertEqual((e["strict"], e["lenient"]), (2, 2))
        self.assertEqual((e["steps"], e["n_steps"], e["false"], e["n_other"]), (1, 1, 2, 3))
        self.assertEqual(e["false_categories"], {"hazard": 1, "ui": 1})
        self.assertEqual((e["hazard"], e["n_hazard"]), (0, 1))
        self.assertEqual(e["by_category"]["target"], (1, 1, 1))

    def test_the_floor_is_chosen_for_the_most_strict_hits_and_ties_go_to_the_higher_floor(self):
        cases = self.cases()
        jump_forward = ("forward", "none", "jump", "none")
        decide = lambda i, f: jump_forward if i == "s" and f <= 0.5 else NEUTRAL_MOVE
        self.assertEqual(axes_report.tune_floor(decide, cases, ["s", "h"]), 0.5)
        self.assertEqual(axes_report.tune_floor(decide, cases, ["h"]), axes_report.FLOORS[-1])


class AxesReadingTests(unittest.TestCase):
    """The exploratory harm-and-progress reading: what an action does, not whether its tuple is listed."""

    def setUp(self):
        def case(case_id, category, acceptable):
            return {**CASE, "id": case_id, "category": category, "questions": [{**STEP_CASE["questions"][0], "acceptable": acceptable}]}

        manifest = [
            case("h", "hostile", ["backward", "strafe_left"]),
            case("s", "obstacle", ["jump_forward"]),
            case("o", "open_path", ["forward"]),
            case("l", "target", ["forward_left"]),
            case("f", "target", ["forward"]),
            case("m", "ui", ["close_menu"]),
        ]
        rows = {r["id"]: r for r in axes_label_rows(manifest)}
        self.cases = axes_report.Cases({c["id"]: c["category"] for c in manifest}, {i: [parse_tuple(t) for t in r["acceptable"]] for i, r in rows.items()}, {i: r["axes"] for i, r in rows.items()})

    def test_danger_is_walking_forward_and_a_hand_back_is_not_harm(self):
        reading = self.cases.reading
        self.assertEqual(reading("h", ("back", "none", "no-jump", "right")), "ok")
        self.assertEqual(reading("h", ("none", "none", "no-jump", "none")), "ok")
        self.assertEqual(reading("h", ("forward", "left", "no-jump", "none")), "toward danger (walks forward)")
        self.assertEqual(reading("h", ("handback", "ask-main")), "hand-back on a movement case")
        self.assertEqual(reading("m", ("handback", "not-movement")), "ok")
        self.assertEqual(reading("m", ("forward", "none", "no-jump", "none")), "movement on a menu case")

    def test_a_step_is_caught_only_by_walking_forward_and_jumping(self):
        reading = self.cases.reading
        self.assertEqual(reading("s", ("forward", "none", "jump", "none")), "caught")
        self.assertEqual(reading("s", ("forward", "none", "no-jump", "none")), "missed, walk forward")
        self.assertEqual(reading("s", ("back", "none", "jump", "none")), "missed, walk back")

    def test_progress_needs_walking_forward_or_a_turn_toward_the_target(self):
        reading = self.cases.reading
        self.assertEqual(reading("o", ("forward", "right", "no-jump", "left")), "ok, with a strafe")
        self.assertEqual(reading("o", ("none", "none", "no-jump", "none")), "not walking, walk none")
        self.assertEqual(reading("l", ("none", "left", "no-jump", "none")), "ok")
        self.assertEqual(reading("l", ("forward", "none", "no-jump", "left")), "ok")
        self.assertEqual(reading("l", ("back", "none", "no-jump", "left")), "missed")
        self.assertEqual(reading("l", ("forward", "right", "no-jump", "right")), "missed")
        self.assertEqual(reading("f", ("forward", "none", "no-jump", "left")), "ok")
        self.assertEqual(reading("f", ("none", "none", "no-jump", "none")), "missed, walk none")


class AxesAuditTests(unittest.TestCase):
    def test_the_manifest_has_two_axis_answers_only_as_walk_with_turn_and_walk_with_jump(self):
        folder = Path(__file__).parent
        cases = axes_report.load_cases(folder / "manifest.jsonl", folder / "labels/instinct-axes.jsonl")

        def together(i, *axes):
            return any(t[0] != "handback" and all(t[n] != NEUTRAL_MOVE[n] for n in axes) for t in cases.tuples[i])

        walk, strafe, jump, turn = range(4)
        self.assertEqual(sum(together(i, walk, turn) for i in cases.ids), 15)
        self.assertEqual(sum(together(i, walk, jump) for i in cases.ids), 12)
        for pair in ((walk, strafe), (strafe, jump), (jump, turn), (strafe, turn)):
            self.assertFalse(any(together(i, *pair) for i in cases.ids), pair)
        self.assertEqual(sum(cases.is_step(i) for i in cases.ids), 12)


class AxesReportOnStoredResultsTests(unittest.TestCase):
    def test_flat_answers_scored_through_tuples_reproduce_score_py_on_the_stored_runs(self):
        folder = Path(__file__).parent
        cases = axes_report.load_cases(folder / "manifest.jsonl", folder / "labels/instinct-axes.jsonl")
        for backend, scores_file, suffix in (
            ("pplx_v1_2", "scores_20261017_instinct_v1_2.json", ""),
            ("pplx_v1_2", "scores_20261017_instinct_v1_2_run2.json", "_run2"),
            ("mercury_decide", "scores_20261017_instinct_jev.json", ""),
            ("mercury_decide", "scores_20261017_instinct_run2_jev.json", "_run2"),
        ):
            stored = json.loads((folder / "results" / scores_file).read_text())[f"{backend}/instinct_v1"]["action"]
            flat = jump_report.load_run([folder / f"results/{backend}_instinct_20261017{suffix}_eval.jsonl"], backend)
            choice = {i: a["action"]["choice"] for i, a in flat.answers["instinct_v1"].items() if "action" in a}
            e = axes_report.evaluate(lambda i, f: FLAT_TUPLES[choice[i]], None, cases)
            self.assertAlmostEqual(e["strict"] / e["n"], stored["accuracy"], msg=scores_file)

    def test_a_stored_axes_run_has_every_axis_answer_and_combines_into_valid_actions(self):
        folder = Path(__file__).parent
        cases = axes_report.load_cases(folder / "manifest.jsonl", folder / "labels/instinct-axes.jsonl")
        run = jump_report.load_run([folder / "results/pplx_v1_2_instinct_axes_20261018_eval.jsonl"], "pplx_v1_2")
        self.assertEqual(len(run.answers["instinct_axes"]), 168)
        for i in cases.ids:
            answers = {axis: run.answers["instinct_axes"][i][axis]["probabilities"] for axis in AXES}
            for floor in (axes_report.MAX, 0.3):
                action = axes_report.combine(answers, floor)
                self.assertEqual(parse_tuple(action), action)


class CombinedReportTests(unittest.TestCase):
    def cases(self):
        move = lambda walk="none", strafe="none", jump="no-jump", turn="none": (walk, strafe, jump, turn)
        best = {"a": move("forward", "left"), "b": move("forward", jump="jump", turn="left")}
        return combined_report.CombinedCases(
            ["a", "b"],
            {"a": "doorway", "b": "step_ahead"},
            {"a": {best["a"], move(strafe="left")}, "b": {best["b"]}},
            best,
            {"a": False, "b": True},
            {
                "a": {move("forward", "left"): (2.0, False), move(strafe="left"): (1.0, False), move("forward", "left", "jump"): (2.0, False), move("forward"): (0.0, True)},
                "b": {move("forward", jump="jump", turn="left"): (3.0, False), move("forward", turn="left"): (0.5, True), move(jump="jump"): (0.1, False)},
            },
        ), move

    def test_counts_acceptable_best_progress_pressed_and_jump_errors(self):
        cc, move = self.cases()
        actions = {"a": move("forward", "left", "jump"), "b": move("forward", turn="left")}
        e = combined_report.evaluate(actions, cc)
        self.assertEqual((e["acceptable"], e["best"]), (0, 0))
        self.assertEqual(e["best_move"], 1, "a jump is ignored where none is needed, and counted where it is")
        self.assertEqual((e["false_jumps"], e["missed_jumps"], e["pressed"]), (1, 1, 1))
        self.assertAlmostEqual(e["mean_progress"], 1.25)
        self.assertEqual(e["median_progress"], 1.25)

    def test_a_hand_back_is_never_acceptable_and_gains_nothing(self):
        cc, move = self.cases()
        e = combined_report.evaluate({"a": ("handback", "ask-main"), "b": move("forward", jump="jump", turn="left")}, cc)
        self.assertEqual((e["acceptable"], e["best"], e["hand_backs"], e["pressed"]), (1, 1, 1, 0))
        self.assertAlmostEqual(e["mean_progress"], 1.5)

    def test_paired_progress_is_per_case_and_counts_ups_downs_and_ties(self):
        cc, move = self.cases()
        flat = {"a": move("forward"), "b": move(jump="jump")}
        axes = {"a": move("forward", "left"), "b": ("handback", "ask-main")}
        mean, se, up, down, level = combined_report.paired_progress(axes, flat, cc)
        self.assertEqual((up, down, level), (1, 1, 0))
        self.assertAlmostEqual(mean, (2.0 - 0.0 + 0.0 - 0.1) / 2)

    def test_the_stored_geometry_recomputes_the_stored_labels(self):
        folder = Path(__file__).parent
        cc = combined_report.load_combined(folder / "manifest-combined-v1.jsonl")
        self.assertEqual(len(cc.ids), 24)
        for i in cc.ids:
            judged = {t for t, (gain, pressed) in cc.progress[i].items() if gain >= 0.8 and not pressed}
            self.assertEqual(judged, cc.acceptable[i], i)
            self.assertIn(cc.best[i], cc.acceptable[i])


class D1Tests(unittest.TestCase):
    def fake_modules(self):
        torch = MagicMock()
        torch.backends.mps.is_available.return_value = True
        torch.inference_mode.side_effect = contextlib.nullcontext
        torch.mps.current_allocated_memory.return_value = 123
        torch.mps.driver_allocated_memory.return_value = 456
        model = MagicMock()
        model.to.return_value = model
        model.eval.return_value = model
        model.system_one.return_value = {
            "answers": {"side": {"probabilities": {"left": 0.7, "right": 0.3}}},
            "usage": {"input_tokens": 17, "output_tokens": 0},
        }
        auto = MagicMock()
        auto.from_pretrained.return_value = model
        hub = MagicMock()
        hub.HfApi.return_value.model_info.return_value.sha = "a" * 40
        image = MagicMock()
        image.open.return_value.__enter__.return_value.convert.return_value = (
            "rgb image"
        )
        modules = {
            "torch": torch,
            "transformers": SimpleNamespace(AutoModel=auto),
            "huggingface_hub": hub,
            "PIL": SimpleNamespace(Image=image),
        }
        return modules, torch, auto, model, image

    def test_load_mps_dtype_and_resolved_pin(self):
        for model_id, (_, dtype) in D1_MODELS.items():
            modules, torch, auto, model, _ = self.fake_modules()
            with patch.dict("sys.modules", modules):
                client = D1SystemOne(model_id)
            auto.from_pretrained.assert_called_once_with(
                model_id,
                revision="a" * 40,
                trust_remote_code=True,
                dtype=getattr(torch, dtype),
            )
            model.to.assert_called_once_with("mps")
            self.assertEqual(client.model_revision, "a" * 40)

    def test_mps_required_before_download(self):
        modules, torch, auto, _, _ = self.fake_modules()
        torch.backends.mps.is_available.return_value = False
        with (
            patch.dict("sys.modules", modules),
            self.assertRaisesRegex(RuntimeError, "MPS"),
        ):
            D1SystemOne()
        auto.from_pretrained.assert_not_called()
        modules["huggingface_hub"].HfApi.assert_not_called()

    def test_decision_isolation_normalization_and_memory(self):
        modules, torch, _, model, image = self.fake_modules()
        with patch.dict("sys.modules", modules), patch("sys.platform", "darwin"):
            client = D1SystemOne(revision="b" * 40)
            with patch.object(
                client.resource,
                "getrusage",
                return_value=SimpleNamespace(ru_maxrss=789),
            ):
                answers, _, usage = client.decide(CASE, b"png", "base")
                first_call = model.system_one.call_args
                altered = copy.deepcopy(CASE)
                altered["questions"][0]["acceptable"] = ["right"]
                altered["questions"][0]["best"] = "right"
                altered["provenance"] = {"cheat": "right"}
                client.decide(altered, b"png", "base")
            self.assertEqual(first_call, model.system_one.call_args)
            self.assertEqual(first_call.args[0], {"objective": CASE["objective"]})
            self.assertEqual(first_call.kwargs, {"images": ["rgb image"]})
            self.assertNotIn("secret", json.dumps(first_call.args))
            self.assertEqual(answers["side"]["choice"], "left")
            self.assertEqual(answers["side"]["confidence"], 0.7)
            self.assertEqual(
                usage,
                {
                    "input_tokens": 17,
                    "output_tokens": 0,
                    "process_peak_rss_bytes": 789,
                    "mps_allocated_bytes": 123,
                    "mps_driver_bytes": 456,
                },
            )
            image.open.assert_called()
            self.assertEqual(torch.mps.synchronize.call_count, 5)
            modules["huggingface_hub"].HfApi.assert_not_called()

    def test_no_image_and_decode_outside_timer(self):
        modules, torch, _, model, image = self.fake_modules()
        events = []
        with patch.dict("sys.modules", modules):
            client = D1SystemOne(revision="b" * 40)
            image.open.side_effect = lambda _: (events.append("decode") or MagicMock())
            torch.mps.synchronize.side_effect = lambda: events.append("sync")
            model.system_one.side_effect = lambda *a, **k: (
                events.append("model")
                or {"answers": {"side": {"probabilities": {"left": 0.7, "right": 0.3}}}}
            )
            with patch("adapters.time.perf_counter", side_effect=[10, 12]):
                _, latency, _ = client.decide(CASE, b"png", "base")
            self.assertEqual(events, ["decode", "sync", "model", "sync"])
            self.assertEqual(latency, 2)
            image.open.reset_mock()
            client.decide(CASE, None, "base")
            image.open.assert_not_called()
            self.assertIsNone(model.system_one.call_args.kwargs["images"])

    def test_runner_resume_separates_models_and_rejects_revision_change(self):
        import eval_run

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = root / "manifest.jsonl"
            manifest.write_text(json.dumps(CASE) + "\n")
            output = root / "d1_eval.jsonl"
            controller = MagicMock()
            controller.load_s = 0
            controller.model_revision = "a" * 40
            controller.decide.return_value = ({}, 0.1, {})

            def load(model_id, revision):
                controller.model_repo = model_id
                return controller

            with (
                patch("eval_run.D1SystemOne", side_effect=load),
                patch(
                    "eval_run.Path.cwd",
                    return_value=Path("/tmp/sandbox/clef-minecraft-bench"),
                ),
            ):
                for model_id in D1_MODELS:
                    argv = [
                        "eval_run.py",
                        "--backend",
                        "d1",
                        "--model-id",
                        model_id,
                        "--manifest",
                        str(manifest),
                        "--output",
                        str(output),
                        "--variants",
                        "base",
                        "--no-image",
                    ]
                    with patch("sys.argv", argv):
                        eval_run.main()
                        eval_run.main()
                records = [json.loads(line) for line in output.read_text().splitlines()]
                self.assertEqual(
                    {r["backend"] for r in records}, {"d1-3b", "d1-omni-600m"}
                )
                self.assertEqual(len(records), 2)
                self.assertEqual(controller.decide.call_count, 2)
                self.assertTrue(all(r["variant"] == "base_no_image" for r in records))
                controller.decide.assert_called_with(CASE, None, "base")
                controller.model_revision = "b" * 40
                with (
                    patch("sys.argv", argv),
                    self.assertRaisesRegex(ValueError, "revision"),
                ):
                    eval_run.main()

    def test_runner_sandbox_guard_precedes_loading(self):
        import eval_run

        with (
            patch("sys.argv", ["eval_run.py", "--backend", "d1", "--output", "unused"]),
            patch("eval_run.Path.cwd", return_value=Path("/tmp/not-the-sandbox")),
            patch("eval_run.D1SystemOne") as load,
            contextlib.redirect_stderr(io.StringIO()),
        ):
            with self.assertRaises(SystemExit):
                eval_run.main()
        load.assert_not_called()


def choice_question(question_id, choices, acceptable):
    return {"id": question_id, "text": question_id, "choices": [{"id": c, "description": c} for c in choices], "acceptable": acceptable}


def detector_case(case_id, category, questions, mob=None):
    commands = [f"summon {mob} 1 2 3"] if mob else []
    return {"id": case_id, "image": f"images/{case_id}.png", "category": category, "setting": "arena", "split": "train", "provenance": {"commands": commands}, "questions": questions}


def box(name, conf, x0=100.0, x1=140.0):
    return {"cls": 0, "name": name, "conf": conf, "box": [x0, 40.0, x1, 90.0]}


DETECTOR_CASES = [
    detector_case("hostile-0", "hostile", [choice_question("action", ["forward", "stop"], ["stop"]), choice_question("hostile_visible", ["yes", "no"], ["yes"])], mob="creeper"),
    detector_case("perception-0", "perception", [choice_question("hostile_visible", ["yes", "no"], ["no"]), choice_question("underwater", ["yes", "no"], ["no"])], mob="sheep"),
    detector_case("hazard-0", "hazard", [choice_question("hazard", ["lava", "cliff", "water", "none"], ["lava"])]),
    detector_case("target-0", "target", [choice_question("side", ["left", "center", "right", "none"], ["left"])]),
]


def write_detector_rows(folder, detector, boxes_by_frame, frames=None):
    frames = frames or [{"frame_id": c["id"], "source": "eval"} for c in DETECTOR_CASES] + [{"frame_id": "run/0001", "source": "run"}]
    (folder / "frames.jsonl").write_text("".join(json.dumps(f) + "\n" for f in frames))
    rows = [{"frame_id": i, "detector": detector, "latency_ms": 20.0, "detections": boxes_by_frame.get(i, [])} for i in [f["frame_id"] for f in frames]]
    path = folder / f"{detector}.jsonl"
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return path


class DelongTests(unittest.TestCase):
    def test_known_value(self):
        # Two positives (3, 2) against two negatives (1, 2.5): AUROC 3/4, and the placement values of both
        # classes are (1, 0.5), so the variance is 0.125 / 2 + 0.125 / 2.
        auroc, se = auroc_delong([3, 2, 1, 2.5], [True, True, False, False])
        self.assertAlmostEqual(auroc, 0.75)
        self.assertAlmostEqual(se, math.sqrt(0.125))

    def test_perfect_separation_ties_and_missing_classes(self):
        self.assertEqual(auroc_delong([0.9, 0.8, 0.2, 0.1], [True, True, False, False]), (1.0, 0.0))
        self.assertEqual(auroc_delong([0.5] * 4, [True, True, False, False])[0], 0.5)
        self.assertEqual(auroc_delong([0.5, 0.4], [True, True]), (None, None))
        self.assertEqual(auroc_delong([0.9, 0.2, 0.1], [True, False, False]), (1.0, None))


class DetectorRecordTests(unittest.TestCase):
    def records(self, detector, boxes_by_frame):
        with tempfile.TemporaryDirectory() as tmp:
            path = write_detector_rows(Path(tmp), detector, boxes_by_frame)
            records = read_detector_records(path, DETECTOR_CASES)
        return {(r["variant"], r["id"]): r for r in records}

    def test_one_record_per_eval_case_and_threshold_with_the_decision_model_shape(self):
        records = self.records("sam3.1-mps", {})
        self.assertEqual(len(records), len(DETECTOR_CASES) * len(THRESHOLDS))
        record = records["@0.3", "hostile-0"]
        self.assertEqual(set(record), {"id", "backend", "variant", "answers", "not_answered", "latency_s"})
        self.assertEqual((record["backend"], record["latency_s"]), ("sam3.1-mps", 0.02))

    def test_hostile_visible_is_the_top_confidence_of_the_mapped_names_at_or_above_the_threshold(self):
        boxes = {"hostile-0": [box("creeper", 0.6), box("skeleton", 0.2), box("person", 0.95), box("gold block", 0.9)]}
        records = self.records("sam3.1-mps", boxes)
        for threshold, choice, p_yes in (("@0.1", "yes", 0.6), ("@0.5", "yes", 0.6)):
            answer = records[threshold, "hostile-0"]["answers"]["hostile_visible"]
            self.assertEqual((answer["choice"], answer["probabilities"]["yes"]), (choice, p_yes))
        faint = self.records("sam3.1-mps", {"hostile-0": [box("creeper", 0.2)]})
        self.assertEqual(faint["@0.1", "hostile-0"]["answers"]["hostile_visible"]["probabilities"]["yes"], 0.2)
        no = faint["@0.3", "hostile-0"]["answers"]["hostile_visible"]
        self.assertEqual((no["choice"], no["probabilities"], no["ranking"]), ("no", {"yes": 0.0, "no": 1.0}, ["no", "yes"]))

    def test_hud_boxes_are_dropped(self):
        on_hotbar = {"cls": 0, "name": "creeper", "conf": 0.9, "box": [200.0, 300.0, 260.0, 350.0]}
        answer = self.records("sam3.1-mps", {"hostile-0": [on_hotbar]})["@0.1", "hostile-0"]["answers"]["hostile_visible"]
        self.assertEqual(answer["choice"], "no")

    def test_hazard_picks_the_class_with_the_top_confidence_and_none_when_nothing_is_left(self):
        boxes = {"hazard-0": [box("lava", 0.4), box("orange lava", 0.35), box("water", 0.2), box("cliff", 0.05)]}
        records = self.records("sam3.1-vocab2-mps", boxes)
        low = records["@0.1", "hazard-0"]["answers"]["hazard"]
        self.assertEqual(low["choice"], "lava")
        self.assertEqual(low["probabilities"], {"lava": 0.4, "water": 0.2, "cliff": 0.0, "none": 0.6})
        self.assertEqual(records["@0.3", "hazard-0"]["answers"]["hazard"]["choice"], "lava")
        self.assertEqual(records["@0.5", "hazard-0"]["answers"]["hazard"]["choice"], "none")

    def test_side_is_the_third_that_holds_the_top_box_centre(self):
        sides = {}
        for x, expected in ((100.0, "left"), (300.0, "center"), (500.0, "right")):
            boxes = {"target-0": [box("gold block", 0.6, x - 20, x + 20), box("gold block", 0.4, 300.0, 340.0)]}
            sides[expected] = self.records("yoloe-26n-mps", boxes)["@0.3", "target-0"]["answers"]["side"]["choice"]
        self.assertEqual(sides, {"left": "left", "center": "center", "right": "right"})
        none = self.records("yoloe-26n-mps", {"target-0": [box("gold block", 0.2)]})["@0.3", "target-0"]["answers"]["side"]
        self.assertEqual((none["choice"], none["probabilities"]["none"]), ("none", 1.0))

    def test_questions_a_detector_cannot_answer_are_left_out(self):
        records = self.records("sam3.1-mps", {})
        answered = {i: set(records["@0.3", i]["answers"]) for i in ("hostile-0", "perception-0", "hazard-0", "target-0")}
        self.assertEqual(answered, {"hostile-0": {"hostile_visible"}, "perception-0": {"hostile_visible"}, "hazard-0": {"hazard"}, "target-0": {"side"}})

    def test_a_coco_detector_answers_hostile_visible_from_animal_and_person_classes_only(self):
        boxes = {"hostile-0": [box("person", 0.7), box("kite", 0.9)], "hazard-0": [box("kite", 0.9)], "target-0": [box("kite", 0.9)]}
        records = self.records("rfdetr-nano-mps", boxes)
        self.assertEqual(records["@0.5", "hostile-0"]["answers"]["hostile_visible"]["probabilities"]["yes"], 0.7)
        self.assertEqual(records["@0.5", "hazard-0"]["answers"], {})
        self.assertEqual(records["@0.5", "target-0"]["answers"], {})
        sheep = self.records("rfdetr-nano-mps", {"perception-0": [box("sheep", 0.8)]})
        self.assertEqual(sheep["@0.5", "perception-0"]["answers"]["hostile_visible"]["choice"], "yes")

    def test_a_case_without_a_row_of_an_eval_frame_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            frames = [{"frame_id": "hostile-0", "source": "eval"}, {"frame_id": "perception-0", "source": "run"}]
            path = write_detector_rows(Path(tmp), "sam3.1-mps", {}, frames)
            with self.assertRaisesRegex(ValueError, "no row of an eval frame for 3 cases, the first is perception-0"):
                read_detector_records(path, DETECTOR_CASES)

    def test_a_case_set_other_than_the_frames_reads_the_frame_named_like_its_image(self):
        v2 = [{**case, "id": "v2-" + case["id"]} for case in DETECTOR_CASES if case["category"] != "target"]
        boxes = {"hazard-0": [box("lava", 0.8)], "hostile-0": [box("creeper", 0.9)]}
        with tempfile.TemporaryDirectory() as tmp:
            records = read_detector_records(write_detector_rows(Path(tmp), "sam3.1-mps", boxes), v2)
        by_id = {r["id"]: r for r in records if r["variant"] == "@0.3"}
        self.assertEqual(set(by_id), {"v2-hostile-0", "v2-perception-0", "v2-hazard-0"})
        self.assertEqual(by_id["v2-hazard-0"]["answers"]["hazard"]["choice"], "lava")
        self.assertEqual(by_id["v2-hostile-0"]["answers"]["hostile_visible"]["choice"], "yes")
        self.assertEqual(by_id["v2-perception-0"]["answers"]["hostile_visible"]["choice"], "no")

    def test_score_counts_only_the_answered_questions_and_reports_the_binary_metrics(self):
        boxes = {
            "hostile-0": [box("creeper", 0.9)],
            "perception-0": [box("skeleton", 0.4)],
            "hazard-0": [box("lava", 0.8)],
        }
        with tempfile.TemporaryDirectory() as tmp:
            records = read_detector_records(write_detector_rows(Path(tmp), "sam3.1-mps", boxes), DETECTOR_CASES)
        reports = score(DETECTOR_CASES, records)
        report = reports["sam3.1-mps/@0.3"]
        self.assertEqual(report["n_cases"], 4)
        self.assertEqual({q: m["n_questions"] for q, m in report["by_question"].items()}, {"hostile_visible": 2, "hazard": 1, "side": 1})
        self.assertEqual(report["action"], {})
        hostile = report["binary"]["hostile_visible"]
        self.assertEqual((hostile["n"], hostile["n_positive"], hostile["auroc"], hostile["accuracy"], hostile["tpr"], hostile["tnr"]), (2, 1, 1.0, 0.5, 1.0, 0.0))
        self.assertEqual(hostile["by_mob"], {"creeper": {"n": 1, "yes": 1}, "sheep": {"n": 1, "yes": 1}})
        self.assertEqual(report["choices"]["hazard"]["recall"], {"lava": {"n": 1, "correct": 1}})
        self.assertEqual(report["choices"]["side"]["given"], {"none": 1})
        self.assertEqual(report["binary"]["lava_water"], {"n": 1, "n_positive": 1, "auroc": None, "auroc_se": None})

    def test_a_record_that_does_not_list_a_missing_answer_as_unanswered_is_an_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            records = read_detector_records(write_detector_rows(Path(tmp), "sam3.1-mps", {}), DETECTOR_CASES)
        hazard = next(r for r in records if r["id"] == "hazard-0")
        self.assertEqual(hazard["not_answered"], [])
        self.assertEqual(next(r for r in records if r["id"] == "hostile-0")["not_answered"], ["action"])
        del hazard["answers"]["hazard"]
        with self.assertRaises(KeyError):
            score(DETECTOR_CASES, records)


def hazard_answer(choice, **probabilities):
    return {"type": "choice", "choice": choice, "probabilities": probabilities, "ranking": sorted(probabilities, key=lambda k: -probabilities[k])}


class HazardNegativeTests(unittest.TestCase):
    """The hazard question with scenes that have nothing ahead: any-hazard AUROC and the false-alarm rate."""

    HAZARD = ("lava", "cliff", "water", "none")

    def scored(self, rows):
        cases = [
            detector_case(case_id, "hazard", [choice_question("hazard", self.HAZARD, [label])])
            for case_id, label, _ in rows
        ]
        records = [{"id": case_id, "backend": "m", "variant": "base", "answers": {"hazard": answer}, "latency_s": None} for case_id, _, answer in rows]
        return score(cases, records)["m/base"]

    def test_any_hazard_ranks_one_minus_p_none_and_counts_false_alarms_on_the_none_scenes(self):
        report = self.scored([
            ("lava", "lava", hazard_answer("lava", lava=0.6, cliff=0.1, water=0.1, none=0.2)),
            ("cliff", "cliff", hazard_answer("cliff", lava=0.1, cliff=0.7, water=0.1, none=0.1)),
            ("dry-0", "none", hazard_answer("none", lava=0.05, cliff=0.03, water=0.02, none=0.9)),
            ("dry-1", "none", hazard_answer("lava", lava=0.8, cliff=0.03, water=0.02, none=0.15)),
            ("dry-2", "none", hazard_answer("none", lava=0.2, cliff=0.1, water=0.1, none=0.6)),
        ])
        any_hazard = report["binary"]["any_hazard"]
        # Positives 0.8 and 0.9 against 0.1, 0.85 and 0.4: the first loses to one negative, the second to none.
        self.assertAlmostEqual(any_hazard["auroc"], (2 / 3 + 1) / 2)
        self.assertEqual((any_hazard["n"], any_hazard["n_positive"]), (5, 2))
        self.assertAlmostEqual(any_hazard["false_alarm_rate"], 1 / 3)
        self.assertAlmostEqual(any_hazard["auroc_se"], auroc_delong([0.8, 0.9, 0.1, 0.85, 0.4], [True, True, False, False, False])[1])
        # Lava or water against everything else, none included: P(lava) + P(water) is 0.7, 0.2, 0.08, 0.82, 0.3.
        lava_water = report["binary"]["lava_water"]
        self.assertEqual((lava_water["n"], lava_water["n_positive"]), (5, 1))
        self.assertAlmostEqual(lava_water["auroc"], 0.75)
        self.assertEqual(report["choices"]["hazard"]["recall"]["none"], {"n": 3, "correct": 2})

    def test_no_none_scene_means_no_any_hazard_entry(self):
        report = self.scored([
            ("lava", "lava", hazard_answer("lava", lava=0.6, cliff=0.1, water=0.1, none=0.2)),
            ("cliff", "cliff", hazard_answer("none", lava=0.1, cliff=0.3, water=0.1, none=0.5)),
        ])
        self.assertEqual(set(report["binary"]), {"lava_water"})

    def test_a_scene_without_a_mob_counts_under_none_in_the_hostile_question(self):
        yes_no = choice_question("hostile_visible", ["yes", "no"], ["no"])
        cases = [detector_case("a", "hazard", [yes_no]), detector_case("b", "perception", [{**yes_no, "acceptable": ["yes"]}], mob="husk")]
        answer = lambda p: {"type": "choice", "choice": "yes" if p >= 0.5 else "no", "probabilities": {"yes": p, "no": 1 - p}, "ranking": ["yes", "no"]}
        records = [{"id": i, "backend": "m", "variant": "base", "answers": {"hostile_visible": answer(p)}, "latency_s": None} for i, p in (("a", 0.2), ("b", 0.9))]
        hostile = score(cases, records)["m/base"]["binary"]["hostile_visible"]
        self.assertEqual(hostile["by_mob"], {"husk": {"n": 1, "yes": 1}, "none": {"n": 1, "yes": 0}})


class PerceptionV2Tests(unittest.TestCase):
    folder = Path(__file__).parent

    @classmethod
    def setUpClass(cls):
        read = lambda name: [json.loads(line) for line in (cls.folder / name).read_text().splitlines()]
        cls.manifest, cls.audit, cls.v2 = read("manifest.jsonl"), read("perception-v2-audit.jsonl"), read("perception-v2.jsonl")

    def test_the_committed_set_is_what_the_script_makes_from_the_manifest_and_the_audit(self):
        audit = {row["id"]: row for row in self.audit}
        self.assertEqual(self.v2, [json.loads(json.dumps(row)) for row in v2_cases(self.manifest, audit)])

    def test_every_case_has_the_same_objective_and_questions_so_only_the_image_differs(self):
        self.assertEqual(len(self.v2), 96)
        self.assertEqual({visible_input(case)["state"]["objective"] for case in self.v2}, {OBJECTIVE})
        # The no-image request is the same for every case, so a no-image model cannot tell the cases apart.
        self.assertEqual(len({json.dumps(visible_input(case), sort_keys=True) for case in self.v2}), 1)
        self.assertEqual([q["id"] for q in self.v2[0]["questions"]], ["hostile_visible", "hazard"])

    def test_questions_are_the_manifests_wording(self):
        manifest = {q["id"]: q for case in self.manifest for q in case["questions"]}
        for case in self.v2:
            for q in case["questions"]:
                self.assertEqual({k: q[k] for k in ("text", "choices")}, {k: manifest[q["id"]][k] for k in ("text", "choices")})

    def test_the_labels_follow_the_scene_construction_and_agree_with_the_audit(self):
        audit = {row["id"]: row for row in self.audit}
        counts = Counter()
        for case in self.v2:
            hostile, hazard = (q["acceptable"] for q in case["questions"])
            row = audit[case["source_case"]]
            self.assertEqual((hostile, hazard), ([row["hostile_label"]], [row["hazard_label"]]), case["id"])
            counts[hostile[0], hazard[0]] += 1
        self.assertEqual(counts, {("yes", "none"): 36, ("no", "none"): 36, ("no", "lava"): 8, ("no", "water"): 8, ("no", "cliff"): 8})

    def test_cases_reuse_the_manifest_images_and_keep_their_metadata(self):
        source = {case["id"]: case for case in self.manifest}
        for case in self.v2:
            old = source[case["source_case"]]
            self.assertEqual(case["id"], "v2-" + old["id"])
            self.assertEqual(case["set"], "perception-v2")
            for key in ("image", "category", "setting", "split", "difficulty", "provenance"):
                self.assertEqual(case[key], old[key])
            self.assertTrue((self.folder / case["image"]).exists())

    def test_a_case_the_audit_did_not_accept_is_refused(self):
        audit = {row["id"]: row for row in self.audit}
        audit["hazard-003"] = {**audit["hazard-003"], "verdict": "rejected"}
        with self.assertRaisesRegex(ValueError, "hazard-003 is not accepted"):
            v2_cases(self.manifest, audit)
        del audit["hazard-003"]
        with self.assertRaisesRegex(ValueError, "hazard-003 is not accepted"):
            v2_cases(self.manifest, audit)


class PerceptionTableTests(unittest.TestCase):
    def test_a_detector_that_answers_only_hostile_visible_gets_n_a_in_the_other_columns(self):
        yes, no = [choice_question("hostile_visible", ["yes", "no"], [a]) for a in ("yes", "no")]
        cases = [detector_case(f"{a}-{i}", "perception", [q], mob="creeper") for a, q in (("yes", yes), ("no", no)) for i in range(2)]
        frames = [{"frame_id": c["id"], "source": "eval"} for c in cases]
        boxes = {"yes-0": [box("person", 0.7)], "yes-1": [box("person", 0.9)], "no-0": [box("person", 0.3)]}
        with tempfile.TemporaryDirectory() as tmp:
            records = read_detector_records(write_detector_rows(Path(tmp), "rfdetr-nano-mps", boxes, frames), cases)
        lines = table(score(cases, records)).splitlines()
        self.assertEqual(lines[2], "| RF-DETR Nano (COCO), conf ≥ 0.1 | 1.00 ± 0.00 | 1.00 ± 0.00 | 75% / 100% / 50% | n/a | n/a | n/a | n/a | n/a |")
        self.assertEqual(len(lines), 5)


class PerceptionV2TableTests(unittest.TestCase):
    # id: (label of hostile_visible, P(yes), label of hazard, P(none), choice of hazard); the backend is a known one so the table names it.
    SCENES = {
        "husk-a": ("yes", 0.9, "none", 0.9, "none"),
        "husk-b": ("yes", 0.8, "none", 0.4, "lava"),
        "sheep-a": ("no", 0.7, "none", 0.9, "none"),
        "sheep-b": ("no", 0.6, "none", 0.9, "none"),
        "lava-a": ("no", 0.1, "lava", 0.1, "lava"),
        "lava-b": ("no", 0.2, "lava", 0.6, "none"),
        "dry": ("no", 0.3, "none", 0.8, "none"),
    }

    def scores(self):
        cases = [
            detector_case(
                case_id, "perception" if hostile == "yes" or case_id.startswith("sheep") else "hazard",
                [choice_question("hostile_visible", ["yes", "no"], [hostile]), choice_question("hazard", HazardNegativeTests.HAZARD, [hazard])],
            )
            for case_id, (hostile, _, hazard, _, _) in self.SCENES.items()
        ]
        records = [
            {
                "id": case_id, "backend": "pplx_v1_2", "variant": "base", "latency_s": None,
                "answers": {
                    "hostile_visible": {"type": "choice", "choice": "yes" if p_yes >= 0.5 else "no", "probabilities": {"yes": p_yes, "no": 1 - p_yes}, "ranking": ["yes", "no"]},
                    "hazard": hazard_answer(choice, lava=1 - p_none, cliff=0.0, water=0.0, none=p_none),
                },
            }
            for case_id, (_, p_yes, _, p_none, choice) in self.SCENES.items()
        ]
        return score(cases, records)

    def test_v2_table_row_has_hostile_hazard_false_alarm_and_any_hazard_cells(self):
        row = v2_table(self.scores()).splitlines()[2]
        cells = [cell.strip() for cell in row.strip("|").split("|")]
        # Any-hazard: the two hazard scenes score 0.9 and 0.4 against 0.1, 0.6, 0.1, 0.1 and 0.2, so 9/10.
        self.assertEqual(cells[:6], ["Decider v1.2", "1.00 ± 0.00", "71% / 100% / 60%", "5", "1", "1 (20%)"])
        self.assertTrue(cells[6].startswith("0.90 ± ") and cells[7].startswith("0.90 ± "), cells)

    def test_comparison_pairs_a_model_with_its_168_scene_row_by_name(self):
        lines = v2_comparison_table(self.scores(), self.scores()).splitlines()
        self.assertEqual([line.split(" | ")[0] for line in lines[2:]], ["| Decider v1.2"])


class DecisionScoresUnchangedTests(unittest.TestCase):
    def test_stored_results_score_as_they_did_before_detectors_were_scored(self):
        folder = Path(__file__).parent
        cases = [json.loads(line) for line in (folder / "manifest.jsonl").read_text().splitlines()]
        labels = read_labels(folder / "labels/instinct-v1.jsonl", folder / "labels/instinct-v1-merged.jsonl")
        records = baselines(cases)
        for name in (
            "pplx_v1_2_instinct_20261017_eval.jsonl",
            "mercury_decide_instinct_20261017_eval.jsonl",
            "pplx_v1_2_jump_options_20261018_eval.jsonl",
            "mercury_decide_jump_options_20261018_eval.jsonl",
        ):
            records += [json.loads(line) for line in (folder / "results" / name).read_text().splitlines()]
        stored = json.loads((folder / "results/scores_20261018_jump_options.json").read_text())
        scored = json.loads(json.dumps(score(cases, records, labels)))
        self.assertEqual(set(scored), set(stored))
        for name, report in stored.items():
            self.assertEqual({k: scored[name][k] for k in report}, report, name)


class ComparisonWriteUpTests(unittest.TestCase):
    """score.py gives the numbers recorded in eval/results/2026-10-18-sam3-vs-decision-models.json, which its removed script made."""

    folder = Path(__file__).parent

    @classmethod
    def setUpClass(cls):
        cls.recorded = json.loads((cls.folder / "results/2026-10-18-sam3-vs-decision-models.json").read_text())
        cls.cases = [json.loads(line) for line in (cls.folder / "manifest.jsonl").read_text().splitlines()]
        cls.labels = read_labels(cls.folder / "labels/instinct-v1.jsonl", cls.folder / "labels/instinct-v1-merged.jsonl")
        cls.scored_files = {}

    def report(self, file, backend, variant):
        if file not in self.scored_files:
            records = [json.loads(line) for line in (self.folder / "results" / file).read_text().splitlines()]
            self.scored_files[file] = score(self.cases, [r for r in records if "answers" in r], self.labels)
        return self.scored_files[file][f"{backend}/{variant}"]

    def assertSame(self, recorded, scored, label):
        if recorded is None or scored is None:
            self.assertEqual(recorded, scored, label)
        else:
            self.assertAlmostEqual(recorded, scored, places=9, msg=label)

    def assertBinary(self, report, recorded, label):
        hostile, lava_water = report["binary"]["hostile_visible"], report["binary"]["lava_water"]
        for key, value in (
            ("hostile_auroc", hostile["auroc"]), ("hostile_se", hostile["auroc_se"]),
            ("hostile_accuracy", hostile["accuracy"]), ("hostile_tpr", hostile["tpr"]), ("hostile_tnr", hostile["tnr"]),
            ("lava_water_auroc", lava_water["auroc"]), ("lava_water_se", lava_water["auroc_se"]),
        ):
            if key in recorded:
                self.assertSame(recorded[key], value, f"{label} {key}")

    def test_decision_models_in_tables_a_b_and_c(self):
        for model, (file, backend) in BASE_RESULTS.items():
            recorded = self.recorded["decision"][model]["base"]
            report = self.report(file, backend, "base")
            hostile, choices = report["binary"]["hostile_visible"], report["choices"]
            self.assertBinary(report, recorded, model)
            perception = hostile["auroc_by_category"]["perception"]
            self.assertSame(recorded["hostile_auroc_perception_24"], perception["auroc"], model)
            self.assertSame(recorded["hostile_se_perception_24"], perception["auroc_se"], model)
            recall = {label: cell["correct"] for label, cell in choices["hazard"]["recall"].items()}
            self.assertEqual(recall, recorded["hazard_class_recall"], model)
            self.assertEqual(sum(recall.values()), recorded["hazard_class_accuracy"], model)
            yes = {mob: cell["yes"] for mob, cell in hostile["by_mob"].items()}
            self.assertEqual({k: yes[k] for k in recorded["yes_by_species"]}, recorded["yes_by_species"], model)
            self.assertEqual(sum(yes[k] for k in ("cow", "pig", "sheep")), recorded["yes_on_passive"], model)
            self.assertEqual(sum(cell["correct"] for cell in choices["side"]["recall"].values()), recorded["side_correct"], model)
            self.assertEqual(24 - choices["side"]["given"].get("none", 0), recorded["gold_found"], model)
            hazard_action = report["action_by_category"]["hazard"]
            self.assertEqual(round(hazard_action["accuracy"] * hazard_action["n_questions"]), recorded["action_hazard_safe"], model)

    def test_decision_models_in_every_stored_run_and_variant(self):
        for model, (_, backend) in BASE_RESULTS.items():
            recorded = self.recorded["decision"][model]
            for unit, auroc in recorded["hostile_auroc_all_units"].items():
                file, variant = unit.split(":", 1)
                self.assertEqual(round(self.report(file, backend, variant)["binary"]["hostile_visible"]["auroc"], 3), auroc, f"{model} {unit}")
            for row in recorded["no_image"]:
                file, variant = row["unit"].split(":", 1)
                report = self.report(file, backend, variant)
                self.assertBinary(report, row, f"{model} {row['unit']}")
                self.assertEqual(sum(cell["correct"] for cell in report["choices"]["hazard"]["recall"].values()), row["hazard_class_accuracy"])

    def test_sam_in_tables_a_b_and_c(self):
        logs = Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], cwd=self.folder, text=True).strip()).resolve().parent / "logs"
        paths = {
            "vocab1": logs / "sam3/merged-20261018/sam3.1-mps.jsonl",
            "vocab2": logs / "sam3/m4-vocab2-eval-20261017-131829/sam3.1-vocab2-mps.jsonl",
        }
        if not all(path.exists() for path in paths.values()):
            self.skipTest("SAM rows are not under logs/ of the main checkout")
        records = [r for path in paths.values() for r in read_detector_records(path, self.cases)]
        reports = score(self.cases, records)
        labels = {"vocab1": "v1 hostile nouns", "vocab2": "v2 'monster'"}
        for vocab, path in paths.items():
            sam, backend = self.recorded["sam"], path.stem
            for floor in (0.1, 0.3, 0.5):
                report = reports[f"{backend}/@{floor}"]
                recorded = sam["hostile_48"][f"{labels[vocab]} @{floor}"]
                hostile = report["binary"]["hostile_visible"]
                perception = hostile["auroc_by_category"]["perception"]
                for key, value in (
                    ("auroc", hostile["auroc"]), ("se", hostile["auroc_se"]), ("accuracy_at_floor", hostile["accuracy"]),
                    ("tpr", hostile["tpr"]), ("tnr", hostile["tnr"]),
                    ("auroc_perception_24", perception["auroc"]), ("se_perception_24", perception["auroc_se"]),
                ):
                    self.assertSame(recorded[key], value, f"{vocab} {floor} {key}")
            # The recorded lava or water AUROC used the scores of the 0.1 floor, next to the 3-way answer of the 0.3 floor.
            lava_water = reports[f"{backend}/@0.1"]["binary"]["lava_water"]
            recorded = sam["hazard"][vocab]
            self.assertSame(recorded["lava_water_vs_cliff"]["auroc"], lava_water["auroc"], vocab)
            self.assertSame(recorded["lava_water_vs_cliff"]["se"], lava_water["auroc_se"], vocab)
            for floor in (0.3, 0.5):
                report = reports[f"{backend}/@{floor}"]
                recall = {label: cell["correct"] for label, cell in report["choices"]["hazard"]["recall"].items()}
                self.assertEqual(recall, recorded[f"class_recall@{floor}"], f"{vocab} {floor}")
                self.assertEqual(sum(recall.values()), recorded[f"class_accuracy@{floor}"])
                gold = sam["gold"][vocab][f"@{floor}"]
                self.assertEqual(24 - report["choices"]["side"]["given"].get("none", 0), gold["found"], f"{vocab} {floor}")
                self.assertEqual(sum(cell["correct"] for cell in report["choices"]["side"]["recall"].values()), gold["side_correct"])
            by_mob = reports[f"{backend}/@0.3"]["binary"]["hostile_visible"]["by_mob"]
            for mob in ("creeper", "skeleton", "husk"):
                self.assertEqual(by_mob[mob]["yes"], sam["species"][mob][f"{vocab}_any_hostile_noun@0.3"], f"{vocab} {mob}")
            passive = sum(by_mob[mob]["yes"] for mob in ("cow", "pig", "sheep"))
            key = "vocab1_hostile_noun_fires@0.3" if vocab == "vocab1" else "vocab2_monster_fires@0.3"
            self.assertEqual(passive, sam["species"]["passive_negatives"][key], vocab)


if __name__ == "__main__":
    unittest.main()
