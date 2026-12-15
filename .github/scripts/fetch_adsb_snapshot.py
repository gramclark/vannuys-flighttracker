#!/usr/bin/env python3
"""Fetch, validate, and atomically write an ADSB.lol point-feed snapshot."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import tempfile
from urllib.error import URLError
from urllib.request import Request, urlopen


FEED_URL = "https://api.adsb.lol/v2/point/34.2098/-118.4897/250"
MAX_RESPONSE_BYTES = 20 * 1024 * 1024


def fetch_payload():
    request = Request(
        FEED_URL,
        headers={
            "Accept": "application/json",
            "User-Agent": "VNY-Airwatch-GitHub-Actions",
        },
    )
    with urlopen(request, timeout=30) as response:
        body = response.read(MAX_RESPONSE_BYTES + 1)
    if len(body) > MAX_RESPONSE_BYTES:
        raise ValueError(f"ADSB.lol response exceeded {MAX_RESPONSE_BYTES} bytes")
    return json.loads(body)


def make_snapshot(payload):
    if not isinstance(payload, dict):
        raise ValueError("ADSB.lol response must be a JSON object")
    aircraft = payload.get("ac")
    if not isinstance(aircraft, list):
        aircraft = payload.get("aircraft")
    if not isinstance(aircraft, list):
        raise ValueError("ADSB.lol response must contain an ac or aircraft array")
    if any(not isinstance(item, dict) for item in aircraft):
        raise ValueError("Every aircraft entry must be a JSON object")
    return {
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "ac": aircraft,
    }


def write_snapshot(output_path, snapshot):
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=output_path.parent,
            prefix=f".{output_path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary_file:
            temporary_path = Path(temporary_file.name)
            json.dump(snapshot, temporary_file, separators=(",", ":"))
            temporary_file.write("\n")
        os.replace(temporary_path, output_path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()


def refresh_snapshot(output_path, fetcher=fetch_payload):
    snapshot = make_snapshot(fetcher())
    write_snapshot(output_path, snapshot)
    return snapshot


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, help="path for the generated JSON snapshot")
    args = parser.parse_args(argv)
    try:
        snapshot = refresh_snapshot(args.output)
    except (OSError, URLError, ValueError) as error:
        print(f"Snapshot refresh failed: {error}", file=sys.stderr)
        return 1
    print(f"Wrote {len(snapshot['ac'])} aircraft to {args.output} at {snapshot['fetchedAt']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
