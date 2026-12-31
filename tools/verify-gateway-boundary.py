#!/usr/bin/env python3
"""Disposable loopback test: real HTTP and WS handshakes, no model or NAS."""
import argparse
import json
import os
import pathlib
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary")
    args = parser.parse_args()
    binary = str(pathlib.Path(args.binary).resolve())
    port = free_port()
    base = f"http://127.0.0.1:{port}/app/gateway-test"
    origin = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory(prefix="wt-gateway-") as tmp:
        env = {"HOME": tmp, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TMPDIR": tmp}
        with subprocess.Popen(
            [binary, "--host", "127.0.0.1", "--port", str(port),
             "--gateway-prefix", "/app/gateway-test", "--app-name", "gateway-test",
             "--require-admin", "true", "--shell", "/bin/sh", "--cwd", tmp],
            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        ) as server:
            try:
                def request(path, headers=None, method="GET", data=None):
                    req = urllib.request.Request(base + path, headers=headers or {},
                                                 method=method, data=data)
                    try:
                        with urllib.request.urlopen(req, timeout=3) as result:
                            return result.status, result.headers, result.read()
                    except urllib.error.HTTPError as error:
                        return error.code, error.headers, error.read()
                for _ in range(50):
                    try:
                        if request("/api/healthz")[0] == 200:
                            break
                    except (OSError, urllib.error.URLError):
                        time.sleep(.1)
                else:
                    raise AssertionError("Service not ready")
                admin = {"X-Trim-Isadmin": "true"}
                assert request("/api/config")[0] == 403
                assert request("/api/config", {"X-Trim-Isadmin": "false"})[0] == 403
                status, headers, _ = request("/api/config", admin)
                assert status == 200 and headers.get("Cache-Control") == "no-store"
                good = {**admin, "Origin": origin, "Sec-Fetch-Site": "same-origin"}
                assert request("/api/config", good)[0] == 200
                assert request("/api/config", {**admin, "Origin": origin.replace("http:", "https:")})[0] == 403
                assert request("/api/browser-proof", admin)[0] == 403
                assert request("/api/browser-proof", {"X-Nas-Webterm-Client":"1"})[0] == 403
                st, hdr, proof_body = request("/api/browser-proof", {**admin,"X-Nas-Webterm-Client":"1"})
                assert st == 200 and hdr.get("Cache-Control") == "no-store" and len(json.loads(proof_body)["proof"]) == 64
                for site in ("cross-site", "same-site"):
                    bad = {**admin, "Origin": "https://foreign.invalid", "Sec-Fetch-Site": site}
                    assert request("/api/config", bad)[0] == 403
                    assert request("/api/sessions", {**bad, "Content-Type": "application/json"},
                                   "POST", b"{}")[0] == 403
                assert request("/api/config", {**admin, "Origin": "null"})[0] == 403
                assert request("/api/config", {**admin, "Origin": "https://foreign.invalid"})[0] == 403

                def raw_http(extra, path="/api/config"):
                    with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
                        lines = [f"GET /app/gateway-test{path} HTTP/1.1",
                                 f"Host: 127.0.0.1:{port}", "X-Trim-Isadmin: true",
                                 *extra, "", ""]
                        sock.sendall("\r\n".join(lines).encode())
                        response = b""
                        while b"\r\n" not in response:
                            chunk = sock.recv(4096)
                            if not chunk:
                                break
                            response += chunk
                        return int(response.split(b" ")[1])
                assert raw_http(["X-Trim-Isadmin: false"]) == 403
                assert raw_http(["Origin: " + origin, "Origin: https://foreign.invalid"]) == 403
                ws = ["Upgrade: websocket", "Connection: Upgrade",
                      "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg=="]
                assert raw_http(ws + ["Origin: https://foreign.invalid", "Sec-Fetch-Site: cross-site"], "/api/ws") == 403
                assert raw_http(ws + ["Origin: " + origin, "Sec-Fetch-Site: same-origin"], "/api/ws") == 101
                status, _, body = request("/api/sessions", admin)
                assert status == 200 and isinstance(json.loads(body)["data"], list)
                print("PASS: native administrator check, cross-origin reads/mutations/WS, duplicate headers, same-origin WS, no-store")
            finally:
                server.terminate()
                try:
                    server.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()

if __name__ == "__main__":
    main()
