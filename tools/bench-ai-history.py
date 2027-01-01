#!/usr/bin/env python3
"""Compare two local AI-edition builds on the real history HTTP route, not the UI.

    python3 tools/bench-ai-history.py --baseline /path/to/old --candidate /path/to/new

Use the same release toolchain/options for both binaries. No provider, shell session,
real HOME, or NAS connection is used. Each pass starts and stops a fresh loopback service.
"""
import argparse
import contextlib
import http.client
import json
import math
import os
from pathlib import Path
import socket
import statistics
import subprocess
import tempfile
import time


def sample(binary, home, record, count):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    cmd = [str(binary), "--host", "127.0.0.1", "--port", str(port),
           "--gateway-prefix", "/app/bench", "--require-admin", "false",
           "--ai-config", str(home / "ai.json"), "--ui-dir", str(home),
           "--cwd", str(home), "--shell", "/bin/sh"]
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            env={"PATH": os.environ["PATH"], "HOME": str(home), "TMPDIR": str(home)})
    try:
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=10)) as conn:
            deadline = time.monotonic() + 10
            while True:
                if proc.poll() is not None:
                    raise RuntimeError(f"{binary} exited before accepting HTTP ({proc.returncode})")
                try:
                    conn.connect()
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.05)
            timings, size = [], 0
            for n in range(3 + count):
                start = time.perf_counter()
                conn.request("GET", "/app/bench/api/ai/history/" + record["id"])
                response = conn.getresponse()
                body = response.read()
                duration = (time.perf_counter() - start) * 1000
                if response.status != 200 or response.getheader("Cache-Control") != "no-store":
                    raise RuntimeError(f"Unexpected response from {binary}: {response.status}")
                if n == 0:
                    if json.loads(body) != {"ok": True, "data": record}:
                        raise RuntimeError("Historical record did not round-trip")
                    size = len(body)
                elif size != len(body):
                    raise RuntimeError("Response size changed within the same pass")
                if n >= 3:
                    timings.append(duration)
            return timings, size
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--samples-per-pass", type=int, default=24)
    args = parser.parse_args()
    if os.geteuid() == 0:
        parser.error("Run as an ordinary local test user, never root.")
    if not 1 <= args.samples_per_pass <= 1000:
        parser.error("Use 1 to 1000 samples per pass.")
    builds = {"baseline": args.baseline.resolve(), "candidate": args.candidate.resolve()}
    text = "Plain-text benchmark sample. " * 1024
    turns = [{"at": 1, "user": "bench", "assistant": text,
              "blocks": [{"type": "text", "text": text}]} for _ in range(60)]
    record = {"id": "conv-fixture", "title": "bench", "createdAt": 1, "updatedAt": 1, "turns": turns}
    measurements = {label: [] for label in builds}
    sizes = {}
    with tempfile.TemporaryDirectory(prefix="nas-webterm-history-bench-") as tmp:
        home = Path(tmp)
        (home / "ai-history.json").write_text(json.dumps([record], separators=(",", ":")), encoding="utf-8")
        for label in ("baseline", "candidate", "candidate", "baseline"):
            values, sizes[label] = sample(builds[label], home, record, args.samples_per_pass)
            measurements[label].extend(values)
    summary = {}
    for label, ms in measurements.items():
        summary[label] = {"samples": len(ms), "bytes": sizes[label],
                          "p50Ms": round(statistics.median(ms), 3),
                          "p95Ms": round(sorted(ms)[math.ceil(0.95 * len(ms)) - 1], 3)}
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
