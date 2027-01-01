#!/usr/bin/env python3
"""Touch Chromium -> production UI -> WebSocket -> real PTY byte checks.
Usage: WT_BIN=... WT_UI=... python3 tools/verify-mobile-keys.py
Requires python3 with Playwright, Chromium, and a built local backend + UI.
Isolated on loopback with an unprivileged raw-input fixture instead of a real shell.
"""
import os
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path
from contextlib import contextmanager
from terminal_intent_fixture import check_intent, DEFAULT
from terminal_workspace_fixture import check_workspace, WORKSPACE_SHELL
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("WT_BIN", ROOT / "rust/target/debug/nas-webterm")).resolve()
UI = Path(os.environ.get("WT_UI", ROOT / "app/ui")).resolve()
RAW = """#!/usr/bin/python3
import os, signal, termios, tty
from pathlib import Path
tty.setraw(0)
signal.signal(signal.SIGINT, lambda _s, _f: Path('interrupted').touch())
with Path('keys-' + str(os.getpid())).open('wb', buffering=0) as f:
    os.write(1, b'\\x1b[?1hTOUCH READY')
    while True:
        b = os.read(0, 256)
        if not b: break
        f.write(b)
        if b == b'#':
            mode = termios.tcgetattr(0)
            mode[3] |= termios.ISIG
            termios.tcsetattr(0, termios.TCSANOW, mode)
            Path('signals-ready').touch()
        if b == b'!': os.write(1, b'\\x1b[?1l')
"""


