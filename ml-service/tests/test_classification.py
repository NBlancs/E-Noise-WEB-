import asyncio
import json
import threading
import unittest
from unittest import mock

import numpy as np
from fastapi import HTTPException, Request

from test_audio_input import add_capture_report, service, tone, wav_bytes
from category_mapping import CATEGORIES, UNCLASSIFIED, summarize_scores

CLASS_NAMES = ["Speech", "Ringtone", "Guitar", "Door", "Typing", "Traffic", "Fan"]
BUCKETS = [*CATEGORIES, "Ambient Baseline", "Ambient Baseline"]


def classification_request(raw, headers=()):
    async def receive():
        return {"type": "http.request", "body": raw}

    return Request({"type": "http", "headers": list(headers)}, receive)


def classify(raw, headers=()):
    return asyncio.run(service.classify(classification_request(raw, headers)))


class ScoreTests(unittest.TestCase):
    def test_maximum_class_score_drives_each_category_and_top_five(self):
        result, diagnostic = summarize_scores(
            [0.8, 0.2, 0.1, 0.4, 0.68, 0.65, 0.6], CLASS_NAMES, BUCKETS, 0.5,
        )
        self.assertEqual(result, {"category": "Loud Conversation", "confidence": 0.8, "top_class": "Speech"})
        self.assertEqual(diagnostic["winning_category"], "Loud Conversation")
        self.assertEqual(diagnostic["winning_confidence"], 0.8)
        self.assertEqual(
            diagnostic["top_five"],
            [
                {"class": "Speech", "confidence": 0.8, "category": "Loud Conversation"},
                {"class": "Typing", "confidence": 0.68, "category": "Ambient Baseline"},
                {"class": "Traffic", "confidence": 0.65, "category": "Ambient Baseline"},
                {"class": "Fan", "confidence": 0.6, "category": "Ambient Baseline"},
                {"class": "Door", "confidence": 0.4, "category": "Impact Noise"},
            ],
        )

    def test_threshold_ambient_and_ties(self):
        for speech, ambient, expected in (
            (0.4, 0.49999, UNCLASSIFIED),
            (0.4, 0.5, "Ambient Baseline"),
            (0.5, 0.5, UNCLASSIFIED),
        ):
            with self.subTest(speech=speech, ambient=ambient):
                result, details = summarize_scores(
                    [speech, 0.2, 0.2, 0.2, ambient, 0.1, 0.1], CLASS_NAMES, BUCKETS, 0.5,
                )
                self.assertEqual(result["category"], expected)
                self.assertEqual(result["confidence"], max(speech, ambient))
                if expected == UNCLASSIFIED:
                    self.assertIn(details["winning_category"], ("Ambient Baseline", "Loud Conversation"))
                    self.assertIn(result["top_class"], ("Typing", "Speech"))


    def test_consistent_music_windows_and_overlapping_speech(self):
        windows = [[0.15, 0, 0.8, 0, 0, 0, 0], [0.2, 0, 0.75, 0, 0, 0, 0], [0.9, 0, 0.68, 0, 0, 0, 0]]
        result, details = summarize_scores(windows, CLASS_NAMES, BUCKETS, 0.5)
        self.assertEqual(result["category"], "Music")
        self.assertEqual(details["supporting_windows"], 2)
        mixed = [[0.9, 0, 0.85, 0, 0, 0, 0]] * 3
        result, _ = summarize_scores(mixed, CLASS_NAMES, BUCKETS, 0.5)
        self.assertEqual(result["category"], UNCLASSIFIED)


