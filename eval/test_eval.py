import base64
import copy
import json
import unittest
from unittest.mock import patch
import io
from adapters import JevSystemOne
from adapters import normalize_answers, systemone_request
from score import metrics, baselines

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


if __name__ == "__main__":
    unittest.main()
