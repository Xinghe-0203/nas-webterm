#!/usr/bin/env python3
"""Exercise clipboard controls in a same-origin frame under real Permissions Policy.

Run as an unprivileged Linux user with Python Playwright and the production build:
    WT_BIN=/path/to/nas-webterm WT_UI=/path/to/ui CHROME_BIN=/path/to/chrome \
        python3 tools/verify-clipboard-iframe.py

Only a disposable loopback backend is started. The shell and headless browser use
synthetic test text and a temporary HOME/profile. The parent frame's deny policy
is an actual HTTP response header, not a replacement Clipboard API. Legacy-copy
refusal is tested separately by making execCommand fail in the test page.
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright
from support_ui_fixture import check_support
from browser_poll import wait_for_js

HOST = "127.0.0.1"
ROOT = Path(__file__).resolve().parents[1]
STALE = "STALE BEFORE COPY"
LINE = "  COPY  PROBE  XYZ"
SELECTION = "  COPY  PROBE "
BUFFER_HAS_SIGNAL = "window.__webterm__.activeBufferText().includes('SIGNAL_SEEN')"


def eventually(fn, message, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if fn():
            return
        time.sleep(0.1)
    raise AssertionError(message)


def check(message):
    print("PASS " + message, flush=True)


def run_browser(chrome, base):
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=chrome,
            args=["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
        )
        ctx = browser.new_context(
            permissions=["clipboard-read", "clipboard-write"],
            viewport={"width": 1100, "height": 780},
        )
        # Same-origin embedding matches the fnOS gateway's frame-ancestors 'self'.
        # Intercept only the two test pages; the application loads its real Rust
        # backend, generated frontend, and WebSocket without any substitutions.
        ctx.route(base + "clip-harness.html", lambda route: route.fulfill(
            status=200, content_type="text/html",
            headers={"Permissions-Policy": "clipboard-read=(), clipboard-write=()"},
            body='<html><body style="margin:0;padding:8px">'
                 '<iframe id="embedded" name="embedded" style="border:none;width:1060px;height:720px" '
                 f'src="{base}"></iframe></body></html>',
        ))
        ctx.route(base + "clip-probe.html", lambda route: route.fulfill(
            status=200, content_type="text/html",
            body="<html><body>Independent same-origin clipboard verification</body></html>",
        ))
        probe = ctx.new_page()
        probe.goto(base + "clip-probe.html")
        assert probe.evaluate("(s) => navigator.clipboard.writeText(s).then(() => true)", STALE)
        page = ctx.new_page()
        page.goto(base + "clip-harness.html")
        frame = page.frame(name="embedded")
        assert frame is not None
        eventually(lambda: frame.evaluate(
            "window.__webterm__?.activeSession()?.connState === 'online'"
        ), "Embedded terminal session did not connect")
        policy = frame.evaluate("""async () => {
            const results = await Promise.allSettled([
                navigator.clipboard.readText(), navigator.clipboard.writeText('MUST NOT WRITE')
            ]);
            return {
                secure: isSecureContext,
                available: !!navigator.clipboard,
                readAllowed: document.featurePolicy.allowsFeature('clipboard-read'),
                writeAllowed: document.featurePolicy.allowsFeature('clipboard-write'),
                read: results[0].reason?.name,
                write: results[1].reason?.name
            };
        }""")
        assert policy == {
            "secure": True, "available": True,
            "readAllowed": False, "writeAllowed": False,
            "read": "NotAllowedError", "write": "NotAllowedError",
        }, policy
        check("Actual Permissions Policy forbids both Clipboard API methods in the embedded document")
        frame.evaluate("window.__webterm__.focusActive()")
        page.keyboard.press("Control+Shift+v")
        hint = frame.locator("#clipboard-hint")
        expect(hint).to_contain_text("手动粘贴")
        expect(hint).to_be_visible()
        check("Blocked async clipboard read offers manual paste")

        # Clear any partial native input, then run a bounded harmless process.
        # Split the displayed markers so checking the command's echo cannot
        # accidentally pass the signal or output assertion.
        frame.evaluate("""() => {
            const session = window.__webterm__.activeSession();
            session.clearSelection(); session.focus();
            session.writeInput(String.fromCharCode(3));
        }""")
        page.wait_for_timeout(150)
        cmd = (
            'python3 -u -c "import signal,time;'
            "signal.signal(signal.SIGINT,lambda *a:exit(print('SIGNAL_'+'SEEN')));"
            "print('  COPY  '+'PROBE  XYZ');time.sleep(45)\"\r"
        )
        frame.evaluate("cmd => window.__webterm__.activeSession().writeInput(cmd)", cmd)
        eventually(lambda: frame.evaluate("""expected => {
            const t = window.__webterm__.activeSession().term, b = t.buffer.active;
            return Array.from({length:t.rows}, (_, i) =>
                b.getLine(i + b.viewportY)?.translateToString(true)).includes(expected);
        }""", LINE), "Foreground process did not print the expected line")

        def select_probe():
            # Real mouse coordinates, not term.select() or synthetic selection.
            # Include leading, interior and trailing spaces in the selection.
            x, y, cell = frame.evaluate("""expected => {
                const t = window.__webterm__.activeSession().term, b = t.buffer.active;
                const r = t.element.querySelector('.xterm-screen').getBoundingClientRect();
                const row = Array.from({length:t.rows}, (_, i) => i).find(i =>
                    b.getLine(i + b.viewportY)?.translateToString(true) === expected);
                if (row === undefined) throw Error('QA marker outside viewport');
                return [r.left + .05 * r.width/t.cols, r.top + (row + .5)*r.height/t.rows,
                        r.width/t.cols];
            }""", LINE)
            rect = page.locator("#embedded").bounding_box()
            assert rect is not None
            x += rect["x"]
            y += rect["y"]
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x + len(SELECTION)*cell, y, steps=len(SELECTION))
            page.mouse.up()
            assert frame.evaluate("window.__webterm__.activeSession().getSelection()") == SELECTION

        assert not frame.evaluate(BUFFER_HAS_SIGNAL)
        select_probe()
        page.keyboard.press("Control+c")
        eventually(lambda: "已复制" in hint.inner_text() or "未能写入" in hint.inner_text(),
                   "Copy result was not reported")
        feedback = hint.inner_text()
        probe.bring_to_front()
        value = probe.evaluate("navigator.clipboard.readText()")
        if "已复制" in feedback:
            assert value == SELECTION, repr(value)
        else:
            # Some Chrome/browser policy combinations also disallow legacy copy.
            # A refusal is valid, but must not be reported as successful copy.
            assert value == STALE, repr(value)
        check("Legacy fallback either copies the exact selection or reports a refusal")
        assert not frame.evaluate(BUFFER_HAS_SIGNAL)
        check("Ctrl+C with a selection does not signal the foreground PTY")

        page.bring_to_front()
        select_probe()
        frame.get_by_role("button", name="终端剪贴板", exact=True).click()
        source = frame.locator("#clip-source")
        expect(source).to_be_visible()
        assert source.input_value() == SELECTION
        # The real modern API stays denied. Add deterministic *legacy* refusal
        # to cover native manual-copy recovery even on Chromium allowing it.
        frame.evaluate("document.execCommand = () => false")
        frame.get_by_role("button", name="复制文本").click()
        expect(frame.locator("#clip-note")).to_contain_text("系统长按菜单")
        assert source.evaluate("t => t.value.slice(t.selectionStart,t.selectionEnd)") == SELECTION
        assert frame.locator("body > textarea").count() == 0
        assert frame.locator("#clip-dialog > textarea").count() == 0
        page.keyboard.press("Escape")
        assert not source.input_value()
        check("Double refusal preserves a visible exact manual selection and clears temporary text")

        frame.evaluate("""() => {
            window.__webterm__.activeSession().clearSelection();
            window.__webterm__.focusActive();
        }""")
        page.keyboard.press("Control+c")
        eventually(lambda: frame.evaluate(BUFFER_HAS_SIGNAL),
                   "Ctrl+C without a selection did not reach the real foreground process")
        check("Ctrl+C without a selection still sends SIGINT in the embedded frame")
        # Fresh browser storage, same disposable deployed bundle and real PTY.
        support=browser.new_page()
        support.goto(base)
        wait_for_js(support, "!!window.__webterm__?.activeSid",
                    message="Fresh support-settings terminal did not initialize")
        check_support(support)
        browser.close()


def main():
    if os.geteuid() == 0:
        raise SystemExit("Use an unprivileged Linux test account.")
    binary = Path(os.environ.get("WT_BIN", ROOT / "rust/target/debug/nas-webterm")).resolve(strict=True)
    ui = Path(os.environ.get("WT_UI", ROOT / "app/ui")).resolve(strict=True)
    chrome = os.environ.get("CHROME_BIN") or shutil.which("chromium") or shutil.which("google-chrome")
    if not chrome:
        raise SystemExit("Set CHROME_BIN to a Chromium executable.")
    with tempfile.TemporaryDirectory(prefix="nwt-clipboard-frame-") as directory:
        lab = Path(directory)
        home = lab / "home"
        home.mkdir()
        with socket.socket() as s:
            s.bind((HOST, 0))
            port = s.getsockname()[1]
        base = f"http://{HOST}:{port}/app/clip-test/"
        with (lab / "backend.log").open("w+") as log:
            process = subprocess.Popen([
                str(binary), "--host", HOST, "--port", str(port), "--ui-dir", str(ui),
                "--gateway-prefix", "/app/clip-test", "--app-name", lab.name,
                "--shell", "/bin/bash", "--cwd", str(home), "--require-admin", "false",
            ], env={"HOME": str(home), "TMPDIR": directory, "PATH": "/usr/bin:/bin",
                    "LANG": "C.UTF-8"}, stdout=log, stderr=subprocess.STDOUT)
            try:
                def ready():
                    if process.poll() is not None:
                        raise RuntimeError("Disposable backend exited")
                    try:
                        with urlopen(base + "api/healthz", timeout=0.5) as response:
                            return json.load(response)["data"]["app"] == lab.name
                    except OSError:
                        return False
                eventually(ready, "Disposable backend not ready")
                run_browser(chrome, base)
            except Exception:
                log.seek(0)
                print(log.read()[-4000:])
                raise
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    main()