class RequestTests(unittest.TestCase):
    def setUp(self):
        self.raw = wav_bytes(tone(32000, 16000), 16000)
        self.tensor = mock.Mock()
        self.tensor.numpy.return_value = np.array([[0.6, 0.1, 0.1, 0.4, 0.3, 0.3, 0.2],
                                                   [0.6, 0.1, 0.1, 0.3, 0.3, 0.2, 0.2],
                                                   [0.6, 0.1, 0.1, 0.3, 0.3, 0.2, 0.2],
                                                   [0.0, 0.1, 0.99, 0.3, 0.3, 0.2, 0.2]])
        self.model = mock.Mock(return_value=(self.tensor, None, None))
        self.enterContext(mock.patch.object(service, "_state", {
            "model": self.model, "class_names": CLASS_NAMES, "class_buckets": BUCKETS,
        }))
        self.enterContext(mock.patch.object(service, "API_KEY", "fixture-private-key"))

    def call_and_get_diagnostic(self, raw, minimum=b"0.5"):
        with self.assertLogs(service.log, "INFO") as messages:
            response = classify(raw, [(b"x-api-key", b"fixture-private-key"), (b"x-min-confidence", minimum)])
        return json.loads(response.body), json.loads(messages.records[-1].getMessage())

    def test_per_request_threshold_and_score_only_diagnostic(self):
        response, diagnostic = self.call_and_get_diagnostic(self.raw, b"0.61")
        self.assertEqual(response, {"category": UNCLASSIFIED, "confidence": 0.6, "top_class": "Speech"})
        self.assertEqual(diagnostic["outcome"], UNCLASSIFIED)
        self.assertEqual(diagnostic["winning_category"], "Loud Conversation")
        self.assertEqual(diagnostic["min_confidence"], 0.61)
        self.assertEqual(diagnostic["http_status"], 200)
        self.assertEqual(len(diagnostic["top_five"]), 5)
        self.assertEqual(diagnostic["window_count"], 3)
        self.assertNotIn("fixture-private-key", json.dumps(diagnostic))

        response, diagnostic = self.call_and_get_diagnostic(self.raw, b"0.6")
        self.assertEqual(response["category"], "Loud Conversation")
        self.assertEqual(diagnostic["outcome"], "Loud Conversation")

    def test_rejected_and_failed_requests_log_outcome_without_scores_or_payload(self):
        self.tensor.numpy.return_value[0, 0] = np.nan
        requests = (
            (self.raw, [], 401),
            (self.raw, [(b"x-api-key", b"fixture-private-key"), (b"x-min-confidence", b"nan")], 400),
            (b"private-upload-marker", [(b"x-api-key", b"fixture-private-key")], 400),
            (add_capture_report(self.raw, 16000, 1010000), [(b"x-api-key", b"fixture-private-key")], 400),
            (self.raw, [(b"x-api-key", b"fixture-private-key")], 503),
        )
        for raw, headers, status in requests:
            with self.subTest(status=status), self.assertLogs(service.log, "INFO") as messages, self.assertRaises(HTTPException) as error:
                classify(raw, headers)
            self.assertEqual(error.exception.status_code, status)
            diagnostic = json.loads(messages.records[-1].getMessage())
            self.assertEqual(diagnostic["http_status"], status)
            self.assertEqual(diagnostic["top_five"], [])
            self.assertIsNone(diagnostic["winning_category"])
            self.assertEqual(diagnostic["outcome"], "Unavailable" if status == 503 else "Rejected")
            self.assertNotIn("private-upload-marker", messages.records[-1].getMessage())

    def test_health_remains_responsive_during_inference(self):
        started, release = threading.Event(), threading.Event()

        def slow_model(_):
            started.set()
            if not release.wait(2):
                raise RuntimeError("The event loop did not run during inference.")
            return self.tensor, None, None

        async def check():
            request = classification_request(self.raw, [(b"x-api-key", b"fixture-private-key")])
            in_flight = asyncio.create_task(service.classify(request))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 1))
                self.assertFalse(in_flight.done())
                self.assertTrue(service.health()["model_loaded"])
            finally:
                release.set()
                self.assertEqual((await in_flight).status_code, 200)

        self.model.side_effect = slow_model
        asyncio.run(check())
