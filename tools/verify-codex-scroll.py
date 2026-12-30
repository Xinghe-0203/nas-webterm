#!/usr/bin/env python3
"""Optional Linux end-to-end test of the Codex scrollback menu, not a TUI simulation.

Install Python Playwright, supply a Chromium executable (CHROME_BIN), a real Codex
executable (CODEX_CLI), the built server (WT_BIN) and UI directory (WT_UI). No
model credentials are used. The HTTP Responses fixture emits text, never tools.
The project was checked with the upstream linux-x64 binary of @openai/codex
0.101.0; this does not establish compatibility with all CLI versions.

"""
import contextlib
import json
import os
from pathlib import Path
import shlex
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from playwright.sync_api import sync_playwright

HOST = "127.0.0.1"
PROBE = "NWT-SCROLL-PROMPT"
END = "END-OF-TRANSCRIPT"
TRANSCRIPT = "BEGIN-OF-TRANSCRIPT\n\n" + "\n".join(
    f"TRACE-ROW-{n:02} sample terminal output" for n in range(85)
) + f"\n\n{END}"


class Responses(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size <= 1024 * 1024:
            self.send_error(400)
            return
        request = json.loads(self.rfile.read(size))
        if not request.get("stream") or PROBE not in json.dumps(request.get("input")):
            self.send_error(400, "expected synthetic user input")
            return
        self.server.saw_probe.set()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        part = {"type": "output_text", "text": TRANSCRIPT, "annotations": []}
        msg = {"id": "msg_qa", "type": "message", "role": "assistant",
               "status": "completed", "content": [part]}
        rsp = {"id": "resp_qa", "object": "response", "status": "in_progress",
               "model": "fixture", "created_at": 123, "output": []}
        slot = {"output_index": 0, "content_index": 0, "item_id": msg["id"]}
        events = [
            ("response.created", {"response": rsp}),
            ("response.output_item.added", {"output_index": 0, "item": {**msg, "status": "in_progress", "content": []}}),
            ("response.content_part.added", {**slot, "part": {**part, "text": ""}}),
            ("response.output_text.delta", {**slot, "delta": TRANSCRIPT}),
            ("response.output_text.done", {**slot, "text": TRANSCRIPT}),
            ("response.output_item.done", {"output_index": 0, "item": msg}),
            ("response.completed", {"response": {**rsp, "status": "completed", "output": [msg],
                                                   "usage": {"input_tokens": 1, "output_tokens": 10, "total_tokens": 11}}}),
        ]
        for seq, (typ, fields) in enumerate(events):
            event = json.dumps({"type": typ, "sequence_number": seq, **fields})
            self.wfile.write(f"event: {typ}\ndata: {event}\n\n".encode())
        self.wfile.flush()

    def log_message(self, *_args):
        pass


def main():
    if os.geteuid() == 0:
        raise SystemExit("Run as an ordinary user so the PTY inherits only the disposable HOME")
    codex, chrome, backend, ui = (Path(os.environ[k]).resolve(strict=True)
                                  for k in ("CODEX_CLI", "CHROME_BIN", "WT_BIN", "WT_UI"))
    with tempfile.TemporaryDirectory(prefix="nwt-codex-") as temp, contextlib.ExitStack() as stack:
        lab = Path(temp)
        home = lab / "home"
        conf = home / ".codex"
        conf.mkdir(parents=True)
        mock = ThreadingHTTPServer((HOST, 0), Responses)
        stack.callback(mock.server_close)
        mock.saw_probe = threading.Event()
        threading.Thread(target=mock.serve_forever, daemon=True).start()
        stack.callback(mock.shutdown)
        (conf / "config.toml").write_text(f"""model = "fixture"
model_provider = "local_qa"
check_for_update_on_startup = false
approval_policy = "never"
sandbox_mode = "read-only"
[model_providers.local_qa]
name = "Local fixture"
base_url = "http://{HOST}:{mock.server_port}/v1"
wire_api = "responses"
supports_websockets = false
[projects.{json.dumps(str(lab))}]
trust_level = "trusted"
""")
        # Only the disposable fixture shell sees this wrapper. Verify the UI's
        # arguments, avoid inheriting any credentials and block remote services.
        bin_dir = home / "bin"
        bin_dir.mkdir()
        wrapper = bin_dir / "codex"
        wrapper.write_text(
            '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = "--no-alt-screen" ] || exit 2\n'
            f'exec env -i HOME={shlex.quote(str(home))} CODEX_HOME={shlex.quote(str(conf))} '
            'LANG=C.UTF-8 TERM=xterm-256color PATH=/usr/bin:/bin '
            'HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 NO_PROXY=127.0.0.1,localhost '
            f'{shlex.quote(str(codex))} "$@"\n'
        )
        wrapper.chmod(0o700)
        (home / ".bashrc").write_text(f'export PATH={shlex.quote(str(bin_dir))}:$PATH\n')
        with socket.socket() as s:
            s.bind((HOST, 0))
            port = s.getsockname()[1]
        app = subprocess.Popen([
            backend, "--host", HOST, "--port", str(port), "--ui-dir", ui, "--cwd", lab,
            "--shell", "/bin/bash", "--require-admin", "false", "--gateway-prefix", "/app/nas-webterm",
            "--app-name", lab.name,
        ], env={"HOME": str(home), "PATH": f"{bin_dir}:/usr/bin:/bin", "LANG": "C.UTF-8"})
        def stop():
            app.terminate()
            try:
                app.wait(timeout=4)
            except subprocess.TimeoutExpired:
                app.kill()
                app.wait()
        stack.callback(stop)
        p = stack.enter_context(sync_playwright())
        browser = p.chromium.launch(executable_path=str(chrome), args=["--disable-dev-shm-usage"])
        stack.callback(browser.close)
        page = browser.new_page(viewport={"width": 1100, "height": 760})
        page.goto(f"http://{HOST}:{port}/app/nas-webterm/")
        # Poll via separate CDP evaluations; do not bypass the shipped page CSP.
        def wait_for(expression, timeout=25):
            until = time.monotonic() + timeout
            while time.monotonic() < until:
                if page.evaluate(f"Boolean({expression})"):
                    return
                page.wait_for_timeout(100)
            raise AssertionError(f"Timed out waiting for {expression}")
        wait_for("window.__webterm__?.activeSession()?.term")
        page.locator("#newtab-menu").click()
        page.get_by_role("button", name="Codex（可滚动历史）", exact=False).click()
        text = "window.__webterm__?.activeBufferText() || ''"
        wait_for(f"({text}).includes('OpenAI Codex')")
        page.evaluate("window.__webterm__.focusActive()")
        page.keyboard.type(PROBE)
        wait_for(f"({text}).includes('{PROBE}')")
        page.keyboard.press("Enter")
        wait_for(f"({text}).includes('{END}')", timeout=45)
        assert mock.saw_probe.is_set(), "actual terminal did not reach our fixture provider"
        buf = "window.__webterm__.activeSession().term.buffer.active"
        assert page.evaluate(f"{buf}.type") == "normal"
        base = page.evaluate(f"{buf}.baseY")
        assert base > 20
        page.locator(".xterm-screen:visible").hover()
        # Check what the reader sees, not text present somewhere in the buffer.
        def visible():
            return page.evaluate("""()=>{const t=window.__webterm__.activeSession().term,b=t.buffer.active;
              return Array.from({length:t.rows},(_,i)=>b.getLine(b.viewportY+i)?.translateToString(true)||'').join('\\n')}""")
        assert END in visible() and "TRACE-ROW-00" not in visible()
        for _ in range(140):
            page.mouse.wheel(0, -800)
            time.sleep(0.07)
            if "TRACE-ROW-00" in visible():
                break
        assert "TRACE-ROW-00" in visible() and page.evaluate(f"{buf}.viewportY") < base
        for _ in range(140):
            page.mouse.wheel(0, 800)
            time.sleep(0.07)
            if page.evaluate(f"{buf}.viewportY") == base:
                break
        assert page.evaluate(f"{buf}.viewportY") == base and END in visible()
        print(f"PASS: Codex menu → real PTY/input → offline streamed reply, "
              f"85 rows; wheel reached row 00 then returned to the end; baseY={base}")


if __name__ == "__main__":
    main()
