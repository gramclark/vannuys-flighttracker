#!/usr/bin/env python3

import json
from pathlib import Path
import tempfile
import unittest
from urllib.error import URLError

from fetch_adsb_snapshot import FEED_URL, make_snapshot, refresh_snapshot


class SnapshotTests(unittest.TestCase):
    def test_feed_is_scoped_to_kvny_with_three_nm_radius(self):
        self.assertEqual(
            FEED_URL,
            "https://api.adsb.lol/v2/point/34.2098/-118.4897/3",
        )

    def test_normalizes_documented_and_legacy_array_names(self):
        self.assertEqual(make_snapshot({"ac": [{"hex": "abc123"}]})["ac"], [{"hex": "abc123"}])
        self.assertEqual(make_snapshot({"aircraft": [{"hex": "abc123"}]})["ac"], [{"hex": "abc123"}])

    def test_rejects_malformed_response(self):
        for payload in (None, {}, {"ac": "not-an-array"}, {"ac": [None]}):
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError):
                    make_snapshot(payload)

    def test_failed_or_invalid_refresh_preserves_existing_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            output_path = Path(directory) / "snapshot.json"
            original = '{"fetchedAt":"previous","ac":[]}\n'
            output_path.write_text(original, encoding="utf-8")

            def unavailable():
                raise URLError("upstream unavailable")

            with self.assertRaises(URLError):
                refresh_snapshot(output_path, fetcher=unavailable)
            with self.assertRaises(ValueError):
                refresh_snapshot(output_path, fetcher=lambda: {"ac": "invalid"})

            self.assertEqual(output_path.read_text(encoding="utf-8"), original)

    def test_successful_refresh_writes_timestamped_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            output_path = Path(directory) / "snapshot.json"
            snapshot = refresh_snapshot(output_path, fetcher=lambda: {"ac": [{"hex": "abc123"}]})
            saved = json.loads(output_path.read_text(encoding="utf-8"))
            self.assertEqual(saved, snapshot)
            self.assertTrue(snapshot["fetchedAt"].endswith("+00:00"))
            self.assertEqual(snapshot["ac"], [{"hex": "abc123"}])


if __name__ == "__main__":
    unittest.main()