def eventually(fn, message, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if fn():
            return
        time.sleep(.05)
    raise AssertionError(message)


def check_tab_identity(page):
    """Real browser gestures against disposable PTYs: identity must survive list reordering."""
    failures = []
    def expect(condition, message):
        if not condition:
            failures.append(message)
    def add():
        old = page.evaluate("window.__webterm__.activeSid")
        page.locator('#newtab').click()
        eventually(lambda: page.evaluate("old => window.__webterm__.activeSid && window.__webterm__.activeSid !== old", old), "new tab ready")
        return page.evaluate("window.__webterm__.activeSid")
    def online():
        eventually(lambda: page.evaluate("window.__webterm__?.activeSession()?.connState === 'online'"), "active PTY online")
    def live():
        # Inspect backend session membership, not just the tab count.
        return set(page.evaluate("""async () => (await (await fetch('api/sessions')).json()).data
            .filter(s => s.alive !== false).map(s => s.id)"""))
    def closed(sid):
        eventually(lambda: sid not in live(), f"session {sid} closed")
    tabs = page.locator('.tab')
    a = page.evaluate("window.__webterm__.activeSid")
    original = [a, add(), add()]
    c = original[-1]
    expect(page.evaluate("location.hash.slice(1)") == c, 'new tab did not update URL at handshake')
    page.reload()
    online()
    eventually(lambda: page.evaluate("window.__webterm__.tabCount === 3"), "three restored tabs")
    expect(page.evaluate("window.__webterm__.activeSid") == c, 'reload restored a different terminal')
    # Refresh immediately after ready, before the debounced session-order write.
    ids = []
    for i in range(3):
        tabs.nth(i).click()
        online()
        ids.append(page.evaluate("window.__webterm__.activeSid"))
    expect(ids == original, "immediate refresh discarded the local tab order")
    a, b, c = ids
    # Open B's menu and middle-close A; middle-click does not dismiss the open menu.
    tabs.nth(1).click(button='right')
    tabs.nth(0).click(button='middle')
    closed(a)
    page.locator('#menu button.danger').click()
    eventually(lambda: len(live()) == 1, 'close menu action completed')
    expect(live() == {c}, "B's menu closed the adjacent session after A disappeared")
    # The target itself can vanish too. Its old menu must not restart its successor.
    target, survivor = add(), add()
    tabs.nth(1).click(button='right')
    tabs.nth(1).click(button='middle')
    closed(target)
    menu = page.locator('#menu')
    if menu.is_visible():
        menu.locator('button').first.click()
    # A fresh add/ready is a roundtrip, not a sleep; it cannot replace the survivor.
    probe = add()
    now = live()
    expect(survivor in now and probe in now, 'stale restart replaced the successor PTY')
    assert not failures, '; '.join(failures)
    print('PASS: new-tab and reload identity, reordered close, stale restart; real disposable PTYs')


def check_startup_focus(browser, base):
    """A slow initial data load must not close or defocus an already-open AI composer."""
    page = browser.new_page()
    pending = {}
    try:
        def hold(name):
            return lambda route: pending.setdefault(name, route)
        page.route('**/api/ai/config', hold('config'))
        page.route('**/api/sessions', hold('sessions'))
        page.goto(base, wait_until='domcontentloaded')
        eventually(lambda: page.evaluate('!!window.__webterm__'), 'production UI bootstrapped')
        opener = page.locator('#ai-launcher')
        if not opener.count():  # plain edition does not include this control
            return
        def requests_pending():
            page.wait_for_timeout(10)  # service Playwright's network event loop
            return len(pending) == 2
        eventually(requests_pending, 'initial requests captured')
        opener.click()
        draft = page.locator('.ai-composer textarea')
        draft.fill('尚未发送的草稿')
        focus = lambda: draft.evaluate('el=>el===document.activeElement')
        assert focus()
        # Release actual responses, not mocked UI state or user input.
        sessions = pending['sessions']
        sessions.fulfill(response=sessions.fetch())
        eventually(lambda: page.evaluate("window.__webterm__?.activeSession()?.connState === 'online'"), 'restored PTY ready')
        session_focus_ok = focus()
        config = pending['config']
        config.fulfill(response=config.fetch())
        # Wait for the config consumer to render even in an unconfigured instance.
        eventually(lambda: bool(page.locator('.ai-model').text_content()), 'configuration displayed')
        assert session_focus_ok and draft.is_visible() and focus() and draft.input_value() == '尚未发送的草稿', (
            f'session restore kept focus={session_focus_ok}, config kept panel={draft.is_visible()}, focus={focus()}')
        print('PASS: delayed session/config responses preserve the opened composer, focus and unsent draft')
    finally:
        page.close()


def wait_for_server(server, base):
    def ready():
        if server.poll() is not None:
            raise RuntimeError('fixture server exited')
        try:
            with urlopen(base + 'api/healthz', timeout=.5) as r:
                return r.status == 200
        except OSError:
            return False
    eventually(ready, 'server ready')


def run(home, server, base):
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('CHROME_BIN') or shutil.which('chromium'),
                                    args=['--no-sandbox', '--disable-dev-shm-usage'])
        page = browser.new_page(viewport={'width': 390, 'height': 740}, has_touch=True, is_mobile=True)
        page.goto(base)
        def wait_js(expression): eventually(lambda: page.evaluate(expression), expression)
        wait_js("window.__webterm__?.activeSession()?.applicationCursorKeys === true")
        f, = home.glob('keys-*')
        b = lambda k: page.locator(f'[data-touch-key="{k}"]')
        def tap(k): b(k).tap()
        seen = b''
        def received(seq):
            nonlocal seen
            seen += seq
            eventually(lambda: f.read_bytes() == seen, f'expected exact PTY stream {seen!r}', 3)
        def last_row_visible():
            wait_js("""() => {
              const screen = document.querySelector('.pane.active .xterm-screen').getBoundingClientRect();
              const row = document.getElementById('touch-keys').getBoundingClientRect();
              return row.width > 0 && screen.height > 0 && screen.bottom <= row.top + 1
                && row.bottom <= innerHeight;
            }""")
        def check_hints():
            # Keep the PTY itself unchanged: choose a VT buffer locally, then dispatch an actual wheel.
            page.evaluate(r"""async () => {
              const t=window.__webterm__.activeSession().term;
              await new Promise(done => t.write('\x1b[?1049h\x1b[?1000l\x1b['+t.rows+';1HMOBILE LAST ROW',done));
              const msg=document.querySelector('#clipboard-hint');msg.textContent="复制：请用剪贴板面板";msg.hidden=false;
            }""")
            box=page.locator('.pane.active .xterm-screen').bounding_box()
            page.mouse.move(box['x']+box['width']/2,box['y']+box['height']/2)
            page.mouse.wheel(0,91)
            page.locator('.term-wheel-hint').wait_for(state='visible',timeout=5000)
            result=page.evaluate("""() => {
               const t=window.__webterm__.activeSession().term;
               const r=document.querySelector('.pane.active .xterm-screen').getBoundingClientRect();
               const lastTop=r.bottom-r.height/t.rows;
               const contacts=[...document.querySelectorAll('#clipboard-hint, .term-wheel-hint, #touch-keys,.statusbar')].map(e=>{
                 const q=e.getBoundingClientRect();
                 return [e.id||e.className,Math.round(q.top),Math.round(q.bottom),
                   q.top<r.bottom-.25 && q.bottom>lastTop+.25 && q.left<r.right-.25 && q.right>r.left+.25];
               });
               return {width:innerWidth,height:innerHeight,rows:t.rows,lastTop:r.bottom-r.height/t.rows, contacts,
                 painted:t.buffer.active.getLine(t.rows-1).translateToString(true).includes('MOBILE LAST ROW')};
            }""")
            print('layout', result, flush=True)
            assert result['painted'] and not any(c[-1] for c in result['contacts']), result
            page.evaluate(r"""async () => {
               document.querySelector('#clipboard-hint').hidden=true;
               const t=window.__webterm__.activeSession().term;
               await new Promise(done=>t.write('\x1b[?1049l',done));
            }""")
        # The strip is opt-in even with a primary touchscreen. Manual collapse releases space and disarms
        # pending chords; opening again must not send any bytes by itself.
        toggle = page.locator('#touch-keys-toggle')
        strip = page.locator('#touch-keys')
        assert strip.is_hidden() and toggle.get_attribute('aria-expanded') == 'false'
        toggle.tap(); strip.wait_for(state='visible')
        last_row_visible(); check_hints()
        assert toggle.get_attribute('aria-expanded') == 'true'
        tap('Keyboard'); tap('Ctrl')
        toggle.tap()
        assert strip.is_hidden() and toggle.get_attribute('aria-expanded') == 'false'
        wait_js("document.querySelector('#app').style.getPropertyValue('--touch-keys-height') === '0px'")
        assert b('Ctrl').get_attribute('aria-pressed') == 'false'
        # Keep the same focused PTY and type normally while the keyboard strip is closed.
        assert page.locator('.pane.active .xterm-helper-textarea').evaluate("el=>document.activeElement===el")
        page.keyboard.type('q')
        received(b'q')
        page.set_viewport_size({'width': 740, 'height': 300})
        assert strip.is_hidden()
        page.set_viewport_size({'width': 390, 'height': 740})
        toggle.tap()
        assert toggle.get_attribute('aria-expanded') == 'true'
        last_row_visible()
        assert f.read_bytes() == seen
        tap('Interrupt'); received(b'\x03')  # explicit interrupt, not copy
        tap('Escape'); received(b'\x1b')
        tap('Tab'); received(b'\t')
        tap('Ctrl'); tap('d'); received(b'\x04')
        assert b('Ctrl').get_attribute('aria-pressed') == 'false'
        tap('Shift'); tap('Tab'); received(b'\x1b[Z')
        tap('Shift'); tap('a'); received(b'A')
        tap('Alt'); tap('b'); received(b'\x1bb')
        tap('ArrowUp'); received(b'\x1bOA')  # server requested DECCKM
        tap('Ctrl'); tap('Shift'); tap('ArrowLeft'); received(b'\x1b[1;6D')
        tap('PageDown'); received(b'\x1b[6~')
        tap('Keyboard')
        assert page.locator('.pane.active .xterm-helper-textarea').evaluate("el=>document.activeElement===el")
        page.keyboard.type('!')
        received(b'!')
        wait_js("!window.__webterm__.activeSession().applicationCursorKeys")
        tap('ArrowUp'); received(b'\x1b[A')
        tap('F1'); received(b'\x1bOP')
        tap('Shift'); tap('F12'); received(b'\x1b[24;2~')
        # Inserting text via IME-style beforeinput, or a real hardware keyboard, works once.
        tap('Shift'); page.keyboard.insert_text('g'); received(b'G')
        tap('Ctrl'); page.keyboard.press('c'); received(b'\x03')
        tap('Shift'); page.keyboard.insert_text('中文'); received('中文'.encode())
        assert b('Shift').get_attribute('aria-pressed') == 'false'
        # Simulate DOM paste, not physical clipboard access; even one ASCII letter must
        # reach xterm as pasted text and must never consume an armed Ctrl shortcut.
        tap('Ctrl')
        page.locator('.pane.active .xterm-helper-textarea').evaluate('''el => {
            const data = new DataTransfer(); data.setData('text/plain', 'd');
            el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable:true}));
        }''')
        received(b'd')
        assert b('Ctrl').get_attribute('aria-pressed') == 'false'
        tap('Shift'); page.keyboard.press('Enter')
        assert f.read_bytes() == seen, 'unsupported Shift+Enter must not submit a plain Enter'
        page.keyboard.type('#')
        received(b'#')
        eventually(lambda: (home/'signals-ready').exists(), 'PTY in signal-generating mode')
        tap('Interrupt')
        eventually(lambda: (home/'interrupted').exists(), 'foreground process received real SIGINT')
        page.set_viewport_size({'width': 740, 'height': 300})
        tap('Ctrl'); last_row_visible(); check_hints()
        # Switching PTYs must disarm, not send the stale Ctrl chord to a different session.
        page.locator('#newtab').tap()
        wait_js("window.__webterm__.tabCount===2 && window.__webterm__.activeSession().connState==='online'")
        assert b('Ctrl').get_attribute('aria-pressed') == 'false'
        last_row_visible()
        assert f.read_bytes() == seen
        # A fresh desktop page starts with no keys even when its window is narrow.
        # The same footer button can reveal the full desktop key strip and shrink/fit the PTY.
        page.reload()
        wait_js("window.__webterm__?.activeSession()?.connState === 'online'")
        assert strip.is_hidden() and toggle.get_attribute('aria-expanded') == 'false'
        page.close()
        desktop = browser.new_page(viewport={'width': 1280, 'height': 760})
        desktop.goto(base)
        eventually(lambda: desktop.evaluate("window.__webterm__?.activeSession()?.connState === 'online'"), 'desktop session online')
        toggle = desktop.locator('#touch-keys-toggle')
        strip = desktop.locator('#touch-keys')
        assert strip.is_hidden() and toggle.get_attribute('aria-expanded') == 'false'
        def rows():
            return desktop.evaluate("window.__webterm__.activeSession().term.rows")
        full_rows = rows()
        desktop.locator('#status-help').click()
        assert desktop.locator('#help-dialog').is_visible() and strip.is_hidden()
        desktop.locator('#help-dialog').evaluate("el=>el.close()")
        toggle.click()
        strip.wait_for(state='visible')
        assert toggle.get_attribute('aria-expanded') == 'true'
        eventually(lambda: rows() < full_rows, 'desktop terminal resized to make room for bar')
        desktop.locator('[data-touch-key="Ctrl"]').click()
        toggle.click()
        assert strip.is_hidden() and toggle.get_attribute('aria-expanded') == 'false'
        assert desktop.locator('[data-touch-key="Ctrl"]').get_attribute('aria-pressed') == 'false'
        eventually(lambda: rows() == full_rows, 'desktop terminal reclaimed all rows')
        desktop.set_viewport_size({'width': 390, 'height': 740})
        assert strip.is_hidden() and toggle.is_visible()
        toggle.focus(); desktop.keyboard.press('Enter')
        strip.wait_for(state='visible')
        assert toggle.get_attribute('aria-expanded') == 'true'
        desktop.reload()
        eventually(lambda: desktop.evaluate("window.__webterm__?.activeSession()?.connState === 'online'"), 'desktop session online')
        assert strip.is_hidden() and toggle.get_attribute('aria-expanded') == 'false'
        # Closing all tabs disables the switch; reopening keeps the manual choice.
        toggle.click()
        strip.wait_for(state='visible')
        for _ in range(desktop.locator('.tab .close').count()):
            desktop.locator('.tab .close').first.click()
        eventually(lambda: desktop.evaluate("window.__webterm__.tabCount === 0"), 'all tabs closed')
        assert strip.is_hidden() and toggle.is_disabled()
        desktop.locator('#empty-new').click()
        eventually(lambda: desktop.evaluate("window.__webterm__?.activeSession()?.connState === 'online'"), 'new session online')
        assert strip.is_visible() and toggle.get_attribute('aria-expanded') == 'true'
        check_tab_identity(desktop)
        check_startup_focus(browser, base)
        desktop.close()
        # A separate isolated backend with a configured startup command checks
        # first-list recovery and that UI gestures have one destination only.
        with fixture(DEFAULT) as (other_home, _, other_base):
            check_intent(browser, other_base, other_home, eventually)
        with fixture(shell_text=WORKSPACE_SHELL) as (work_home, _, work_base):
            check_workspace(browser, work_base, work_home, eventually)
        browser.close()
        print('PASS: desktop/mobile default, manual statusbar toggle, layout, rotation and reload')
        print('PASS: real touch taps and single-shot chords, mode-aware navigation, real SIGINT, focus, text/paste, tab reset and last-row layout; PTY bytes:', seen.hex())


@contextmanager
def fixture(startup='', shell_text=RAW):
    if os.geteuid() == 0:
        raise SystemExit('Use an unprivileged Linux test account.')
    with tempfile.TemporaryDirectory(prefix='webterm-touch-') as d:
        home = Path(d)
        probe = home / 'test-shell'
        probe.write_text(shell_text, encoding='utf-8')
        probe.chmod(0o700)
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        base = f'http://127.0.0.1:{port}/app/touch-test/'
        server = subprocess.Popen([str(BIN), '--host', '127.0.0.1', '--port', str(port), '--ui-dir', str(UI),
            '--gateway-prefix', '/app/touch-test', '--app-name', 'touch-test', '--shell', str(probe),
            '--cwd', str(home), '--require-admin', 'false', '--startup-command', startup], env={'HOME': d, 'PATH': '/usr/bin:/bin', 'TMPDIR': d})
        try:
            wait_for_server(server, base)
            yield home, server, base
        finally:
            server.terminate()
            try:
                server.wait(5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


if __name__ == '__main__':
    with fixture() as args:
        run(*args)
